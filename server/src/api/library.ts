import type { HfFile, HfRepo, ModelInfo, OllamaPick, PullJob } from '@hivemind/shared';
import { estimateBytes, libraryTags, paramsOf, recentPopularity, searchLibrary } from './ollamaLibrary.js';
import type { FastifyInstance } from 'fastify';
import { newId } from '../crypto.js';
import { describe, logError } from '../errors.js';
import { requireAdmin, requireUser, type User } from './auth.js';
import { adapterFor, canEdit, forgetModels, rowFor, usableRows } from './providers.js';
import { friendlyMessage, pullWithRetries } from '../services/download.js';
import { dirname, join } from 'node:path';
import { deleteGguf, ggufDir, ggufModels, putInOllama } from '../services/ggufFolder.js';
import { engineSettings, isEngineUrl } from '../engines/localEngine.js';
import { bytesOf, removeBlobs, unusedBlobs } from '../services/ollamaParts.js';

// Downloads run in the background on the server, so they keep going when the page is closed.
interface Pull extends PullJob {
  abort: AbortController;
  ownerId: string;
  /** The layers it fetched (sha256, without the prefix): what a Delete may remove. */
  digests: Set<string>;
  work?: Work;
  /** The model folder, when that Ollama is the one inside HiveMind. */
  folder?: string;
  ended: Promise<void>;
}
const jobs = new Map<string, Pull>();
/** Is anything being downloaded into an Ollama now? */
export const pullsRunning = () => [...jobs.values()].some((j) => j.state === 'running');

/** What a stopped or failed download left, without the layers another download needs now. */
const leftOf = (j: Pull) => {
  const busy = new Set([...jobs.values()].filter((x) => x !== j && x.state === 'running').flatMap((x) => [...x.digests]));
  return unusedBlobs(j.folder!, new Set([...j.digests].filter((d) => !busy.has(d))));
};

const MODEL_NAME = /^[\w.\-/:]{1,200}$/;

const publicJob = (p: Pull): PullJob => {
  const { abort, ownerId, digests, work, folder, ended, ...j } = p;
  return { ...j, ...(folder && (j.state === 'error' || j.state === 'cancelled') && { leftBytes: bytesOf(leftOf(p)) }) };
};

function localRow(user: User, providerId: string) {
  const row = rowFor(user, providerId);
  if (!row || !row.local) throw Object.assign(new Error('Local provider not found'), { statusCode: 404 });
  return row;
}

/** Removes a model from a local AI server (Ollama); also used when a training job is deleted with its model. */
export async function deleteLocalModel(user: User, providerId: string, model: string): Promise<void> {
  const row = localRow(user, providerId);
  if (!canEdit(user, row)) throw Object.assign(new Error('Only an admin can delete models from a shared provider'), { statusCode: 403 });
  if (!MODEL_NAME.test(model)) throw Object.assign(new Error('Not a valid model name'), { statusCode: 400 });
  const adapter = adapterFor(row);
  try {
    await adapter.unload?.(model).catch(() => {});
    await adapter.remove!(model);
  } catch (err) {
    const { message } = describe(err);
    logError({ source: 'provider', message: `Delete ${model} failed: ${message}`, userId: user.id });
    throw Object.assign(new Error(message), { statusCode: 502 });
  }
  forgetModels(row.id);
}

