// Models → "Uncensoring models": pick a model on this server, start, follow and cancel Heretic jobs (lab/heretic.ts).
// Admins only: a run takes the whole GPU for a long time.
import { PERSON_QUIET_MS, personWorking } from '../services/personFirst.js';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { containerLimitBytes } from '../colibri/engine.js';
import { config } from '../config.js';
import { holdHost, hostWaiter } from '../engine/run.js';
import { db } from '../db/index.js';
import { liveRunCount } from '../events/runs.js';
import { cancelHeretic, getHereticJob, hereticAvailable, hereticLog, hereticProgress, listHereticJobs, loadHereticJobs, parseHours, holdHeretic, resumeHeretic, retryHeretic, runProcess, setHereticHours, startHeretic, type HereticDeps } from '../lab/heretic.js';
import { cachedHfModels, fitFor, hereticName, paramsOf, resolveSource, type Hardware } from '../lab/hereticSources.js';
import { token as hfToken } from '../lab/hf.js';
import { importGguf } from '../lab/train.js';
import { allowedFor } from '../services/access.js';
import { requireAdmin, type User } from './auth.js';
import { runningTurns } from './chats.js';
import { allowedModelsOf, forgetModels, trainDepsFor, usableRows } from './providers.js';

function hereticDeps(user: User, providerId: string): HereticDeps {
  const t = trainDepsFor(user);
  const url = t.ollamaUrl(providerId);
  if (!url) throw Object.assign(new Error('Pick the Ollama server the new model goes to'), { statusCode: 400 });
  return {
    // R194: HiveBot and the API count too, and it goes on after five quiet minutes.
    chatsBusy: () => runningTurns() + (personWorking() ? 1 : 0),
    quietMs: PERSON_QUIET_MS,
    // R96: what else wants the GPU while Heretic has it: a workflow run, ComfyUI (pictures, video), a job in the GPU queue.
    busyWhy: async () => {
      if (liveRunCount() > 0) return 'a workflow is running';
      const { comfyQueue } = await import('../agent/chatImages.js');
      const comfy = (db.prepare("SELECT id FROM providers WHERE kind = 'comfyui' AND enabled = 1").all() as { id: string }[]).map((p) => p.id);
      for (const id of comfy) if (((await comfyQueue(id).catch(() => 0)) ?? 0) > 0) return 'ComfyUI is making a picture or video';
      const waiter = hostWaiter((await t.resolve(providerId)).hostKey);
      return waiter ? `${waiter} needs the GPU` : undefined;
    },
    holdGpu: async (signal) => holdHost((await t.resolve(providerId)).hostKey, { signal, label: 'Uncensoring a model (Heretic)' }),
    freeGpu: async () => {
      const p = await t.resolve(providerId);
      await t.freeGpu(p.hostKey);
      // The Ollama server itself: its GPU models go too (Heretic needs the whole card).
      if (p.adapter.loaded && p.adapter.unload) for (const m of await p.adapter.loaded()) await p.adapter.unload(m.model).catch(() => {});
    },
    run: runProcess,
    importGguf: (file, name, signal) => importGguf(file, name, url, signal),
    // The new model shows in every model list (pickers, chat settings, workflow blocks) right away.
    imported: () => forgetModels(providerId),
  };
}

/** GPU memory (nvidia-smi inside this container, where Heretic runs) and the RAM this container may use. */
let hwCache: { at: number; hw: Hardware } | undefined;
export async function hardware(): Promise<Hardware> {
  if (hwCache && Date.now() - hwCache.at < 10 * 60_000) return hwCache.hw;
  const gpus = await new Promise<number[]>((resolve) =>
    execFile('nvidia-smi', ['--query-gpu=memory.total', '--format=csv,noheader,nounits'], { timeout: 5000 }, (err, out) =>
      resolve(err ? [] : String(out).split('\n').map((l) => Number(l.trim()) || 0).filter(Boolean)),
    ),
  );
  // R99: Heretic spreads over every GPU (device_map auto): their memory together. R100: training uses the biggest one.
  const mb = 1024 * 1024;
  const hw = { vramBytes: gpus.reduce((n, g) => n + g, 0) * mb, maxGpuBytes: Math.max(0, ...gpus) * mb, ramBytes: containerLimitBytes() };
  hwCache = { at: Date.now(), hw };
  return hw;
}

