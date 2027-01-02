import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { db } from '../db/index.js';
import { clientName, endExtern, keepsExtern, startExtern } from '../services/externChats.js';
import { readOwnFile, writeUnique } from '../services/files.js';
import { musicWish } from '../services/music.js';
import { addJob, JOB_KINDS, jobFile, jobOf, jobsOf, jobView, mayMake, stopJob, type JobKind } from '../services/outsideJobs.js';
import { takeKeysOut } from '../services/vault.js';
import { requireUser } from './auth.js';

/** R338: a program asks for a picture, music or a 3D model with its key and gets a job number. Only what its owner switched on. */

async function requireKey(req: FastifyRequest, reply: FastifyReply) {
  await requireUser(req, reply);
  if (!reply.sent && !req.user?.tokenId) return reply.code(401).send({ error: 'Use an API key for this' });
}
const idOf = (req: FastifyRequest) => (req.params as { id: string }).id;
const gone = { error: 'No such job' };

const num = (v: unknown, or: number | undefined, min: number, max: number, what: string): number | undefined => {
  if (v === undefined || v === null || v === '') return or;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw new Error(`${what} goes from ${min} to ${max}`);
  return n;
};
const text = (v: unknown, what: string) => {
  const t = typeof v === 'string' ? v.trim() : '';
  if (!t) throw new Error(`Give ${what}`);
  return t.slice(0, 4000);
};
const kindOfPicture = (b: Buffer) => (b.toString('latin1', 1, 4) === 'PNG' ? 'png' : b[0] === 0xff && b[1] === 0xd8 ? 'jpg' : b.toString('latin1', 8, 12) === 'WEBP' ? 'webp' : undefined);

/** What was asked, checked: only these fields reach ComfyUI, never a workflow of the program itself. */
export function jobInput(kind: JobKind, b: Record<string, any>): { input: Record<string, unknown>; said: string; image?: { data: Buffer; ext: string } } {
  if (kind === 'music') {
    const w = musicWish(b);
    const versions = Math.round(num(b.versions, 1, 1, 4, 'versions')!);
    return { input: { ...w, versions }, said: `Make music: ${w.description} (${w.seconds} seconds, ${w.bpm} bpm, ${w.key}${w.loop ? ', loops' : ''}${versions > 1 ? `, ${versions} versions` : ''})` };
  }
  if (kind === 'model3d') {
    const data = Buffer.from(String(b.image ?? '').replace(/^data:[^,]*,/, ''), 'base64');
    const ext = kindOfPicture(data);
    if (!ext) throw new Error('Give image: a png, jpg or webp of the thing, as base64');
    return { input: { quality: b.quality === 'draft' ? 'draft' : 'good' }, said: 'Make a 3D model of a picture', image: { data, ext } };
  }
  const prompt = text(b.prompt, 'a prompt');
  const size = (v: unknown, what: string) => {
    const n = num(v, undefined, 256, 2048, what);
    return n && Math.round(n / 8) * 8;
  };
  const [width, height] = [size(b.width, 'width'), size(b.height, 'height')];
  if (!width !== !height) throw new Error('Give width and height together');
  const loras = (Array.isArray(b.loras) ? b.loras : []).slice(0, 8).map((l: any) => ({ name: text(typeof l === 'string' ? l : l?.name, 'a LoRA name'), strength: num(l?.strength, 1, -3, 3, 'strength')! }));
  const count = Math.round(num(b.count, 1, 1, 8, 'count')!);
  const steps = num(b.steps, undefined, 1, 60, 'steps');
  const cfg = num(b.cfg, undefined, 1, 20, 'cfg');
  return {
    input: { prompt, count, ...(b.model && { model: text(b.model, 'a model') }), ...(loras.length && { loras }), ...(b.negative && { negative: text(b.negative, 'negative') }), ...(width && { width, height }), ...(steps && { steps: Math.round(steps) }), ...(cfg && { cfg }) },
    said: `Make ${count === 1 ? 'a picture' : `${count} pictures`}: ${prompt}`,
  };
}

