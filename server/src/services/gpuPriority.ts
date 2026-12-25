// R188: who gets the graphics card. A conversation (HiveBot talk, a spoken turn, the voice engine while talking) goes
// first, then a chat someone watches, then chat work in the background (long agent jobs, pictures, 3D), then
// workflows and schedules, then training and tests at night. The classes map onto the existing GPU priorities
// (1 = first … 200), so a canvas's own explicit priority keeps working.
//
// When a conversation needs memory, the least costly way is chosen in code:
//  (a) another card with room (ollama-gpu-router lanes: see freeLane in chatAgentDeps),
//  (b) unload models with no call in flight, least recently used first; models idle for N minutes always before
//      recent ones, the talk model of an ended conversation first of all; desk/CPU models and pinned models stay,
//  (c) background work is never cancelled: the GPU queue is per model call, so an agent job finishes its current call,
//      the conversation jumps ahead of its next one, and the job goes on after.
// Idle models are only unloaded when somebody needs or waits for the memory: if nobody does, they stay (faster next
// answer). A model is not moved twice within MIN_MOVE_MS (no ping-pong).

import { AsyncLocalStorage } from 'node:async_hooks';

export type GpuClass = 'conversation' | 'watched' | 'background' | 'workflow' | 'night';

/** The GPU priority (1 = first … 200) of each class. Workflows keep the old default (100). */
export const CLASS_PRIORITY: Record<GpuClass, number> = { conversation: 5, watched: 30, background: 60, workflow: 100, night: 200 };

const CLASS_TEXT: Record<GpuClass, string> = {
  conversation: 'a conversation',
  watched: 'a chat',
  background: 'background chat work',
  workflow: 'a workflow',
  night: 'night work',
};

// ---- settings ----

export interface GpuPrioritySettings {
  /** Conversation first on the GPU (default on). Off: every call keeps its old priority and nothing is unloaded for it. */
  conversationFirst: boolean;
  /** Minutes without a call before a model counts as idle (1..60, default 3). */
  idleMin: number;
}
export const DEFAULT_GPU_PRIORITY: GpuPrioritySettings = { conversationFirst: true, idleMin: 3 };

export function normalizeGpuPriority(raw: unknown, base: GpuPrioritySettings = DEFAULT_GPU_PRIORITY): GpuPrioritySettings {
  const o = (raw ?? {}) as Partial<GpuPrioritySettings>;
  return {
    conversationFirst: typeof o.conversationFirst === 'boolean' ? o.conversationFirst : base.conversationFirst,
    idleMin: typeof o.idleMin === 'number' && Number.isFinite(o.idleMin) ? Math.round(Math.min(60, Math.max(1, o.idleMin))) : base.idleMin,
  };
}

let readSettings: () => GpuPrioritySettings = () => DEFAULT_GPU_PRIORITY;
/** Where the settings come from (chatModelSettings at start; tests pass their own). */
export function setGpuPrioritySource(fn: () => GpuPrioritySettings) {
  readSettings = fn;
}
export function gpuPrioritySettings(): GpuPrioritySettings {
  try {
    return normalizeGpuPriority(readSettings());
  } catch {
    return DEFAULT_GPU_PRIORITY;
  }
}

// ---- the clock (tests pass a fake one) ----

let clock = () => Date.now();
export function setGpuClock(fn: () => number) {
  clock = fn;
}

// ---- the class of the work going on now ----

type ClassOf = GpuClass | (() => GpuClass);
const als = new AsyncLocalStorage<{ cls: ClassOf; label?: string }>();

/** Runs fn as work of this class: model calls inside it take the class's GPU priority. Set once, by who calls. */
export function withGpuClass<T>(cls: ClassOf, fn: () => T, label?: string): T {
  return als.run({ cls, label }, fn);
}
/**
 * The rest of the calling async function (and what it starts) is work of this class. A function is asked at each model
 * call: a chat is "watched" while someone has it open and "background" when nobody does (R188b).
 */
export function enterGpuClass(cls: ClassOf, label?: string) {
  als.enterWith({ cls, label });
}
export const currentGpuClass = (): GpuClass | undefined => {
  const c = als.getStore()?.cls;
  try {
    return typeof c === 'function' ? c() : c;
  } catch {
    return undefined;
  }
};
export const currentGpuLabel = (): string | undefined => als.getStore()?.label;