export async function hfGet(url: string): Promise<unknown> {
  const tok = hfToken();
  const res = await fetch(url, { headers: { accept: 'application/json', ...(tok && { authorization: `Bearer ${tok}` }) }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`Hugging Face answered HTTP ${res.status}`);
  return res.json();
}

const gbOf = (b: number) => Math.round(b / 1e8) / 10;

export function hereticRoutes(app: FastifyInstance) {
  // R96: a job that ran until HiveMind restarted (an update) goes on where it stopped.
  for (const j of loadHereticJobs()) {
    try {
      const owner = (db.prepare('SELECT id, username, role FROM users WHERE id = ?').get(j.ownerId) as unknown as User | undefined) ?? { id: j.ownerId, username: j.owner, role: 'admin' as const };
      resumeHeretic(j, hereticDeps(owner, j.providerId));
    } catch {
      /* its Ollama server is gone: it stays paused until cancelled */
    }
  }

  app.get('/api/heretic', { preHandler: requireAdmin }, async (req) => ({
    available: hereticAvailable(),
    jobs: listHereticJobs(req.user!.id)
      .slice(0, 20)
      .map((j) => ({ ...j, progress: hereticProgress(j) })),
  }));

  /** The dropdown: the models on this server's Ollama servers and the Hugging Face models already downloaded, each with its new name and whether it fits. */
  app.get('/api/heretic/sources', { preHandler: requireAdmin }, async (req) => {
    const user = req.user!;
    const hw = await hardware();
    const access = allowedFor(user);
    const ollamas = usableRows(user, access).filter((r) => r.kind === 'ollama' && r.enabled);
    const sources: { model: string; label: string; kind: 'ollama' | 'hf'; providerId?: string; params?: number; name: string; ok: boolean; fourBit: boolean; why?: string }[] = [];
    const seen = new Set<string>();
    for (const row of ollamas) {
      const models = await allowedModelsOf(row, access).catch(() => []);
      for (const m of models) {
        if (m.kind || seen.has(m.model)) continue;
        seen.add(m.model);
        const params = paramsOf(m);
        const fit = fitFor(params, hw);
        sources.push({ model: m.model, label: `${m.model} (${row.name})`, kind: 'ollama', providerId: row.id, params, name: hereticName(m.model), ok: fit.ok, fourBit: fit.fourBit, ...(fit.why && { why: fit.why }) });
      }
    }
    for (const repo of cachedHfModels(process.env.HF_HOME || join(config.dataDir, 'trainer-cache', 'huggingface'))) {
      if (seen.has(repo)) continue;
      seen.add(repo);
      sources.push({ model: repo, label: `${repo} (downloaded from Hugging Face)`, kind: 'hf', name: hereticName(repo), ok: true, fourBit: false });
    }
    return {
      hardware: { vramGb: gbOf(hw.vramBytes), ramGb: gbOf(hw.ramBytes) },
      targets: ollamas.filter((r) => !r.cpu_only).map((r) => ({ id: r.id, name: r.name })),
      sources,
    };
  });

  /** One model from the dropdown → the safetensors repo Heretic will download, and whether it fits (with its real size). */
  app.get('/api/heretic/resolve', { preHandler: requireAdmin }, async (req) => {
    const q = req.query as { model?: string; params?: string };
    const model = String(q.model ?? '').trim().slice(0, 300);
    if (!model) throw Object.assign(new Error('Pick a model'), { statusCode: 400 });
    const r = await resolveSource(model, { params: Number(q.params) || undefined, get: hfGet });
    const fit = fitFor(r.params, await hardware());
    const gatedWhy = r.gated && !hfToken() ? `${r.repo} is gated on Hugging Face: accept its terms there and add a token in Settings → Hugging Face` : undefined;
    return {
      ...r,
      name: hereticName(model),
      ok: !!r.repo && fit.ok && !gatedWhy,
      fourBit: fit.fourBit,
      fourBitFits: fit.fourBitFits,
      needGb: Math.round(fit.needGb * 10) / 10,
      ...(r.repo && { why: gatedWhy ?? fit.why }),
    };
  });

  app.get('/api/heretic/:id/log', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const j = getHereticJob(id);
    const text = j && j.ownerId === req.user!.id ? hereticLog(id) : undefined;
    if (text === undefined) return reply.code(404).send({ error: 'No such job' });
    return reply.type('text/plain; charset=utf-8').send(text || '(no output yet)');
  });

  app.post('/api/heretic', { preHandler: requireAdmin }, async (req) => {
    const avail = hereticAvailable();
    if (!avail.ok) throw Object.assign(new Error(avail.why), { statusCode: 501 });
    const b = (req.body ?? {}) as { model?: string; name?: string; providerId?: string; trials?: number; fourBit?: boolean; source?: string; via?: string; hours?: unknown };
    const user = req.user!;
    const providerId = (b.providerId || trainDepsFor(user).defaultTarget() || '').trim();
    const model = String(b.model ?? '').trim();
    return startHeretic(
      {
        ownerId: user.id,
        owner: user.username,
        model,
        name: String(b.name ?? '').trim().toLowerCase() || hereticName(String(b.source || model)),
        providerId,
        trials: Number(b.trials) || 100,
        fourBit: !!b.fourBit,
        hours: parseHours(b.hours),
        ...(b.source && { source: String(b.source) }),
        ...(b.via && { via: String(b.via) }),
      },
      hereticDeps(user, providerId),
    );
  });

  /** R98: Pause / Resume buttons. */
  for (const [path, hold] of [['pause', true], ['resume', false]] as const)
    app.post(`/api/heretic/:id/${path}`, { preHandler: requireAdmin }, async (req, reply) => {
      const j = holdHeretic((req.params as { id: string }).id, req.user!.id, hold);
      if (!j) return reply.code(404).send({ error: 'No such job' });
      return { ...j, progress: hereticProgress(j) };
    });

  /** R97: try a stopped job again (same settings; from its checkpoint when it has one). */
  app.post('/api/heretic/:id/retry', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const j = getHereticJob(id);
    if (!j || j.ownerId !== req.user!.id) return reply.code(404).send({ error: 'No such job' });
    const r = retryHeretic(id, req.user!.id, hereticDeps(req.user!, j.providerId))!;
    return { ...r, progress: hereticProgress(r) };
  });

  /** R96: change a job's hours ({hours: {start, end}} or {hours: null} for any time), also while it runs. */
  app.put('/api/heretic/:id/hours', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const j = setHereticHours(id, req.user!.id, parseHours((req.body as { hours?: unknown } | undefined)?.hours));
    if (!j) return reply.code(404).send({ error: 'No such job' });
    return { ...j, progress: hereticProgress(j) };
  });

  app.delete('/api/heretic/:id', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!cancelHeretic(id, req.user!.id)) return reply.code(404).send({ error: 'No such job' });
    return { ok: true };
  });
}