export function jobRoutes(app: FastifyInstance) {
  app.post('/v1/jobs', { preHandler: requireKey, bodyLimit: 30 * 1024 * 1024 }, async (req, reply) => {
    const user = req.user!;
    const b = (req.body ?? {}) as Record<string, any>;
    const kind = b.kind as JobKind;
    if (!JOB_KINDS.includes(kind)) return reply.code(400).send({ error: `kind is one of: ${JOB_KINDS.join(', ')}` });
    if (!mayMake(user.tokenId).includes(kind)) return reply.code(403).send({ error: `This key may not make this yet. Its owner can switch it on in HiveMind: Settings → API tokens → "${user.tokenName}"` });
    let job: ReturnType<typeof jobInput>;
    try {
      job = jobInput(kind, b);
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
    const header = (n: string) => (typeof req.headers[n] === 'string' ? (req.headers[n] as string) : undefined);
    const client = clientName(header('x-hivemind-client'), header('user-agent'));
    if (job.image) job.input.image = writeUnique(`outside-jobs/in/picture.${job.image.ext}`, job.image.data, user.id);
    // One chat per program and day: twenty pictures are not twenty chats.
    const externId = keepsExtern(user)
      ? startExtern(user.id, { client, session: header('x-hivemind-session') ?? `jobs ${new Date().toISOString().slice(0, 10)}`, messages: [{ role: 'user', text: takeKeysOut(job.said, { save: false }).text }], model: kind }).answerId
      : undefined;
    try {
      return reply.code(202).send(jobView(addJob(user, kind, job.input, { client, externId })));
    } catch (e) {
      if (externId) endExtern(externId, { text: (e as Error).message, ms: 0, status: 'failed' });
      return reply.code((e as { statusCode?: number }).statusCode ?? 500).send({ error: (e as Error).message });
    }
  });

  app.get('/v1/jobs', { preHandler: requireKey }, async (req) => ({ may: mayMake(req.user!.tokenId), jobs: jobsOf(req.user!) }));

  app.get('/v1/jobs/:id', { preHandler: requireKey }, async (req, reply) => {
    const r = jobOf(req.user!, idOf(req));
    return r ? jobView(r) : reply.code(404).send(gone);
  });

  app.post('/v1/jobs/:id/stop', { preHandler: requireKey }, async (req, reply) => {
    const r = jobOf(req.user!, idOf(req));
    return r ? { stopped: stopJob(r.id) } : reply.code(404).send(gone);
  });

  app.get('/v1/jobs/:id/files/:name', { preHandler: requireKey }, async (req, reply) => {
    const r = jobOf(req.user!, idOf(req));
    const path = r && jobFile(r, (req.params as { name: string }).name);
    if (!path) return reply.code(404).send(gone);
    const TYPES: Record<string, string> = { png: 'image/png', ogg: 'audio/ogg', mp3: 'audio/mpeg', glb: 'model/gltf-binary' };
    return reply.type(TYPES[path.split('.').pop()!] ?? 'application/octet-stream').send(readOwnFile(req.user!, path, { run: true }));
  });

  /** What a key may make: only its owner, logged in, switches that. A key can never give itself more. */
  app.put('/api/tokens/:id/may', { preHandler: requireUser }, async (req, reply) => {
    if (req.user!.tokenId) return reply.code(403).send({ error: 'Log in with the browser to change what a key may do' });
    const may = (req.body as { may?: unknown } | undefined)?.may;
    // R356: 'comfyui' = its own ComfyUI work, passed on (api/comfy.ts).
    const kinds: string[] = [...JOB_KINDS, 'comfyui'];
    if (!Array.isArray(may) || may.some((k) => !kinds.includes(k))) return reply.code(400).send({ error: `Send may as a list of: ${kinds.join(', ')}` });
    if (!db.prepare('UPDATE api_tokens SET may = ? WHERE id = ? AND user_id = ?').run([...new Set(may)].join(','), idOf(req), req.user!.id).changes) return reply.code(404).send({ error: 'No such token' });
    return { ok: true };
  });
}