/**
 * The GPU priority for a call: an explicit one (a canvas's own) always wins; else the class's (the given one, or the
 * one of the work going on now); else `fallback`. With conversation-first off, classes are not used (old behaviour).
 */
export function gpuPriority(o: { explicit?: number; cls?: GpuClass; fallback?: number } = {}): number | undefined {
  if (typeof o.explicit === 'number' && Number.isFinite(o.explicit)) return o.explicit;
  const cls = o.cls ?? currentGpuClass();
  if (cls && gpuPrioritySettings().conversationFirst) return CLASS_PRIORITY[cls];
  return o.fallback;
}

// ---- conversations ----

/** A conversation with no message for this long has ended (its talk model may go first when others wait). */
export const TALK_END_MS = 75_000;
const talks = new Map<string, { label: string; lastAt: number; closed?: boolean }>();

/** A message in a conversation (HiveBot talk, a spoken turn, conversation mode). */
export function noteTalk(id: string, label = 'a conversation') {
  talks.set(id, { label, lastAt: clock() });
}
/** The conversation mode / robot was closed: its talk model counts as ended at once. */
export function endTalk(id: string) {
  const t = talks.get(id);
  if (t) t.closed = true;
}
/** The conversation going on now (its label), if any. */
export function activeTalk(): string | undefined {
  const now = clock();
  let best: { label: string; lastAt: number } | undefined;
  for (const [id, t] of talks) {
    if (t.closed || now - t.lastAt > TALK_END_MS) {
      if (now - t.lastAt > 3600_000) talks.delete(id);
      continue;
    }
    if (!best || t.lastAt > best.lastAt) best = t;
  }
  return best?.label;
}
export const talkActive = () => !!activeTalk();

// ---- model use ----

/** Same model whether it is asked for as "qwen3" or listed by /api/ps as "qwen3:latest". */
const tagged = (model: string) => (/:[^/]+$/.test(model) ? model : `${model}:latest`).toLowerCase();
const mkey = (base: string, model: string) => `${base.replace(/\/+$/, '')}|${tagged(model)}`;
interface Use {
  lastAt: number;
  inflight: number;
  cls?: GpuClass;
  movedAt?: number;
}
const uses = new Map<string, Use>();

/** A call to this model starts (the Ollama provider, through gpuWatcher.callStarted): returns the function that ends it. */
export function modelCallStarted(base: string, model: string, cls: GpuClass | undefined = currentGpuClass()): () => void {
  const k = mkey(base, model);
  const u = uses.get(k) ?? { lastAt: 0, inflight: 0 };
  u.inflight++;
  u.lastAt = clock();
  if (cls) u.cls = cls;
  uses.set(k, u);
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    u.inflight = Math.max(0, u.inflight - 1);
    u.lastAt = clock();
  };
}
export const modelUse = (base: string, model: string): Readonly<Use> | undefined => uses.get(mkey(base, model));

// ---- models on the processor only because every card was full (R188b) ----

const fellToCpu = new Map<string, number>();
/** This model was loaded on the processor only because the GPU was full: it belongs on a card (watcher, restart). */
export function noteFellToCpu(base: string, model: string) {
  fellToCpu.set(mkey(base, model), clock());
}
export function clearFellToCpu(base: string, model: string) {
  fellToCpu.delete(mkey(base, model));
}
export const isFellToCpu = (base: string, model: string) => fellToCpu.has(mkey(base, model));

// ---- the voice engine (Whisper / speech, ~2-3 GB): conversation while talking, idle otherwise ----

let voiceRelease: ((needBytes: number) => Promise<boolean>) | undefined;
export function setVoiceRelease(fn: ((needBytes: number) => Promise<boolean>) | undefined) {
  voiceRelease = fn;
}
/** Lets the voice engine give back its card memory when no conversation goes on (it never stops a running call). */
export async function releaseIdleVoice(needBytes: number, whom: string): Promise<string | undefined> {
  if (!voiceRelease || talkActive() || !(needBytes > 0)) return undefined;
  const freed = await voiceRelease(needBytes).catch(() => false);
  if (!freed) return undefined;
  const text = `Unloaded the voice engine: no conversation going on, needed for ${whom}`;
  noteDecision(text);
  return text;
}

/** Minimum time between two moves (unload / reload) of one model: no ping-pong. */
export const MIN_MOVE_MS = 90_000;
const unloadedAt = new Map<string, number>();

