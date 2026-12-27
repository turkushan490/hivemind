// R92: the GPU watcher. Ollama decides a model's CPU/GPU split once, when it loads it, from the VRAM free at that moment
// (ComfyUI may have held the GPU). A loaded model is never moved again, so it stayed mostly on the CPU (slow) for as long
// as it was used. Every ~15 s this looks at each GPU Ollama (/api/ps size vs size_vram) and the free VRAM (ComfyUI
// /system_stats, plus what the model already holds on the GPU): a model partly on the CPU that would now fit fully is
// unloaded and loaded again (same keep_alive and context size), so it lands 100% on the GPU. Only BETWEEN requests:
// never while a HiveMind call to that model runs, never while the GPU lock is held (picture jobs, the checker,
// training), and the lock is held while it reloads so ComfyUI can't take the memory in between. A model fully on the
// CPU (embeddings, the CPU fallback) is left alone, and nothing is ever pushed off the GPU.

import type { LoadedModel } from '@hivemind/shared';
import { useAs } from './modelUse.js';
import { clearFellToCpu, idleSweep, isFellToCpu, modelCallStarted } from './gpuPriority.js';

const key = (base: string, model: string) => `${base}|${model}`;
const inflight = new Map<string, number>();
const keeps = new Map<string, string>();
const moving = new Map<string, Promise<void>>();
const notes = new Map<string, string>();
const failedAt = new Map<string, number>();

/** A call to this model starts (Ollama provider): returns the function that ends it. */
export function callStarted(base: string, model: string, keepAlive?: string): () => void {
  const k = key(base, model);
  inflight.set(k, (inflight.get(k) ?? 0) + 1);
  if (keepAlive) keeps.set(k, keepAlive);
  // R188: when it was last used, and by which class of work (idle models make room for others).
  const used = modelCallStarted(base, model);
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    used();
    const n = (inflight.get(k) ?? 1) - 1;
    if (n > 0) inflight.set(k, n);
    else inflight.delete(k);
  };
}

/** Waits for a move of this model that is under way; returns its note once (shown in the next call to it). */
export async function moveSettled(base: string, model: string): Promise<string | undefined> {
  const k = key(base, model);
  const m = moving.get(k);
  if (m) await m.catch(() => undefined);
  const note = notes.get(k);
  if (note) notes.delete(k);
  return note;
}

export const callsInFlight = (base: string, model: string) => inflight.get(key(base, model)) ?? 0;

/** One GPU Ollama server and how to read the free VRAM on its machine. */
export interface WatchTarget {
  base: string;
  hostKey: string;
  ollama: {
    loaded(): Promise<LoadedModel[]>;
    unload(model: string): Promise<void>;
    warm(model: string, keepAlive: string, numCtx?: number): Promise<void>;
  };
  /**
   * The main GPU (ComfyUI /system_stats device 0, the T4): device-wide free bytes, its total and name; undefined =
   * unknown, then nothing is moved. Ollama may spread a model over a second GPU too (the 1650): /api/ps size_vram counts
   * every GPU, so the part on the main GPU is at most what that GPU shows used.
   */
  gpu(): Promise<MainGpu | undefined>;
}

export interface MainGpu {
  free: number;
  total?: number;
  name?: string;
}

export interface WatcherDeps {
  targets(): Promise<WatchTarget[]>;
  enabled(): boolean;
  hostBusy(hostKey: string): boolean;
  /** R188: who waits for this host's GPU (a label), or undefined. */
  hostWaiter?(hostKey: string): string | undefined;
  /** R188: models the owner pinned or desk models: never unloaded for being idle. */
  pinned?(model: string): boolean;
  /** Takes the GPU lock; rejects when it isn't free within waitMs. */
  hold(hostKey: string, waitMs: number): Promise<() => void>;
  /** R219: level 'notice' for normal work (a model moved back onto the GPU); default a problem. */
  log(message: string, detail?: string, level?: 'notice'): void;
  /** Waits between looks at /api/ps (tests pass 0). */
  stepMs?: number;
}

