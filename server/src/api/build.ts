// R100: Lab → Build an AI. Pick any model on this server's Ollama, pick the data (chats, memory, bots, apps,
// datasets), pick what it should get better at, preview the examples, and train it on this server's GPU.
// No cloud and no "recommended" list: every model is shown, with an honest "fits / needs a bigger GPU".
import type { FastifyInstance } from 'fastify';
import { compareJob, ollamaAsk, saveCompareSet } from '../lab/compare.js';
import { paramsOf, resolveSource, trainFitFor } from '../lab/hereticSources.js';
import { token as hfToken } from '../lab/hf.js';
import { retryTrain, startTrain, validName } from '../lab/train.js';
import { buildDataset, GOALS, listSources, parseGoals, parsePick, previewSources } from '../lab/trainSources.js';
import { allowedFor } from '../services/access.js';
import { requireUser } from './auth.js';
import { hardware, hfGet } from './heretic.js';
import { allowedModelsOf, trainDepsFor, usableRows } from './providers.js';

const gbOf = (b: number) => Math.round(b / 1e8) / 10;

export function buildRoutes(app: FastifyInstance) {
  /** Every model on this user's Ollama servers, with whether it can be trained on this GPU. */
  app.get('/api/lab/build/models', { preHandler: requireUser }, async (req) => {
    const user = req.user!;
    const hw = await hardware();
    const access = allowedFor(user);
    const ollamas = usableRows(user, access).filter((r) => r.kind === 'ollama' && r.enabled);
    const seen = new Set<string>();
    const models: { model: string; label: string; providerId: string; params?: number; ok: boolean; needGb: number; why?: string }[] = [];
    for (const row of ollamas) {
      for (const m of await allowedModelsOf(row, access).catch(() => [])) {
        if (m.kind || seen.has(m.model)) continue;
        seen.add(m.model);
        const params = paramsOf(m);
        const fit = trainFitFor(params, hw);
        models.push({ model: m.model, label: `${m.model} (${row.name})`, providerId: row.id, params, ok: fit.ok, needGb: Math.round(fit.needGb * 10) / 10, ...(fit.why && { why: fit.why }) });
      }
    }
    models.sort((a, b) => Number(b.ok) - Number(a.ok) || a.model.localeCompare(b.model));
    return {
      hardware: { gpuGb: gbOf(hw.maxGpuBytes ?? hw.vramBytes), ramGb: gbOf(hw.ramBytes) },
      targets: ollamas.filter((r) => !r.cpu_only).map((r) => ({ id: r.id, name: r.name })),
      goals: GOALS,
      models,
    };
  });

  /** One model → the original (safetensors) on Hugging Face that is trained, and whether it fits. */
  app.get('/api/lab/build/resolve', { preHandler: requireUser }, async (req) => {
    const q = req.query as { model?: string; params?: string };
    const model = String(q.model ?? '').trim().slice(0, 300);
    if (!model) throw Object.assign(new Error('Pick a model'), { statusCode: 400 });
    const r = await resolveSource(model, { params: Number(q.params) || undefined, get: hfGet, allowUncensored: true });
    const fit = trainFitFor(r.params, await hardware());
    const gatedWhy = r.gated && !hfToken() ? `${r.repo} is gated on Hugging Face: accept its terms there and add a token in Settings → Hugging Face` : undefined;
    const why = r.repo ? (gatedWhy ?? fit.why) : r.why;
    return { ...r, ok: !!r.repo && fit.ok && !gatedWhy, load4bit: fit.load4bit, needGb: Math.round(fit.needGb * 10) / 10, secPerStep: fit.secPerStep, ...(why && { why }) };
  });

  /** What the user can train on. Hidden chats and locked bot talks only after the PIN. */
  app.get('/api/lab/build/sources', { preHandler: requireUser }, async (req) => listSources(req.user!));

  app.post('/api/lab/build/preview', { preHandler: requireUser }, async (req) => {
    const b = (req.body ?? {}) as { pick?: unknown; goals?: unknown };
    return previewSources(req.user!, parsePick(b.pick), parseGoals(b.goals));
  });

  /** Makes the dataset from the pick and starts training it on the original of the chosen model. */
  app.post('/api/lab/build/start', { preHandler: requireUser }, async (req) => {
    const user = req.user!;
    const b = (req.body ?? {}) as {
      model?: string;
      params?: number;
      name?: string;
      providerId?: string;
      /** R185: the Ollama server of the picked model, for the before/after test. */
      baseProviderId?: string;
      pick?: unknown;
      goals?: unknown;
      nightly?: boolean;
      epochs?: number;
      testRun?: boolean;
    };
    const name = String(b.name ?? '').trim().toLowerCase();
    if (!validName(name)) throw Object.assign(new Error('Name the new model like my-jarvis:v1 (lowercase letters, digits, . _ -)'), { statusCode: 400 });
    const model = String(b.model ?? '').trim();
    const r = await resolveSource(model, { params: Number(b.params) || undefined, get: hfGet, allowUncensored: true });
    if (!r.repo) throw Object.assign(new Error(r.why ?? `No trainable original found for ${model}`), { statusCode: 400 });
    const fit = trainFitFor(r.params, await hardware());
    if (!fit.ok) throw Object.assign(new Error(fit.why ?? 'This model does not fit the GPU'), { statusCode: 400 });
    const { datasetId, examples, test, heldOut, advice } = buildDataset(user, parsePick(b.pick), parseGoals(b.goals), name, { testRun: b.testRun === true });
    const baseProviderId = String(b.baseProviderId ?? '');
    if (test.length && baseProviderId && allowedFor(user).model(baseProviderId, model)) saveCompareSet(datasetId, { baseModel: model, baseProviderId, heldOut, examples: test });
    const job = await startTrain(
      user.id,
      { base: r.repo, name, providerId: String(b.providerId ?? ''), datasetId, epochs: b.epochs, allowSmall: true, nightly: b.nightly === true, load4bit: fit.load4bit, tokenId: user.tokenId },
      trainDepsFor(user),
    );
    return { job, examples, base: r.repo, via: r.via, advice, heldOut: heldOut ? test.length : 0 };
  });

  /** R185: the before/after test of a finished Build an AI job: the same 3 questions to the original and the new model. */
  app.post('/api/lab/build/compare/:id', { preHandler: requireUser }, async (req) => {
    const user = req.user!;
    const deps = trainDepsFor(user);
    const access = allowedFor(user);
    return compareJob(user.id, (req.params as { id: string }).id, ollamaAsk((id) => deps.ollamaUrl(id)), (p, m) => access.model(p, m));
  });

  app.post('/api/lab/train/:id/retry', { preHandler: requireUser }, async (req, reply) =>
    retryTrain((req.params as { id: string }).id, req.user!.id, trainDepsFor(req.user!))
      ? { ok: true }
      : reply.code(409).send({ error: 'Only a failed, cancelled or interrupted job on this server can be retried' }),
  );
}