/**
 * keepWarm asks before it brings a desk model back: not while it was unloaded here for someone else less than
 * MIN_MOVE_MS ago, nor while a conversation goes on or someone waits for that card.
 */
export function warmMayWait(base: string, model: string, someoneWaits = false): boolean {
  const at = unloadedAt.get(mkey(base, model));
  if (at === undefined) return false;
  if (clock() - at < MIN_MOVE_MS) return true;
  return someoneWaits || talkActive();
}

// ---- choosing what to unload ----

export interface LoadedOnCard {
  model: string;
  /** Bytes it holds on the GPU (0 = CPU only: never unloaded here). */
  vramBytes: number;
}

export interface UnloadPick {
  model: string;
  bytes: number;
  idleMin: number;
  reason: 'ended talk' | 'idle' | 'least recently used';
}

/**
 * Pure: which models to unload so `bytes` fits in `freeBytes`. Never a model with a call in flight, a pinned/desk
 * model, a CPU-only one, or one moved less than MIN_MOVE_MS ago. Order: the talk model of an ended conversation, then
 * idle ones (least recently used first), then recent ones (not with idleOnly). Returns the shortest list that makes
 * room; free memory not known, or not even everything makes room: only the idle ones (cheap, and they help).
 */
export function pickUnloads(
  base: string,
  loaded: LoadedOnCard[],
  need: { model?: string; bytes?: number; freeBytes?: number; idleOnly?: boolean },
  o: { pinned?: (model: string) => boolean; idleMin?: number } = {},
): UnloadPick[] {
  const now = clock();
  const idleMs = (o.idleMin ?? gpuPrioritySettings().idleMin) * 60_000;
  const talking = talkActive();
  const cands = loaded
    .filter((m) => m.vramBytes > 0 && !(need.model && tagged(m.model) === tagged(need.model)) && !o.pinned?.(m.model))
    .map((m) => {
      const u = uses.get(mkey(base, m.model));
      // Never seen a call here (loaded before HiveMind started, or by someone else): counts as the oldest.
      const idle = now - (u?.lastAt ?? 0);
      return { m, u, idle, endedTalk: u?.cls === 'conversation' && !talking };
    })
    .filter((c) => !c.u?.inflight && !(c.u?.movedAt && now - c.u.movedAt < MIN_MOVE_MS))
    .sort((a, b) => Number(b.endedTalk) - Number(a.endedTalk) || Number(b.idle >= idleMs) - Number(a.idle >= idleMs) || b.idle - a.idle);
  const pick = (c: (typeof cands)[number]): UnloadPick => ({
    model: c.m.model,
    bytes: c.m.vramBytes,
    idleMin: Math.floor(Math.min(c.idle, 86_400_000) / 60_000),
    reason: c.endedTalk ? 'ended talk' : c.idle >= idleMs ? 'idle' : 'least recently used',
  });
  const idleOnes = cands.filter((c) => c.endedTalk || c.idle >= idleMs);
  if (need.freeBytes === undefined || !need.bytes) return idleOnes.map(pick);
  if (need.freeBytes >= need.bytes) return [];
  const pool = need.idleOnly ? idleOnes : cands;
  const out: UnloadPick[] = [];
  let free = need.freeBytes;
  for (const c of pool) {
    if (free >= need.bytes) break;
    out.push(pick(c));
    free += c.m.vramBytes;
  }
  return free >= need.bytes ? out : idleOnes.map(pick);
}

// ---- decisions (the last 20, shown in Settings and Activity) ----

export interface GpuDecision {
  at: number;
  text: string;
}
const decisions: GpuDecision[] = [];
let logSink: (text: string) => void = () => {};
export function setGpuDecisionSink(fn: (text: string) => void) {
  logSink = fn;
}
export function noteDecision(text: string) {
  decisions.unshift({ at: clock(), text });
  decisions.length = Math.min(decisions.length, 20);
  try {
    logSink(text);
  } catch {}
}
export const gpuDecisions = (): GpuDecision[] => decisions.map((d) => ({ ...d }));

// ---- acting ----

/** One GPU Ollama server as seen here. */
export interface CardTarget {
  base: string;
  loaded(): Promise<LoadedOnCard[]>;
  unload(model: string): Promise<void>;
  /** Free bytes on the card; undefined = not known. */
  free?(): Promise<number | undefined>;
  pinned?(model: string): boolean;
}

