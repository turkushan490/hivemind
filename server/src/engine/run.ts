import type { CanvasGraph, CanvasNode, ModelInfo, ModelRef, OutputFile, RunEvent, RunLimits, RunStatus, SentCall } from '@hivemind/shared';
import { NODES, type ChatContext, type NodeInput, type NodeServices } from '../nodes/index.js';
import type { DecisionRequest, DecisionResult } from '../providers/decisions.js';
import type { ChatMessage, ProviderAdapter } from '../providers/types.js';
import { biggerBudget, stripThink } from '../providers/think.js';
import { withComfyRoom } from '../services/comfyRoom.js';
import { callCost } from '../services/pricing.js';
import { seesPictures } from '@hivemind/shared';
import { loopsOf, validateGraph, type Loop } from './graph.js';
import { itemLabel, listItems } from '../nodes/projects.js';

export interface ResolvedProvider {
  adapter: ProviderAdapter;
  /** What kind of server it is (ollama, openai…). */
  kind?: string;
  /** Runs on local hardware (shows the GPU bar). */
  local: boolean;
  /** Local and not switched to parallel: one job at a time per host (VRAM). */
  exclusive?: boolean;
  /** Parallel, but on this machine's GPU: a shared turn (never next to an exclusive job). */
  sharesGpu?: boolean;
  hostKey: string;
  /** R111: the server's address (a local Ollama behind ollama-gpu-router has one lane per GPU). */
  baseUrl?: string;
  /** Seconds a call may take when the block sets none (slow providers like colibri); else the run limit. */
  callSeconds?: number;
  modelInfo(model: string): Promise<ModelInfo | undefined>;
  /** Remembered timings per model on this provider, to show real progress next time. */
  stats?: {
    expectLoad(model: string, sizeBytes?: number): { ms: number; estimated: boolean };
    record(model: string, s: { loadMs?: number; tokensPerSec?: number }): void;
  };
}

/** One model call: what it used and cost (for the Stats page). */
export interface UsageRecord {
  nodeId: string;
  nodeType: string;
  providerId: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  /** USD; undefined when the price is unknown. */
  cost?: number;
  /** Pure generation time, when the provider reports it. */
  genMs?: number;
}

/** A Judge or Vote picked the best of the answers wired into it. */
export interface WinnerRecord {
  nodeId: string;
  nodeType: string;
  /** The winning upstream block, its name and model. */
  winnerNodeId: string;
  winnerLabel: string;
  winnerModel?: string;
  /** Model (or block name) of every answer it chose from, the winner included. */
  contenders: string[];
}

export interface EngineDeps {
  resolve(providerId: string): Promise<ResolvedProvider>;
  emit(ev: Omit<RunEvent, 'seq' | 'ts' | 'runId'>): void;
  services?: NodeServices;
  /** Gets every model call and every Judge/Vote pick, to store for stats. */
  record?: {
    usage(u: UsageRecord): void;
    winner(w: WinnerRecord): void;
  };
  /** Settings → Run limits; default 600 s per call, 4096 tokens and a 16K context on local models. */
  limits?: RunLimits;
  /** Who this run is, for "Waiting for the GPU behind …" ("DungeonMind", a workflow name); the block's name is added. */
  lockLabel?: string;
  /** This run's GPU priority (1 = first … 200, default 100): a lower number takes the GPU before a higher one. */
  priority?: number;
  /** H22: a block with preferNight waits for the night window first. */
  waitNight?(signal: AbortSignal, onWait: (note: string) => void): Promise<void>;
  /** H37.5: a run paused by its owner waits here before each block starts; held() says whether it is paused now. */
  hold?(): Promise<void>;
  held?(): boolean;
  /** H37.8: before a block waits for this GPU: a background job may have to ask "free ComfyUI or wait?" first. */
  askGpu?(nodeId: string, hostKey: string, providerId: string, need: { model: string; bytes?: number }): Promise<void>;
  /** H16: blocks after an Output (the memory tail) wait for this once the answer is out (the robot's voice is done). */
  afterAnswer?(answeredAt: number): Promise<void>;
  /**
   * Settings → Access: what the person who started the run may use. Checked again on every call, because Auto
   * model blocks and Routers pick models while the run goes. Left out: everything (engine tests).
   */
  access?: { model(providerId: string, model: string): boolean; lora(providerId: string, name: string): boolean };
  /** A run that goes on after a restart: what its blocks had already done. */
  resume?: Checkpoint;
  /** A new run that starts from `resume` (a job started again from one block): it announces itself as new. */
  startFrom?: boolean;
  /** Called after every finished block (and every For each item), to store the run's progress. */
  save?(cp: Checkpoint): void;
  /** Settings → Pictures: the model that describes pictures for models that can't see (left out: none). */
  pictureReader?(): Promise<ModelRef | undefined>;
}

/** A run's progress, stored as it goes, so it can go on after a restart instead of starting over. */
export interface Checkpoint {
  outputs: Record<string, string>;
  failed: string[];
  skipped: string[];
  blocked: string[];
  /** For each blocks part-way through their items: the results so far. */
  loops: Record<string, { results: string[]; ok: number }>;
}

/** The message a refused model or LoRA gives (the same as at the start of a run). */
const refused = (what: string) => Object.assign(new Error(`You can't use ${what} (ask the admin to add it to your access)`), { statusCode: 403 });

export interface RunResult {
  status: RunStatus;
  final?: string;
  cost: number;
}

/** Settings → Run limits when nothing is saved (services/runLimits.ts). 600 s: a cold load counts, and a slow model needs ~400 s for 4096 tokens. */
export const DEFAULT_LIMITS: RunLimits = { maxSeconds: 600, maxTokens: 4096, numCtx: 16384 };

/** Priority 1..200, 1 = runs first on the GPU; a run without one (or a bad value) sits in the middle. */
export const DEFAULT_PRIORITY = 100;
/** Keeps a priority inside 1..200 (rounded); anything that isn't a real number gets the default. */
export const clampPriority = (n: unknown, def = DEFAULT_PRIORITY): number =>
  typeof n === 'number' && Number.isFinite(n) ? Math.round(Math.min(200, Math.max(1, n))) : def;

/** One job waiting for a host's GPU. */
interface Waiter {
  /** 1 (soonest) … 200. */
  priority: number;
  /** Arrival order, so jobs with the same priority stay first-come-first-served. */
  seq: number;
  label?: string;
  /** The model it loads on the GPU (e.g. "comfyui", "checker:<id>"): jobs of the model already loaded go first. */
  model?: string;
  /** Called when it is this job's turn (the GPU is now its to hold). */
  wake: () => void;
}
/** Per local host: whether the GPU is held, by whom, and who waits for it. */
interface HostQueue {
  busy: boolean;
  holder?: { label?: string; priority: number; model?: string };
  waiters: Waiter[];
  /** The model the last job loaded: still on the GPU, so the next job of that model needs no swap. */
  lastModel?: string;
  /** SHARED holders: models of a "parallel" Ollama that run side by side with each other — but never next to an
   *  exclusive holder (picture check, ComfyUI, training): 2026-12-11 a vision call loaded a 27B model in the middle of
   *  the picture check, which ran out of GPU memory. */
  shared?: number;
  sharedWaiters?: (() => void)[];
}
/** One queue per local host, so a 16 GB GPU never loads two models at once, and the most urgent job goes first. */
const queues = new Map<string, HostQueue>();
/** Global arrival counter (the first-come tiebreaker between same-priority jobs). */
let arrivals = 0;