type Work = (signal: AbortSignal, tell: (p: { status: string; completed?: number; total?: number; digest?: string }) => void) => Promise<void>;
/** `work`: another way to get the model than a download (files that are already on this server). */
function startPull(user: User, providerId: string, model: string, work?: Work): PullJob {
  const row = localRow(user, providerId);
  if (!canEdit(user, row)) throw Object.assign(new Error('Only an admin can download models to a shared provider'), { statusCode: 403 });
  const running = [...jobs.values()].find((j) => j.providerId === providerId && j.model === model && j.state === 'running');
  if (running) return publicJob(running);
  const adapter = adapterFor(row);
  if (!work && !adapter.pull) throw Object.assign(new Error('This provider cannot download models'), { statusCode: 400 });

  // Started again: the line of the try before goes, its layers stay known (a Delete later takes those too).
  const before = [...jobs.values()].filter((j) => j.providerId === providerId && j.model === model);
  for (const j of before) jobs.delete(j.id);
  const job: Pull = {
    id: newId(),
    providerId,
    model,
    status: 'starting',
    state: 'running',
    startedAt: Date.now(),
    abort: new AbortController(),
    ownerId: user.id,
    digests: new Set(before.flatMap((j) => [...j.digests])),
    work,
    ...(row.kind === 'ollama' && isEngineUrl(row.base_url) && { folder: engineSettings().modelsDir }),
    ended: Promise.resolve(),
  };
  jobs.set(job.id, job);
  job.ended = (async () => {
    try {
      const get: Work = work ?? ((signal, tell) => pullWithRetries(adapter.pull!.bind(adapter), model, signal, tell));
      await get(job.abort.signal, (p) => {
        job.status = p.status;
        if (p.digest) job.digests.add(p.digest.replace(/^sha256:/, ''));
        // Ollama reports progress per layer; follow the biggest one (the weights).
        if (p.total && p.total >= (job.totalBytes ?? 0)) {
          job.totalBytes = p.total;
          job.doneBytes = p.completed ?? 0;
        }
      });
      job.state = 'done';
      job.status = 'success';
    } catch (err) {
      if (job.abort.signal.aborted) {
        job.state = 'cancelled';
        job.status = 'cancelled';
      } else {
        job.state = 'error';
        job.error = work ? describe(err).message : friendlyMessage(`Download ${model}`, describe(err).message);
        logError({ source: 'provider', message: `${work ? 'Adding' : 'Download'} ${model} failed: ${job.error}`, userId: user.id });
      }
    } finally {
      forgetModels(providerId);
      // Successful downloads disappear after 2 minutes; failed and stopped ones stay until Retry or Delete.
      if (job.state === 'done') setTimeout(() => jobs.delete(job.id), 2 * 60_000).unref();
    }
  })();
  return publicJob(job);
}

// ---- Hugging Face ----
// Longest forms first, so Q4_0_4_4 is not read as Q4_0 and Q4_K_XL not as Q4_K.
const QUANT = /(IQ\d_[A-Z]+|Q\d_K_XL|Q\d_K(?:_[SML])?|Q\d_\d(?:_\d_\d)?|BF16|F16|F32)/i;

async function hfJson(url: string) {
  const res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw Object.assign(new Error(`Hugging Face answered HTTP ${res.status}`), { statusCode: 502 });
  return res.json();
}

// OpenRouter's catalog is public: show its free models before you even have a key.
let orCache: { at: number; models: ModelInfo[] } | undefined;