const short = (model: string) => model.split('/').pop() ?? model;
const forWhom = (cls?: GpuClass, label?: string) => label ?? (cls ? CLASS_TEXT[cls] : 'another job');

async function unloadPicks(t: CardTarget, picks: UnloadPick[], whom: string): Promise<string[]> {
  const notes: string[] = [];
  for (const p of picks) {
    // Checked again right before: a call may have started since the list was made.
    const k = mkey(t.base, p.model);
    if (uses.get(k)?.inflight) continue;
    try {
      await t.unload(p.model);
    } catch {
      continue;
    }
    const u = uses.get(k) ?? { lastAt: 0, inflight: 0 };
    u.movedAt = clock();
    uses.set(k, u);
    unloadedAt.set(k, clock());
    const why = p.reason === 'ended talk' ? 'its conversation ended' : p.reason === 'idle' ? `unused for ${p.idleMin} min` : 'used least recently';
    const text = `Unloaded ${short(p.model)}: ${why}, needed for ${whom}`;
    noteDecision(text);
    notes.push(text);
  }
  return notes;
}

/**
 * Makes room on one card for a model about to load (b): unloads models with no call in flight, as chosen by
 * pickUnloads. Only for a conversation (any model with no call in flight) or a chat someone watches (idle models
 * only); others wait their turn as before. Not with conversation-first off, nor when the model is loaded already.
 * Returns the notes for the waiting chat.
 */
export async function makeRoom(
  t: CardTarget,
  need: { model: string; bytes?: number },
  cls: GpuClass | undefined = currentGpuClass(),
  label = currentGpuLabel(),
  o: { anyClass?: boolean } = {},
): Promise<string[]> {
  // anyClass: the card said "out of memory" for this load: idle models make room whoever asks (recent ones only for a conversation).
  if (!gpuPrioritySettings().conversationFirst || (!o.anyClass && cls !== 'conversation' && cls !== 'watched')) return [];
  const loaded = await t.loaded().catch(() => undefined);
  if (!loaded || loaded.some((m) => tagged(m.model) === tagged(need.model))) return [];
  const freeBytes = t.free ? await t.free().catch(() => undefined) : undefined;
  const bytes = need.bytes ? need.bytes * 1.15 + 1.5 * 1024 ** 3 : undefined;
  const picks = pickUnloads(t.base, loaded, { model: need.model, bytes, freeBytes, idleOnly: cls !== 'conversation' }, { pinned: t.pinned });
  return unloadPicks(t, picks, forWhom(cls, label));
}

/**
 * The idle sweep (from the GPU watcher): idle models are unloaded only when somebody waits for this card, or a model
 * on it runs partly on the CPU. Nobody needs the space → they stay (faster next answer).
 */
export async function idleSweep(t: CardTarget, o: { waiting?: string; partlyOnCpu?: string }): Promise<string[]> {
  if (!gpuPrioritySettings().conversationFirst) return [];
  const whom = o.waiting ?? (o.partlyOnCpu && `${short(o.partlyOnCpu)} (running partly on the CPU)`);
  if (!whom) return [];
  const loaded = await t.loaded().catch(() => undefined);
  if (!loaded) return [];
  const picks = pickUnloads(t.base, loaded, { model: o.partlyOnCpu, idleOnly: true }, { pinned: t.pinned });
  return unloadPicks(t, picks, whom);
}

/** (c) The line for a background job held back for a conversation. */
export const pausedNote = (job: string, talk: string) => `Paused ${job}'s next step for ${talk}`;

/** Test helper: forget everything. */
export function resetGpuPriority() {
  talks.clear();
  uses.clear();
  fellToCpu.clear();
  voiceRelease = undefined;
  unloadedAt.clear();
  decisions.length = 0;
  clock = () => Date.now();
  readSettings = () => DEFAULT_GPU_PRIORITY;
  logSink = () => {};
}

/** A local Ollama provider as a card (free memory not known here: then only idle models make room). */
export function ollamaCard(p: { kind?: string; baseUrl?: string; adapter: { loaded?(): Promise<LoadedOnCard[]>; unload?(model: string): Promise<void> } }, pinned?: (model: string) => boolean): CardTarget | undefined {
  const { loaded, unload } = p.adapter;
  if (p.kind !== 'ollama' || !p.baseUrl || !loaded || !unload) return undefined;
  return { base: p.baseUrl, loaded: () => loaded.call(p.adapter), unload: (m) => unload.call(p.adapter, m), pinned };
}
