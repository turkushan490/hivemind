// The local Picture check as an internal route: POST /api/picture-check checks a LIST of the caller's own pictures in
// one batch (one load, then unloaded) — tags, a caption and CLIP similarity to references / a text — and, with
// references, a verdict per picture. Pictures may also come as uploads (data URLs, the Test button): they are saved
// for the check only and deleted after it. GET /api/picture-check: whether this image has it, the three models (and
// whether they are downloaded), the last batches and the on/off + score bands from Settings → Chat.
import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { requireUser } from './auth.js';
import { pictureCheckActivity, pictureCheckInstalled, pictureCheckModels } from '../services/pictureCheck.js';
import { checkOwnPictures } from '../agent/chatAgentDeps.js';
import { commonTags, judgeLocal } from '../agent/pictureVerdict.js';
import { getChatModelSettings } from '../agent/chatModelSettings.js';
import { deleteFile, writeUnique } from '../services/files.js';

const paths = (x: unknown, max: number): string[] => (Array.isArray(x) ? x.filter((p): p is string => typeof p === 'string' && !!p.trim()).slice(0, max) : []);

/** data:image/png;base64,… → bytes + extension (pictures only, at most 20 MB each). */
function uploads(x: unknown, max: number): { data: Buffer; ext: string }[] {
  const out: { data: Buffer; ext: string }[] = [];
  for (const u of paths(x, max)) {
    const m = u.match(/^data:image\/(png|jpe?g|webp|gif);base64,(.+)$/s);
    if (!m) continue;
    const data = Buffer.from(m[2], 'base64');
    if (data.length && data.length <= 20 * 1024 ** 2) out.push({ data, ext: m[1] === 'jpeg' ? 'jpg' : m[1] });
  }
  return out;
}

export function pictureCheckRoutes(app: FastifyInstance) {
  app.get('/api/picture-check', { preHandler: requireUser }, async (req) => ({
    installed: pictureCheckInstalled(),
    models: pictureCheckModels(),
    ...pictureCheckActivity(),
    settings: getChatModelSettings(req.user!.id).pictureCheck,
  }));

  app.post('/api/picture-check', { preHandler: requireUser, bodyLimit: 64 * 1024 * 1024 }, async (req, reply) => {
    if (req.user!.role === 'viewer') return reply.code(403).send({ error: 'Viewers cannot run the picture check' });
    if (!pictureCheckInstalled()) return reply.code(501).send({ error: 'The picture checker is not in this image (needs the HiveMind Docker image)' });
    const b = (req.body ?? {}) as { pictures?: unknown; refs?: unknown; images?: unknown; refImages?: unknown; text?: unknown; cpu?: unknown; sfw?: unknown; waitMs?: unknown };
    // Uploaded pictures (the Test button) are saved hidden for this check only, then deleted.
    const tmp: string[] = [];
    const save = (list: { data: Buffer; ext: string }[], kind: string) =>
      list.map((u, i) => {
        const p = writeUnique(`picture-check-test/${randomUUID().slice(0, 8)}-${kind}-${i + 1}.${u.ext}`, u.data, req.user!.id, { hidden: true });
        tmp.push(p);
        return p;
      });
    try {
      const pictures = [...paths(b.pictures, 64), ...save(uploads(b.images, 16), 'picture')].slice(0, 64);
      if (!pictures.length) return reply.code(400).send({ error: 'Give "pictures" (your file paths) or "images" (uploaded pictures)' });
      const refs = [...paths(b.refs, 24), ...save(uploads(b.refImages, 12), 'reference')].slice(0, 24);
      const ctl = new AbortController();
      req.raw.on('close', () => {
        if (!reply.raw.writableEnded) ctl.abort();
      });
      const out = await checkOwnPictures(
        req.user!,
        { pictures, refs, ...(typeof b.text === 'string' && b.text.trim() && { text: b.text.slice(0, 300) }), ...(b.cpu === true && { cpu: true }) },
        { signal: ctl.signal, waitMs: Math.min(Number(b.waitMs) || 10 * 60_000, 60 * 60_000) },
      );
      if ('busy' in out) return reply.code(409).send({ error: `GPU busy: ${out.busy}`, busy: out.busy });
      const pc = getChatModelSettings(req.user!.id).pictureCheck;
      return {
        ...out,
        verdicts: out.results.map((r) => judgeLocal(r, { sfw: b.sfw === true, ...(pc && { pass: pc.pass, doubt: pc.doubt }) })),
        common: commonTags(out.results),
      };
    } finally {
      for (const p of tmp) {
        try {
          deleteFile(req.user!, p);
        } catch {
          /* already gone */
        }
      }
    }
  });
}