/** Room above the model's own size (Ollama's /api/ps size already counts its context). */
export const MOVE_MARGIN = 0.5 * 1024 ** 3;
const RETRY_MS = 10 * 60_000;
const short = (model: string) => model.split('/').pop()!.split(':')[0];
const gb = (b: number) => `${(b / 1e9).toFixed(1)} GB`;

/** The keep_alive it was loaded with: the last call's, else what is left of its current one. */
function keepOf(k: string, m: LoadedModel): string {
  const known = keeps.get(k);
  if (known) return known;
  const left = m.expiresAt ? Date.parse(m.expiresAt) - Date.now() : NaN;
  if (!Number.isFinite(left)) return '30m';
  if (left > 365 * 24 * 3600_000) return '-1';
  return `${Math.max(5, Math.round(left / 60_000))}m`;
}

/** How much of the model sits on the main GPU (at most what that GPU shows used), on another GPU, and on the CPU. */
export function placement(m: LoadedModel, g: MainGpu): { onMain: number; onOther: number; cpuPct: number } {
  const onMain = g.total ? Math.max(0, Math.min(m.vramBytes, g.total - g.free)) : m.vramBytes;
  return { onMain, onOther: Math.max(0, m.vramBytes - onMain), cpuPct: Math.round((Math.max(0, m.sizeBytes - m.vramBytes) / m.sizeBytes) * 100) };
}
const fullyOnMain = (m: LoadedModel, p: { onMain: number }) => m.vramBytes >= m.sizeBytes * 0.98 && p.onMain >= m.sizeBytes - OFF_MAIN;
/** More than this off the main GPU (on the other GPU) counts as "not on the T4". */
const OFF_MAIN = 1024 ** 3;

/**
 * A model partly on the CPU, or mostly on the other GPU, that would now fit fully on the main GPU (pure, for the
 * tests). A model fully on the CPU (embeddings, the CPU fallback) is left alone; one too big for the main GPU too.
 */
export function movable(m: LoadedModel, g: MainGpu, belongsOnCard = false): { cpuPct: number; onOther: number } | undefined {
  // R188b: fully on the processor is left alone (embeddings, desk models, the owner's choice), unless it landed there
  // only because every card was full (belongsOnCard): then it moves too.
  if (!(m.sizeBytes > 0) || (!(m.vramBytes > 0) && !belongsOnCard)) return undefined;
  const p = placement(m, g);
  if (fullyOnMain(m, p)) return undefined;
  if (m.sizeBytes + MOVE_MARGIN > g.free + p.onMain) return undefined;
  return { cpuPct: p.cpuPct, onOther: p.onOther };
}
const gpuName = (g: MainGpu) => (g.name ? g.name.replace(/^cuda:\d+\s*/i, '').replace(/\s*:.*$/, '').replace(/^(Tesla|NVIDIA( GeForce)?)\s+/i, '').trim() || 'GPU' : 'GPU');
const wasAt = (f: { cpuPct: number; onOther: number }) => [...(f.onOther >= 0.3e9 ? [`${gb(f.onOther)} on the other GPU`] : []), ...(f.cpuPct > 0 ? [`${f.cpuPct}% CPU`] : [])].join(' + ') || 'spread out';

// R109: Ollama is unreachable for a minute or two on every restart (an update, a reboot, a GPU swap): that filled
// Problems with "could not check" every 3 minutes. Now it is noted once, and only after it has been down this long.
export const DOWN_REPORT_MS = 10 * 60_000;
const downSince = new Map<string, number>();
const downReported = new Set<string>();

/** One look at every GPU Ollama; moves at most one model per server. Returns the notes of the moves made. */
export async function checkOnce(deps: WatcherDeps, now = Date.now()): Promise<string[]> {
  if (!deps.enabled()) return [];
  const out: string[] = [];
  for (const t of await deps.targets().catch(() => [])) {
    try {
      const note = await checkTarget(t, deps);
      downSince.delete(t.base);
      downReported.delete(t.base);
      if (note) out.push(note);
    } catch (e) {
      const since = downSince.get(t.base) ?? now;
      downSince.set(t.base, since);
      if (now - since >= DOWN_REPORT_MS && !downReported.has(t.base)) {
        downReported.add(t.base);
        deps.log(`GPU watcher: ${t.base} has not answered for ${Math.round((now - since) / 60_000)} minutes`, (e as Error).message);
      }
    }
  }
  return out;
}

