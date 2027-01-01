// R188b: a ComfyUI job (pictures, 3D, LoRA training) first gets room on ComfyUI's OWN card. Never assume which card
// that is: /system_stats devices[0] says it (on the server it is the RTX 3080, not the T4). 2026-12-25: the 3080 held a
// talk model (6.1 GB) and the voice engine (2.3 GB), 1 GB free, and the first 3D step failed at once ("VRAM grow failed").
// Room is made, cheapest first:
//  1. idle HiveMind models on that card (no call for N minutes; never one with a call in flight);
//  2. models with no call in flight that fit on the other card are MOVED there (unloaded here, loaded there, pinned):
//     a conversation keeps its model, only on the other card;
//  3. the voice engine when no conversation goes on.
// Background work never unloads a conversation's model or a model whose call runs.
import { gpuLabel } from './routerStatus.js';
import { fitsOn, type Lane } from './gpuFallback.js';
import { modelUse, noteDecision, pickUnloads, releaseIdleVoice, talkActive, type GpuClass } from './gpuPriority.js';

export interface ComfyCard {
  /** devices[0].name from /system_stats ("cuda:0 NVIDIA GeForce RTX 3080 : cudaMallocAsync"). */
  name: string;
  free: number;
}
export interface RouterLane extends Lane {
  models: { model: string; vramBytes: number }[];
}
export interface OllamaOnHost {
  base: string;
  loaded(): Promise<{ model: string; vramBytes: number }[]>;
  /** The router's cards with their models; undefined = a plain Ollama (its models count as on ComfyUI's card). */
  lanes(): Promise<RouterLane[] | undefined>;
  /** Unload (pinned to a lane on a router). */
  unload(model: string, lane?: string): Promise<void>;
  /** Load on that lane, pinned there. */
  warmOn(model: string, lane: string): Promise<void>;
  pinned(model: string): boolean;
}
export interface ComfyRoomDeps {
  card(): Promise<ComfyCard | undefined>;
  ollamas(): Promise<OllamaOnHost[]>;
}

const short = (m: string) => m.split('/').pop() ?? m;
/** "cuda:0 NVIDIA GeForce RTX 3080 : cudaMallocAsync" and a router lane "RTX 3080" are the same card. */
export const sameCard = (comfyName: string, laneName: string) => {
  const a = comfyName.toLowerCase();
  const b = laneName.toLowerCase().replace(/^(nvidia\s+)?(geforce\s+)?/, '');
  return !!b && a.includes(b);
};

/**
 * Makes room for a ComfyUI job of `bytes` on ComfyUI's card (see the top of this file). Returns the lines it said
 * (also kept in the GPU decisions). Nothing happens when the card already has room or its free memory is not known.
 */
export async function makeRoomForComfyWith(d: ComfyRoomDeps, bytes: number, cls: GpuClass = 'background', job = 'a ComfyUI job', o: { signal?: AbortSignal; waitMs?: number; pollMs?: number } = {}): Promise<string[]> {
  const notes: string[] = [];
  const until = Date.now() + (o.waitMs ?? 0);
  for (;;) {
    const r = await makeRoomOnce(d, bytes, cls, job);
    notes.push(...r.notes);
    // R338: an answer is being written on that card: wait until it is done, in place of pushing it aside or running out of memory.
    if (!r.writing || Date.now() >= until || o.signal?.aborted) return notes;
    await new Promise((ok) => setTimeout(ok, o.pollMs ?? 1000));
  }
}

async function makeRoomOnce(d: ComfyRoomDeps, bytes: number, cls: GpuClass, job: string): Promise<{ notes: string[]; writing: boolean }> {
  const card = await d.card().catch(() => undefined);
  if (!card || !(bytes > 0) || card.free >= bytes) return { notes: [], writing: false };
  const notes: string[] = [];
  let writing = false;
  let free = card.free;
  const talking = talkActive();
  for (const o of await d.ollamas().catch(() => [])) {
    if (free >= bytes) break;
    const lanes = await o.lanes().catch(() => undefined);
    const here = lanes?.find((l) => sameCard(card.name, l.name));
    const others = lanes?.filter((l) => l !== here) ?? [];
    const onCard = here ? here.models : await o.loaded().catch(() => []);
    writing ||= onCard.some((m) => !!modelUse(o.base, m.model)?.inflight);
    // A conversation's model is never unloaded for background work; a model whose call runs never at all.
    const protectedModel = (m: string) => o.pinned(m) || (cls !== 'conversation' && talking && modelUse(o.base, m)?.cls === 'conversation');
    // 1. Idle models on this card.
    const picks = pickUnloads(o.base, onCard.filter((m) => !protectedModel(m.model)), { bytes, freeBytes: free, idleOnly: true });
    for (const p of picks) {
      if (free >= bytes) break;
      if (modelUse(o.base, p.model)?.inflight) continue;
      try {
        await o.unload(p.model, here?.uuid);
      } catch {
        continue;
      }
      free += p.bytes;
      const text = `Unloaded ${short(p.model)}: ${p.reason === 'ended talk' ? 'its conversation ended' : `unused for ${p.idleMin} min`}, needed for ${job}`;
      noteDecision(text);
      notes.push(text);
    }
    // 2. Move models with no call in flight that fit on another card (a conversation keeps its model there).
    for (const m of onCard) {
      if (free >= bytes || !here) break;
      if (o.pinned(m.model) || !(m.vramBytes > 0) || modelUse(o.base, m.model)?.inflight || picks.some((p) => p.model === m.model)) continue;
      const to = others.find((l) => fitsOn(l, m.vramBytes));
      if (!to) continue;
      try {
        await o.unload(m.model, here.uuid);
        await o.warmOn(m.model, to.uuid);
      } catch {
        continue;
      }
      to.freeBytes = (to.freeBytes ?? 0) - m.vramBytes;
      free += m.vramBytes;
      const text = `Moved ${short(m.model)} to the ${to.name}, to make room on the ${here.name} for ${job}`;
      noteDecision(text);
      notes.push(text);
    }
  }
  // 3. The voice engine, when nobody is talking.
  if (free < bytes) {
    const v = await releaseIdleVoice(bytes - free, job);
    if (v) notes.push(v);
  }
  return { notes, writing: writing && free < bytes };
}

