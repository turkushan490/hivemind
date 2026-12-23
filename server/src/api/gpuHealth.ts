import type { GpuHealth, ModelPlace } from '@hivemind/shared';
import type { FastifyInstance } from 'fastify';
import { requireAdmin, requireUser } from './auth.js';
import { allowedFor } from '../services/access.js';
import { splitModelId } from '../services/v1Models.js';
import { COOL_AT, forgetGpuCard, gpuCards, HOT_AT } from '../services/gpuHealth.js';

/**
 * R154: the graphics cards' health for the chat notice ("Graphics card not working" / "… is 93 °C"). Every signed-in
 * user sees it (like the GPU names on the Machines page: their models get slow too); the nvidia-smi error text and
 * "This card was removed" are for admins (like the Engines page). nvidia-smi runs at most once a minute whatever the
 * number of open chats (cached in gpuHealth).
 */
export function gpuHealthRoutes(app: FastifyInstance) {
  app.get('/api/gpu-health', { preHandler: requireUser }, async (req): Promise<GpuHealth> => {
    const admin = req.user!.role === 'admin';
    const { smiOutput } = await import('../engines/localEngine.js');
    const cards = await gpuCards(smiOutput).catch(() => []);
    return { cards: admin ? cards : cards.map(({ why: _why, ...c }) => c), hotAt: HOT_AT, coolAt: COOL_AT, admin };
  });

  // Where the model of a running turn is right now (the "On the processor — slow" label). Only models this user may use.
  app.get('/api/gpu-health/place', { preHandler: requireUser }, async (req): Promise<ModelPlace> => {
    const model = String((req.query as { model?: unknown }).model ?? '').slice(0, 300);
    const split = splitModelId(model);
    if (!split || !allowedFor(req.user!).model(split.providerId, split.model)) return { where: 'unknown' };
    const { modelPlace } = await import('../agent/chatAgentDeps.js');
    return modelPlace(req.user!.id, model).catch(() => ({ where: 'unknown' as const }));
  });

  app.post('/api/gpu-health/forget', { preHandler: requireAdmin }, async (req, reply) => {
    const id = (req.body as { id?: unknown } | undefined)?.id;
    if (typeof id !== 'string' || !id || id.length > 200) return reply.code(400).send({ error: 'Which card?' });
    return { ok: await forgetGpuCard(id) };
  });
}