async function checkTarget(t: WatchTarget, deps: WatcherDeps): Promise<string | undefined> {
  let loaded = await t.ollama.loaded();
  if (!loaded.some((m) => m.vramBytes > 0)) return undefined;
  // R188: idle models (no call for N minutes) make room when someone waits for this GPU, or a model runs partly on the CPU.
  const split = loaded.find((m) => m.vramBytes > 0 && m.sizeBytes > 0 && m.vramBytes < m.sizeBytes * 0.98 && inflight.get(key(t.base, m.model)));
  const waiting = deps.hostWaiter?.(t.hostKey);
  if (waiting || split) {
    const freed = await idleSweep({ base: t.base, loaded: async () => loaded, unload: (m) => t.ollama.unload(m), pinned: deps.pinned }, { waiting, partlyOnCpu: split?.model }).catch(() => []);
    if (freed.length) loaded = await t.ollama.loaded();
  }
  const g = await t.gpu().catch(() => undefined);
  if (!g || typeof g.free !== 'number') return undefined;
  for (const m of loaded) {
    const fit = movable(m, g, isFellToCpu(t.base, m.model));
    if (!fit) continue;
    const k = key(t.base, m.model);
    if ((failedAt.get(k) ?? 0) > Date.now() - RETRY_MS) continue;
    // Between requests only: a call to it runs (or the GPU is someone's turn) → the next look tries again.
    if (inflight.get(k) || moving.has(k) || deps.hostBusy(t.hostKey)) continue;
    let release: () => void;
    try {
      release = await deps.hold(t.hostKey, 3000);
    } catch {
      continue;
    }
    // Checked again under the lock, and marked as moving in the same tick: a call that starts now waits for the move.
    if (inflight.get(k)) {
      release();
      continue;
    }
    let settle!: () => void;
    moving.set(k, new Promise<void>((r) => (settle = r)));
    try {
      return await move(t, m, k, fit, g, deps);
    } finally {
      moving.delete(k);
      settle();
      release();
    }
  }
  return undefined;
}

async function move(t: WatchTarget, m: LoadedModel, k: string, fit: { cpuPct: number; onOther: number }, g0: MainGpu, deps: WatcherDeps): Promise<string | undefined> {
  const name = short(m.model);
  const where = gpuName(g0);
  const was = wasAt(fit);
  const keep = keepOf(k, m);
  try {
    await t.ollama.unload(m.model);
    // Ollama answers at once but lets go of the memory a moment later.
    for (const t0 = Date.now(); Date.now() - t0 < 20_000; ) {
      if (!(await t.ollama.loaded().catch(() => [])).some((x) => x.model === m.model)) break;
      await new Promise((r) => setTimeout(r, deps.stepMs ?? 500));
    }
    await useAs('GPU watcher (moved it onto the GPU)', () => t.ollama.warm(m.model, keep, m.contextLength));
    const now = (await t.ollama.loaded().catch(() => [])).find((x) => x.model === m.model);
    const g1 = await t.gpu().catch(() => undefined);
    if (now && now.sizeBytes > 0 && g1 && fullyOnMain(now, placement(now, g1))) {
      const note = `🚀 GPU free again — moved ${name} fully onto the ${where} (was ${was})`;
      notes.set(k, note);
      failedAt.delete(k);
      clearFellToCpu(t.base, m.model);
      deps.log(`GPU watcher: moved ${m.model} fully onto the ${where} (was ${was}, ${gb(m.sizeBytes)})`, undefined, 'notice');
      return note;
    }
    failedAt.set(k, Date.now());
    const after = now && now.sizeBytes > 0 && g1 ? wasAt(placement(now, g1)) : 'unknown';
    deps.log(`GPU watcher: reloaded ${m.model} but it is not fully on the ${where} (now ${after}; was ${was})`, `keep_alive ${keep}, num_ctx ${m.contextLength ?? 'default'}`);
    return undefined;
  } catch (e) {
    failedAt.set(k, Date.now());
    deps.log(`GPU watcher: moving ${m.model} onto the GPU failed`, (e as Error).message);
    return undefined;
  }
}