/** The label of whoever holds this host's GPU right now. */
export const hostHolder = (key: string): string | undefined => queues.get(key)?.holder?.label;

/** R272: who holds this host's GPU right now, with the model it named ("comfyui", "chat:<id>"): the reason in a note. */
export const hostHolding = (key: string): { label?: string; model?: string } | undefined => queues.get(key)?.holder;

/** What this host's GPU is doing now (Activity): who holds it and who waits, best priority first. */
export function hostQueue(key: string): { holder?: { label?: string; priority: number }; waiting: { label?: string; priority: number }[] } {
  const q = queues.get(key);
  if (!q) return { waiting: [] };
  const waiting = [...q.waiters].sort((a, b) => a.priority - b.priority || a.seq - b.seq).map((w) => ({ label: w.label, priority: w.priority }));
  return { ...(q.holder && { holder: q.holder }), waiting };
}

/** The text a cancelled run shows: the reason given to abort() ("Stopped by Unload"), else "Cancelled". */
export const cancelText = (signal: AbortSignal): string => (typeof signal.reason === 'string' && signal.reason ? signal.reason : 'Cancelled');

/**
 * The next waiter to run: lowest priority number, ties broken by arrival order — but among the jobs of that best
 * priority, one of the model that is loaded now goes first. So the work is grouped by model (all ComfyUI pictures,
 * then all checks with the checker loaded once) instead of swapping the GPU for every item. Removed from the queue.
 */
function takeBest(waiters: Waiter[], loaded?: string): Waiter | undefined {
  if (!waiters.length) return undefined;
  let best = 0;
  for (let i = 1; i < waiters.length; i++) {
    const w = waiters[i];
    const b = waiters[best];
    if (w.priority < b.priority || (w.priority === b.priority && w.seq < b.seq)) best = i;
  }
  if (loaded) {
    const top = waiters[best].priority;
    let same = -1;
    for (let i = 0; i < waiters.length; i++) if (waiters[i].priority === top && waiters[i].model === loaded && (same < 0 || waiters[i].seq < waiters[same].seq)) same = i;
    if (same >= 0) best = same;
  }
  return waiters.splice(best, 1)[0];
}

type QueueJump = (went: { label?: string; priority: number }, held: { label?: string; priority: number }) => void;
let queueJump: QueueJump | undefined;
/** R188: told when a job goes ahead of one that waited longer (for "Paused … for your talk" in Activity). */
export function onQueueJump(fn: QueueJump | undefined) {
  queueJump = fn;
}

/** Whether a job for this model waits for the host's GPU: then the model stays loaded for it (no unload + reload). */
export const hostWaitingFor = (key: string, model: string): boolean => !!queues.get(key)?.waiters.some((w) => w.model === model);

/**
 * Runs fn while holding this host's GPU. When the GPU is busy, the job waits; the moment it frees, the waiting job
 * with the best (lowest) priority goes next, ties first-come-first-served. A running job is never interrupted — a
 * higher-priority job that arrives later still waits for the current one to finish, then jumps ahead of the rest.
 * With a signal, a cancel while waiting rejects at once with "Cancelled" and drops the job from the queue.
 */
export async function withHostLock<T>(key: string, fn: () => Promise<T>, opts: { signal?: AbortSignal; label?: string; priority?: number; model?: string } = {}): Promise<T> {
  const q = queues.get(key) ?? { busy: false, waiters: [] };
  queues.set(key, q);
  const priority = clampPriority(opts.priority);
  const { signal } = opts;
  if (q.busy || (q.shared ?? 0) > 0) {
    await new Promise<void>((resolve, reject) => {
      const waiter: Waiter = { priority, seq: arrivals++, label: opts.label, model: opts.model, wake: () => {} };
      let onAbort: (() => void) | undefined;
      waiter.wake = () => {
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
        resolve();
      };
      if (signal) {
        onAbort = () => {
          const i = q.waiters.indexOf(waiter);
          if (i >= 0) q.waiters.splice(i, 1);
          reject(new Error('Cancelled'));
        };
        if (signal.aborted) return onAbort();
        signal.addEventListener('abort', onAbort, { once: true });
      }
      q.waiters.push(waiter);
    });
  } else {
    q.busy = true;
  }
  q.holder = { label: opts.label, priority, ...(opts.model && { model: opts.model }) };
  try {
    return await fn();
  } finally {
    q.holder = undefined;
    if (opts.model) q.lastModel = opts.model;
    const next = takeBest(q.waiters, q.lastModel);
    // R188: a job that went ahead of one waiting longer (a conversation before a background job's next step): said once.
    if (next && queueJump) {
      const skipped = q.waiters.filter((w) => w.seq < next.seq && w.priority > next.priority).sort((a, b) => a.seq - b.seq)[0];
      if (skipped) {
        try {
          queueJump({ label: next.label, priority: next.priority }, { label: skipped.label, priority: skipped.priority });
        } catch {}
      }
    }
    // Wake the next job (the GPU stays busy, now held by it); none waiting → free the host.
    if (next) next.wake();
    else {
      q.busy = false;
      // Shared holders that waited for this exclusive turn all go now.
      const ws = q.sharedWaiters?.splice(0) ?? [];
      q.shared = (q.shared ?? 0) + ws.length;
      for (const w of ws) w();
      if (queues.get(key) === q && !q.waiters.length && !q.shared) queues.delete(key);
    }
  }
}

/**
 * A SHARED turn on this host's GPU (a "parallel" Ollama model): side by side with other shared holders, but it waits
 * while an exclusive job holds the GPU or waits for it, and an exclusive job waits until the shared holders are done.
 */
