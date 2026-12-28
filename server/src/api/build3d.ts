// R292: the live view of Blender, "How it was made" for models without saved steps, and the video of it. Same access as the
// chat itself (R65: an unlocked chat only while unlock mode is on); files go through the chat's own folder.
import type { FastifyInstance, FastifyReply } from 'fastify';
import { existsSync, readdirSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { runBlender } from '../services/blender.js';
import { addFrames, buildLive, buildSteps, dropVideo, endVideo, howMade, startVideo, VIDEO_FPS, videoBusy } from '../services/build3d.js';
import { inChatFolder, saveInChatFolder } from '../services/chatFolder.js';
import { ownPath, readOwnFile, safePath } from '../services/files.js';
import { requireUser } from './auth.js';
import { seeChat } from './chats.js';

const bad = (reply: FastifyReply, e: unknown) => reply.code((e as { statusCode?: number }).statusCode ?? 500).send({ error: (e as Error).message });
type P = { id: string; build: string };
/** chats/<id>/3d/<name>-v2/<file> → its folder inside the chat ("3d/<name>-v2") and the file's own name. */
function place(chatId: string, path: string, ends: RegExp) {
  const p = String(path ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
  const m = /^chats\/[\w-]+\/(3d\/[^/]+)\/([^/]+)$/.exec(p);
  if (!m || p.includes('..') || !inChatFolder(chatId, p) || !ends.test(m[2])) throw Object.assign(new Error('Not a model of this chat'), { statusCode: 400 });
  return { path: p, sub: m[1], slug: m[2].replace(ends, '') };
}
/** A file of this kind that is there already in that folder. */
const there = (path: string, end: string) => {
  const dir = dirname(path);
  try {
    const n = readdirSync(safePath(dir)).find((x) => x.endsWith(end));
    return n && `${dir}/${n}`;
  } catch {
    return undefined;
  }
};
/** What a film belongs to: the steps of Blender, or (R295) the recipe of a model made from a picture. */
const FILMED = /\.(?:build\.gz|mesh\.json)$/;
const remaking = new Map<string, Promise<{ path: string }>>();

export function build3dRoutes(app: FastifyInstance) {
  app.get('/api/chats/:id/build3d/:build', { preHandler: requireUser }, async (req, reply) => {
    try {
      const { id, build } = req.params as P;
      const chat = seeChat(req.user!, id);
      const r = buildSteps(chat.id, build, Number((req.query as { from?: string }).from ?? 0));
      return r ?? reply.code(404).send({ error: 'This build is not here any more' });
    } catch (e) {
      return bad(reply, e);
    }
  });

  /** A model from before R292: its script runs once more, only to see the steps. */
  app.post('/api/chats/:id/build3d/remake', { preHandler: requireUser }, async (req, reply) => {
    try {
      const chat = seeChat(req.user!, (req.params as P).id);
      const at = place(chat.id, String((req.body as { script?: unknown } | undefined)?.script ?? ''), /\.py$/);
      const script = readOwnFile(req.user!, at.path).toString('utf8');
      const was = there(at.path, '.build.gz');
      if (was) return { path: was };
      if (/\b(?:earlier|open_file)\s*\(/.test(script)) return reply.code(409).send({ error: 'This version was made from another file, so its steps cannot be made again' });
      let job = remaking.get(at.path);
      if (!job) {
        job = (async () => {
          const r = await buildLive(chat.id, at.slug, script, undefined, (onSteps) => runBlender({ script, formats: ['stl'], preview: false, onSteps }));
          const h = howMade(r);
          if (!r.ok) throw Object.assign(new Error(`The steps could not be made again: ${r.error}`), { statusCode: 422 });
          if (!h) throw Object.assign(new Error('Blender told no steps for this model'), { statusCode: 422 });
          return { path: saveInChatFolder(req.user!.id, chat, `${at.slug}.build.gz`, h.data, { sub: at.sub }) };
        })().finally(() => remaking.delete(at.path));
        remaking.set(at.path, job);
      }
      return await job;
    } catch (e) {
      return bad(reply, e);
    }
  });

  app.post('/api/chats/:id/build3d/video', { preHandler: requireUser }, async (req, reply) => {
    try {
      const chat = seeChat(req.user!, (req.params as P).id);
      const at = place(chat.id, String((req.body as { build?: unknown } | undefined)?.build ?? ''), FILMED);
      if (!existsSync(ownPath(req.user!, at.path))) return reply.code(404).send({ error: 'The steps of this model are not there' });
      const ready = there(at.path, '-how-it-was-made.mp4');
      if (ready) return { path: ready, name: basename(ready) };
      if ((req.body as { look?: unknown }).look) return { busy: videoBusy(at.path) };
      return { video: startVideo(req.user!.id, chat.id, at.path), fps: VIDEO_FPS };
    } catch (e) {
      return bad(reply, e);
    }
  });

  /** The body: JPEG pictures one after the other (?n= how many); ?end=1 without a body: that was all. */
  app.post('/api/chats/:id/build3d/video/:build', { preHandler: requireUser, bodyLimit: 32 * 1024 * 1024 }, async (req, reply) => {
    try {
      const { id, build } = req.params as P;
      const chat = seeChat(req.user!, id);
      const q = req.query as { n?: string; end?: string };
      if (q.end !== '1') {
        await addFrames(build, req.user!.id, chat.id, req.body as Buffer, Number(q.n ?? 1));
        return { ok: true };
      }
      const { data, path } = await endVideo(build, req.user!.id, chat.id);
      const at = place(chat.id, path, FILMED);
      const saved = saveInChatFolder(req.user!.id, chat, `${at.slug}-how-it-was-made.mp4`, data, { sub: at.sub });
      return { path: saved, name: basename(saved) };
    } catch (e) {
      return bad(reply, e);
    }
  });

  app.delete('/api/chats/:id/build3d/video/:build', { preHandler: requireUser }, async (req, reply) => {
    try {
      const { id, build } = req.params as P;
      seeChat(req.user!, id);
      dropVideo(build);
      return { ok: true };
    } catch (e) {
      return bad(reply, e);
    }
  });
}