/** Test helper: forget every call, move and note. */
export function resetGpuWatcher() {
  for (const m of [inflight, keeps, moving, notes, failedAt, downSince]) m.clear();
  downReported.clear();
}

/** Starts the watcher on the real providers (every ~15 s, cheap: /api/ps, and /system_stats only when a model is split). */
export function startGpuWatcher(everyMs = 15_000) {
  let busy = false;
  const deps: WatcherDeps = {
    async targets() {
      const { db } = await import('../db/index.js');
      const { adapterFor, gpuHostOf, hostOf } = await import('./../api/providers.js');
      type Row = Parameters<typeof adapterFor>[0];
      const rows = db.prepare('SELECT * FROM providers WHERE enabled = 1 AND local = 1').all() as unknown as Row[];
      const comfys = rows.filter((r) => r.kind === 'comfyui');
      const seen = new Set<string>();
      const out: WatchTarget[] = [];
      for (const r of rows) {
        if (r.kind !== 'ollama' || r.cpu_only) continue;
        const base = r.base_url.replace(/\/+$/, '');
        if (seen.has(base)) continue;
        seen.add(base);
        const hostKey = gpuHostOf(r);
        const comfy = comfys.find((c) => hostOf(c.base_url) === hostKey);
        if (!comfy) continue;
        const a = adapterFor(r);
        if (!a.loaded || !a.unload || !a.warm) continue;
        // R93: ollama-gpu-router moves idle models up itself (it knows the real route of each model): no second mover.
        const { routerStatus } = await import('./routerStatus.js');
        if (await routerStatus(base, 60_000)) continue;
        const comfyBase = comfy.base_url.replace(/\/+$/, '');
        const gpu = async (): Promise<MainGpu | undefined> => {
          const res = await fetch(`${comfyBase}/system_stats`, { signal: AbortSignal.timeout(10_000) });
          if (!res.ok) return undefined;
          const d = ((await res.json()) as { devices?: { name?: string; vram_free?: number; vram_total?: number }[] }).devices?.[0];
          return typeof d?.vram_free === 'number' ? { free: d.vram_free, ...(d.vram_total && { total: d.vram_total }), ...(d.name && { name: d.name }) } : undefined;
        };
        out.push({ base, hostKey, ollama: { loaded: a.loaded.bind(a), unload: a.unload.bind(a), warm: a.warm.bind(a) }, gpu });
      }
      return out;
    },
    enabled: () => {
      try {
        // Lazy: chatModelSettings pulls in the db.
        return gpuMoveOn();
      } catch {
        return true;
      }
    },
    hostBusy: (k) => runMod?.hostBusy(k) ?? true,
    hostWaiter: (k) => runMod?.hostWaiter(k),
    pinned: (m) => isDesk(m),
    hold: (k, waitMs) => {
      if (!runMod) return Promise.reject(new Error('not ready'));
      return runMod.holdHost(k, { signal: AbortSignal.timeout(waitMs), label: 'GPU watcher (moving a model onto the GPU)' });
    },
    log: (message, detail, level) => void import('../errors.js').then(({ logError }) => logError({ source: 'provider', message, ...(detail && { detail }), ...(level && { level }) })),
  };
  let runMod: typeof import('../engine/run.js') | undefined;
  let isDesk: (m: string) => boolean = () => true;
  void import('../providers/ollama.js').then((m) => (isDesk = (x) => m.isDeskModel(x.split('/').pop()!)));
  let gpuMoveOn: () => boolean = () => true;
  void import('../engine/run.js').then((m) => (runMod = m));
  void import('../agent/chatModelSettings.js').then((m) => (gpuMoveOn = m.gpuMoveEnabled));
  setInterval(() => {
    if (busy) return;
    busy = true;
    void checkOnce(deps).finally(() => (busy = false));
  }, everyMs).unref();
}
