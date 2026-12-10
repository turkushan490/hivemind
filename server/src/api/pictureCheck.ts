// The local Picture check as an internal route: POST /api/picture-check checks a LIST of the caller's own pictures in
// one batch (one load, then unloaded) — tags, a caption and CLIP similarity to references / a text — and, with
// references, a verdict per picture. GET /api/picture-check says whether this image has it.
import type { FastifyInstance } from 'fastify';
import { requireUser } from './auth.js';
import { pictureCheckInstalled } from '../services/pictureCheck.js';
import { checkOwnPictures } from '../agent/chatAgentDeps.js';
import { commonTags, judgeLocal } from '../agent/pictureVerdict.js';

const paths = (x: unknown, max: number): string[] => (Array.isArray(x) ? x.filter((p): p is string => typeof p === 'string' && !!p.trim()).slice(0, max) : []);

export function pictureCheckRoutes(app: FastifyInstance) {
  app.get('/api/picture-check', { preHandler: requireUser }, async () => ({ installed: pictureCheckInstalled() }));

  app.post('/api/picture-check', { preHandler: requireUser }, async (req, reply) => {
    if (req.user!.role === 'viewer') return reply.code(403).send({ error: 'Viewers cannot run the picture check' });
    if (!pictureCheckInstalled()) return reply.code(501).send({ error: 'The picture checker is not in this image (needs the HiveMind Docker image)' });
    const b = (req.body ?? {}) as { pictures?: unknown; refs?: unknown; text?: unknown; cpu?: unknown; sfw?: unknown; waitMs?: unknown };
    const pictures = paths(b.pictures, 64);
    if (!pictures.length) return reply.code(400).send({ error: 'Give "pictures": a list of your file paths' });
    const refs = paths(b.refs, 24);
    const ctl = new AbortController();
    req.raw.on('close', () => {
      if (!reply.raw.writableEnded) ctl.abort();
    });
    const out = await checkOwnPictures(
      req.user!,
      { pictures, refs, ...(typeof b.text === 'string' && { text: b.text.slice(0, 300) }), ...(b.cpu === true && { cpu: true }) },
      { signal: ctl.signal, waitMs: Math.min(Number(b.waitMs) || 10 * 60_000, 60 * 60_000) },
    );
    if ('busy' in out) return reply.code(409).send({ error: `GPU busy: ${out.busy}`, busy: out.busy });
    return { ...out, verdicts: out.results.map((r) => judgeLocal(r, { sfw: b.sfw === true })), common: commonTags(out.results) };
  });
}