/** ComfyUI's errors for a card too full for its job. */
export const comfyOutOfMemory = (text: string) => /out of memory|OutOfMemoryError|VRAM grow failed|exceed allowed memory|failed to allocate/i.test(text);

/**
 * Runs a ComfyUI job; an out-of-memory error makes room and tries again (bounded: `tries` in all, waits between), so
 * the turn does not fail. Finished steps stay cached in ComfyUI, so a retry goes on from there.
 */
export async function withComfyRoom<T>(run: () => Promise<T>, room: () => Promise<string[]>, o: { tries?: number; waitMs?: number; signal?: AbortSignal; onStatus?: (text: string) => void } = {}): Promise<T> {
  const tries = o.tries ?? 3;
  for (let i = 1; ; i++) {
    try {
      return await run();
    } catch (e) {
      if (i >= tries || o.signal?.aborted || !comfyOutOfMemory(String((e as Error)?.message ?? e))) throw e;
      o.onStatus?.(`ComfyUI ran out of graphics memory: making room and trying again (${i + 1} of ${tries})`);
      for (const n of await room().catch(() => [])) o.onStatus?.(n);
      await new Promise((r) => setTimeout(r, o.waitMs ?? 5000 * i));
    }
  }
}

// ---- the real servers ----

/**
 * makeRoomForComfy(ownerId, bytes, class): for pictures, 3D (mesh3d) and LoRA training before they queue in ComfyUI.
 * `comfyProviderId`: the ComfyUI to use (default: the first enabled local one the owner can use).
 */
export async function makeRoomForComfy(ownerId: string, bytes: number, cls: GpuClass = 'background', o: { comfyProviderId?: string; job?: string; signal?: AbortSignal } = {}): Promise<string[]> {
  return makeRoomForComfyWith(await realDeps(ownerId, o.comfyProviderId), bytes, cls, o.job, { waitMs: 3 * 60_000, ...(o.signal && { signal: o.signal }) });
}

async function realDeps(ownerId: string, comfyProviderId?: string): Promise<ComfyRoomDeps> {
  const { db } = await import('../db/index.js');
  const { adapterFor, gpuHostOf } = await import('../api/providers.js');
  const { routerStatus } = await import('./routerStatus.js');
  const { isDeskModel } = await import('../providers/ollama.js');
  type Row = Parameters<typeof adapterFor>[0];
  // The owner's own servers and the shared ones (owner_id NULL), like the provider list.
  const rows = (db.prepare('SELECT * FROM providers WHERE enabled = 1 AND local = 1 AND (owner_id IS NULL OR owner_id = ?)').all(ownerId) as unknown as Row[]) ?? [];
  const comfy = rows.find((r) => r.kind === 'comfyui' && (!comfyProviderId || r.id === comfyProviderId));
  if (!comfy) return { card: async () => undefined, ollamas: async () => [] };
  const comfyBase = comfy.base_url.replace(/\/+$/, '');
  const host = gpuHostOf(comfy);
  const seen = new Set<string>();
  const ollamaRows = rows.filter((r) => r.kind === 'ollama' && !r.cpu_only && gpuHostOf(r) === host && !seen.has(r.base_url) && seen.add(r.base_url));
  const post = (base: string, body: unknown, lane?: string) =>
    fetch(`${base}/api/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(lane && { 'X-Ollama-Route': lane }) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(120_000),
    }).then((r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
    });
  return {
    async card() {
      const res = await fetch(`${comfyBase}/system_stats`, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) return undefined;
      const dev = ((await res.json()) as { devices?: { name?: string; vram_free?: number }[] }).devices?.[0];
      return typeof dev?.vram_free === 'number' ? { name: dev.name ?? 'GPU', free: dev.vram_free } : undefined;
    },
    async ollamas() {
      return ollamaRows.map((r): OllamaOnHost => {
        const base = r.base_url.replace(/\/+$/, '');
        const a = adapterFor(r);
        return {
          base,
          loaded: async () => (await a.loaded?.()) ?? [],
          async lanes() {
            const st = await routerStatus(base, 2000);
            if (!st) return undefined;
            return st.routes
              .filter((x) => !x.cpu && x.uuid)
              .map((x) => ({ uuid: x.uuid!, name: gpuLabel(x.name), ...(x.freeBytes !== undefined && { freeBytes: x.freeBytes }), models: x.models.map((m) => ({ model: m.model, vramBytes: m.vramBytes })) }));
          },
          unload: (model, lane) => post(base, { model, keep_alive: 0 }, lane),
          warmOn: (model, lane) => post(base, { model, prompt: '', keep_alive: '30m' }, lane),
          pinned: (m) => isDeskModel(m.split('/').pop() ?? m),
        };
      });
    },
  };
}