export function holdHostShared(key: string, opts: { signal?: AbortSignal } = {}): Promise<() => void> {
  const q = queues.get(key) ?? { busy: false, waiters: [] };
  queues.set(key, q);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    q.shared = Math.max(0, (q.shared ?? 0) - 1);
    if (q.shared) return;
    const next = !q.busy ? takeBest(q.waiters, q.lastModel) : undefined;
    if (next) {
      q.busy = true;
      next.wake();
    } else if (queues.get(key) === q && !q.busy && !q.waiters.length && !q.sharedWaiters?.length) queues.delete(key);
  };
  if (!q.busy && !q.waiters.length) {
    q.shared = (q.shared ?? 0) + 1;
    return Promise.resolve(release);
  }
  return new Promise((resolve, reject) => {
    const { signal } = opts;
    let onAbort: (() => void) | undefined;
    const go = () => {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      resolve(release);
    };
    (q.sharedWaiters ??= []).push(go);
    if (signal) {
      onAbort = () => {
        const i = q.sharedWaiters?.indexOf(go) ?? -1;
        if (i >= 0) q.sharedWaiters!.splice(i, 1);
        reject(new Error('Cancelled'));
      };
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

/** R96: who waits for this host's GPU (a waiter's label, "a model" for a shared turn), or undefined when nobody does. */
export function hostWaiter(key: string): string | undefined {
  const q = queues.get(key);
  if (q?.waiters.length) return q.waiters[0].label ?? 'another job';
  if (q?.sharedWaiters?.length) return 'a model';
  return undefined;
}

/** Whether someone holds this host's GPU right now (a held lock may have no label). */
export const hostBusy = (key: string): boolean => !!queues.get(key)?.busy;

/**
 * Takes this host's GPU like withHostLock, for work that is not one promise (a stream): resolves with a release
 * function once it is this caller's turn. Always call release (in a finally).
 */
export function holdHost(key: string, opts: { signal?: AbortSignal; label?: string; priority?: number; model?: string } = {}): Promise<() => void> {
  return new Promise((resolve, reject) => {
    void withHostLock(key, () => new Promise<void>((release) => resolve(release)), opts).catch(reject);
  });
}

/** Context size within what Ollama accepts; a block without one gets the run limit on local models, else the model's own default. */
const numCtxOf = (node: CanvasNode, limits: RunLimits, isLocal: boolean) => {
  const n = node.config.numCtx;
  if (n && Number.isFinite(n)) return Math.round(Math.min(131072, Math.max(2048, n)));
  return isLocal ? limits.numCtx : undefined;
};

/** Answer length cap (16 to 32768 tokens); a block without one gets the run limit on local models, else no cap. */
const maxTokensOf = (node: CanvasNode, limits: RunLimits, isLocal: boolean) => {
  const n = node.config.maxTokens;
  if (n && Number.isFinite(n)) return Math.round(Math.min(32768, Math.max(16, n)));
  // Think more: a local thinking model gets twice the room, so the long thinking still leaves space for the answer.
  return isLocal ? (node.config.think === 'high' ? Math.min(32768, limits.maxTokens * 2) : limits.maxTokens) : undefined;
};

/** Picture links in a message: ![name](hm-file:folder/x.png). */
const IMAGE_LINK = /!\[([^\]]*)\]\(hm-file:([^)\s]+\.(?:png|jpe?g|webp|gif))\)/gi;

/**
 * The pictures linked in the last user message (attached in the question box) become images on that message, at
 * most 4 and 20 MB each; the links in the text become "[image: name]". Pictures that can't be read are left as text.
 */
export function withImages(messages: ChatMessage[], readFile?: (path: string) => Buffer): ChatMessage[] {
  if (!readFile) return messages;
  const i = messages.map((m) => m.role).lastIndexOf('user');
  if (i < 0 || !IMAGE_LINK.test(messages[i].content)) return messages;
  IMAGE_LINK.lastIndex = 0;
  const images: { data: Buffer; ext: string }[] = [];
  // R302: the same picture in the question and in the text of a block goes once.
  const have = new Set<string>();
  const content = messages[i].content.replace(IMAGE_LINK, (all, name: string, path: string) => {
    if (have.has(path)) return `[image: ${name || path.split('/').pop()}]`;
    if (images.length >= 4) return all;
    try {
      const data = readFile(decodeURIComponent(path));
      if (data.length > 20 * 1024 * 1024) return all;
      images.push({ data, ext: path.split('.').pop()!.toLowerCase() });
      have.add(path);
      return `[image: ${name || path.split('/').pop()}]`;
    } catch {
      return all;
    }
  });
  if (!images.length) return messages;
  return messages.map((m, j) => (j === i ? { ...m, content, images } : m));
}

const stripImages = (messages: ChatMessage[]): ChatMessage[] => messages.map(({ images, ...m }) => m);

/** What the picture reader is asked for every picture. */
export const READ_PICTURE =
  'Describe this picture for someone who cannot see it, so they can answer questions about it. ' +
  'Write down every bit of text in it exactly as written (code, error messages, labels, numbers), then describe what is shown: ' +
  'layout, objects, people, colours, charts and anything unusual. Plain text, no preamble.';

/** The picture links in the last user message. */
export function pictureLinks(messages: ChatMessage[]): { all: string; name: string; path: string }[] {
  const i = messages.map((m) => m.role).lastIndexOf('user');
  if (i < 0) return [];
  return [...messages[i].content.matchAll(IMAGE_LINK)].slice(0, 4).map((m) => ({ all: m[0], name: m[1] || m[2].split('/').pop()!, path: m[2] }));
}

/** Replaces the picture links in the last user message with what the reader wrote about each. */
export function withDescriptions(messages: ChatMessage[], described: Map<string, string>, reader: string): ChatMessage[] {
  const i = messages.map((m) => m.role).lastIndexOf('user');
  if (i < 0) return messages;
  const content = messages[i].content.replace(IMAGE_LINK, (all, name: string, path: string) => {
    const d = described.get(path);
    return d ? `[Picture "${name || path.split('/').pop()}", described by ${reader}:
${d.trim()}
]` : all;
  });
  return messages.map((m, j) => (j === i ? { ...m, content } : m));
}

/** Seconds one model call may take: the block's own (10 to 86400) wins over the run limit. */
const maxSecondsOf = (node: CanvasNode, limits: RunLimits, provider?: { callSeconds?: number }) => {
  const n = node.config.maxSeconds;
  if (n && Number.isFinite(n)) return Math.round(Math.min(86400, Math.max(10, n)));
  return provider?.callSeconds ? Math.max(limits.maxSeconds, provider.callSeconds) : limits.maxSeconds;
};

/** A model call that ran past its time limit (not a cancel: the run goes on, the block fails). */
class TimeLimitError extends Error {}

/** An abort signal that fires after `seconds`, or with the run's own signal. */
function callTimer(signal: AbortSignal, seconds: number) {
  const timer = new AbortController();
  let t = setTimeout(() => timer.abort(), seconds * 1000);
  const both = AbortSignal.any([signal, timer.signal]);
  /** Rejects when either fires, so a provider that ignores its signal can't hang the block. */
  const stopped = new Promise<never>((_, reject) => {
    const fire = () => reject(new Error('aborted'));
    if (both.aborted) fire();
    else both.addEventListener('abort', fire, { once: true });
  });
  stopped.catch(() => {});
  return {
    signal: both,
    timedOut: () => timer.signal.aborted && !signal.aborted,
    stopped,
    clear: () => clearTimeout(t),
    /** Starts the clock again with a new limit (a model load has its own, longer one). */
    restart: (s: number) => {
      clearTimeout(t);
      if (!timer.signal.aborted) t = setTimeout(() => timer.abort(), s * 1000);
    },
  };
}

/**
 * A model load has its own limit; the block's time limit starts when the model answers (owner, 2026-11-24: a 60 s limit
 * hung up on qwen3.5:9b while Ollama was still loading it, Ollama 0.40 logged "client connection closed before
 * llama-server finished loading, aborting load" and then answered no request at all for five hours).
 */
const LOAD_LIMIT_SECS = 15 * 60;

export async function runGraph(
  graph: CanvasGraph,
  question: string,
  deps: EngineDeps,
  signal: AbortSignal,
  vars: Record<string, string> = {},
  chat: ChatContext = { system: '', history: [] },
): Promise<RunResult> {
  validateGraph(graph);
  const limits = deps.limits ?? DEFAULT_LIMITS;
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const parents = new Map<string, string[]>(graph.nodes.map((n) => [n.id, []]));
  const children = new Map<string, string[]>(graph.nodes.map((n) => [n.id, []]));
  for (const e of graph.edges) {
    parents.get(e.target)!.push(e.source);
    children.get(e.source)!.push(e.target);
  }

  // H16: the "tail" = blocks the answer doesn't need (no Output depends on them), e.g. the memory writer after it.
  const needed = new Set<string>();
  const stack = graph.nodes.filter((n) => n.type === 'output').map((n) => n.id);
  while (stack.length) {
    const id = stack.pop()!;
    if (needed.has(id)) continue;
    needed.add(id);
    stack.push(...(parents.get(id) ?? []));
  }
  const tail = new Set(needed.size ? graph.nodes.filter((n) => !needed.has(n.id) && n.type !== 'input').map((n) => n.id) : []);
  let answeredAt = 0;

  const outputs = new Map<string, string>();
  const failed = new Set<string>();
  const skipped = new Set<string>();
  /** Wires a Router did not choose ("source->target"). */
  const blocked = new Set<string>();
  /** Where a block reads and writes its state: the whole run, or one item of a For each that runs items side by side. */
  type State = { outputs: Map<string, string>; failed: Set<string>; skipped: Set<string>; blocked: Set<string> };
  const whole: State = { outputs, failed, skipped, blocked };
  if (deps.resume) {
    for (const [id, text] of Object.entries(deps.resume.outputs)) if (byId.has(id)) outputs.set(id, text);
    for (const id of deps.resume.failed) failed.add(id);
    for (const id of deps.resume.skipped) skipped.add(id);
    for (const key of deps.resume.blocked) blocked.add(key);
  }
  const loopProgress = new Map<string, { results: string[]; ok: number }>(Object.entries(deps.resume?.loops ?? {}));
  // Pictures the reader already described in this run (path → text): every block that can't see shares them.
  const described = new Map<string, Promise<string | undefined>>();
  // Models that refused pictures in this run although they looked like they could see.
  const blind = new Set<string>();
  /** The picture reader looks at one picture and writes what it sees (at most 5 minutes). */
  const readPicture = async (path: string, reader: ModelRef, note?: (text: string) => void, budget = 1500): Promise<string | undefined> => {
    const data = deps.services!.readFile!(decodeURIComponent(path));
    if (data.length > 20 * 1024 * 1024) throw new Error('the picture is larger than 20 MB');
    const p = await deps.resolve(reader.providerId);
    const timer = callTimer(signal, 300);
    let out = '';
    let thought = false;
    let used = budget;
    try {
      const it = p.adapter.stream(
        { model: reader.model, messages: [{ role: 'user', content: READ_PICTURE, images: [{ data, ext: path.split('.').pop()!.toLowerCase() }] }], think: false, maxTokens: budget, numCtx: p.local ? limits.numCtx : undefined, keepAlive: '30m' },
        timer.signal,
      )[Symbol.asyncIterator]();
      for (;;) {
        const next = await Promise.race([it.next(), timer.stopped]);
        if (next.done) break;
        const c = next.value;
        if (c.type === 'token') out += c.text;
        else if (c.type === 'thinking') thought = true;
        else if (c.type === 'note') note?.(`${reader.model}: ${c.text}`);
        else if (c.type === 'done' && c.budget) used = c.budget;
      }
    } finally {
      timer.clear();
    }
    // A "thinking" vision model that ignores think: false: <think>…</think> in the text is left out.
    const text = stripThink(out).trim();
    if (text) return text;
    // It spent the whole budget thinking: once more with a bigger one (unless the provider already did).
    const more = thought && !signal.aborted ? biggerBudget(used) : undefined;
    if (more && budget === 1500) {
      note?.(`${reader.model} only thought and described nothing — asking once more with ${more} tokens`);
      return readPicture(path, reader, note, more);
    }
    throw new Error(thought ? 'it only thought and gave no description (a thinking model that ignores think: false)' : 'it gave no description');
  };
  const allFiles: OutputFile[] = [];
  let cost = 0;

  // A run going on after a restart already has its start in the stored events.
  if (!deps.resume || deps.startFrom) deps.emit({ type: 'run_start', graph, question });
  const allowed = (ref: ModelRef) => !deps.access || deps.access.model(ref.providerId, ref.model);
  const mayUse = (ref: ModelRef) => {
    if (!allowed(ref)) throw refused(ref.model);
  };

  const runNode = async (node: CanvasNode, fallbackFor?: string, at: State = whole): Promise<void> => {
    const { outputs, failed, skipped, blocked } = at;
    // H16: the tail after an Output waits until the answer has been spoken, so it never holds up the voice.
    if (deps.afterAnswer && tail.has(node.id) && !fallbackFor) {
      // First the answer (or every block it needs has finished), then a quiet voice.
      while (!answeredAt && !signal.aborted && [...needed].some((id) => !finished(id))) await new Promise((r) => setTimeout(r, 200));
      if (answeredAt) await deps.afterAnswer(answeredAt).catch(() => {});
    }
    const def = NODES[node.type];
    const model = node.config.model;
    const base = { nodeId: node.id, nodeType: node.type, model: model?.model };
    const ps = parents.get(node.id)!;
    const usable = ps.filter((p) => outputs.has(p) && !blocked.has(`${p}->${node.id}`));
    const inputs: NodeInput[] = usable.map((p) => {
      const src = byId.get(p)!;
      return { nodeId: p, type: src.type, label: src.label || src.config.model?.model || src.type, text: outputs.get(p)! };
    });

    if (ps.length > 0 && usable.length === 0) {
      // Nothing to work with: skipped when a Router sent the run elsewhere, failed when inputs broke.
      if (ps.some((p) => failed.has(p))) {
        failed.add(node.id);
        deps.emit({ ...base, type: 'error', error: 'All inputs failed' });
      } else {
        skipped.add(node.id);
        deps.emit({ ...base, type: 'node_skipped' });
      }
      return;
    }

    // The block's main model decides the GPU lock: local blocks wait their turn on that GPU.
    const primary: ModelRef | undefined = model ?? node.config.models?.[0];
    const usesModels = (def.usesModel || !!def.minModels) && !def.callsNoModel?.(node.config);
    const provider = usesModels && primary ? await deps.resolve(primary.providerId).catch(() => undefined) : undefined;
    // An Agent takes the GPU per model call, not for its whole task: while it is paused, waits for the owner or for a
    // workflow it started, others (that workflow too) can use the GPU.
    const heldHost = provider?.local && provider.exclusive !== false && node.type !== 'agent' ? provider.hostKey : undefined;
    const blockName = node.label || model?.model || node.type;
    const lockLabel = deps.lockLabel ? `${deps.lockLabel}: ${blockName}` : blockName;

    const exec = async () => {
      const t0 = Date.now();
      let firstToken = 0;
      let firstAnswer = 0;
      let tokens = 0;
      let genMs: number | undefined;
      let inputTokens: number | undefined;
      let nodeCost: number | undefined;
      let loading = false;
      let ready = false;
      let loadMs: number | undefined;
      let sizeBytes: number | undefined;
      // What the last chat call sent (GET /api/runs/:id?inputs=1).
      let sent: SentCall | undefined;
      const files: OutputFile[] = [];
      deps.emit({ ...base, type: 'node_start', ...(provider?.local && { local: true }) });
      const markReady = () => {
        if (ready) return;
        ready = true;
        deps.emit({ ...base, type: 'model_ready', warm: !loading });
      };

      // Whether the block's last model call stopped at its token limit (JSON mode then asks again with more room).
      let lastCut: { cut: boolean; limit?: number } = { cut: false };
      // live.quiet: no token events (a check the person needn't see). live.fresh: the first token says the text so far is
      // replaced (a corrected answer).
      const call = async (messages: ChatMessage[], ref: ModelRef, think?: boolean | 'high', json?: boolean, noImages = false, retried = false, live: { quiet?: boolean; fresh?: boolean; roomFactor?: number; budget?: number } = {}): Promise<string> => {
        const p = await deps.resolve(ref.providerId);
        const asked = messages;
        // A model that can't see gets the picture reader's description of each picture in place of the picture.
        if (!noImages && node.config.pictures !== 'direct' && deps.services?.readFile && deps.pictureReader) {
          const links = pictureLinks(messages);
          if (links.length && (blind.has(`${ref.providerId}/${ref.model}`) || !seesPictures(ref.model, await p.modelInfo(ref.model).catch(() => undefined)))) {
            const reader = await deps.pictureReader().catch(() => undefined);
            if (reader && !(reader.providerId === ref.providerId && reader.model === ref.model) && allowed(reader)) {
              deps.emit({ ...base, type: 'node_progress', note: `${ref.model} can't see pictures — ${reader.model} describes ${links.length === 1 ? 'the picture' : `${links.length} pictures`} first` });
              const texts = new Map<string, string>();
              for (const l of links) {
                if (!described.has(l.path)) described.set(l.path, readPicture(l.path, reader, (note) => deps.emit({ ...base, type: 'node_progress', note })).catch((err) => {
                  deps.emit({ ...base, type: 'node_progress', note: `${reader.model} could not read ${l.name}: ${(err as Error).message.slice(0, 160)}` });
                  return undefined;
                }));
                const d = await described.get(l.path)!;
                if (d) texts.set(l.path, d);
              }
              if (texts.size) {
                messages = withDescriptions(messages, texts, reader.model);
                noImages = true;
              }
            }
          }
        }
        // Pictures in the question (attached in the question box) go with the message to models that can see.
        if (!noImages) messages = withImages(messages, deps.services?.readFile);
        const pictures = messages.some((m) => m.images?.length);
        sent = {
          providerId: ref.providerId,
          model: ref.model,
          messages: messages.map(({ images, toolCalls, toolCallId, toolName, ...m }) => ({
            ...m,
            role: m.role === 'tool' ? 'user' : m.role,
            ...(images?.length && { content: `${m.content}\n[${images.length} image${images.length === 1 ? '' : 's'}]` }),
          })),
        };
        let out = '';
        let thought = false;
        let callLoad: number | undefined;
        let callTokens = 0;
        let callGen: number | undefined;
        let callIn = 0;
        let callCostUsd: number | undefined;
        const cap = live.budget ?? maxTokensOf(node, limits, p.local);
        // A retry after a cut-off may write more (2x, 4x the block's limit, at most 32768).
        const maxTokens = cap && live.roomFactor && live.roomFactor > 1 ? Math.min(32768, Math.round(cap * live.roomFactor)) : cap;
        lastCut = { cut: false, limit: maxTokens };
        let usedBudget = maxTokens;
        let thinkNoted = false; // the provider already said it only thought
        const limitSecs = maxSecondsOf(node, limits, p);
        // The clock starts here, once the GPU is held: time in the queue doesn't count.
        const timer = callTimer(signal, limitSecs);
        let loadClock = false; // the load's own limit runs (until the first token)
        const answering = () => {
          if (!loadClock) return;
          loadClock = false;
          timer.restart(limitSecs);
        };
        const it = p.adapter.stream({ model: ref.model, messages, temperature: node.config.temperature, think, json, numCtx: numCtxOf(node, limits, p.local), maxTokens, keepAlive: node.config.keepAlive }, timer.signal)[Symbol.asyncIterator]();
        try {
          for (;;) {
            const next = await Promise.race([it.next(), timer.stopped]);
            if (next.done) break;
            const chunk = next.value;
            if (chunk.type === 'loading') {
              loading = true;
              loadClock = true;
              timer.restart(LOAD_LIMIT_SECS);
              sizeBytes = (await p.modelInfo(ref.model).catch(() => undefined))?.sizeBytes;
              const expect = p.stats?.expectLoad(ref.model, sizeBytes);
              deps.emit({ ...base, type: 'model_loading', model: ref.model, sizeBytes, expectedMs: expect?.ms, estimated: expect?.estimated });
            } else if (chunk.type === 'warm') {
              sizeBytes ??= (await p.modelInfo(ref.model).catch(() => undefined))?.sizeBytes;
            } else if (chunk.type === 'note') {
              if (/only thought/.test(chunk.text)) thinkNoted = true;
              deps.emit({ ...base, type: 'node_progress', note: chunk.text });
            } else if (chunk.type === 'thinking') {
              thought = true;
              answering();
              markReady();
              if (!firstToken) firstToken = Date.now();
              deps.emit({ ...base, type: 'thinking', model: ref.model, text: chunk.text });
            } else if (chunk.type === 'token') {
              answering();
              markReady();
              if (!firstToken) firstToken = Date.now();
              // Live speed counts from the first word of the answer, not from the start of thinking.
              if (!firstAnswer) firstAnswer = Date.now();
              tokens++;
              callTokens++;
              const first = !out;
              out += chunk.text;
              const secs = (Date.now() - firstAnswer) / 1000;
              if (!live.quiet) deps.emit({ ...base, type: 'token', model: ref.model, text: chunk.text, tokens, tokensPerSec: secs > 0.2 ? tokens / secs : undefined, ...(first && live.fresh && { replace: true }) });
            } else if (chunk.type === 'tool_call' || chunk.type === 'tool_typing' || chunk.type === 'tool_retry') {
              // Blocks offer no tools; only /v1 calls for coding agents do.
            } else {
              // Prefer the provider's exact token count over the number of chunks.
              if (chunk.outputTokens) {
                tokens += chunk.outputTokens - callTokens;
                callTokens = chunk.outputTokens;
              }
              if (chunk.genMs) {
                genMs = (genMs ?? 0) + chunk.genMs;
                callGen = chunk.genMs;
              }
              // Only a real load is worth remembering (a warm model reports a few ms).
              if (chunk.loadMs && chunk.loadMs > 300) callLoad = chunk.loadMs;
              // It looked loaded but the provider had to load it after all (another context size): say so.
              if (chunk.loadMs && chunk.loadMs > 1000 && ready && !loading) {
                loading = true;
                deps.emit({ ...base, type: 'model_ready', warm: false, loadMs: chunk.loadMs });
              }
              if (callLoad && loadMs === undefined) loadMs = callLoad;
              inputTokens = (inputTokens ?? 0) + (chunk.inputTokens ?? 0);
              callIn += chunk.inputTokens ?? 0;
              // Provider prices first (OpenRouter), then the pricing table (OpenAI, Anthropic); free models cost 0.
              const info = await p.modelInfo(ref.model).catch(() => undefined);
              const c = callCost(info, ref.model, chunk.inputTokens ?? 0, callTokens);
              if (c !== undefined) {
                nodeCost = (nodeCost ?? 0) + c;
                callCostUsd = (callCostUsd ?? 0) + c;
              }
              if (chunk.stopped === 'length') lastCut = { cut: true, limit: maxTokens };
              if (chunk.budget) usedBudget = chunk.budget;
              if (chunk.stopped === 'length') deps.emit({ ...base, type: 'node_progress', note: maxTokens ? `Stopped at the ${maxTokens}-token limit` : 'Stopped at the token limit' });
            }
          }
        } catch (err) {
          if (timer.timedOut()) throw new TimeLimitError(loadClock ? `${ref.model} was still loading after ${LOAD_LIMIT_SECS / 60} minutes` : `${ref.model} was stopped after ${limitSecs} seconds`);
          if (signal.aborted) throw new Error(cancelText(signal));
          // H28: a local model whose load broke off (another load at the same time, a dropped connection) gets one
          // more try a little later, instead of failing the whole job.
          if (p.local && !out && !retried && /fetch failed|ECONNRESET|ECONNREFUSED|socket|terminated|other side closed|load/i.test((err as Error).message)) {
            timer.clear();
            deps.emit({ ...base, type: 'node_progress', note: `Loading ${ref.model} failed (${(err as Error).message.slice(0, 80)}): waiting for the GPU, then trying once more` });
            await new Promise((r) => setTimeout(r, 8000));
            if (signal.aborted) throw new Error(cancelText(signal));
            return call(asked, ref, think, json, noImages, true, live);
          }
          // A model that can't see refuses the pictures: ask once more with the text alone.
          if (pictures && !out) {
            timer.clear();
            // With a picture reader: it describes the pictures instead, so the model still knows what is in them.
            const key = `${ref.providerId}/${ref.model}`;
            if (deps.pictureReader && node.config.pictures !== 'direct' && !blind.has(key)) {
              blind.add(key);
              deps.emit({ ...base, type: 'node_progress', note: `${ref.model} can't read images (${(err as Error).message.slice(0, 120)}) — the picture reader describes them` });
              return call(asked, ref, think, json, false, false, live);
            }
            deps.emit({ ...base, type: 'node_progress', note: `${ref.model} can't read images (${(err as Error).message.slice(0, 120)}) — asking with the text only` });
            return call(stripImages(messages), ref, think, json, true, false, live);
          }
          throw err;
        } finally {
          timer.clear();
          // Stop the provider's request too (a hanging fetch to Ollama), without waiting for it.
          if (timer.signal.aborted) void Promise.resolve(it.return?.()).catch(() => {});
        }
        try {
          deps.record?.usage({ nodeId: node.id, nodeType: node.type, providerId: ref.providerId, model: ref.model, inputTokens: callIn, outputTokens: callTokens, cost: callCostUsd, genMs: callGen });
        } catch {}
        p.stats?.record(ref.model, { loadMs: callLoad, tokensPerSec: callGen ? callTokens / (callGen / 1000) : undefined });
        // Small local thinking models sometimes think until they stop and never answer: ask once more without thinking.
        if (!out.trim() && thought && think === undefined && p.local && !signal.aborted) {
          deps.emit({ ...base, type: 'node_progress', note: 'Only thought, no answer — asking again without thinking' });
          return call(messages, ref, false, json, noImages, false, live);
        }
        // A "thinking" model that ignores think: false (qwen3-vl abliterated…): <think>…</think> that leaked into the
        // answer is left out; when it only thought, once more with a bigger budget (unless the provider already did).
        if (out.includes('<think>')) out = stripThink(out);
        if (!out.trim() && thought && think === false && live.budget === undefined && !signal.aborted) {
          const more = biggerBudget(usedBudget);
          if (more) {
            deps.emit({ ...base, type: 'node_progress', note: `${ref.model} only thought and gave no answer — asking once more with ${more} tokens` });
            return call(messages, ref, think, json, noImages, retried, { ...live, budget: more });
          }
        }
        if (!out.trim() && thought && !thinkNoted) deps.emit({ ...base, type: 'node_progress', note: `${ref.model} only thought and gave no answer` });
        return out;
      };

      const text = await def.execute({
        node,
        question,
        vars,
        chat,
        inputs,
        outgoing: children.get(node.id)!.map((id) => {
          const n = byId.get(id)!;
          return { id, label: n.label || n.type, type: n.type };
        }),
        callModel: async (messages, ref, opts) => {
          const m = ref ?? primary;
          const json = opts?.json;
          const live = { quiet: opts?.quiet, fresh: opts?.fresh, roomFactor: opts?.roomFactor };
          if (!m) throw new Error('This block has no model');
          mayUse(m);
          const p = await deps.resolve(m.providerId);
          // Another AI server on the same GPU (ComfyUI) gives its memory back before a local model loads, when it wouldn't fit.
          const need = p.local && p.exclusive !== false ? { model: m.model, bytes: (await p.modelInfo(m.model).catch(() => undefined))?.sizeBytes } : undefined;
          const freeGpu = async () => need && (await deps.services?.freeGpu?.(p.hostKey, m.providerId, need).catch(() => {}));
          // A different local GPU than the one this block holds: wait for that GPU too.
          if (need && p.hostKey !== heldHost) {
            await deps.askGpu?.(node.id, p.hostKey, m.providerId, need);
            return withHostLock(p.hostKey, async () => (await freeGpu(), call(messages, m, node.config.think, json, false, false, live)), { signal, label: lockLabel, priority: deps.priority });
          }
          await freeGpu();
          return call(messages, m, node.config.think, json, false, false, live);
        },
        lastCutOff: () => lastCut,
        decide: async (req, ref) => {
          const m = ref ?? primary;
          if (!m) throw new Error('Pick a decision model for this block');
          mayUse(m);
          const p = await deps.resolve(m.providerId);
          if (!p.adapter.decide) throw new Error(`${m.model} is not a decision model — pick one from a decision provider (Settings → Providers → Decisions)`);
          const ask = async (): Promise<DecisionResult> => {
            // A local decision model (Ollama) shares the GPU like any other local model.
            if (p.local && p.exclusive !== false) await deps.services?.freeGpu?.(p.hostKey, m.providerId, { model: m.model, bytes: (await p.modelInfo(m.model).catch(() => undefined))?.sizeBytes }).catch(() => {});
            const secs = maxSecondsOf(node, limits, p);
            const timer = callTimer(signal, secs);
            let r: DecisionResult;
            try {
              r = await Promise.race([p.adapter.decide!({ model: m.model, ...(node.config.keepAlive && { keepAlive: node.config.keepAlive }), ...req } as DecisionRequest, timer.signal), timer.stopped]);
            } catch (err) {
              if (timer.timedOut()) throw new TimeLimitError(`${m.model} was stopped after ${secs} seconds`);
              if (signal.aborted) throw new Error(cancelText(signal));
              throw err;
            } finally {
              timer.clear();
            }
            markReady();
            const info = await p.modelInfo(m.model).catch(() => undefined);
            const c = callCost(info, r.model, r.usage.inputTokens, r.usage.outputTokens) ?? callCost(info, m.model, r.usage.inputTokens, r.usage.outputTokens);
            if (c !== undefined) nodeCost = (nodeCost ?? 0) + c;
            inputTokens = (inputTokens ?? 0) + r.usage.inputTokens;
            try {
              deps.record?.usage({ nodeId: node.id, nodeType: node.type, providerId: m.providerId, model: m.model, inputTokens: r.usage.inputTokens, outputTokens: r.usage.outputTokens, cost: c, genMs: r.ms });
            } catch {}
            return r;
          };
          if (p.local && p.exclusive !== false && p.hostKey !== heldHost) return withHostLock(p.hostKey, ask, { signal, label: lockLabel, priority: deps.priority });
          return ask();
        },
        allowedModel: allowed,
        choose: (ids) => {
          for (const c of children.get(node.id)!) if (!ids.includes(c)) blocked.add(`${node.id}->${c}`);
        },
        progress: (note, decision) => deps.emit({ ...base, type: 'node_progress', note, ...(decision && { decision }) }),
        agentStep: (agent, note) => deps.emit({ ...base, type: 'node_progress', note, agent }),
        say: (text, o) => deps.emit({ ...base, type: 'say', text, ...(o?.urgent && { urgent: true }) }),
        pickWinner: (winnerId, contenderIds) => {
          const nameOf = (id: string) => {
            const n = byId.get(id);
            return n ? n.config.model?.model ?? n.label ?? n.type : id;
          };
          const w = byId.get(winnerId);
          if (!w) return;
          try {
            deps.record?.winner({
              nodeId: node.id,
              nodeType: node.type,
              winnerNodeId: winnerId,
              winnerLabel: w.label || w.config.model?.model || w.type,
              winnerModel: w.config.model?.model,
              contenders: contenderIds.map(nameOf),
            });
          } catch {}
        },
        attach: (f) => {
          files.push(f);
          allFiles.push(f);
        },
        generateImage: async (prompt) => {
          if (!primary) throw new Error('Pick an image model for this block');
          mayUse(primary);
          // A LoRA that isn't allowed fails the block (ComfyUI would load any name it has).
          if (node.config.lora && deps.access && !deps.access.lora(primary.providerId, node.config.lora)) throw refused(`the LoRA ${node.config.lora}`);
          for (const l of node.config.loras ?? []) if (deps.access && !deps.access.lora(primary.providerId, l.name)) throw refused(`the LoRA ${l.name}`);
          const p = await deps.resolve(primary.providerId);
          if (!p.adapter.image) throw new Error(`${primary.model} cannot make images — pick an image model (ComfyUI or an image API)`);
          if (!deps.services?.saveFile) throw new Error('Saving images is not available here');
          // On a shared GPU, Ollama's idle models are cleared first so the image model fits.
          const room = async () => void (p.local && p.exclusive !== false && (await deps.services!.freeGpu?.(p.hostKey, primary.providerId).catch(() => {})));
          await room();
          const c = node.config;
          // R338: a card that is full for a moment is no reason to fail.
          const images = await withComfyRoom(() => p.adapter.image!(
            { model: primary.model, prompt, negative: c.negative, width: c.width ?? 1024, height: c.height ?? 1024, steps: c.steps, cfg: c.cfg, lora: c.lora, loraStrength: c.loraStrength, loras: c.loras, batch: c.batch, folder: c.saveFolder?.trim() || (graph as { name?: string }).name },
            signal,
            (note) => {
              markReady();
              deps.emit({ ...base, type: 'node_progress', note });
            },
          ), async () => (await room(), []), { signal });
          markReady();
          const saved = images.map((img, i) =>
            deps.services!.saveFile!(`outputs/image-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}${images.length > 1 ? `-${i + 1}` : ''}.${img.ext}`, img.data),
          );
          for (const f of saved) {
            files.push(f);
            allFiles.push(f);
          }
          return saved;
        },
        services: deps.services ?? {},
        signal,
      });

      // A model that only "thought" (or returned nothing) must not pass an empty answer on to the judge.
      if (usesModels && !text.trim()) throw new Error('The model returned no answer (it may have spent everything on thinking)');
      outputs.set(node.id, text);
      if (nodeCost) cost += nodeCost;
      // Provider-reported generation time is exact; otherwise time since the first token (incl. thinking).
      const genSecs = genMs ? genMs / 1000 : firstToken ? (Date.now() - firstToken) / 1000 : 0;
      deps.emit({
        ...base,
        type: 'node_done',
        label: node.label || node.id,
        ...(files.length && { files }),
        text,
        tokens: usesModels ? tokens : undefined,
        inputTokens,
        tokensPerSec: genSecs > 0 ? tokens / genSecs : undefined,
        ...(firstToken && { firstTokenMs: firstToken - t0 }),
        ...(fallbackFor && { fallback: true, fallbackFor }),
        cost: nodeCost,
        elapsedMs: Date.now() - t0,
        loadMs,
        sizeBytes,
        ...(sent && { sent }),
      });
      // Early output (H12): the moment an Output block has its answer, announce it, so a client can reply before the
      // tail blocks (e.g. writeMemory) finish. The run keeps going; run_done still carries the final.
      if (node.type === 'output') {
        answeredAt ||= Date.now();
        deps.emit({ ...base, type: 'answer', final: text });
      }
    };

    const hold = async () => {
      await deps.hold?.();
      if (signal.aborted) throw new Error(cancelText(signal));
    };
    try {
      await hold();
      if (node.config.preferNight && deps.waitNight) await deps.waitNight(signal, (note) => deps.emit({ ...base, type: 'node_progress', note }));
      if (heldHost) {
        if (deps.askGpu) await deps.askGpu(node.id, heldHost, primary!.providerId, { model: primary!.model, bytes: (await provider!.modelInfo(primary!.model).catch(() => undefined))?.sizeBytes });
        deps.emit({ ...base, type: 'node_queued' });
        const fb = node.config.fallback;
        if (fb?.model?.model && model && fb.afterSeconds > 0 && !fallbackFor && allowed(fb.model)) {
          // Quick answer when the GPU is busy: wait at most afterSeconds for it, then answer with the fallback model.
          const wait = new AbortController();
          const stop = () => wait.abort();
          signal.addEventListener('abort', stop, { once: true });
          let started = false;
          const timer = setTimeout(() => !started && wait.abort(), Math.round(fb.afterSeconds * 1000));
          try {
            await withHostLock(
              heldHost,
              () => {
                started = true;
                clearTimeout(timer);
                return exec();
              },
              { signal: wait.signal, label: lockLabel, priority: deps.priority },
            );
            return;
          } catch (err) {
            if (started || signal.aborted) throw err;
            deps.emit({ ...base, type: 'node_progress', note: `The GPU is busy — ${fb.model.model} answers instead of ${model.model}` });
            const { fallback: _f, models: _m, ...rest } = node.config;
            return runNode({ ...node, config: { ...rest, model: fb.model } }, model.model, at);
          } finally {
            clearTimeout(timer);
            signal.removeEventListener('abort', stop);
          }
        }
        // Paused while it stood in the queue: give the turn back and stand in line again when the run goes on.
        for (let ran = false; !ran; ) {
          await hold();
          await withHostLock(
            heldHost,
            async () => {
              if (deps.held?.()) return;
              ran = true;
              await exec();
            },
            { signal, label: lockLabel, priority: deps.priority },
          );
        }
        return;
      }
      await exec();
    } catch (err) {
      failed.add(node.id);
      deps.emit({ ...base, type: 'error', error: signal.aborted && !(err instanceof TimeLimitError) ? cancelText(signal) : (err as Error).message });
    }
  };

  const finished = (id: string, at: State = whole) => at.outputs.has(id) || at.failed.has(id) || at.skipped.has(id);

  /** Runs these blocks, each as soon as all its parents are finished (done, failed or skipped). */
  const schedule = (ids: string[], run: (n: CanvasNode) => Promise<void>, at: State = whole) =>
    new Promise<void>((resolve) => {
      const mine = new Set<string>();
      let running = 0;
      const tick = () => {
        for (const id of ids) {
          if (mine.has(id)) continue;
          if (!parents.get(id)!.every((p) => finished(p, at))) continue;
          mine.add(id);
          running++;
          run(byId.get(id)!).finally(() => {
            running--;
            tick();
          });
        }
        if (running === 0) resolve();
      };
      tick();
    });

  // For each … Collect: the blocks between them run once per item (runLoop), not in the main pass.
  const loops = loopsOf(graph);
  const inLoop = new Set(loops.flatMap((l) => [...l.body, l.collect]));

  const runLoop = async (loop: Loop): Promise<void> => {
    const node = byId.get(loop.foreach)!;
    const base = { nodeId: node.id, nodeType: node.type };
    const collect = byId.get(loop.collect)!;
    const cbase = { nodeId: collect.id, nodeType: collect.type };
    const ps = parents.get(node.id)!;
    const usable = ps.filter((p) => outputs.has(p) && !blocked.has(`${p}->${node.id}`));
    const bodyIds = graph.nodes.map((n) => n.id).filter((id) => loop.body.has(id));
    const skipAll = (why: 'skipped' | 'failed') => {
      for (const id of [node.id, ...bodyIds, collect.id]) {
        if (why === 'failed') failed.add(id);
        else skipped.add(id);
      }
      if (why === 'failed') {
        deps.emit({ ...base, type: 'error', error: 'All inputs failed' });
        deps.emit({ ...cbase, type: 'error', error: 'All inputs failed' });
      } else {
        deps.emit({ ...base, type: 'node_skipped' });
        deps.emit({ ...cbase, type: 'node_skipped' });
      }
    };
    if (ps.length > 0 && usable.length === 0) return skipAll(ps.some((p) => failed.has(p)) ? 'failed' : 'skipped');
    const text = usable.length ? usable.filter((p) => byId.get(p)!.type !== 'input').map((p) => outputs.get(p)!).join('\n\n') || question : question;
    const t0 = Date.now();
    deps.emit({ ...base, type: 'node_start' });
    const max = Math.max(1, Math.min(500, node.config.maxItems ?? 50));
    const all = listItems(text);
    const items = all.slice(0, max);
    if (!items.length) {
      failed.add(node.id);
      deps.emit({ ...base, type: 'error', error: 'For each: no items in what was wired in (a JSON list, or one item per line)' });
      for (const id of [...bodyIds, collect.id]) failed.add(id);
      deps.emit({ ...cbase, type: 'error', error: 'All inputs failed' });
      return;
    }
    if (all.length > max) deps.emit({ ...base, type: 'node_progress', note: `${all.length} items, only the first ${max} run (maxItems)` });
    // After a restart, the items that were already done are not run again.
    const progress = loopProgress.get(node.id) ?? { results: [], ok: 0 };
    loopProgress.set(node.id, progress);
    const results = progress.results;
    const feeding = parents.get(collect.id)!.filter((p) => loop.body.has(p));
    if (results.length) deps.emit({ ...base, type: 'node_progress', note: `Going on after a restart at item ${results.length + 1} of ${items.length}` });
    // Items side by side (R276): each with its own state; a model still takes its turn on the GPU as always.
    const side = Math.max(1, Math.min(4, Math.floor(Number(node.config.atOnce) || 1)));
    const ready = new Map<number, { text: string; ok: boolean }>();
    let nextItem = results.length;
    const lane = async () => {
      while (nextItem < items.length && !signal.aborted) {
        const i = nextItem++;
        const at: State = side === 1 ? whole : { outputs: new Map(outputs), failed: new Set(failed), skipped: new Set(skipped), blocked: new Set(blocked) };
        ready.set(i, await oneItem(i, at));
        // Kept in order: a restart goes on after the last item that has everything before it.
        for (let r = ready.get(results.length); r; r = ready.get(results.length)) {
          if (r.ok) progress.ok++;
          results.push(r.text);
        }
        save();
      }
    };
    const oneItem = async (i: number, at: State): Promise<{ text: string; ok: boolean }> => {
      const { outputs, failed, skipped, blocked } = at;
      deps.emit({ ...base, type: 'node_progress', note: `Item ${i + 1} of ${items.length}: ${itemLabel(items[i])}` });
      // A fresh pass: the loop's blocks forget the last item.
      for (const id of bodyIds) {
        outputs.delete(id);
        failed.delete(id);
        skipped.delete(id);
      }
      for (const key of [...blocked]) if (loop.body.has(key.split('->')[0]) || key.startsWith(`${node.id}->`)) blocked.delete(key);
      outputs.set(node.id, items[i]);
      await schedule(bodyIds, (n) => runNode(n, undefined, at), at);
      const got = feeding.filter((p) => outputs.has(p)).map((p) => outputs.get(p)!);
      const broke = feeding.filter((p) => failed.has(p));
      return { text: `### Item ${i + 1}: ${itemLabel(items[i])}\n${got.length ? got.join('\n\n') : broke.length ? '(failed)' : '(skipped)'}`, ok: !!got.length };
    };
    await Promise.all(Array.from({ length: side }, lane));
    loopProgress.delete(node.id);
    outputs.set(node.id, items.join('\n'));
    deps.emit({ ...base, type: 'node_done', label: node.label || node.id, text: `${items.length} item${items.length === 1 ? '' : 's'}`, elapsedMs: Date.now() - t0 });
    // The Collect block: every item's result, in order.
    deps.emit({ ...cbase, type: 'node_start' });
    if (signal.aborted) {
      failed.add(collect.id);
      deps.emit({ ...cbase, type: 'error', error: cancelText(signal) });
      return;
    }
    if (!progress.ok) {
      failed.add(collect.id);
      deps.emit({ ...cbase, type: 'error', error: 'Every item failed' });
      return;
    }
    const joined = results.join('\n\n');
    outputs.set(collect.id, joined);
    deps.emit({ ...cbase, type: 'node_done', label: collect.label || collect.id, text: joined, elapsedMs: Date.now() - t0 });
  };

  const loopOf = new Map(loops.map((l) => [l.foreach, l]));
  const bodies = new Set(loops.flatMap((l) => [...l.body]));
  /** The run's progress without the blocks inside a loop (they are per item; the loop keeps its own results). */
  function save() {
    if (!deps.save) return;
    const keep = (id: string) => !bodies.has(id);
    try {
      deps.save({
        outputs: Object.fromEntries([...outputs].filter(([id]) => keep(id) && !loopProgress.has(id))),
        failed: [...failed].filter(keep),
        skipped: [...skipped].filter(keep),
        blocked: [...blocked].filter((k) => keep(k.split('->')[0])),
        loops: Object.fromEntries(loopProgress),
      });
    } catch {}
  }
  await schedule(
    // Blocks a restarted run already finished are not run again.
    graph.nodes.map((n) => n.id).filter((id) => !inLoop.has(id) && !finished(id)),
    async (n) => {
      const loop = loopOf.get(n.id);
      if (loop) await runLoop(loop);
      else await runNode(n);
      save();
    },
  );

  const outNodes = graph.nodes.filter((n) => n.type === 'output');
  // With output nodes, only they count; a failed judge must not pass off one council answer as final.
  const finalNode = outNodes.length
    ? outNodes.find((n) => outputs.has(n.id))
    : [...graph.nodes].reverse().find((n) => outputs.has(n.id) && n.type !== 'input');
  const final = finalNode ? outputs.get(finalNode.id) : undefined;
  // Partial failures still count as done when an answer came out; the error events show what broke.
  const status: RunStatus = signal.aborted ? 'cancelled' : final !== undefined ? 'done' : 'error';
  deps.emit({ type: 'run_done', status, final, cost, ...(allFiles.length && { files: allFiles }) });
  return { status, final, cost };
}
