// Settings → Models → "Uncensor (Heretic)": start, follow and cancel Heretic jobs (lab/heretic.ts). Admins only: a run
// takes the whole GPU for a long time.
import type { FastifyInstance } from 'fastify';
import { holdHost } from '../engine/run.js';
import { cancelHeretic, hereticAvailable, listHereticJobs, loadHereticJobs, runProcess, startHeretic, type HereticDeps } from '../lab/heretic.js';
import { importGguf } from '../lab/train.js';
import { requireAdmin, type User } from './auth.js';
import { runningTurns } from './chats.js';
import { trainDepsFor } from './providers.js';

function hereticDeps(user: User, providerId: string): HereticDeps {
  const t = trainDepsFor(user);
  const url = t.ollamaUrl(providerId);
  if (!url) throw Object.assign(new Error('Pick the Ollama server the new model goes to'), { statusCode: 400 });
  return {
    chatsBusy: runningTurns,
    holdGpu: async (signal) => holdHost((await t.resolve(providerId)).hostKey, { signal, label: 'Uncensoring a model (Heretic)' }),
    freeGpu: async () => {
      const p = await t.resolve(providerId);
      await t.freeGpu(p.hostKey);
      // The Ollama server itself: its GPU models go too (Heretic needs the whole card).
      if (p.adapter.loaded && p.adapter.unload) for (const m of await p.adapter.loaded()) await p.adapter.unload(m.model).catch(() => {});
    },
    run: runProcess,
    importGguf: (file, name, signal) => importGguf(file, name, url, signal),
  };
}

export function hereticRoutes(app: FastifyInstance) {
  loadHereticJobs();

  app.get('/api/heretic', { preHandler: requireAdmin }, async (req) => ({ available: hereticAvailable(), jobs: listHereticJobs(req.user!.id).slice(0, 20) }));

  app.post('/api/heretic', { preHandler: requireAdmin }, async (req) => {
    const avail = hereticAvailable();
    if (!avail.ok) throw Object.assign(new Error(avail.why), { statusCode: 501 });
    const b = (req.body ?? {}) as { model?: string; name?: string; providerId?: string; trials?: number; fourBit?: boolean };
    const user = req.user!;
    const providerId = (b.providerId || trainDepsFor(user).defaultTarget() || '').trim();
    return startHeretic(
      { ownerId: user.id, owner: user.username, model: String(b.model ?? ''), name: String(b.name ?? '').trim().toLowerCase(), providerId, trials: Number(b.trials) || 100, fourBit: !!b.fourBit },
      hereticDeps(user, providerId),
    );
  });

  app.delete('/api/heretic/:id', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!cancelHeretic(id, req.user!.id)) return reply.code(404).send({ error: 'No such job' });
    return { ok: true };
  });
}
