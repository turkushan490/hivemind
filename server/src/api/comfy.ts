import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { loraLocked } from '../agent/loraCardStore.js';
import { comfyOf, mayComfy, mineOf, noteDone, noteSent, roomFor } from '../services/comfyMeter.js';
import { clientName } from '../services/externChats.js';
import { requireUser } from './auth.js';

/**
 * R356: ComfyUI for programs with an API key, through HiveMind. What they send goes on unchanged and comes back unchanged,
 * so a program only needs another address (http://server:4820/comfy). A key sees its own jobs and files only, and never a
 * locked LoRA. No /ws: programs ask /history/<id>, like ComfyUI's own example.
 */
const MEDIA = /\.(png|jpe?g|webp|gif|mp4|webm|mov|wav|mp3|flac|ogg)$/i;
const AS_IS = new Set(['GET /system_stats', 'GET /embeddings', 'GET /features', 'GET /prompt', 'POST /free', 'POST /upload/image', 'POST /upload/mask']);

async function requireKey(req: FastifyRequest, reply: FastifyReply) {
  await requireUser(req, reply);
  if (reply.sent) return;
  if (!req.user?.tokenId) return reply.code(401).send({ error: 'Use an API key for this' });
  if (!mayComfy(req.user.tokenId)) return reply.code(403).send({ error: `This key may not use ComfyUI yet. Its owner can switch it on in HiveMind: Settings → API tokens → "${req.user.tokenName}"` });
}
const stop = (statusCode: number, error: string) => Object.assign(new Error(error), { statusCode });
const json = (b: unknown) => {
  try {
    return JSON.parse(String(b));
  } catch {
    throw stop(400, 'Not valid JSON');
  }
};
/** The locked LoRAs ComfyUI has, by every way a name can be written. */
async function lockedLoras(base: string, userId: string): Promise<(name: string) => boolean> {
  const all = (await fetch(`${base}/models/loras`, { signal: AbortSignal.timeout(20_000) })
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error())))
    .catch(() => {
      throw stop(502, 'ComfyUI does not answer');
    })) as string[];
  const plain = (n: string) => n.replace(/[\\/]+/g, '/');
  const locked = new Set(all.filter((n) => loraLocked(userId, n)).map(plain));
  return (n) => locked.has(plain(n));
}
const strings = (v: unknown): string[] => (typeof v === 'string' ? [v] : v && typeof v === 'object' ? Object.values(v).flatMap(strings) : []);

export async function comfyRoutes(app: FastifyInstance) {
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: 100 * 1024 * 1024 }, (_req, body, done) => done(null, body));

  app.route({
    method: ['GET', 'POST'],
    url: '/comfy/*',
    bodyLimit: 100 * 1024 * 1024,
    preHandler: requireKey,
    handler: async (req, reply) => {
      const user = req.user!;
      // ComfyUI has every address twice: /prompt and /api/prompt.
      const path = `/${(req.params as { '*': string })['*']}`.replace(/^\/api\//, '/');
      const query = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
      const what = `${req.method} ${path}`;
      const c = comfyOf(user.id);
      if (!c) throw stop(503, 'HiveMind has no ComfyUI');
      const body = req.method === 'POST' && Buffer.isBuffer(req.body) ? req.body : undefined;
      const type = req.headers['content-type'];

      /** The unchanged answer; `change` only takes out what this key may not see. */
      const pass = async (change?: (text: string) => string | Promise<string>) => {
        const res = await fetch(`${c.base}${path}${query}`, {
          method: req.method, redirect: 'error', signal: AbortSignal.timeout(300_000),
          ...(body && { body: new Uint8Array(body), headers: { ...(type && { 'content-type': type }) } }),
        }).catch(() => {
          throw stop(502, 'ComfyUI does not answer');
        });
        const data = Buffer.from(await res.arrayBuffer());
        reply.code(res.status).header('x-content-type-options', 'nosniff');
        for (const h of ['content-type', 'content-disposition']) if (res.headers.get(h)) reply.header(h, res.headers.get(h)!);
        return reply.send(change && res.ok ? await change(data.toString()) : data);
      };
      const jobs = mineOf(user.id, user.tokenId!);
      const mine = new Set(jobs.map((j) => j.id));

      if (AS_IS.has(what)) return pass();
      if (/^GET \/(object_info|models)(\/(?!\.)[\w.+ -]+)?$/.test(what)) {
        const locked = await lockedLoras(c.base, user.id);
        return pass((t) => JSON.stringify(JSON.parse(t, (_k, v) => (Array.isArray(v) ? v.filter((x) => typeof x !== 'string' || !(MEDIA.test(x) || locked(x))) : v))));
      }
      if (what === 'POST /prompt') {
        const locked = strings(json(body).prompt).find(await lockedLoras(c.base, user.id));
        if (locked) throw stop(400, `There is no model "${locked}"`);
        await roomFor(user.id, c.id);
        const given = req.headers['x-hivemind-client'];
        return pass((t) => {
          const id = json(t).prompt_id;
          if (typeof id === 'string') noteSent(id, { ownerId: user.id, tokenId: user.tokenId!, name: clientName(typeof given === 'string' ? given : undefined, req.headers['user-agent']) });
          return t;
        });
      }
      const asked = /^GET \/history\/([\w-]+)$/.exec(what)?.[1];
      if (asked && !mine.has(asked)) return {};
      if (asked)
        return pass(async (t) => {
          const entry = json(t)[asked];
          if (entry) noteDone(asked, entry);
          return t;
        });
      if (what === 'GET /history') return pass((t) => JSON.stringify(Object.fromEntries(Object.entries(json(t)).filter(([id]) => mine.has(id)))));
      if (what === 'GET /queue')
        return pass((t) => {
          const q = json(t) as Record<string, unknown[][]>;
          // Others' jobs: that the card is busy, not with what.
          return JSON.stringify(Object.fromEntries(Object.entries(q).map(([k, list]) => [k, list.map((e) => (mine.has(String(e[1])) ? e : [e[0], e[1], {}, {}, []]))])));
        });
      if (what === 'GET /view') {
        const { filename, subfolder = '', type: kind = 'output' } = req.query as Record<string, string | undefined>;
        if (!jobs.some((j) => j.files.some((f) => f.filename === filename && f.subfolder === subfolder && f.type === kind))) throw stop(404, 'No such file');
        return pass();
      }
      if (what === 'POST /interrupt') {
        if (!mine.has(json(body).prompt_id)) throw stop(403, 'Give the prompt_id of your own job');
        return pass();
      }
      if (what === 'POST /queue') {
        const b = json(body) as Record<string, unknown>;
        if (Object.keys(b).join() !== 'delete' || !Array.isArray(b.delete) || !b.delete.every((id) => mine.has(id))) throw stop(403, 'You can only take your own jobs out of the queue');
        return pass();
      }
      throw stop(403, `HiveMind does not pass ${what} on`);
    },
  });
}
