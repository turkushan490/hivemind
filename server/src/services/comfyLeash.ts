// Rollout R3b: ComfyUI on a leash. ComfyUI keeps its image models in GPU memory after a picture (it held 12.9 GB of the
// T4's 16 GB on 2026-11-22, and a chat model then crashed with "cudaMalloc failed"). HiveMind's own image blocks already
// free it when a chat model doesn't fit, but ComfyUI used directly (its own screen, the prompt maker) never let go.
// Every minute: a ComfyUI with nothing in its queue for N minutes (Settings → Access, default 3, 0 = off) is told to
// unload its models (POST /free). It loads them again by itself for the next picture.
// R221: a chat model that is answering on a slower card, or half on the processor, does not wait those minutes: then
// ComfyUI lets go after WANTED_MS, and the router moves the answer onto the card. Looked at every 5 s, not every minute:
// a picture made between two looks was never seen, and its memory was then never given back.
import { db, getSetting, setSetting } from '../db/index.js';
import { appendLog } from '../logfile.js';
import type { RouterStatus } from '@hivemind/shared';
import { routerStatus } from './routerStatus.js';

const KEY = 'comfy-idle-free-min';
const DEFAULT_MIN = 3;

export function comfyIdleFreeMin(): number {
  const v = getSetting(KEY);
  const n = v === undefined ? DEFAULT_MIN : Number(v);
  return Number.isFinite(n) ? n : DEFAULT_MIN;
}

export function setComfyIdleFreeMin(n: number): void {
  setSetting(KEY, String(Math.max(0, Math.min(120, Math.round(n)))));
}

/** Idle this long before a waiting chat model gets the card (between two pictures of one job is shorter). */
export const WANTED_MS = 10_000;
/** R336: in a series of pictures the next one comes: an answer would only jump to the card and lose it again. */
const SERIES_MS = 75_000;
const SERIES_WITHIN = 5 * 60_000;
const TICK_MS = 5_000;

/** A model is answering on a lower card, or only partly on the first card: the first card would make it faster. */
export function firstCardWanted(st: RouterStatus | null): boolean {
  const cards = (st?.routes ?? []).filter((r) => !r.cpu);
  // R335: also while the model still loads there (no model listed yet): that alone took over a minute, and the faster card sat unused.
  return cards.some((r, i) => r.busy && ((i > 0 && !r.models.length) || r.models.some((m) => i > 0 || m.vramBytes < m.sizeBytes * 0.98)));
}

async function wantedOn(comfy: Row): Promise<boolean> {
  const { gpuHostOf } = await import('../api/providers.js');
  const rows = db.prepare("SELECT preset, base_url FROM providers WHERE kind = 'ollama' AND enabled = 1 AND local = 1 AND cpu_only = 0").all() as unknown as Row[];
  const bases = new Set(rows.filter((r) => gpuHostOf(r) === gpuHostOf(comfy)).map((r) => r.base_url.replace(/\/+$/, '')));
  for (const b of bases) if (firstCardWanted(await routerStatus(b, 3000).catch(() => null))) return true;
  return false;
}
type Row = { id: string; preset: string; base_url: string };

const state = new Map<string, { idleSince: number; freed: boolean; busy?: boolean; starts: number[] }>();

/** One check of every ComfyUI (exported for tests). */
export async function comfyLeashTick(now = Date.now()): Promise<string[]> {
  const freed: string[] = [];
  const min = comfyIdleFreeMin();
  if (min <= 0) return freed;
  const rows = db.prepare("SELECT id, preset, base_url FROM providers WHERE kind = 'comfyui' AND enabled = 1").all() as unknown as Row[];
  for (const r of rows) {
    const base = r.base_url.replace(/\/+$/, '');
    try {
      const res = await fetch(`${base}/queue`, { signal: AbortSignal.timeout(8_000) });
      if (!res.ok) continue;
      const q = (await res.json()) as { queue_running?: unknown[]; queue_pending?: unknown[] };
      const s = state.get(r.id) ?? { idleSince: now, freed: false, starts: [] };
      state.set(r.id, s);
      if ((q.queue_running?.length ?? 0) + (q.queue_pending?.length ?? 0) > 0) {
        s.idleSince = now;
        s.freed = false;
        if (!s.busy) s.starts = [...s.starts.filter((t) => now - t < SERIES_WITHIN), now];
        s.busy = true;
        continue;
      }
      s.busy = false;
      if (s.freed) continue;
      const long = now - s.idleSince >= min * 60_000;
      if (!long && (now - s.idleSince < (s.starts.filter((t) => now - t < SERIES_WITHIN).length > 1 ? SERIES_MS : WANTED_MS) || !(await wantedOn(r)))) continue;
      await fetch(`${base}/free`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ unload_models: true, free_memory: true }),
        signal: AbortSignal.timeout(20_000),
      });
      s.freed = true;
      freed.push(r.id);
      appendLog('server', `ComfyUI "${r.id}" had nothing to do for ${long ? `${min} min` : `${Math.round((now - s.idleSince) / 1000)} s and a chat model wanted the card`}: its models were unloaded to free the GPU`);
    } catch {
      // ComfyUI not running: nothing to free
    }
  }
  return freed;
}

export function startComfyLeash(): void {
  let running = false;
  setInterval(() => {
    if (running) return;
    running = true;
    void comfyLeashTick()
      .catch(() => {})
      .finally(() => (running = false));
  }, TICK_MS).unref();
}