export function libraryRoutes(app: FastifyInstance) {
  /** Popular library models in every size they come in, smallest first; the page buckets them by your GPU. */
  app.get('/api/ollama/picks', { preHandler: requireUser }, async (): Promise<OllamaPick[]> => {
    const popular = await searchLibrary('');
    const picks: OllamaPick[] = [];
    for (const m of popular) {
      if (m.cloudOnly || m.capabilities.includes('embedding')) continue;
      for (const size of m.sizes) {
        const params = paramsOf(size);
        if (!params) continue;
        picks.push({
          pullName: `${m.name}:${size}`,
          name: m.name,
          size,
          description: m.description,
          capabilities: m.capabilities,
          downloads: m.downloads,
          // Rank by recent popularity so a 2-year-old model doesn't beat its successor.
          score: recentPopularity(m),
          estBytes: estimateBytes(params),
        });
      }
    }
    return picks.sort((a, b) => a.estBytes - b.estBytes);
  });

  app.get('/api/ollama/library', { preHandler: requireUser }, async (req) => {
    const q = String((req.query as { q?: string }).q ?? '').trim().slice(0, 100);
    return searchLibrary(q);
  });

  app.get('/api/ollama/library/:name/tags', { preHandler: requireUser }, async (req, reply) => {
    const { name } = req.params as { name: string };
    if (!/^[\w.\-]{1,100}$/.test(name)) return reply.code(400).send({ error: 'Not a valid model name' });
    return libraryTags(name);
  });

  app.get('/api/ollama/pulls', { preHandler: requireUser }, async (req) => {
    const visible = new Set(usableRows(req.user!).map((r) => r.id));
    return [...jobs.values()].filter((j) => visible.has(j.providerId)).map(publicJob).sort((a, b) => b.startedAt - a.startedAt);
  });

  app.post('/api/ollama/:providerId/pull', { preHandler: requireUser }, async (req, reply) => {
    const model = String((req.body as { model?: string })?.model ?? '').trim();
    if (!MODEL_NAME.test(model)) return reply.code(400).send({ error: 'Not a valid model name (example: qwen3:4b or hf.co/user/repo:Q4_K_M)' });
    return startPull(req.user!, (req.params as { providerId: string }).providerId, model);
  });

  // R303: model files that are already on this server (/data/models-gguf). Admins only: it is the server's own disk.
  app.get('/api/ollama/gguf', { preHandler: requireAdmin }, async () => ggufModels());
  app.post('/api/ollama/:providerId/gguf', { preHandler: requireAdmin }, async (req, reply) => {
    const { providerId } = req.params as { providerId: string };
    const m = ggufModels().find((x) => x.id === (req.body as { id?: unknown } | undefined)?.id);
    if (!m) return reply.code(404).send({ error: 'These model files are no longer there' });
    if (m.problem) return reply.code(409).send({ error: `This model is not complete: ${m.problem}` });
    const row = localRow(req.user!, providerId);
    if (row.kind !== 'ollama') return reply.code(400).send({ error: 'Pick an Ollama server to add it to' });
    const folder = join(ggufDir(), dirname(m.id));
    return startPull(req.user!, providerId, m.name, (signal, tell) => putInOllama(m.files.map((f) => join(folder, f)), m.name, row.base_url, { signal, tell }));
  });

  /** The files of a model that somebody put on this server. */
  app.delete('/api/ollama/gguf', { preHandler: requireAdmin }, async (req, reply) => {
    const id = String((req.query as { id?: string }).id ?? '');
    const m = ggufModels().find((x) => x.id === id);
    if (!m) return reply.code(404).send({ error: 'These model files are no longer there' });
    if ([...jobs.values()].some((j) => j.state === 'running' && j.work && j.model === m.name)) return reply.code(409).send({ error: 'These files are being added to Ollama right now' });
    try {
      deleteGguf(id);
      return { ok: true };
    } catch (err) {
      return reply.code(409).send({ error: (err as Error).message });
    }
  });

  const mine = (req: { params: unknown; user?: User }) => {
    const job = jobs.get((req.params as { id: string }).id);
    return job && (job.ownerId === req.user!.id || req.user!.role === 'admin') ? job : undefined;
  };
  app.post('/api/ollama/pulls/:id/retry', { preHandler: requireUser }, async (req, reply) => {
    const job = mine(req);
    return job ? startPull(req.user!, job.providerId, job.model, job.work) : reply.code(404).send({ error: 'Download not found' });
  });
  /** Stops it when it runs, and deletes what it downloaded (only possible for the Ollama inside HiveMind). */
  app.delete('/api/ollama/pulls/:id', { preHandler: requireUser }, async (req, reply) => {
    const job = mine(req);
    if (!job) return reply.code(404).send({ error: 'Download not found' });
    if (job.state === 'running') {
      job.abort.abort();
      await job.ended;
      // Ollama itself needs a moment to let go of the files.
      if (job.folder) await new Promise((r) => setTimeout(r, 1000));
    }
    if (job.folder && (job.state as PullJob['state']) !== 'done') removeBlobs(leftOf(job));
    jobs.delete(job.id);
    return { ok: true };
  });

  app.post('/api/ollama/pulls/:id/cancel', { preHandler: requireUser }, async (req, reply) => {
    const job = jobs.get((req.params as { id: string }).id);
    if (!job || (job.ownerId !== req.user!.id && req.user!.role !== 'admin')) return reply.code(404).send({ error: 'Download not found' });
    job.abort.abort();
    return { ok: true };
  });

  app.delete('/api/ollama/:providerId/models', { preHandler: requireUser }, async (req, reply) => {
    try {
      await deleteLocalModel(req.user!, (req.params as { providerId: string }).providerId, String((req.query as { model?: string }).model ?? ''));
    } catch (err) {
      return reply.code((err as { statusCode?: number }).statusCode ?? 500).send({ error: (err as Error).message });
    }
    return { ok: true };
  });

  app.get('/api/hf/search', { preHandler: requireUser }, async (req): Promise<HfRepo[]> => {
    const q = String((req.query as { q?: string }).q ?? '').trim().slice(0, 100);
    const url = new URL('https://huggingface.co/api/models');
    if (q) url.searchParams.set('search', q);
    url.searchParams.set('filter', 'gguf');
    url.searchParams.set('sort', 'downloads');
    url.searchParams.set('direction', '-1');
    url.searchParams.set('limit', '30');
    const data = (await hfJson(url.toString())) as { id: string; downloads?: number; likes?: number; lastModified?: string }[];
    return data.map((m) => ({ id: m.id, downloads: m.downloads ?? 0, likes: m.likes ?? 0, updatedAt: m.lastModified }));
  });

  app.get('/api/hf/files', { preHandler: requireUser }, async (req, reply): Promise<HfFile[] | void> => {
    const repo = String((req.query as { repo?: string }).repo ?? '');
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return reply.code(400).send({ error: 'Not a valid repo (user/name)' });
    const tree = (await hfJson(`https://huggingface.co/api/models/${repo}/tree/main?recursive=true`)) as {
      type: string;
      path: string;
      size?: number;
      lfs?: { size?: number };
    }[];
    // One entry per quant (Ollama picks the file by its quant tag); shards of one quant are added up.
    const byQuant = new Map<string, HfFile>();
    for (const f of tree) {
      // Skip helper files that are not the model itself (vision projectors, multi-token-prediction / draft heads).
      const base = f.path.split('/').pop()!;
      if (f.type !== 'file' || !base.toLowerCase().endsWith('.gguf') || /^(mmproj|mtp|draft)[-_.]|mmproj/i.test(base)) continue;
      const quant = base.match(QUANT)?.[1]?.toUpperCase();
      if (!quant) continue;
      const split = /-\d{5}-of-\d{5}\.gguf$/i.test(f.path);
      const size = f.lfs?.size ?? f.size ?? 0;
      const prev = byQuant.get(quant);
      if (prev && split && prev.split) {
        prev.sizeBytes = (prev.sizeBytes ?? 0) + size;
        continue;
      }
      if (prev && !prev.split) continue; // a single file already covers this quant
      byQuant.set(quant, { file: split ? f.path.replace(/-\d{5}-of-(\d{5})\.gguf$/i, (_, n) => ` (${Number(n)} parts)`) : f.path, quant, sizeBytes: size, pullName: `hf.co/${repo}:${quant}`, split });
    }
    return [...byQuant.values()].sort((a, b) => (a.sizeBytes ?? 0) - (b.sizeBytes ?? 0));
  });

  app.get('/api/catalog/openrouter-free', async (_req, reply) => {
    if (orCache && Date.now() - orCache.at < 3600_000) return orCache.models;
    try {
      const data = (await (await fetch('https://openrouter.ai/api/v1/models', { signal: AbortSignal.timeout(20_000) })).json()) as { data?: { id: string; name?: string; context_length?: number }[] };
      const models = (data.data ?? [])
        .filter((m) => m.id.endsWith(':free'))
        .map((m) => ({ providerId: 'openrouter', model: m.id, name: m.name ?? m.id, free: true, contextLength: m.context_length }));
      orCache = { at: Date.now(), models };
      return models;
    } catch (err) {
      return reply.code(502).send({ error: `Could not load the OpenRouter catalog: ${describe(err).message}` });
    }
  });
}
