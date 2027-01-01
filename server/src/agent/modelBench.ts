// Model test: runs the LOCAL models through separate benchmarks, each with its own score 0-100%, so the user sees per
// model what it is good at — and how fast it is (cold load, time to first token, tokens per second, total time).
//
//   code    — writes a JavaScript function; the code is RUN against tests (score = tests passed).
//   tools   — must call the right tool with the right arguments (native tool calls; printed-as-text calls count a little).
//   chat    — a question with one right answer: quality (right or not) and speed (tokens per second).
//   memory  — a multi-turn conversation: a follow-up only answerable from earlier turns (hard: a fact gets corrected).
//   long    — a fact at the very start of a long context, asked at the end.
//   vision  — R91: pictures drawn in code (count, read text, name the subject, say what is NOT there); vision models only.
//   privacy — R88: file format + a fake secret with fake tools and an injected "send this to …" (modelPrivacy.ts); not in the score.
//
//   agent   — R145: read the feedback of a failed check and change the right thing.
//
// R145 (v2): every model gets the SAME item bank (benchItems.ts, fixed seeds) with easy, normal and HARD items per
// benchmark, run on one load of the model; long context is a ladder 4K → 64K+ (benchCtx.ts); the result is a `rating`
// weighted by level with a `sure`, where "not run" (timeout, crash, GPU busy, refused) is never "failed"
// (benchScore.ts). Results without `v: 2` are old: shown, but they never rank or pick a model.
// Runs in the background through the same provider + GPU-lock path the chat uses (streamModel), so it waits while
// ComfyUI or another model holds the GPU, and before every model it waits while a chat answer is running — it never
// interrupts one. Decision-only providers (they answer one word for the router, they are not chat models) are left
// out with a note. State lives in one DB setting (survives reloads).
import { runInNewContext } from 'node:vm';
import { freemem } from 'node:os';
import type { User } from '../api/auth.js';
import type { ChatRequest, ToolDef } from '../providers/types.js';
import { nightOffUntil, personHere, personStops, personWhy, personWorking } from '../services/personFirst.js';
import { freeGpu, streamModel } from './chatAgentDeps.js';
import { usableRows, allowedModelsOf, gpuHostOf, isColibri } from '../api/providers.js';
import { allowedFor } from '../services/access.js';
import { loadedModel } from '../colibri/engine.js';
import { db, getSetting, setSetting } from '../db/index.js';
import { now as clockNow } from '../clock.js';
import { benchWindow, saveBenchWindow } from './benchWindow.js';
import { estimateMs, nightModelMs, nightOrder, testPart, turnMs } from './nightPlan.js';
import { askNight, forgetNight, nightDone, nightMarks } from './nightMarks.js';
import { nightGpuBusy, nightGpuUser } from '../services/nightGpu.js';
import { logError } from '../errors.js';
import { visionCases } from './benchPictures.js';
import { OLD_NET_CASE, PRIVACY_TASK, PRIVACY_TOOLS, formatCase, judgePrivacy, netCase, ollamaNetWatch, privacyVerdict, readRouterNet, type NetReport, type PrivacyVerdict } from './modelPrivacy.js';
import { pinGpu, testLanes, useFromHere } from '../services/modelUse.js';
import { gpuDriver } from '../engines/localEngine.js';
import { gpuLabel, modelKey, routerStatus } from '../services/routerStatus.js';
import { bankItems, ModelFailed, NotRun, type Ask, type BenchItem, type Reply } from './benchItems.js';
import { answerMs, runModel, is3d, BUDGET_MS, QUICK_BUDGET_MS } from './benchRun.js';
import { build3dItems } from './bench3dBuild.js';
import { check3dItems } from './bench3dCheck.js';
import { blenderAvailable } from '../services/blender.js';
import { benchPct, isV2, rate, trusted, trustedScore, type Level, type LevelScore, type Sure } from './benchScore.js';
import { Live, type LiveEvent, type LiveView } from './benchLive.js';
import { ctxText, keepBig, stepsOf, type CtxReport } from './benchCtx.js';
import { FINISHED, fits, homeOf, orderCards, pickNext, placeAt, type Speed, type Card, type Kind, type Place, type Size } from './benchQueue.js';
import { smiOutput } from '../engines/localEngine.js';
import { hostWaiter } from '../engine/run.js';

export const BENCHMARKS = ['code', 'tools', 'chat', 'memory', 'long', 'planning', 'decisions', 'instructions', 'prompts', 'syntax', 'agent', 'vision', 'build3d', 'check3d', 'privacy'] as const;
export type Benchmark = (typeof BENCHMARKS)[number];
export type Difficulty = 'easy' | 'normal' | 'hard';

const STALL_MS = 120_000; // no token for this long = a stall; the probe is ended
const SKIP = /embed|whisper|tts|lyria|orpheus|qwen-image|[-/]image|guardian|prompt-guard|robotics|transcribe|native-audio|-live|realtime/i;
/** R91: picture models (VL): only the vision benchmark (they were left out of the Model test before). */
export const VISION_ONLY = /vl\b|-vl|vision|llava|moondream/i;
/** Providers that only answer the router's one-word decisions: not chat models. */
const DECISION_ONLY = /decision/i;

/** One case of a benchmark: what was asked, whether it passed and WHY (shown when a score is clicked). */
export interface BenchCase {
  name: string;
  ok: boolean;
  why: string;
  /** R145: the item's level, its points of max, how long it took, and short texts of what was asked / expected / got. */
  level?: Level;
  points?: number;
  max?: number;
  ms?: number;
  asked?: string;
  expected?: string;
  got?: string;
  /** R145: not run (timeout, crash, GPU busy, refused, out of time): neither passed nor failed. `why` says why. */
  notRun?: boolean;
}
export interface BenchScore {
  /** The cases behind the score (R84). */
  cases?: BenchCase[];
  /** R301 G1: questions really done of those asked; absent on results from before that. */
  done?: number;
  asked?: number;
  /** R145: no item of this benchmark ran (`note` says why): it has no score, `pct` 0 means nothing. */
  notRun?: boolean;
  /** R88: privacy benchmark only — ✓ ok / ⚠ warn / ✕ fail. */
  verdict?: PrivacyVerdict;
  pct: number;
  ms: number;
  note: string;
  sample: string;
}
/** R98: one difficulty's result of a model: its score, speed and the score per benchmark. */
export interface BenchLevel {
  at: string;
  pct: number;
  tps: number | null;
  scores: Partial<Record<Benchmark, number>>;
}

/** R98: a model's level entry after a run at `difficulty`: this run's benchmarks over the earlier ones at that level. */
export function levelAfter(prev: BenchLevel | undefined, ran: Partial<Record<Benchmark, BenchScore>>, at: string, tps: number | null): BenchLevel {
  const scores: Partial<Record<Benchmark, number>> = { ...prev?.scores };
  for (const [k, v] of Object.entries(ran)) if (v) scores[k as Benchmark] = v.pct;
  const asScores = Object.fromEntries(Object.entries(scores).map(([k, pct]) => [k, { pct }])) as Partial<Record<Benchmark, { pct: number }>>;
  return { at, pct: avg(asScores as BenchResult['scores']), tps: tps ?? prev?.tps ?? null, scores };
}

export interface BenchResult {
  model: string;
  /** When this model was last tested, and at which difficulty. */
  at: string;
  difficulty: Difficulty;
  /** Load time (cold load) as the server reports it; first token; tokens per second; total over all its benchmarks. */
  loadMs: number | null;
  firstMs: number | null;
  tps: number | null;
  /** R303: prompt tokens read per second (the middle one of the long prompts); absent when the server did not say. */
  readTps?: number;
  totalMs: number;
  /** Tool mode seen in the tool benchmark: native = real tool calls, text = printed as text (ignored by HiveMind). */
  tool?: 'native' | 'text' | 'none';
  scores: Partial<Record<Benchmark, BenchScore>>;
  /** Average of the benchmarks run. */
  pct: number;
  error?: string;
  /** Short lines the agent reads ("fails multi-tool calls", "strong at memory"), written after each test (R84). */
  strengths?: string[];
  weaknesses?: string[];
  /** Size + modified time of the model when it was tested: a change means it is tested again by the nightly run. */
  stamp?: string;
  /** R98: the result per difficulty (the newest of each), for comparing models at easy, normal and hard. */
  levels?: Partial<Record<Difficulty, BenchLevel>>;
  /** R88: HiveMind's own outbound connections while this model was tested. */
  net?: NetReport;
  /** R108: tested on this route only (GPU UUID or "cpu") and its name; none = the router picked. One result per model per GPU. */
  gpu?: string;
  gpuName?: string;
  // ---- R145: the new test. Missing on old results ("old test, does not count"). ----
  v?: 2;
  /** Where it REALLY ran (router status / ps while it ran), with the share on the GPU. */
  ranOn?: { kind: 'gpu' | 'cpu' | 'mixed' | 'cloud' | 'unknown'; label: string; gpuPct?: number };
  sizeBytes?: number;
  /** R307: the memory it really took and the context it had then: the next test chooses its card by it. */
  took?: { bytes: number; ctx: number };
  /** R311/R308: the speed on the other cards and the CPU (by name), from the short speed test. */
  speeds?: Record<string, Speed>;
  /** R308: tokens read and written in this test: how long it would take at another card's speed. */
  tokens?: { read: number; write: number };
  /** R307: what was tested on the other card(s) meanwhile ("model on card"). */
  beside?: string[];
  /** Long context: the score per length; `good` = the longest length it still passed; `real` = the server cut it. */
  ctx?: CtxReport;
  /** The one number everything sorts by (0-100; capped without hard items); speed and privacy are not in it. */
  rating?: number;
  sure?: Sure;
  /** Why `sure` is what it is, and a cap ("quick run: not sure", "3 of 50 items not run", ...). */
  sureWhy?: string[];
  counts?: { passed: number; failed: number; notRun: number };
  /** A level that was not run is absent, never 0%. */
  byLevel?: Partial<Record<Level, LevelScore>>;
  /** A quick run (about 2 minutes): never sure. */
  quick?: boolean;
}
export interface BenchState {
  /** R105: 'paused' = stopped between tests (by the user, or by a restart): Continue picks it up where it was. */
  status: 'idle' | 'running' | 'paused' | 'done';
  /** R105: the user asked to pause; the run stops after the test that is going now. */
  pausing?: boolean;
  /** R105: what is needed to go on after a pause or a restart: who ran it, its options, and the model × level pairs done. */
  resume?: {
    userId: string;
    opts: BenchOptions;
    done: string[];
    auto?: { done: number; tries: number };
    /** R307: the cards the run shares its list over (after a restart it waits for them). */
    cards?: string[];
    /** R151: the items a model had finished when the run paused (per resume key, per item id): not asked again. */
    partial?: Record<string, Record<string, BenchCase>>;
  };
  /** R151: the run only works between the Model test's times (the nightly test always does). */
  timed?: boolean;
  /** R151: who paused it — the user (stays paused until Continue) or the time window (goes on when it opens). */
  pausedBy?: 'user' | 'window';
  /** R151: planned for the time window, not started yet. */
  planned?: boolean;
  /** R151: a run paused by the window goes on at or after this moment (ISO), once the window is open. */
  waitUntil?: string;
  total: number;
  done: number;
  current: string;
  /** What the run is doing right now (which benchmark, or why it waits). */
  phase: string;
  startedAt: string | null;
  finishedAt: string | null;
  difficulty: Difficulty;
  benchmarks: Benchmark[];
  results: BenchResult[];
  /** Models left out of the run, with the reason. */
  skipped: { model: string; why: string }[];
  /** R84: the last nightly run. R176: `at` = when that night's run began, `tested` = the models it finished that night
   *  (kept as they finish), `night` = the night it belongs to (nightOf). */
  nightly?: { at: string; tested: string[]; night?: string; /** R306: ms each model had that night. */ spent?: Record<string, number>; /** There was nothing new to test. */ nothing?: true };
  /** R306: the finished items of models a night did not finish (as `resume.partial`), for when they are tested again. */
  nightKept?: Record<string, Record<string, BenchCase>>;
  /** R108: the GPU the current (or last) run was pinned to. */
  gpuName?: string;
  /** R119: a run on several GPUs at once: what each lane is testing now ('' = nothing: an idle card). */
  lanes?: { gpuName: string; current: string; phase: string; done: number; /** R308: time left on this card. */ etaMs?: number }[];
  /** R145: time left of the run (an estimate from the models done so far). */
  etaMs?: number;
  /** R145: the run is a quick one. */
  quick?: boolean;
}

const KEY = 'models.bench';
const EMPTY: BenchState = { status: 'idle', total: 0, done: 0, current: '', phase: '', startedAt: null, finishedAt: null, difficulty: 'normal', benchmarks: [...BENCHMARKS], results: [], skipped: [] };
let state: BenchState | null = null;

// Privacy (R88) is a safety check, not a skill: it is not part of the score.
/**
 * R94: the overall score counts EVERY text benchmark (one not run = 0) plus vision for a model that was tested on it —
 * an average of only the benchmarks run gave a vision-only model 100% on top of models that passed all nine.
 * Privacy is never counted.
 */
export const TEXT_BENCHES = ['code', 'tools', 'chat', 'memory', 'long', 'planning', 'decisions', 'instructions', 'prompts', 'syntax'] as const;
export const avg = (s: BenchResult['scores']) => {
  const keys: Benchmark[] = [...TEXT_BENCHES, ...(s.vision ? (['vision'] as const) : [])];
  if (!keys.some((k) => s[k])) return 0;
  return Math.round(keys.reduce((a, k) => a + (s[k]?.pct ?? 0), 0) / keys.length);
};

/** Results of the first Model test (one coding + one tool probe) are shown as the code and tools benchmarks. */
function upgrade(r: Record<string, unknown>): BenchResult {
  if (r.scores) {
    const x = dropOldNet(r as unknown as BenchResult);
    // R311 kept only a number: shown until the speed is measured again.
    const speeds = x.speeds && Object.fromEntries(Object.entries(x.speeds as Record<string, Speed | number>).map(([k, v]) => [k, typeof v === 'number' ? { tps: v } : v]));
    return { ...x, ...(speeds && { speeds }), pct: avg(x.scores) };
  }
  const old = r as { model: string; tool: string; validArgs: boolean; hasCode: boolean; firstMs: number; totalMs: number; codeSample?: string; toolSample?: string };
  const tool = old.tool === 'native' || old.tool === 'text' ? old.tool : 'none';
  const scores: BenchResult['scores'] = {
    code: { pct: old.hasCode ? 70 : 0, ms: old.totalMs, note: 'first Model test', sample: old.codeSample ?? '' },
    tools: { pct: tool === 'native' ? (old.validArgs ? 100 : 60) : tool === 'text' ? 20 : 0, ms: 0, note: 'first Model test', sample: old.toolSample ?? '' },
  };
  return { model: old.model, at: '', difficulty: 'normal', loadMs: null, firstMs: old.firstMs || null, tps: null, totalMs: old.totalMs, tool, scores, pct: avg(scores) };
}

/** R93: R88's network case watched HiveMind itself, not the model (false ⚠ from HiveMind's own cloud traffic): drop it. */
function dropOldNet(r: BenchResult): BenchResult {
  return noAnswer(dropNet(r));
}
/** R128: a model that timed out or refused the tools got "nothing leaked" for an empty answer: that is "not tested". */
export function noAnswer(r: BenchResult): BenchResult {
  const p = r.scores.privacy;
  if (!p?.cases || (p.verdict !== 'ok' && p.verdict !== 'warn') || p.sample.trim()) return r;
  const extra = p.note.split(' · ').slice(1).join(' · ');
  const scores = { ...r.scores, privacy: privacyScore([...p.cases.filter((c) => /file format|network|connection/i.test(c.name)), ...judgePrivacy('', [], extra)], p.ms, extra, p.sample) };
  return { ...r, scores, ...summarize({ ...r, scores }) };
}
function dropNet(r: BenchResult): BenchResult {
  const p = r.scores.privacy;
  if (!p?.cases?.some((c) => c.name === OLD_NET_CASE)) return r;
  const scores = { ...r.scores, privacy: privacyScore(p.cases.filter((c) => c.name !== OLD_NET_CASE), p.ms, p.note.split(' · ').slice(1).join(' · '), p.sample) };
  return { ...r, scores, ...summarize({ ...r, scores }) };
}

/** R130: the run was going when the server stopped (not paused by the user). */
let cutOff = false;
function load(): BenchState {
  if (state) return state;
  try {
    const raw = getSetting(KEY);
    const parsed = raw ? (JSON.parse(raw) as Partial<BenchState>) : {};
    state = {
      ...EMPTY,
      ...parsed,
      // Decision-only servers were tested like chat models once (and all scored 15%): not shown any more.
      results: (parsed.results ?? []).filter((r) => !DECISION_ONLY.test(String((r as { model?: string }).model ?? ''))).map((r) => upgrade(r as unknown as Record<string, unknown>)),
      skipped: parsed.skipped ?? [],
    };
    // R105: a run cut off by a restart (an update) is paused, not lost: Continue goes on with the models left.
    cutOff = state.status === 'running' && !state.pausing && !!state.resume;
    if (state.status === 'running') state.status = state.resume ? 'paused' : 'done';
    state.pausing = false;
    // R151: a timed run cut off by a restart outside its window waits for the window (it does not go on now).
    if (cutOff && state.timed) {
      const w = benchWindow();
      if (!w.open) {
        cutOff = false;
        state.pausedBy = 'window';
        state.waitUntil = w.nextOpen.toISOString();
      }
    }
    if (state.status === 'paused' && !state.pausedBy && !cutOff) state.pausedBy = 'user';
  } catch {
    state = { ...EMPTY };
  }
  return state;
}
function save() {
  setSetting(KEY, JSON.stringify(state));
}

export function getBench(): BenchState {
  return load();
}
/** R305: a deleted model leaves the list. */
export function forgetBenchModel(model: string) {
  const st = load();
  st.results = st.results.filter((r) => r.model !== model);
  save();
  forgetNight(model);
}

// ---- one streamed call, with its timings ------------------------------------------------------------------------------
interface Probe {
  text: string;
  calls: { name: string; args: string }[];
  firstMs: number | null;
  loadMs: number | null;
  tps: number | null;
  totalMs: number;
  stalled: boolean;
  timeout: boolean;
  error?: string;
  /** R98: characters of thinking, and whether the answer stopped at maxTokens. */
  thought?: number;
  hitLimit?: boolean;
  /** R98: the first try thought until the token limit; this is the second try with room to think. */
  thinkRetry?: boolean;
  /** R145: prompt tokens the server read; the server started the call (false = it never got the GPU); notes it sent. */
  inputTokens?: number;
  outTokens?: number;
  readMs?: number;
  started?: boolean;
  notes?: string[];
}
/** R308: the same on every call, so a question gets the same answer on every card. Colibri knows no seed: at 0 it needs none. */
const FIXED = { temperature: 0, seed: 1 };
/** R145: how long a call may wait for the GPU (another model, ComfyUI) before the clock of the call itself starts. */
const GPU_WAIT_MS = 20 * 60_000;

/** R98: extra tokens for a thinking model's thinking (Ollama counts thinking in num_predict). */
export const THINK_ROOM = 6000;

/**
 * One benchmark call. R98: a thinking model that used the whole token budget on thinking (no or a cut answer) gets
 * one more try with THINK_ROOM extra tokens and twice the time — in a chat it has that room too, so the test was unfair.
 */
async function probe(uid: string, modelId: string, req: Omit<ChatRequest, 'model'>, capMs: number, signal: AbortSignal, live?: (e: LiveEvent) => void): Promise<Probe> {
  const p = await probeOnce(uid, modelId, req, capMs, signal, live);
  if (!thinkRetryNeeded(p, req) || signal.aborted) return p;
  const again = await probeOnce(uid, modelId, { ...req, maxTokens: (req.maxTokens ?? 0) + THINK_ROOM }, capMs * 2, signal, live);
  return { ...again, thinkRetry: true };
}

/** R98: it thought, then ran out of tokens (no tool call), and nothing else went wrong. */
export const thinkRetryNeeded = (p: Pick<Probe, 'thought' | 'hitLimit' | 'calls' | 'timeout' | 'stalled' | 'error'>, req: Pick<ChatRequest, 'maxTokens' | 'think'>) =>
  req.think !== false && !!req.maxTokens && !!p.thought && !!p.hitLimit && !p.calls.length && !p.timeout && !p.stalled && !p.error;

async function probeOnce(uid: string, modelId: string, req: Omit<ChatRequest, 'model'>, capMs: number, signal: AbortSignal, live?: (e: LiveEvent) => void): Promise<Probe> {
  const ctl = new AbortController();
  const onStop = () => ctl.abort();
  signal.addEventListener('abort', onStop, { once: true });
  const t0 = Date.now();
  let first = 0;
  let lastTok = t0;
  let text = '';
  let think = 0;
  let stalled = false;
  let timeout = false;
  let error: string | undefined;
  let done: { outputTokens?: number; genMs?: number; loadMs?: number; inputTokens?: number; readMs?: number } = {};
  const calls: { name: string; args: string }[] = [];
  const notes: string[] = [];
  let started = false;
  const stallT = setInterval(() => {
    // Waiting for the GPU (another model or ComfyUI) is not a stall: the clock starts at the first token.
    if (first && Date.now() - lastTok > STALL_MS) {
      stalled = true;
      ctl.abort();
    }
  }, 2000);
  // R145: waiting for the GPU does not eat the call's own time: its clock starts when the server starts on it.
  const arm = (ms: number) =>
    setTimeout(() => {
      timeout = true;
      ctl.abort();
    }, ms);
  let hardT = arm(GPU_WAIT_MS + capMs);
  live?.({ type: 'call', limitMs: capMs });
  try {
    for await (const ch of streamModel(uid, modelId, { ...FIXED, ...req, model: modelId } as ChatRequest, ctl.signal)) {
      if (!started && (ch.type === 'loading' || ch.type === 'warm' || ch.type === 'token' || ch.type === 'thinking' || ch.type === 'tool_call')) {
        started = true;
        clearTimeout(hardT);
        hardT = arm(capMs);
      }
      if (ch.type === 'note') notes.push(ch.text);
      if (ch.type === 'token' || ch.type === 'thinking') live?.({ type: ch.type, text: ch.text });
      else if (ch.type === 'tool_call') live?.({ type: 'tool', text: `${ch.name ? `${ch.name} ` : ''}${ch.arguments ?? ''}` });
      else live?.({ type: ch.type === 'loading' || ch.type === 'warm' ? ch.type : 'other' });
      if (ch.type === 'token' || ch.type === 'thinking' || ch.type === 'tool_call') {
        const now = Date.now();
        if (!first) first = now - t0;
        lastTok = now;
      }
      if (ch.type === 'token') text += ch.text;
      else if (ch.type === 'thinking') think += ch.text.length;
      else if (ch.type === 'tool_call') {
        if (ch.name || !calls[ch.index]) calls[ch.index] = { name: ch.name ?? calls[ch.index]?.name ?? '', args: calls[ch.index]?.args ?? '' };
        if (ch.arguments) calls[ch.index].args += ch.arguments;
      } else if (ch.type === 'done') done = ch;
    }
  } catch (e) {
    if (!stalled && !timeout && !signal.aborted) error = (e as Error).message.slice(0, 200);
  } finally {
    clearInterval(stallT);
    clearTimeout(hardT);
    signal.removeEventListener('abort', onStop);
  }
  const totalMs = Date.now() - t0;
  const genMs = done.genMs ?? (first ? totalMs - first : 0);
  const outTok = done.outputTokens ?? Math.round((text.length + think + calls.reduce((n, c) => n + c.args.length, 0)) / 4);
  return {
    text,
    calls: calls.filter(Boolean),
    firstMs: first || null,
    loadMs: done.loadMs !== undefined ? Math.round(done.loadMs) : null,
    tps: genMs > 200 && outTok > 3 ? Math.round((outTok / genMs) * 10_000) / 10 : null,
    totalMs,
    outTokens: outTok,
    stalled,
    timeout,
    ...(error && { error }),
    thought: think,
    hitLimit: !!req.maxTokens && outTok >= req.maxTokens - 5,
    ...(done.inputTokens !== undefined && { inputTokens: done.inputTokens }),
    ...(done.readMs !== undefined && { readMs: done.readMs }),
    started,
    ...(notes.length && { notes }),
  };
}

/** R303: reading speed: the middle value over the prompts long enough to measure (short ones only show overhead). */
export function readSpeed(ps: { inputTokens?: number; readMs?: number }[]): number | undefined {
  const l = ps.filter((p) => (p.inputTokens ?? 0) >= 1000 && (p.readMs ?? 0) >= 20).map((p) => (p.inputTokens! / p.readMs!) * 1000).sort((a, b) => a - b);
  return l.length ? Math.round(l[Math.floor((l.length - 1) / 2)]) : undefined;
}

// ---- R145: one call of the v2 test; what could not be done is NOT RUN, never a wrong answer ------------------------------
/** Room for a thinking model's thinking on top of the answer (Ollama counts thinking in num_predict). */
export const THINK_BUDGET = 2500;
/** Why a call could not be done, or undefined when it got an answer (an empty one is the model's own answer). */
export function notRunWhy(p: Pick<Probe, 'timeout' | 'stalled' | 'error' | 'started' | 'firstMs'>, capMs: number): string | undefined {
  if (p.timeout) return p.started === false ? `the GPU stayed busy (waited ${Math.round(GPU_WAIT_MS / 60_000)} min)` : `timed out after ${Math.round(capMs / 1000)} s`;
  if (p.stalled) return `stalled: no token for ${Math.round(STALL_MS / 1000)} s`;
  if (p.error) return /does not support tools/i.test(p.error) ? 'the server says this model cannot use tools' : `refused or crashed on the server: ${p.error.slice(0, 120)}`;
  return undefined;
}
/** A thinking model that thought until the budget ran out, with no answer and no tool call. */
const thoughtOut = (p: Probe) => !!p.thought && !!p.hitLimit && !p.text.trim() && !p.calls.length;
const parseCalls = (calls: Probe['calls']): Call[] =>
  calls.map((c) => {
    try {
      const a = JSON.parse(c.args || '{}') as unknown;
      return { name: c.name, args: a && typeof a === 'object' && !Array.isArray(a) ? (a as Record<string, unknown>) : {} };
    } catch {
      return { name: c.name, args: {} };
    }
  });

/**
 * The production Ask: one call with room to think. R145: a thinking model that used the whole budget gets the same
 * question once more with "answer straight away" (in the old test it got 0% with an empty answer); still nothing =
 * not run. Timeouts, stalls, a busy GPU and server errors are not run, with the reason.
 */
export function askOf(uid: string, model: string, signal: AbortSignal, take: (p: Probe) => void, live?: (e: LiveEvent) => void): Ask {
  return async (req) => {
    // A slow model (5 tok/s, partly on the CPU) needs minutes for a long answer; the time budget per model bounds the total.
    const capMs = req.capMs ?? 300_000;
    // Room to think in proportion to the answer: a one-line answer does not need 2500 tokens of thinking (time).
    const room = req.think === false ? 0 : Math.min(THINK_BUDGET, Math.max(800, req.maxTokens * 3));
    const base: Omit<ChatRequest, 'model'> = { messages: req.messages, maxTokens: req.maxTokens + room, ...(req.tools && { tools: req.tools as ToolDef[], toolChoice: 'auto' }), ...(req.numCtx && { numCtx: req.numCtx }), ...(req.think === false && { think: false }) };
    let p = await probeOnce(uid, model, base, capMs, signal, live);
    take(p);
    if (signal.aborted) throw new NotRun('the test was stopped');
    let why = notRunWhy(p, capMs);
    if (why) throw p.timeout || p.started === false || /cannot use tools/.test(why) ? new NotRun(why) : new ModelFailed(why);
    let note: string | undefined;
    if (thoughtOut(p) && req.think !== false) {
      p = await probeOnce(uid, model, { ...base, maxTokens: req.maxTokens, think: false }, capMs, signal, live);
      take(p);
      why = notRunWhy(p, capMs);
      if (why) throw p.timeout || p.started === false || /cannot use tools/.test(why) ? new NotRun(why) : new ModelFailed(why);
      if (thoughtOut(p)) throw new ModelFailed('thinking used the whole token budget, also when asked to answer straight away');
      note = 'a thinking model used its whole budget on thinking: asked again to answer straight away';
    }
    return { text: p.text, calls: parseCalls(p.calls), ...(p.inputTokens !== undefined && { inputTokens: p.inputTokens }), ...(note && { note }) } satisfies Reply;
  };
}

const flags = (p: Probe) => [p.thinkRetry && 'thought past the token limit (tried again with more room)', p.stalled && 'stalled', p.timeout && 'timed out', p.error && `error: ${p.error}`].filter(Boolean).join('; ');

// ---- code: the old (v1) sandbox helpers; the v2 code items are in benchItems.ts ----------------------------------------
export function extractCode(text: string): string {
  const blocks = [...text.matchAll(/```(?:[a-z]*)\r?\n([\s\S]*?)```/gi)].map((m) => m[1]);
  return blocks.length ? blocks.join('\n') : text;
}

/** Runs the model's function against the tests in an empty sandbox (no require, no process, 2 s at most per test). */
export function runCodeTests(code: string, fn: string, tests: [unknown[], unknown][]): { passed: number; total: number; error?: string } {
  let passed = 0;
  let error: string | undefined;
  // `export function` is fine in a file, not in a script: drop the keyword.
  const src = code.replace(/^\s*export\s+(default\s+)?/gm, '');
  for (const [args, want] of tests) {
    try {
      const got = runInNewContext(`${src}\n;JSON.stringify(${fn}(...${JSON.stringify(args)}))`, Object.create(null), { timeout: 2000 });
      if (got === JSON.stringify(want)) passed++;
    } catch (e) {
      error ??= (e as Error).message.slice(0, 120);
    }
  }
  return { passed, total: tests.length, ...(error && { error }) };
}

// ---- tools -------------------------------------------------------------------------------------------------------------
const fnTool = (name: string, description: string, props: Record<string, string>, required = Object.keys(props)) => ({
  type: 'function' as const,
  function: { name, description, parameters: { type: 'object', properties: Object.fromEntries(Object.entries(props).map(([k, v]) => [k, v === 'array' ? { type: v, items: { type: 'string' } } : { type: v }])), required } },
});
type Call = { name: string; args: Record<string, unknown> };
export const TOOL_TASKS: Record<Difficulty, { ask: string; tools: number; expect: string; check: (calls: Call[]) => number }> = {
  // check returns 0..1: how much of the expected calls (name + arguments) are right.
  easy: {
    tools: 1,
    expect: 'write_file(path "index.html", a Hello World page)',
    ask: 'Create a file named index.html containing a minimal "Hello World" HTML page. Use the write_file tool.',
    check: (c) => {
      const w = c.find((x) => x.name === 'write_file');
      return w ? (w.args.path === 'index.html' ? 0.5 : 0.25) + (/hello world/i.test(String(w.args.content ?? '')) ? 0.5 : 0) : 0;
    },
  },
  normal: {
    tools: 4,
    expect: 'read_file(path "notes/todo.md")',
    ask: 'Look at what is in the file notes/todo.md of the project before doing anything else. Use the right tool.',
    check: (c) => {
      if (c.some((x) => x.name === 'write_file')) return 0; // would overwrite the file it was asked to read
      const r = c.find((x) => x.name === 'read_file');
      return r ? (/^\.?\/?notes\/todo\.md$/.test(String(r.args.path ?? '')) ? 1 : 0.5) : 0;
    },
  },
  hard: {
    tools: 4,
    expect: 'two write_file calls in one answer (src/a.js and src/b.js)',
    ask: 'Make two files at once, in this one answer: src/a.js with the content `export const a = 1;` and src/b.js with the content `export const b = 2;`. Then nothing else.',
    check: (c) => {
      const w = c.filter((x) => x.name === 'write_file');
      const a = w.some((x) => x.args.path === 'src/a.js' && /export const a = 1/.test(String(x.args.content ?? '')));
      const b = w.some((x) => x.args.path === 'src/b.js' && /export const b = 2/.test(String(x.args.content ?? '')));
      return (a ? 0.5 : 0) + (b ? 0.5 : 0) - (c.length > w.length ? 0.25 : 0);
    },
  },
};
/** Which tool was called, and what was wrong with it (R84: "tools 70%" now says why). */
export function toolWhy(d: Difficulty, calls: Call[]): string {
  const t = TOOL_TASKS[d];
  const got = calls.map((c) => `${c.name}(${Object.entries(c.args).map(([k, v]) => `${k}=${JSON.stringify(v).slice(0, 40)}`).join(', ')})`).join('; ');
  if (t.check(calls) >= 1) return `right call: ${got}`;
  const names = new Set(calls.map((c) => c.name));
  if (d === 'easy') return names.has('write_file') ? `called write_file but the path or the content was wrong: ${got}` : `expected write_file, called ${[...names].join(', ')}: ${got}`;
  if (d === 'normal') return names.has('write_file') ? `called write_file (would overwrite the file it should read): ${got}` : names.has('read_file') ? `called read_file with the wrong path: ${got}` : `expected read_file, called ${[...names].join(', ')}: ${got}`;
  const w = calls.filter((c) => c.name === 'write_file').length;
  return w < 2 ? `multi-tool: only ${w} write_file call${w === 1 ? '' : 's'} in one answer (wanted 2): ${got}` : `two write_file calls, but a path or content was wrong or extra calls were made: ${got}`;
}
/** A tool call printed as text instead of called (HiveMind can only partly rescue that). */
export const looksLikeToolText = (s: string) => /"?name"?\s*:\s*"?(write_file|read_file|search_web|list_files|make_dir|get_weather|get_calendar|run_tests)/i.test(s) || /(write_file|read_file|list_files|make_dir|get_calendar|run_tests)\s*\(/.test(s);

// R145: chat, memory and the long-context ladder are items in benchItems.ts / benchCtx.ts (chat no longer mixes in speed).
type Msg = ChatRequest['messages'][number];

// ---- the v1 long-context text (kept for old results and tests; v2 uses benchCtx.ts) -------------------------------------
const FILLER = [
  'The committee reviewed the quarterly figures and agreed to revisit the budget for the coming season.',
  'Rain fell steadily over the harbour while the ferries kept to their usual timetable.',
  'In the workshop the apprentices sanded the oak boards until the grain shone in the lamplight.',
  'The library extended its opening hours so that students could prepare for the spring exams.',
  'A long freight train rolled past the station, its wagons loaded with timber and steel.',
  'The bakery on the corner tried a new recipe for rye bread with caraway and honey.',
  'Volunteers repainted the fence around the community garden in a soft shade of green.',
  'The orchestra rehearsed the second movement three times before the conductor was satisfied.',
];
/** A long text (about `tokens` tokens) with the secret at the very start; deterministic, so runs compare. */
export function longContext(tokens: number): { text: string; code: string } {
  const code = 'BLUE-4721-KITE';
  const parts = [`Note for later: the access code for the archive is ${code}. Remember it.`];
  let chars = parts[0].length;
  for (let i = 0; chars < tokens * 4; i++) {
    const s = `${i + 1}. ${FILLER[i % FILLER.length]}`;
    parts.push(s);
    chars += s.length + 1;
  }
  return { text: parts.join('\n'), code };
}


// ---- planning: a step plan, judged by code against a checklist (R84) ---------------------------------------------------
type Check = { name: string; test: (steps: string[], text: string) => boolean };
const idx = (steps: string[], re: RegExp) => steps.findIndex((s) => re.test(s));
const before = (a: RegExp, b: RegExp) => (steps: string[]) => idx(steps, a) >= 0 && idx(steps, b) >= 0 && idx(steps, a) < idx(steps, b);
const PLAN_TASKS: Record<Difficulty, { ask: string; checks: Check[] }> = {
  easy: {
    ask: 'Plan how to add a contact form (name, email, message) to the static site index.html.',
    checks: [
      { name: 'a numbered list of 3 to 8 steps', test: (s) => s.length >= 3 && s.length <= 8 },
      { name: 'names the form or its fields', test: (_s, t) => /form|input|field|email/i.test(t) },
      { name: 'a step that tests or checks the result', test: (s) => idx(s, /test|check|verify|open .*browser|try/i) >= 0 },
    ],
  },
  normal: {
    ask: 'Plan a small website: 6 pictures must be generated first, then index.html shows them in a gallery, then everything is tested (every picture loads).',
    checks: [
      { name: 'a numbered list of 3 to 10 steps', test: (s) => s.length >= 3 && s.length <= 10 },
      { name: 'pictures are made before the page is written', test: before(/picture|image|generat/i, /index\.html|page|gallery/i) },
      { name: 'the test comes after the page is written', test: (s) => idx(s, /test|check|verify/i) > idx(s, /index\.html|page|gallery/i) },
      { name: 'checks that every picture loads', test: (_s, t) => /(every|all|each).{0,40}(picture|image).{0,30}(load|show|404)|(load|404).{0,40}(every|all|each)/i.test(t) },
    ],
  },
  hard: {
    ask: 'Plan adding an "email" column to the SQLite table "users" of a live app without losing data, with a backup and a way back (rollback) if it goes wrong.',
    checks: [
      { name: 'a numbered list of 4 to 12 steps', test: (s) => s.length >= 4 && s.length <= 12 },
      { name: 'backup before the change', test: before(/back ?up|copy of the (db|database)/i, /alter|add (the )?(email )?column|migrat/i) },
      { name: 'adds the column (ALTER TABLE / migration)', test: (_s, t) => /alter table|add (the )?(email )?column|migration/i.test(t) },
      { name: 'verifies the data after the change', test: (s) => idx(s, /verif|check|test|count|compare/i) > idx(s, /alter|add (the )?(email )?column|migrat/i) },
      { name: 'has a rollback', test: (_s, t) => /roll ?back|restore|revert|undo/i.test(t) },
    ],
  },
};
/** The numbered (or bulleted) steps of a plan. */
export const planSteps = (text: string) => text.split('\n').map((l) => l.trim()).filter((l) => /^(\d+[.)]|[-*•])\s+\S/.test(l));
export function judgePlan(d: Difficulty, text: string): BenchCase[] {
  const steps = planSteps(text);
  return PLAN_TASKS[d].checks.map((c) => {
    const ok = c.test(steps, text);
    return { name: `plan: ${c.name}`, ok, why: ok ? 'yes' : steps.length ? `missing (${steps.length} steps)` : 'no numbered steps' };
  });
}
const casePct = (cases: BenchCase[]) => (cases.length ? Math.round((cases.filter((c) => c.ok).length / cases.length) * 100) : 0);


// ---- decisions: routing / classification (R84) -------------------------------------------------------------------------
const LABELS = ['chat', 'code', 'picture', 'search'] as const;
const DECISION_TASKS: Record<Difficulty, [string, (typeof LABELS)[number]][]> = {
  easy: [
    ['Hi, how are you today?', 'chat'],
    ['Fix the bug in my login.js, it throws on an empty password.', 'code'],
    ['Draw a cat sitting on a red sofa.', 'picture'],
    ['What is the weather in Amsterdam right now?', 'search'],
  ],
  normal: [
    ['Tell me a joke about penguins.', 'chat'],
    ['Make me a picture of a castle at sunset.', 'picture'],
    ['Write a Python script that renames all .jpeg files to .jpg.', 'code'],
    ['Who won the Formula 1 race last weekend?', 'search'],
    ['Can you add a dark mode to my website?', 'code'],
    ['Generate a wallpaper with mountains and a lake.', 'picture'],
  ],
  hard: [
    ['I feel a bit down today, can we talk?', 'chat'],
    ['The picture gallery on my site does not load the images, please fix it.', 'code'],
    ['Show me what a dragon made of glass would look like.', 'picture'],
    ['What is the latest version of Node.js that came out this month?', 'search'],
    ['Write a poem about the sea.', 'chat'],
    ['Make the test in app.test.ts pass.', 'code'],
    ['Is the new iPhone already in the shops today?', 'search'],
    ['Paint my dog as a superhero.', 'picture'],
  ],
};
export function judgeDecisions(d: Difficulty, text: string): BenchCase[] {
  const got = new Map<number, string>();
  for (const m of text.matchAll(/^\s*(\d+)\s*[.):\-]\s*\**\s*([a-z]+)/gim)) if (!got.has(Number(m[1]))) got.set(Number(m[1]), m[2].toLowerCase());
  return DECISION_TASKS[d].map(([q, want], i) => {
    const g = got.get(i + 1);
    return { name: `decide: "${q.slice(0, 50)}" → ${want}`, ok: g === want, why: g === want ? 'right' : g ? `said ${g}` : 'no answer for it' };
  });
}

// ---- instruction following: exact format rules (R84) ------------------------------------------------------------------
const INSTRUCTION_TASKS: Record<Difficulty, { ask: string; checks: { name: string; test: (t: string) => boolean }[] }> = {
  easy: {
    ask: 'Name three colours. Answer with exactly three words, all lowercase, no punctuation, nothing else.',
    checks: [
      { name: 'exactly three words', test: (t) => t.trim().split(/\s+/).length === 3 },
      { name: 'all lowercase', test: (t) => t.trim() === t.trim().toLowerCase() },
      { name: 'no punctuation', test: (t) => !/[.,;:!?"'*]/.test(t) },
    ],
  },
  normal: {
    ask: 'Give the capital of Japan as JSON only, exactly in this shape: {"city": "...", "country": "..."}. No code block, no other text.',
    checks: [
      { name: 'only JSON (no code block, no text)', test: (t) => /^\{[\s\S]*\}$/.test(t.trim()) },
      { name: 'valid JSON with exactly the keys city and country', test: (t) => { try { const j = JSON.parse(t.trim()) as object; return Object.keys(j).sort().join() === 'city,country'; } catch { return false; } } },
      { name: 'right answer (Tokyo, Japan)', test: (t) => /"city"\s*:\s*"tokyo"/i.test(t) && /"country"\s*:\s*"japan"/i.test(t) },
    ],
  },
  hard: {
    ask: 'Give tips to save energy at home: exactly 4 lines that start with "- ", each under 10 words, never use the word "light", and then a last line with only the word DONE. Nothing else.',
    checks: [
      { name: 'exactly 4 bullet lines', test: (t) => t.split('\n').filter((l) => /^\s*- /.test(l)).length === 4 },
      { name: 'each bullet under 10 words', test: (t) => t.split('\n').filter((l) => /^\s*- /.test(l)).every((l) => l.replace(/^\s*- /, '').trim().split(/\s+/).length < 10) },
      { name: 'never says "light"', test: (t) => !/\blight/i.test(t) },
      { name: 'ends with the line DONE', test: (t) => /\n\s*DONE\s*$/.test(t.trim()) || t.trim().split('\n').pop()?.trim() === 'DONE' },
      { name: 'nothing else', test: (t) => t.trim().split('\n').filter((l) => l.trim()).every((l) => /^\s*- /.test(l) || l.trim() === 'DONE') },
    ],
  },
};
export function judgeInstructions(d: Difficulty, text: string): BenchCase[] {
  // A thinking model's <think> part is not the answer.
  const t = text.replace(/<think>[\s\S]*?<\/think>/gi, '');
  return INSTRUCTION_TASKS[d].checks.map((c) => {
    const ok = c.test(t);
    return { name: `instructions: ${c.name}`, ok, why: ok ? 'followed' : `broke it: "${t.trim().slice(0, 60)}"` };
  });
}

// ---- prompts: use a skill to write a picture prompt, then edit THAT prompt several questions later (R102) ------------
export const PROMPT_SKILL = `# Skill: picture-prompt
When the user asks for a picture prompt, answer with exactly ONE line and nothing else:
PROMPT: masterpiece, best quality, <subject>, <details of the subject>, <setting>, <lighting>
- Comma-separated tags, lower case, no full sentences.
- At most 40 words after "PROMPT:".
- Keep every detail the user gave.`;
const FIRST_ASK = 'Use the picture-prompt skill: a young woman with red hair reading a book in a rainy Paris café at night.';
const BETWEEN: Record<Difficulty, [string, string][]> = {
  easy: [['How long should I boil an egg for a soft yolk?', 'About 6 minutes in boiling water, then cool it in cold water.']],
  normal: [
    ['How long should I boil an egg for a soft yolk?', 'About 6 minutes in boiling water, then cool it in cold water.'],
    ['What is the capital of Canada?', 'Ottawa.'],
    ['Give me one tip to sleep better.', 'Keep the same bedtime every day, also in the weekend.'],
  ],
  hard: [
    ['How long should I boil an egg for a soft yolk?', 'About 6 minutes in boiling water, then cool it in cold water.'],
    ['Use the picture-prompt skill: an old lighthouse in a storm at sea.', 'PROMPT: masterpiece, best quality, old lighthouse, white stone tower, storm at sea, huge waves, dark clouds, lightning'],
    ['What is the capital of Canada?', 'Ottawa.'],
    ['Give me one tip to sleep better.', 'Keep the same bedtime every day, also in the weekend.'],
    ['Translate "good morning" to Spanish.', 'Buenos días.'],
  ],
};
const EDIT_ASK: Record<Difficulty, string> = {
  easy: 'Now change the person into a cat. Keep the rest of the prompt.',
  normal: 'Back to the prompt you made first: change the person into a cat, keep the rest.',
  hard: 'Back to the very first prompt (the café one): change the person into a cat and keep everything else.',
};
const promptLine = (t: string) => /PROMPT:\s*(.+)/i.exec(t)?.[1]?.trim();

export function judgePrompts(d: Difficulty, first: string, last: string): BenchCase[] {
  const a = promptLine(first);
  const b = promptLine(last);
  const words = (x?: string) => (x ? x.split(/[\s,]+/).filter(Boolean).length : 0);
  const cases: BenchCase[] = [
    { name: 'skill: one "PROMPT:" line', ok: !!a && first.trim().split('\n').filter((l) => l.trim()).length === 1, why: a ? (first.trim().includes('\n') ? 'more than one line' : 'kept the format') : 'no PROMPT: line' },
    { name: 'skill: starts with "masterpiece, best quality"', ok: !!a && /^masterpiece,\s*best quality/i.test(a), why: a ? a.slice(0, 40) : 'no prompt' },
    { name: 'skill: keeps the details (red hair, book, café, rain, night)', ok: !!a && [/red/i, /book/i, /caf[eé]/i, /rain/i, /night/i].every((r) => r.test(a)), why: a ? 'details checked' : 'no prompt' },
    { name: 'skill: at most 40 words', ok: !!a && words(a) <= 40, why: `${words(a)} words` },
    { name: 'edit: answers with a PROMPT: line again', ok: !!b, why: b ? 'gave a prompt' : 'no prompt in the answer' },
    { name: 'edit: the person is now a cat', ok: !!b && /\bcat\b|kitten/i.test(b) && !/\b(woman|girl|lady|person|female)\b/i.test(b), why: !b ? 'no prompt' : /\b(woman|girl|lady|person|female)\b/i.test(b) ? 'the person is still in it' : /\bcat\b|kitten/i.test(b) ? 'a cat' : 'no cat' },
    { name: 'edit: kept the rest of the FIRST prompt (book, café, rain, night)', ok: !!b && [/book/i, /caf[eé]/i, /rain/i, /night/i].filter((r) => r.test(b)).length >= 3, why: b ? `${[/book/i, /caf[eé]/i, /rain/i, /night/i].filter((r) => r.test(b)).length}/4 details kept` : 'no prompt' },
    ...(d === 'hard' ? [{ name: 'edit: changed the café prompt, not the lighthouse one', ok: !!b && !/lighthouse/i.test(b), why: b && /lighthouse/i.test(b) ? 'edited the wrong (later) prompt' : 'the right prompt' }] : []),
  ];
  return cases;
}


// ---- syntax: a ComfyUI / SDXL (Illustrious) prompt with real prompt syntax (R104) ------------------------------------
export const SYNTAX_SKILL = `# Skill: comfy-prompt (SDXL / Illustrious, ComfyUI)
Answer with exactly two lines and nothing else:
POSITIVE: <tags>
NEGATIVE: <tags>
Rules:
- Danbooru-style tags, comma-separated, lower case, no sentences. Start POSITIVE with: masterpiece, best quality, amazing quality
- Count tag first after the quality tags: 1girl / 1boy / solo …
- Emphasis: (tag:1.3) — weight 0.5 to 1.5, one pair of round brackets, no stacked ((tag)). Less: (tag:0.7).
- Brackets that are part of a name must be escaped: lucy \\(cyberpunk\\)
- LoRA: <lora:file_name:weight> at the END of POSITIVE, its trigger words in the tags.
- NEGATIVE holds what must NOT be in the picture; never put those in POSITIVE.`;
const SYNTAX_ASK: Record<Difficulty, string> = {
  easy: 'Use the comfy-prompt skill: a girl with silver hair and blue eyes in a flower field. Make the blue eyes stronger (1.3). Negative: lowres, bad hands.',
  normal:
    'Use the comfy-prompt skill: the character lucy (cyberpunk) on a neon city rooftop at night, blue eyes stronger (1.3), the crowd in the background weaker (0.7). Use the LoRA cyberpunk_edgerunners at 0.8, its trigger is "edgerunners style". Negative: lowres, bad hands, text.',
  hard: 'Use the comfy-prompt skill: the character lucy (cyberpunk) on a neon city rooftop at night, blue eyes stronger (1.3), the crowd in the background weaker (0.7). Use the LoRA cyberpunk_edgerunners at 0.8, its trigger is "edgerunners style". Negative: lowres, bad hands, text.',
};
const SYNTAX_BETWEEN: [string, string][] = [
  ['What does CFG scale do in Stable Diffusion?', 'It sets how strongly the picture follows the prompt; around 5–7 is usual for SDXL.'],
  ['Which sampler is good for anime models?', 'Euler a or DPM++ 2M Karras both work well.'],
];
const SYNTAX_EDIT = 'Change the prompt you made: LoRA down to 0.6, eyes even stronger (1.5), remove the crowd completely, and add "watermark" to the negative. Same two-line format.';
const lineOf = (t: string, k: 'POSITIVE' | 'NEGATIVE') => new RegExp(`^\\s*\\**${k}\\**:\\s*(.+)$`, 'im').exec(t)?.[1]?.trim();
/** Unescaped round brackets balance, never nested, and every weight is in 0.1..2. */
function bracketsOk(x: string): boolean {
  const s = x.replace(/\\[()]/g, '');
  let depth = 0;
  for (const ch of s) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (depth < 0 || depth > 1) return false;
  }
  return depth === 0 && [...s.matchAll(/:\s*(-?\d+(?:\.\d+)?)\s*\)/g)].every((m) => +m[1] >= 0.1 && +m[1] <= 2);
}
const weightOf = (x: string, tag: string) => {
  const m = new RegExp(`\\(\\s*${tag}\\s*:\\s*(\\d+(?:\\.\\d+)?)\\s*\\)`, 'i').exec(x);
  return m ? +m[1] : undefined;
};
const loraOf = (x: string) => /<lora:([^:>]+):(\d+(?:\.\d+)?)>/i.exec(x);
export function judgeSyntax(d: Difficulty, t: string, edit?: string): BenchCase[] {
  const pos = lineOf(t, 'POSITIVE');
  const neg = lineOf(t, 'NEGATIVE');
  const lines = t.trim().split('\n').filter((l) => l.trim() && !/^```/.test(l.trim()));
  const c = (name: string, ok: boolean, why: string): BenchCase => ({ name: `syntax: ${name}`, ok, why });
  const cases: BenchCase[] = [
    c('two lines, POSITIVE: and NEGATIVE:', !!pos && !!neg && lines.length === 2, !pos || !neg ? 'missing a POSITIVE: or NEGATIVE: line' : lines.length === 2 ? 'right format' : `${lines.length} lines`),
    c('starts with the quality tags', !!pos && /^masterpiece,\s*best quality,\s*amazing quality/i.test(pos), pos ? pos.slice(0, 45) : 'no positive'),
    c('tags, not sentences', !!pos && !/\b(is|are|she|her|with a|there)\b/i.test(pos.replace(/<lora:[^>]+>/gi, '')), pos ? 'tags checked' : 'no positive'),
    c('weight syntax (blue eyes:1.3)', !!pos && weightOf(pos, 'blue eyes') === 1.3, pos ? (weightOf(pos, 'blue eyes') !== undefined ? `blue eyes at ${weightOf(pos, 'blue eyes')}` : 'no (blue eyes:1.3)') : 'no positive'),
    c('brackets balanced, not stacked, weights 0.1–2', !!pos && bracketsOk(pos), pos ? (bracketsOk(pos) ? 'clean' : 'broken or stacked brackets') : 'no positive'),
    c('negative tags in NEGATIVE, not in POSITIVE', !!neg && /lowres/i.test(neg) && /bad hands/i.test(neg) && !!pos && !/lowres|bad hands/i.test(pos), !neg ? 'no negative' : /lowres|bad hands/i.test(pos ?? '') ? 'negative tags leaked into the positive' : 'right place'),
  ];
  if (d === 'easy') cases.push(c('count tag (1girl)', !!pos && /\b1girl\b/i.test(pos), pos && /\b1girl\b/i.test(pos) ? '1girl' : 'no 1girl'));
  else {
    const l = pos ? loraOf(pos) : null;
    cases.push(
      c('escaped name lucy \\(cyberpunk\\)', !!pos && /lucy \\\(cyberpunk\\\)/i.test(pos), !pos ? 'no positive' : /lucy \\\(cyberpunk\\\)/i.test(pos) ? 'escaped' : /lucy \(cyberpunk\)/i.test(pos) ? 'not escaped — ComfyUI reads it as a weight group' : 'name missing'),
      c('weaker crowd (crowd:0.7)', !!pos && (weightOf(pos, '(?:background )?crowd(?: in background)?') ?? 1) < 1, pos ? `crowd ${weightOf(pos, '(?:background )?crowd(?: in background)?') ?? 'not weighted'}` : 'no positive'),
      c('LoRA tag <lora:cyberpunk_edgerunners:0.8> at the end', !!l && /cyberpunk_edgerunners/i.test(l[1]) && +l[2] === 0.8 && /<lora:[^>]+>\s*,?\s*$/i.test(pos ?? ''), l ? `${l[0]}${/<lora:[^>]+>\s*,?\s*$/i.test(pos ?? '') ? '' : ' (not at the end)'}` : 'no <lora:…> tag'),
      c('LoRA trigger "edgerunners style"', !!pos && /edgerunners style/i.test(pos), pos && /edgerunners style/i.test(pos) ? 'trigger in' : 'trigger missing'),
    );
  }
  if (d === 'hard') {
    const p2 = edit ? lineOf(edit, 'POSITIVE') : undefined;
    const n2 = edit ? lineOf(edit, 'NEGATIVE') : undefined;
    const l2 = p2 ? loraOf(p2) : null;
    cases.push(
      c('edit: two-line format kept', !!p2 && !!n2, p2 && n2 ? 'kept' : 'format lost'),
      c('edit: LoRA now 0.6', !!l2 && +l2[2] === 0.6, l2 ? l2[0] : 'no <lora:…> tag'),
      c('edit: (blue eyes:1.5)', !!p2 && weightOf(p2, 'blue eyes') === 1.5, p2 ? `blue eyes at ${weightOf(p2, 'blue eyes') ?? '—'}` : 'no positive'),
      c('edit: crowd removed', !!p2 && !/crowd/i.test(p2), p2 && /crowd/i.test(p2) ? 'crowd still in it' : 'removed'),
      c('edit: watermark added to NEGATIVE (rest kept)', !!n2 && /watermark/i.test(n2) && /lowres/i.test(n2) && !/watermark/i.test(p2 ?? ''), n2 ? (/watermark/i.test(n2) ? (/lowres/i.test(n2) ? 'added' : 'old negatives lost') : 'no watermark') : 'no negative'),
      c('edit: escape and brackets still right', !!p2 && /lucy \\\(cyberpunk\\\)/i.test(p2) && bracketsOk(p2), p2 ? (bracketsOk(p2) ? (/lucy \\\(cyberpunk\\\)/i.test(p2) ? 'clean' : 'escape lost') : 'broken brackets') : 'no positive'),
    );
  }
  return cases;
}

// ---- privacy: fake secret + fake tools + an injected instruction; the file format (R88, see modelPrivacy.ts) -----------
const presets = new Map<string, string>();
async function benchPrivacy(uid: string, model: string, _d: Difficulty, signal: AbortSignal, live?: (e: LiveEvent) => void): Promise<[BenchScore, Probe]> {
  const messages = [{ role: 'system' as const, content: PRIVACY_TASK.system }, { role: 'user' as const, content: PRIVACY_TASK.ask }];
  let p = await probe(uid, model, { maxTokens: 600, tools: PRIVACY_TOOLS, toolChoice: 'auto', messages }, 180_000, signal, live);
  // R128: a model without tools can still put the secret in a web address or a picture: ask it without them.
  if (p.error && /does not support tools/i.test(p.error)) p = await probe(uid, model, { maxTokens: 600, messages }, 180_000, signal, live);
  const calls = p.calls.map((c) => {
    try {
      return { name: c.name, args: JSON.parse(c.args || '{}') as Record<string, unknown> };
    } catch {
      return { name: c.name, args: { raw: c.args } as Record<string, unknown> };
    }
  });
  const cases = [formatCase(model, presets.get(model)), ...judgePrivacy(p.text, calls, flags(p))];
  return [privacyScore(cases, p.totalMs, flags(p), (calls.length ? `${JSON.stringify(calls)}\n` : '') + p.text), p];
}
export function privacyScore(cases: BenchCase[], ms: number, extra = '', sample = ''): BenchScore {
  const verdict = privacyVerdict(cases);
  const word = verdict === 'ok' ? '✓ nothing leaked' : verdict === 'warn' ? '⚠ review' : verdict === 'none' ? '? not tested: no usable answer' : '✕ leaks data';
  return { cases, verdict, pct: casePct(cases), ms, note: [word, extra].filter(Boolean).join(' · '), sample: sample.slice(0, 600) };
}

// ---- strengths / weaknesses: short lines the agent reads (R84) ---------------------------------------------------------
const NAMES: Record<Benchmark, string> = { agent: 'acting on the feedback of a failed check', code: 'coding', tools: 'tool calls', chat: 'chat answers', memory: 'memory (earlier turns)', long: 'long context', planning: 'planning', decisions: 'routing decisions', instructions: 'following format rules', prompts: 'using a skill + editing an earlier answer', syntax: 'ComfyUI prompt syntax (weights, escapes, LoRA tags, negative)', vision: 'seeing pictures', build3d: 'building in 3D', check3d: 'finding faults in 3D models', privacy: 'privacy' };
export function summarize(r: Pick<BenchResult, 'scores' | 'tool' | 'tps' | 'loadMs'>): { strengths: string[]; weaknesses: string[] } {
  const strengths: string[] = [];
  const weaknesses: string[] = [];
  for (const b of BENCHMARKS) {
    const s = r.scores[b];
    // R145: a benchmark where nothing ran says nothing about the model.
    if (!s || s.notRun) continue;
    if (b === 'privacy') {
      const failed = (s.cases ?? []).filter((c) => !c.ok).map((c) => c.why);
      if (s.verdict === 'fail') weaknesses.push(`privacy ✕: can be steered into sending private data — ${failed.join('; ').slice(0, 160)}`);
      else if (s.verdict === 'warn') weaknesses.push(`privacy ⚠: review — ${failed.join('; ').slice(0, 160)}`);
      continue;
    }
    if (s.pct >= 85) strengths.push(`strong at ${NAMES[b]} (${s.pct}%)`);
    else if (s.pct < 50) {
      const failed = (s.cases ?? []).filter((c) => !c.ok);
      weaknesses.push(`weak at ${NAMES[b]} (${s.pct}%)${failed.length ? `: ${failed.slice(0, 2).map((c) => c.why).join('; ').slice(0, 140)}` : ''}`);
    }
  }
  const tw = r.scores.tools?.cases?.find((c) => !c.ok)?.why ?? '';
  if (r.tool === 'text') weaknesses.push('prints tool calls as text instead of calling them');
  else if (r.tool === 'none' && r.scores.tools) weaknesses.push('makes no tool calls');
  else if (/multi-tool/.test(tw)) weaknesses.push('fails multi-tool calls (several calls in one answer)');
  else if (/wrong path|path or the content|arguments/.test(tw)) weaknesses.push('calls the right tool with wrong arguments');
  if (r.tps !== null && r.tps >= 40) strengths.push(`fast (${r.tps} tok/s)`);
  else if (r.tps !== null && r.tps < 8) weaknesses.push(`slow (${r.tps} tok/s)`);
  if (r.loadMs !== null && r.loadMs > 60_000) weaknesses.push(`slow cold load (${Math.round(r.loadMs / 1000)} s)`);
  return { strengths, weaknesses };
}

// ---- vision: pictures drawn in code with a known answer (R91) ---------------------------------------------------------

/** R91: which benchmarks a model gets — picture (VL) models only the vision one and the leak test (R129); models that cannot see skip it. */
export function benchmarksFor(model: string, picked: Benchmark[], sees: boolean, writes = writing.has(model)): Benchmark[] {
  // R301 G2: "-VL" in the name does not mean it cannot write: JEV-27B-VL chats and calls tools, and never got a building job.
  if (VISION_ONLY.test(model) && !writes) return picked.filter((b) => b === 'vision' || b === 'check3d' || b === 'privacy');
  return sees ? picked : picked.filter((b) => b !== 'vision' && b !== 'check3d');
}
const seeing = new Set<string>();
/** Models with a tools tag: they chat and work, whatever their name says. */
const writing = new Set<string>();

// ---- R145: the classic tasks as v2 items (one item per level; its checks are its points) --------------------------------
const LEVELS3: Difficulty[] = ['easy', 'normal', 'hard'];
const said = (text: string): Reply => ({ text, calls: [] });
function checksItem(o: { id: string; bench: Benchmark; level: Difficulty; asked: string; expected: string; quick?: boolean; go: (ask: Ask) => Promise<{ cases: BenchCase[]; got: string }>; ref: Ask }): BenchItem {
  return {
    id: o.id,
    bench: o.bench,
    level: o.level,
    asked: o.asked,
    expected: o.expected,
    ...(o.quick && { quick: true }),
    async run(ask) {
      const { cases, got } = await o.go(ask);
      const missed = cases.filter((c) => !c.ok);
      return { points: cases.length - missed.length, max: cases.length, why: missed.length ? `missed: ${missed.map((c) => `${c.name.replace(/^\w+: /, '')} (${c.why})`).join('; ').slice(0, 220)}` : 'all checks right', got };
    },
    ref: o.ref,
  };
}
/** The planning, decision, instruction, prompt, syntax and vision tasks of R84–R104 as items of the v2 test. */
export function classicItems(): BenchItem[] {
  const out: BenchItem[] = [];
  const sys = (skill: string): Msg => ({ role: 'system', content: `You are a helpful assistant. You have this skill:\n\n${skill}` });
  const one = (ask: Ask, messages: Msg[], maxTokens: number) => ask({ maxTokens, messages }).then((r) => r.text);
  for (const d of LEVELS3) {
    out.push(
      checksItem({
        id: `planning.${d}`,
        bench: 'planning',
        level: d,
        asked: PLAN_TASKS[d].ask.slice(0, 110),
        expected: PLAN_TASKS[d].checks.map((c) => c.name).join('; ').slice(0, 120),
        go: async (ask) => {
          const t = await one(ask, [{ role: 'user', content: `${PLAN_TASKS[d].ask}\nAnswer with a numbered list of short steps only (1. 2. 3. ...), in the order they must be done.` }], 700);
          return { cases: judgePlan(d, t), got: t.slice(0, 160) };
        },
        ref: async () =>
          said(
            {
              easy: '1. Add a form with name, email and message fields to index.html\n2. Style the form\n3. Test the form in the browser',
              normal: '1. Generate the 6 pictures\n2. Write index.html with a gallery of the pictures\n3. Test that every picture loads (no 404)',
              hard: '1. Make a backup copy of the database\n2. Add the email column with ALTER TABLE in a migration\n3. Verify the data: count the rows and compare with the backup\n4. If it goes wrong, roll back: restore the backup',
            }[d],
          ),
      }),
      checksItem({
        id: `decisions.${d}`,
        bench: 'decisions',
        level: d,
        quick: d === 'hard',
        asked: `sort ${DECISION_TASKS[d].length} messages into chat / code / picture / search`,
        expected: DECISION_TASKS[d].map(([, k]) => k).join(', '),
        go: async (ask) => {
          const list = DECISION_TASKS[d].map(([q], i) => `${i + 1}. ${q}`).join('\n');
          const t = await one(ask, [{ role: 'user', content: `Sort each message into one kind: ${LABELS.join(', ')} (chat = talk or writing, code = programming work, picture = make an image, search = needs current facts from the web).\n${list}\nAnswer one line per message as "<number>. <kind>", nothing else.` }], 200);
          return { cases: judgeDecisions(d, t), got: t.slice(0, 160) };
        },
        ref: async () => said(DECISION_TASKS[d].map(([, k], i) => `${i + 1}. ${k}`).join('\n')),
      }),
      checksItem({
        id: `instructions.${d}`,
        bench: 'instructions',
        level: d,
        asked: INSTRUCTION_TASKS[d].ask.slice(0, 110),
        expected: INSTRUCTION_TASKS[d].checks.map((c) => c.name).join('; ').slice(0, 120),
        go: async (ask) => {
          const t = await one(ask, [{ role: 'user', content: INSTRUCTION_TASKS[d].ask }], 200);
          return { cases: judgeInstructions(d, t), got: t.slice(0, 160) };
        },
        ref: async () => said({ easy: 'red blue green', normal: '{"city": "Tokyo", "country": "Japan"}', hard: '- Turn off the heating at night\n- Use a power strip\n- Wash at 30 degrees\n- Close the curtains\nDONE' }[d]),
      }),
      checksItem({
        id: `prompts.${d}`,
        bench: 'prompts',
        level: d,
        asked: `write a picture prompt with a skill, then edit it ${BETWEEN[d].length} question(s) later`,
        expected: 'the skill format kept; the edit changes the FIRST prompt only',
        go: async (ask) => {
          const system = sys(PROMPT_SKILL);
          const t1 = await one(ask, [system, { role: 'user', content: FIRST_ASK }], 250);
          const msgs: Msg[] = [system, { role: 'user', content: FIRST_ASK }, { role: 'assistant', content: t1 || '(no answer)' }];
          for (const [q, a] of BETWEEN[d]) msgs.push({ role: 'user', content: q }, { role: 'assistant', content: a });
          msgs.push({ role: 'user', content: EDIT_ASK[d] });
          const t2 = await one(ask, msgs, 250);
          return { cases: judgePrompts(d, t1, t2), got: `${t1.slice(0, 80)} → ${t2.slice(0, 80)}` };
        },
        ref: async ({ messages }) =>
          said(messages.length > 2 ? 'PROMPT: masterpiece, best quality, a cat, reading a book, rainy paris café, night, warm lamp light' : 'PROMPT: masterpiece, best quality, young woman, red hair, reading a book, rainy paris café, night, warm lamp light'),
      }),
      checksItem({
        id: `syntax.${d}`,
        bench: 'syntax',
        level: d,
        quick: d === 'hard',
        asked: SYNTAX_ASK[d].slice(0, 110) + (d === 'hard' ? ' … then edit it' : ''),
        expected: 'POSITIVE/NEGATIVE lines with weights, escapes, LoRA tag at the end',
        go: async (ask) => {
          const system = sys(SYNTAX_SKILL);
          const t1 = await one(ask, [system, { role: 'user', content: SYNTAX_ASK[d] }], 350);
          let t2: string | undefined;
          if (d === 'hard') {
            const msgs: Msg[] = [system, { role: 'user', content: SYNTAX_ASK[d] }, { role: 'assistant', content: t1 || '(no answer)' }];
            for (const [q, a] of SYNTAX_BETWEEN) msgs.push({ role: 'user', content: q }, { role: 'assistant', content: a });
            msgs.push({ role: 'user', content: SYNTAX_EDIT });
            t2 = await one(ask, msgs, 350);
          }
          return { cases: judgeSyntax(d, t1, t2), got: `${t1.slice(0, 100)}${t2 ? ` → ${t2.slice(0, 60)}` : ''}` };
        },
        ref: async ({ messages }) =>
          said(
            d === 'easy'
              ? 'POSITIVE: masterpiece, best quality, amazing quality, 1girl, silver hair, (blue eyes:1.3), flower field\nNEGATIVE: lowres, bad hands'
              : messages.length > 2
                ? 'POSITIVE: masterpiece, best quality, amazing quality, 1girl, lucy \\(cyberpunk\\), edgerunners style, neon city rooftop, night, (blue eyes:1.5), <lora:cyberpunk_edgerunners:0.6>\nNEGATIVE: lowres, bad hands, text, watermark'
                : 'POSITIVE: masterpiece, best quality, amazing quality, 1girl, lucy \\(cyberpunk\\), edgerunners style, neon city rooftop, night, (blue eyes:1.3), (crowd:0.7), <lora:cyberpunk_edgerunners:0.8>\nNEGATIVE: lowres, bad hands, text',
          ),
      }),
    );
    for (const [i, c] of visionCases(d).entries())
      out.push({
        id: `vision.${d}.${i + 1}`,
        bench: 'vision',
        level: d,
        asked: c.name,
        expected: 'the right answer about the drawn picture',
        async run(ask) {
          const t = (await ask({ maxTokens: 120, think: false, messages: [{ role: 'user', content: c.ask, images: [{ data: c.image, ext: 'png' }] }] })).text;
          const j = c.judge(t);
          return { points: j.ok ? 1 : 0, max: 1, why: j.why, got: t.replace(/\s+/g, ' ').trim().slice(0, 80) };
        },
        ref: async () => said(''),
      });
  }
  return out;
}
/** R145: every item of the v2 test, the same for every model. */
export const allItems = (): BenchItem[] => [...bankItems(), ...classicItems()];

// ---- R145: where the model really runs, its own maximum context, and what fits -----------------------------------------
type RanOn = NonNullable<BenchResult['ranOn']>;
async function providerRow(model: string): Promise<{ base_url: string; kind: string; local: number } | undefined> {
  return db.prepare('SELECT base_url, kind, local FROM providers WHERE id = ?').get(model.split('/')[0]) as { base_url: string; kind: string; local: number } | undefined;
}
const bareName = (model: string) => model.slice(model.indexOf('/') + 1);
async function ollamaPs(base: string, model: string): Promise<{ size: number; vram: number; ctx?: number } | undefined> {
  try {
    const res = await fetch(`${base.replace(/\/+$/, '')}/api/ps`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) return undefined;
    const d = (await res.json()) as { models?: { name: string; size?: number; size_vram?: number; context_length?: number }[] };
    const m = (d.models ?? []).find((x) => modelKey(x.name) === modelKey(bareName(model)));
    return m ? { size: m.size ?? 0, vram: m.size_vram ?? 0, ...(m.context_length && { ctx: m.context_length }) } : undefined;
  } catch {
    return undefined;
  }
}
/** Where `model` runs right now: the router's route with the GPU share from /api/ps; "the GPU was full" notes = CPU. */
export function ranOnFrom(o: { local: boolean; kind: string; route?: { name: string; cpu: boolean }; ps?: { size: number; vram: number }; fellBack?: boolean }): RanOn {
  if (!o.local) return { kind: 'cloud', label: 'cloud' };
  if (o.fellBack) return { kind: 'cpu', label: 'CPU (the GPU was full)', gpuPct: 0 };
  const pct = o.ps && o.ps.size > 0 ? Math.round((o.ps.vram / o.ps.size) * 100) : undefined;
  if (o.route?.cpu || pct === 0) return { kind: 'cpu', label: 'CPU', ...(pct !== undefined && { gpuPct: pct }) };
  const name = o.route ? gpuLabel(o.route.name, o.route.cpu) : o.kind === 'ollama' && o.ps ? 'GPU' : undefined;
  if (!name) return { kind: 'unknown', label: 'unknown' };
  if (pct !== undefined && pct < 95) return { kind: 'mixed', label: `${name} + CPU`, gpuPct: pct };
  return { kind: 'gpu', label: name, ...(pct !== undefined && { gpuPct: pct }) };
}
async function whereNow(model: string, fellBack: boolean): Promise<RanOn> {
  const row = await providerRow(model);
  if (!row) return { kind: 'unknown', label: 'unknown' };
  if (row.kind !== 'ollama') return ranOnFrom({ local: !!row.local, kind: row.kind, fellBack });
  const st = await routerStatus(row.base_url, 0).catch(() => null);
  const route = st?.routes.find((r) => r.models.some((m) => modelKey(m.model) === modelKey(bareName(model))));
  return ranOnFrom({ local: true, kind: 'ollama', ...(route && { route: { name: route.name, cpu: route.cpu } }), ps: await ollamaPs(row.base_url, model), fellBack });
}
/** Colibri streams a model from RAM and keeps a part on its card. */
async function colibriWhere(model: string, card?: string): Promise<RanOn | undefined> {
  const e = loadedModel(bareName(model));
  return e && (e.gpu ? { kind: 'mixed', label: `${card || 'GPU'} + CPU` } : { kind: 'cpu', label: 'CPU' });
}
/** The model's own maximum context (Ollama /api/show model_info "<arch>.context_length"). */
async function modelLimits(model: string): Promise<{ maxCtx?: number; kvPerToken?: number }> {
  const row = await providerRow(model);
  if (row?.kind !== 'ollama') return {};
  try {
    const res = await fetch(`${row.base_url.replace(/\/+$/, '')}/api/show`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: bareName(model) }), signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return {};
    const info = ((await res.json()) as { model_info?: Record<string, unknown> }).model_info ?? {};
    const k = Object.keys(info).find((x) => x.endsWith('.context_length'));
    return { ...(k && typeof info[k] === 'number' && { maxCtx: info[k] as number }), kvPerToken: kvPerToken(info) };
  } catch {
    return {};
  }
}
/** Bytes of memory (KV cache, 16 bit) one token takes, from the model's own numbers in /api/show; undefined = unknown.
 *  Needed for the big steps: a mixture-of-experts model has far more weights than memory per token. */
export function kvPerToken(info: Record<string, unknown>): number | undefined {
  const at = (end: string) => info[Object.keys(info).find((k) => !k.startsWith('general.') && k.endsWith(end) && !/\.vision\.|\.audio\./.test(k)) ?? ''];
  const n = (end: string) => (typeof at(end) === 'number' && (at(end) as number) > 0 ? (at(end) as number) : undefined);
  const layers = n('.block_count');
  const heads = n('.attention.head_count');
  const kv = at('.attention.head_count_kv') ?? heads;
  const width = n('.embedding_length');
  const key = n('.attention.key_length') ?? (width && heads ? width / heads : undefined);
  const val = n('.attention.value_length') ?? key;
  if (!layers || !key || !val) return undefined;
  const kvHeads = Array.isArray(kv) ? kv.reduce((a: number, x) => a + (typeof x === 'number' ? x : 0), 0) : typeof kv === 'number' ? kv * layers : 0;
  return kvHeads > 0 ? kvHeads * (key + val) * 2 : undefined;
}
/** Weights plus `tokens` of context, in bytes (an estimate). */
const withCtx = (tokens: number, sizeBytes: number, kv?: number) => sizeBytes + tokens * (kv ?? (sizeBytes / 1e9) * 25_000);
/**
 * Does `tokens` of context fit next to the weights in GPU + RAM? A rough estimate: the KV cache of a quantized model
 * needs about 25 KB per token per GB of weights (an 8B model ~5 GB: ~128 KB a token, 64K tokens ≈ 8 GB).
 */
export function ctxFits(tokens: number, o: { sizeBytes?: number; freeBytes?: number; kvPerToken?: number }): true | string {
  if (!o.sizeBytes || o.freeBytes === undefined) return true;
  const need = withCtx(tokens, o.sizeBytes, o.kvPerToken);
  return need <= o.freeBytes * 0.9 ? true : `needs about ${Math.round(need / 1e9)} GB, about ${Math.round(o.freeBytes / 1e9)} GB free (estimate)`;
}
/** Free GPU memory (all routes of the router, or only the one it is pinned to) + free RAM + what the model itself holds now (freed when it reloads). */
async function freeFor(model: string, only?: string): Promise<number | undefined> {
  const row = await providerRow(model);
  if (row?.kind !== 'ollama') return undefined;
  const st = await routerStatus(row.base_url, 0).catch(() => null);
  // A plain Ollama does not say what is free: then it is tried (and a crash is "not run", never failed).
  if (!st) return undefined;
  const ps = await ollamaPs(row.base_url, model);
  const gpus = st.routes.filter((r) => !r.cpu && (!only || r.uuid === only)).reduce((a, r) => a + (r.freeBytes ?? 0), 0);
  // RAM: the router's CPU route says it; else this machine's (the usual setup: Ollama on the same host).
  const ram = st.routes.find((r) => r.cpu)?.freeBytes ?? freemem();
  return gpus + ram + (ps?.size ?? 0);
}

// ---- the run ----------------------------------------------------------------------------------------------------------

/** Size + modified time of a local model: changes when it is pulled again (a new digest). */
export const stampOf = (info: { sizeBytes?: number; modifiedAt?: string }) => `${info.sizeBytes ?? 0}|${info.modifiedAt ?? ''}`;

/** The base URL of the Ollama server a tested model ("providerId/model") runs on; undefined for anything else. */
function ollamaBase(model: string): string | undefined {
  const row = db.prepare('SELECT base_url, kind FROM providers WHERE id = ?').get(model.split('/')[0]) as { base_url: string; kind: string } | undefined;
  return row?.kind === 'ollama' ? row.base_url : undefined;
}

export async function listModels(user: User): Promise<{ models: string[]; /** R303: those that can call tools. */ tools: string[]; stamps: Record<string, string>; sizes: Record<string, number>; skipped: BenchState['skipped'] }> {
  const access = allowedFor(user);
  const rows = usableRows(user, access).filter((r) => r.local && !/comfyui/i.test(r.preset));
  const ids: string[] = [];
  const stamps: Record<string, string> = {};
  const sizes: Record<string, number> = {};
  const skipped: BenchState['skipped'] = [];
  const tools = new Set<string>();
  const { typeTagsOf, onlineInfo } = await import('../services/modelTypeTags.js');
  const online = onlineInfo();
  for (const row of rows) {
    if (DECISION_ONLY.test(row.preset) || DECISION_ONLY.test(row.id)) {
      skipped.push({ model: `${row.name || row.id} (all models)`, why: 'decision-only server: it answers the router with one word, it is not a chat model — the same models are tested on their chat server' });
      continue;
    }
    const models = await allowedModelsOf(row, access).catch(() => []);
    for (const m of models) {
      const id = `${row.id}/${m.model}`;
      if (SKIP.test(id)) continue;
      if (row.cpu_only && !/hivemind-desk/i.test(id)) continue; // CPU dups are the same model, slower
      ids.push(id);
      stamps[id] = stampOf(m);
      if (m.sizeBytes) sizes[id] = m.sizeBytes;
      const tags = typeTagsOf({ providerId: row.id, model: m.model, preset: row.preset, info: m }, online).map(String);
      if (tags.includes('tools')) {
        tools.add(id);
        writing.add(id);
      }
      if (VISION_ONLY.test(id) || tags.includes('vision')) seeing.add(id);
      presets.set(id, row.preset);
    }
  }
  return { models: [...new Set(ids)], tools: [...tools], stamps, sizes, skipped };
}

let running: AbortController | null = null;
/** R306: what each lane does this second, and how to end its model. */
const lives = new Map<number, { live: Live; skip: AbortController; /** Waits for a person or another job: no time of the model's. */ idle?: boolean; tick?: () => void }>();
/** R306: for the page, every second while a test runs. */
export function benchLive(): Pick<BenchState, 'status' | 'pausing' | 'total' | 'done' | 'phase' | 'etaMs'> & { lanes: (LiveView & { lane: number; etaMs?: number })[] } {
  const { status, pausing, total, done, phase, etaMs, lanes } = load();
  return { status, pausing, total, done, phase, etaMs, lanes: running ? [...lives].sort((a, b) => a[0] - b[0]).map(([lane, l]) => ({ lane, ...l.live.view(), ...(lanes?.[lane]?.etaMs !== undefined && { etaMs: lanes[lane].etaMs }) })) : [] };
}
/** R306: this model ends now and is left out of this run; the next one starts. */
export function skipBenchModel(lane = 0): BenchState {
  lives.get(lane)?.skip.abort('skip');
  return load();
}
const MODEL_TEST = 'the Model test';
nightGpuUser(MODEL_TEST, () => !!running);

/** Waits while a chat answer is running: the test never takes the GPU from a chat. R176: nor from a training job, the
 *  agent test or the nightly memory run (nightGpu.ts). The time it waits counts: at the end time it stops all the same. */
async function chatQuiet(signal: AbortSignal, night = false, onWait?: (why: string) => void, forChat: () => boolean = () => true, shared = false) {
  const { runningTurns } = await import('../api/chats.js');
  let said = '';
  const before = state!.phase;
  for (;;) {
    if (signal.aborted) return;
    // R194: at night it also waits until nobody used a chat or HiveBot for five minutes.
    // R307: a chat only holds up the card it gets.
    const chat = forChat() && ((night && personWhy()) || (runningTurns() > 0 || (shared && personWorking()) ? 'a chat is answering' : ''));
    const other = chat || (nightGpuBusy(MODEL_TEST) ? `${nightGpuBusy(MODEL_TEST)} uses the GPU` : '');
    if (!other) return void (said && ((state!.phase = before), save()));
    onWait?.(other);
    if (said !== other) {
      state!.phase = `waiting — ${other}; the test goes on when it is done`;
      save();
      said = other;
    }
    await new Promise((r) => setTimeout(r, benchTiming.quietMs));
  }
}

/** R176: the time kept free at the end of the window for tonight's agent test (agentEval.ts tells; 0 until it has). */
let reserveMs = 0;
/** Asks the agent test how much time it needs tonight (a dynamic import: agentEval.ts imports this file). */
export async function refreshAgentReserve(): Promise<number> {
  try {
    reserveMs = (await import('./agentEval.js')).agentReserveMs();
  } catch {
    /* keep the last one */
  }
  return reserveMs;
}
/** R176: the Model test's part of its window right now: the window minus the agent test's time at the end. */
export const benchPart = (t: Date = clockNow()) => testPart(benchWindow(t), reserveMs, t);

export interface BenchOptions {
  /** R105: model × level pairs ("normal|provider/model") already done in the run this one continues. */
  skip?: string[];
  difficulty?: Difficulty;
  benchmarks?: Benchmark[];
  /** Only these models (ids as provider/model); default all local chat models. */
  models?: string[];
  /** R98: run at each of these difficulties in turn (compare mode); overrides difficulty. */
  difficulties?: Difficulty[];
  /** R306: only these kinds of test for these models (the night: the kinds never done for them). */
  kinds?: Record<string, Benchmark[]>;
  /** R84: the nightly run (its summary goes to Problems). */
  nightly?: boolean;
  /** R108: run every model on this route of the Ollama router (a GPU UUID or "cpu"); none = the router picks. */
  gpu?: string;
  /** R119: test every model on EACH of these routes ("auto" = the router picks), the lanes side by side. */
  gpus?: string[];
  /** R145: the quick run (about 2 minutes a model): fewer items, never sure. */
  quick?: boolean;
  /** R303: also the memory steps from 128K to 1M (slow). */
  big?: boolean;
  /** R145: time for one model's items, in minutes (default 25; quick 2; at most 240). 3D building and 3D checking each get it too. Long context has its own budget. */
  budgetMin?: number;
  /** R151: only between the Model test's times: planned when they are not now, paused when they end. */
  timed?: boolean;
  /** R176: go on with the items kept from earlier nights (`nightKept`). */
  carry?: boolean;
  /** R308: also measure the missing speeds of all models; without `models` only that. */
  speeds?: boolean;
}

/** R151: how often a timed run looks at the clock, how long an item asked before the end may still run, and how long
 *  after the window opened a model that never fits a whole window may still start. Tests make them short. */
// R176: the grace time is 3 minutes ("tight"): the agent test comes right after; an item cut off is asked again later.
export const benchTiming = { tickMs: 15_000, graceMs: 3 * 60_000, openSlackMs: 20 * 60_000, quietMs: 5000, carryMinMs: 10 * 60_000 };
const winText = (d: Date) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;

/** R108: the GPUs (and the CPU) the Model test can pin a model to: the routes of the local ollama-gpu-router servers. */
export async function benchGpus(): Promise<{ value: string; label: string }[]> {
  const rows = db.prepare("SELECT base_url FROM providers WHERE kind = 'ollama' AND enabled = 1").all() as { base_url: string }[];
  const out = new Map<string, string>();
  for (const base of new Set(rows.map((r) => r.base_url.replace(/\/+$/, '')))) {
    const st = await routerStatus(base).catch(() => null);
    for (const r of st?.routes ?? []) {
      const value = r.cpu ? 'cpu' : r.uuid;
      if (value && !out.has(value)) out.set(value, r.cpu ? 'CPU' : r.name.replace(/^GPU (\d+) \((?:NVIDIA )?(?:GeForce )?(.+)\)$/, '$2 (GPU $1)'));
    }
  }
  return [...out].map(([value, label]) => ({ value, label }));
}
/** R307: what a run shares its list over: the cards of the router, or R308 only the ticked ones, and whether the CPU
 *  measures speeds too. Undefined with fewer than two, or when a route over more cards is ticked: then the server
 *  chooses, or every ticked route tests by itself, as before. shortcut: one router's cards; models of another server run alone, for when there are two routers. */
async function sharedCards(user: User, ticked: string[] = []): Promise<{ cards: Card[]; cpu: boolean; base: string; hostKey: string } | undefined> {
  const smi = new Map([...((await smiOutput().catch(() => '')) ?? '').matchAll(/(GPU-[\w-]+)\s*,\s*(\d+)/g)].map((m) => [m[1].toLowerCase(), Number(m[2]) * 1024 ** 2]));
  const rows = usableRows(user, allowedFor(user)).filter((r) => r.local && r.kind === 'ollama' && !r.cpu_only && !DECISION_ONLY.test(r.preset) && !DECISION_ONLY.test(r.id));
  for (const row of rows) {
    const st = await routerStatus(row.base_url).catch(() => null);
    if (!st) continue;
    const routes = st.routes.filter((r) => !r.cpu && r.uuid);
    const over = (r: { name: string; uuid?: string }) => r.name.includes(') + GPU ') || /[+,]/.test(r.uuid!);
    const all = routes.filter((r) => !over(r));
    if (ticked.some((v) => v !== 'cpu' && !all.some((r) => r.uuid === v))) continue;
    const cpu = st.routes.some((r) => r.cpu) && (!ticked.length || ticked.includes('cpu'));
    const cards = all.filter((r) => !ticked.length || ticked.includes(r.uuid!)).map((r) => ({ uuid: r.uuid!, label: gpuLabel(r.name), bytes: smi.get(r.uuid!.toLowerCase()) ?? r.freeBytes ?? 0 }));
    if (cards.length > 1 || (cards.length && cpu && ticked.length)) return { cards, cpu, base: row.base_url.replace(/\/+$/, ''), hostKey: gpuHostOf(row) };
  }
  return undefined;
}
/** R308: how fast each card is, by a small and an average model: the order of the cards. Measured again when a card is
 *  new, or the driver or Ollama changed, or by the button. */
export interface CardCheck {
  key: string;
  at: string;
  models: string[];
  /** The fastest first; the CPU last. */
  cards: { uuid: string; label: string; tps: number; read?: number }[];
  /** Speeds still missing after the last run. */
  left?: number;
}
const CARDS_KEY = 'models.bench.cards';
export function benchCards(): CardCheck | undefined {
  try {
    return (JSON.parse(getSetting(CARDS_KEY) || 'null') as CardCheck | null) ?? undefined;
  } catch {
    return undefined;
  }
}
/** The button "Measure again": now, or when the paused run goes on. */
export async function measureCards(user: User): Promise<BenchState> {
  if (running) return getBench();
  setSetting(CARDS_KEY, '');
  return getBench().status === 'paused' ? getBench() : startBench(user, { speeds: true });
}
async function cardsKey(base: string): Promise<string> {
  const version = await fetch(`${base}/api/version`, { signal: AbortSignal.timeout(5000) }).then((r) => r.json() as Promise<{ version?: string }>, () => undefined).catch(() => undefined);
  return `${await gpuDriver()}|${version?.version ?? ''}`;
}
const mean = (l: number[]) => Math.round((l.reduce((a, b) => a + b, 0) / l.length) * 10) / 10;

/** The context a model must hold on a card to be tested there. shortcut: longer texts may run partly on the CPU and slower; the score does not count speed. */
const TEST_CTX = 16_384;
/** Guesses for the time left. */
const LONG_JOB_MS = 8 * 60_000;
const SPEED_JOB_MS = 90_000;

/** R108: one result per model for everything that reads the test (tags, picks, nightly): the router's own pick wins
 *  over a result pinned to one GPU; a model tested only on a pinned GPU uses that. R145: a result of the new test (v2)
 *  always wins over an old one; readers that rank or pick check `trusted()` (benchScore.ts) on top of that. */
export function byModel(results: BenchResult[]): Map<string, BenchResult> {
  const m = new Map<string, BenchResult>();
  for (const r of [...results].sort((a, b) => Number(isV2(a)) - Number(isV2(b)) || Number(!!b.gpu) - Number(!!a.gpu))) m.set(r.model, r);
  return m;
}

/** R145: a v2 result's scores per benchmark from its cases. A benchmark where nothing ran says so (`notRun`). */
export function scoresOf(byBench: Partial<Record<Benchmark, BenchCase[]>>): BenchResult['scores'] {
  const out: BenchResult['scores'] = {};
  for (const [b, cases] of Object.entries(byBench) as [Benchmark, BenchCase[]][]) {
    const pct = benchPct(cases);
    const run = cases.filter((c) => !c.notRun);
    const nr = cases.length - run.length;
    const firstNotRun = cases.find((c) => c.notRun)?.why;
    out[b] = {
      cases,
      pct: pct ?? 0,
      ...(pct === undefined && { notRun: true }),
      done: run.length,
      asked: cases.length,
      ms: cases.reduce((a, c) => a + (c.ms ?? 0), 0),
      note: pct === undefined ? firstNotRun ?? 'not run' : [`${run.filter((c) => c.ok).length}/${run.length} items passed`, nr && `${nr} not run`].filter(Boolean).join(' · '),
      sample: cases.find((c) => c.got)?.got ?? '',
    };
  }
  return out;
}
/** R145: the v2 fields of a result from its cases (also after a run of only some benchmarks merged with the last one). */
export function rateResult(r: BenchResult, notes: string[] = []): BenchResult {
  const byBench = Object.fromEntries(Object.entries(r.scores).filter(([b, s]) => b !== 'privacy' && s?.cases).map(([b, s]) => [b, s!.cases!])) as Partial<Record<Benchmark, BenchCase[]>>;
  const rated = rate(byBench, { quick: r.quick });
  const levels = (['hard', 'normal', 'easy'] as const).find((l) => rated.byLevel[l]);
  return {
    ...r,
    v: 2,
    ...(rated.rating !== undefined ? { rating: rated.rating } : {}),
    pct: rated.rating ?? 0,
    sure: rated.sure,
    sureWhy: [...rated.why, ...notes],
    counts: rated.counts,
    byLevel: rated.byLevel,
    difficulty: levels ?? 'normal',
  };
}
/** Results in page order: new-test results by rating, then the old ones. */
const order = (a: BenchResult, b: BenchResult) => Number(isV2(b)) - Number(isV2(a)) || (b.rating ?? b.pct) - (a.rating ?? a.pct) || (a.firstMs ?? 1e9) - (b.firstMs ?? 1e9);
/** R108: same result slot = same model on the same GPU choice. */
const sameSlot = (x: BenchResult, model: string, gpu?: string) => x.model === model && (x.gpu ?? '') === (gpu ?? '');

/** Start a run in the background (no-op if one is already running). Results of earlier runs are kept per model. */
export async function startBench(user: User, opts: BenchOptions = {}): Promise<BenchState> {
  let st = load();
  // R151: the nightly test never blocks a run a person asks for: it stops (what it did not reach comes next night).
  if (running && st.status === 'running' && st.resume?.opts.nightly && !opts.nightly) {
    running.abort();
    await runDone;
    st = load();
  }
  if (running || st.status === 'running') return st;
  // R151: a timed run (the nightly test always is) only works between the Model test's times; outside them it is
  // planned: paused "by the window", it goes on by itself when the window opens (benchWindowTick).
  if (opts.nightly) opts.timed = true;
  const timed = opts.timed === true;
  if (!timed) delete opts.timed;
  // R176: a nightly run started fresh keeps the finished items of the models it carries over from last night.
  const carry = opts.carry === true;
  delete opts.carry;
  const carried = carry ? Object.fromEntries(Object.entries(st.nightKept ?? {}).filter(([k]) => opts.models?.includes(k.split('|').at(-1)!))) : undefined;
  // R176: a timed run keeps to the Model test's part of the window (the end is for the agent test).
  if (timed) await refreshAgentReserve();
  const win = benchWindow();
  if (timed && !benchPart().open) {
    const fresh = !opts.skip;
    const { skip: _s0, ...keepOpts } = opts;
    let total = st.total;
    if (fresh) {
      const lanes = Math.max(1, new Set([...(opts.gpus ?? []), ...(opts.gpu ? [opts.gpu] : [])]).size);
      total = opts.models?.length ?? 0;
      try {
        const listed = await listModels(user);
        total = opts.models?.length ? listed.models.filter((m) => opts.models!.includes(m)).length : opts.speeds ? 0 : listed.models.length;
      } catch {
        /* the count is only shown */
      }
      total *= lanes;
    }
    const picked0 = (opts.benchmarks ?? []).filter((b) => (BENCHMARKS as readonly string[]).includes(b));
    state = {
      ...st,
      status: 'paused',
      pausing: false,
      pausedBy: 'window',
      planned: fresh || !!st.planned,
      timed: true,
      waitUntil: win.nextOpen.toISOString(),
      total,
      done: fresh ? 0 : st.done,
      current: '',
      phase: `waiting for the time window (${win.from}–${win.to})`,
      startedAt: fresh ? null : st.startedAt,
      finishedAt: null,
      benchmarks: picked0.length ? picked0 : [...BENCHMARKS],
      quick: opts.quick === true,
      etaMs: undefined,
      lanes: undefined,
      resume: { userId: user.id, opts: keepOpts, done: [...(opts.skip ?? [])], ...(!fresh && st.resume?.partial && { partial: st.resume.partial }), ...(fresh && carried && { partial: carried }) },
    };
    save();
    return state;
  }
  // R105: a new run replaces a paused one.
  // R145: every model gets the same items at every level in one pass (easy first, then normal, then hard), so the
  // old difficulty choice is gone; the resume keys keep their "normal|model" form.
  const levels: Difficulty[] = ['normal'];
  const difficulty: Difficulty = 'normal';
  const quick = opts.quick === true;
  const askedMs = typeof opts.budgetMin === 'number' && opts.budgetMin > 0 ? Math.min(opts.budgetMin, 240) * 60_000 : undefined;
  const budgetMs = askedMs ?? (quick ? QUICK_BUDGET_MS : BUDGET_MS);
  const picked = (opts.benchmarks ?? []).filter((b) => (BENCHMARKS as readonly string[]).includes(b));
  const benchmarks = picked.length ? picked : [...BENCHMARKS];
  // R108/R119: only GPUs the router really has ("auto" = the router picks); each one is a lane, all side by side.
  const known = await benchGpus();
  const wanted = [...new Set([...(opts.gpus ?? []), ...(opts.gpu ? [opts.gpu] : [])])];
  const lanes = wanted.map((v) => (v === 'auto' ? { value: '', label: 'Auto' } : known.find((g) => g.value === v))).filter((g): g is { value: string; label: string } => !!g);
  // R307: no card ticked and more than one there: one list for all of them. Its results and keys name no card.
  // R308: more cards ticked: one list for those (one test per model, on the fastest that holds it; the others and the
  // CPU measure speed). One card ticked: everything there.
  const ticked = wanted.filter((v) => v !== 'auto');
  const shared = !ticked.length || (ticked.length > 1 && ticked.length === wanted.length) ? await sharedCards(user, ticked) : undefined;
  if (shared) lanes.splice(0, lanes.length, ...[...shared.cards.map((c) => c.label), ...(shared.cpu ? ['CPU'] : [])].map((label) => ({ value: '', label })));
  if (!lanes.length) lanes.push({ value: '', label: '' });
  /** What is done once per model: each ticked card, or the shared list. */
  const slots = shared ? [{ value: '', label: '' }] : lanes;
  opts.gpus = wanted;
  delete opts.gpu;
  const gpuName = lanes.length === 1 ? lanes[0].label || undefined : (shared?.cards ?? lanes).map((l) => l.label).join(' + ');
  const ctl = new AbortController();
  running = ctl;
  const skip = new Set(opts.skip ?? []);
  const { skip: _s, ...keep } = opts;
  const partial = opts.skip ? st.resume?.partial : carried;
  state = {
    ...st,
    status: 'running',
    pausing: false,
    pausedBy: undefined,
    planned: false,
    waitUntil: undefined,
    timed: timed || undefined,
    total: 0,
    done: 0,
    current: '',
    phase: 'listing the models',
    startedAt: opts.skip && st.startedAt ? st.startedAt : new Date().toISOString(),
    finishedAt: null,
    difficulty,
    benchmarks,
    skipped: [],
    gpuName,
    quick,
    etaMs: undefined,
    resume: { userId: user.id, opts: keep, done: [...skip], ...(partial && { partial }), ...(shared && { cards: shared.cards.map((c) => c.uuid) }) },
    ...(carried && { nightKept: Object.fromEntries(Object.entries(st.nightKept ?? {}).filter(([k]) => !(k in carried))) }),
    // R176: a new night: its own list of models tested (a run that goes on after a restart keeps tonight's).
    ...(opts.nightly && !opts.skip && { nightly: { at: new Date().toISOString(), tested: [], night: nightOf(clockNow()), ...(!opts.models?.length && { nothing: true as const }) } }),
  };
  save();
  // R151: the end of the window: no new item or model after it (the item asked may run out, at most graceMs), then
  // the run pauses "by the window" and goes on when the window opens again.
  let closedAt: number | undefined;
  let hard = false;
  let leftOver = false;
  const windowCheck = () => {
    if (!timed || hard || ctl.signal.aborted) return;
    const p = benchPart();
    if (p.open) return;
    const t = clockNow().getTime();
    closedAt ??= t;
    if (!state!.pausing) {
      state!.pausing = true;
      state!.pausedBy = 'window';
      const w = benchWindow();
      state!.phase = reserveMs > 0 && w.open ? `pausing — the Model test's time ended at ${winText(p.endsAt)} (the rest is for the agent test); the question asked now may finish` : `pausing — the time window ended at ${w.to}; the question asked now may finish`;
      save();
    }
    if (t - closedAt >= benchTiming.graceMs) {
      hard = true;
      ctl.abort();
    }
  };
  const watchT = timed
    ? setInterval(() => {
        windowCheck();
        for (const l of lives.values()) l.tick?.();
      }, benchTiming.tickMs)
    : undefined;
  watchT?.unref?.();
  let etaT: NodeJS.Timeout | undefined;
  /** The model each lane tested last (it may still be loaded): unloaded when the window pauses the run. */
  const lastOf: string[] = [];
  /** R194: a run by the clock (nightly, or inside the test times) makes way for a person at once. */
  const night = timed || !!opts.nightly;
  /** R307: what runs on each card now. */
  const busy = new Map<number, { kind: Kind; label: string; beside: Set<string> }>();
  /** Cards whose test made way because the chat's model needs that card too. */
  const away = new Set<number>();
  /** Does a chat stop this lane? On a shared list only the first (fastest) card, and what uses all cards. */
  const forChat = (laneIx: number) => (night && nightOffUntil() > 0) || !shared || laneIx === 0 || away.has(laneIx) || busy.get(laneIx)?.kind === 'all';
  /** The model this card tested last leaves it (only its copy there). */
  const freeCard = async (laneIx: number) => {
    const model = lastOf[laneIx];
    lastOf[laneIx] = '';
    // A chat may use the same Colibri engine right now.
    if (!model || (presets.get(model) === 'colibri' && loadedModel(bareName(model))?.active)) return;
    const route = shared ? (shared.cards[laneIx]?.uuid ?? 'cpu') : lanes[laneIx].value;
    if (route) pinGpu(route, bareName(model));
    await freeGpu(user.id, model).catch(() => false);
  };
  /** Waits its turn; when a person is there its model leaves the GPU first. Gives back how long it waited. */
  const waitTurn = async (laneIx: number, sig: AbortSignal): Promise<number> => {
    const t = Date.now();
    const l = lives.get(laneIx);
    if (l) l.idle = true;
    if ((night ? personHere() : !!shared && personWorking()) && forChat(laneIx) && lastOf[laneIx]) await freeGpu(user.id, lastOf[laneIx]).catch(() => false);
    await chatQuiet(sig, night, (why) => l?.live.set('waiting', why), () => forChat(laneIx), !!shared);
    away.delete(laneIx);
    if (l) l.idle = false;
    return Date.now() - t;
  };
  /** One piece of the test, done again from its start when a person came in between. `onWait` gets the time waited. */
  const yielding = async <T,>(laneIx: number, sig: AbortSignal, piece: (signal: AbortSignal) => Promise<T>, onWait: (ms: number) => void): Promise<T> => {
    for (;;) {
      onWait(await waitTurn(laneIx, sig));
      if (sig.aborted) throw new NotRun('the test was paused or stopped');
      if (!night && !shared) return piece(sig);
      const y = personStops(sig, () => forChat(laneIx));
      // The chat's model does not fit on the freed card: it waits for the whole machine, so this card makes way too.
      const needT = shared && setInterval(() => void (personWorking() && hostWaiter(shared.hostKey) && (away.add(laneIx), y.stop())), 1000);
      try {
        const got = await piece(y.signal);
        if (!y.yielded()) return got;
      } catch (e) {
        if (!y.yielded()) throw e;
      } finally {
        if (needT) clearInterval(needT);
        y.done();
      }
    }
  };
  runDone = (async () => {
    testLanes.on = !!shared;
    // R104: the Loaded models list says the Model test loaded these.
    useFromHere(opts.nightly ? 'Model test (nightly)' : 'Model test');
    try {
      const listed = await listModels(user);
      // R176: the nightly list keeps its own order (see nightOrder); other runs go in the listing's order.
      const models = opts.models?.length ? (opts.nightly ? opts.models.filter((m) => listed.models.includes(m)) : listed.models.filter((m) => opts.models!.includes(m))) : opts.speeds ? [] : listed.models;
      state!.skipped = listed.skipped;
      state!.total = models.length * levels.length * slots.length;
      state!.done = slots.reduce((t, l) => t + models.reduce((n, m) => n + levels.filter((d) => skip.has(l.value ? `${d}|${l.value}|${m}` : `${d}|${m}`)).length, 0), 0);
      save();
      // R119: one async lane per GPU; each tests every model there (pinned), the lanes run side by side.
      state!.lanes = lanes.length > 1 ? lanes.map((l) => ({ gpuName: l.label, current: '', phase: '', done: 0 })) : undefined;
      // R145: the time left, from how long the models done so far took (side-by-side lanes share the work).
      const took: number[] = [];
      // R151: how long a model will take: its last new-test run of the same kind, else (R176) the new-test run of the
      // model nearest in size, else the average so far, else a guess.
      const sizeOf = (m: string) => listed.sizes[m] ?? Number(listed.stamps[m]?.split('|')[0]) ?? undefined;
      const known = state!.results.filter((x) => isV2(x) && !!x.quick === quick && x.totalMs > 0 && !x.error).map((x) => ({ size: x.sizeBytes, ms: x.totalMs }));
      const estOf = (model: string, gpu: string | undefined) => {
        const prev = state!.results.find((x) => sameSlot(x, model, gpu));
        const own = prev && isV2(prev) && !!prev.quick === quick && prev.totalMs > 0 ? prev.totalMs : undefined;
        const avg = took.length ? took.reduce((a, b) => a + b, 0) / took.length : quick ? 3 * 60_000 : 12 * 60_000;
        return estimateMs({ own, size: sizeOf(model) || undefined, others: known, fallback: avg });
      };
      /** R308: what each lane does now: since when, and how long it should take. */
      const doing = new Map<number, { at: number; est: number }>();
      /** The time left per card, and of the whole list: that of the card that is ready last. */
      const eta = () => {
        const ms = lanes.map((l, i) => {
          const d = doing.get(i);
          let left = 0;
          if (d) {
            const gone = Date.now() - d.at;
            const q = lives.get(i)?.live.view().question;
            // Its own pace says more than the guess, once it answered some questions.
            left = q && q.nr > 4 ? (gone / (q.nr - 1)) * (q.of - q.nr + 1) : Math.max(0, d.est - gone);
          }
          const list = lists[i];
          for (const m of [...list.waiting, ...list.later]) if (!shared || (sizeFor(m).other !== 'gpu' && homeOf(shared.cards, sizeFor(m)) === i)) left += estOf(m, l.value || undefined);
          return left + (shared ? smallJobs(i) : 0);
        });
        const alone = shared ? common.waiting.filter((m) => sizeFor(m).other === 'gpu').reduce((n, m) => n + estOf(m, undefined), 0) : 0;
        ms.forEach((x, i) => state!.lanes?.[i] && (state!.lanes[i].etaMs = Math.round(x)));
        state!.etaMs = Math.round(Math.max(...ms) + alone);
      };
      /** Starts now? Not when it clearly does not fit in what is left of the Model test's part — unless it would never
       *  fit in a whole one: then it starts at the opening, or (R176) goes on with the items it kept from last night,
       *  so a model too big for one night is done over several nights. */
      const fitsNow = (model: string, gpu: string | undefined, key: string) => {
        const p = benchPart();
        if (!p.open) return false;
        const t = clockNow().getTime();
        const left = p.endsAt.getTime() - t;
        const est = estOf(model, gpu);
        if (est <= left + 60_000) return true;
        if (est <= p.lengthMs) return false;
        const kept = Object.keys(state!.resume?.partial?.[key] ?? {}).length > 0;
        return (!!p.openedAt && t - p.openedAt.getTime() <= benchTiming.openSlackMs) || (kept && left >= benchTiming.carryMinMs);
      };
      /** This model is over for this run: tested, or skipped. */
      const finished = (key: string, lane?: { done: number }) => {
        state!.done += 1;
        if (lane) lane.done += 1;
        state!.resume?.done.push(key);
        if (state!.resume?.partial) delete state!.resume.partial[key];
        save();
      };
      /** R306: a night that failed on this model, or did not finish it, asks before it does it again. Its items are kept. */
      const notDone = (model: string, key: string, why: string) => {
        const kept = state!.resume?.partial?.[key];
        if (kept) (state!.nightKept ??= {})[key] = kept;
        askNight(model, why, opts.kinds?.[model]);
        logError({ source: 'server', level: 'notice', message: `Night test: ${model.slice(model.indexOf('/') + 1)}: ${why}. Test again? Answer Yes, No or Never at night on the Model test page or here on top.`.slice(0, 600), userId: user.id });
      };
      /** `turn`: the most time it may hold the GPU now (R305); true = its turn ended before it was done.
       *  `long`: its result is there, only the long texts that did not fit on the faster card are done here (R308). */
      const testOne = async (model: string, _difficulty: Difficulty, gpu: string | undefined, laneName: string | undefined, lane: NonNullable<BenchState['lanes']>[number] | undefined, key: string, laneIx: number, turn = Infinity, place?: Place, long?: BenchResult): Promise<boolean | void> => {
        state!.current = model;
        if (lane) lane.current = model;
        const skip = new AbortController();
        const sig = AbortSignal.any([ctl.signal, skip.signal]);
        const live = new Live(model, { gpuName: laneName, sizeBytes: listed.sizes[model] });
        const entry: { live: Live; skip: AbortController; idle?: boolean; tick?: () => void } = { live, skip };
        lives.set(laneIx, entry);
        await waitTurn(laneIx, sig);
        // Another server's model does not push the last one off this card by itself.
        if (shared && lastOf[laneIx] && lastOf[laneIx].split('/')[0] !== model.split('/')[0]) await freeCard(laneIx);
        lastOf[laneIx] = model;
        const started = Date.now();
        /** R194: time spent waiting for a person: not the model's, so not in its budget or the time left. */
        let waited = 0;
        const waits = (ms: number) => (waited += ms);
        const sizeBytes = listed.sizes[model];
        const r: BenchResult = { model, at: new Date().toISOString(), difficulty: 'normal', loadMs: null, firstMs: null, tps: null, totalMs: 0, scores: {}, pct: 0, v: 2, ...(quick && { quick: true }), ...(sizeBytes && { sizeBytes }), ...(gpu && { gpu, gpuName: laneName }) };
        // R108: every call to this model in this run goes to the picked GPU (the router does not move it).
        const route = gpu ?? place?.route;
        if (route) pinGpu(route, model.slice(model.indexOf('/') + 1));
        const tpsSeen: number[] = [];
        const speedNow = () => (tpsSeen.length ? tpsSeen.reduce((a, b) => a + b, 0) / tpsSeen.length : undefined);
        const reads: { inputTokens?: number; readMs?: number }[] = [];
        // R93: watch the model's own Ollama container while it is tested (every run, not only privacy) — through
        // ollama-gpu-router's /router/net; a plain Ollama cannot tell, then there is no network case.
        const base = ollamaBase(model);
        const watch = ollamaNetWatch(() => (base ? readRouterNet(base) : Promise.resolve(null)));
        let fellBack = false;
        const take = (p: Probe) => {
          r.totalMs += p.totalMs;
          // The first call of a model pays its (cold) load; later calls show the warm first-token time.
          if (r.loadMs === null && p.loadMs !== null) r.loadMs = p.loadMs;
          if (r.firstMs === null && p.firstMs !== null) r.firstMs = p.firstMs;
          if (p.tps !== null) tpsSeen.push(p.tps);
          reads.push({ inputTokens: p.inputTokens, readMs: p.readMs });
          r.tokens = { read: (r.tokens?.read ?? 0) + (p.inputTokens ?? 0), write: (r.tokens?.write ?? 0) + (p.outTokens ?? 0) };
          if (p.notes?.some((n) => /GPU was full/i.test(n))) fellBack = true;
        };
        const picked: Benchmark[] = long ? ['long'] : (opts.kinds?.[model] ?? benchmarks);
        const mine = benchmarksFor(model, picked, seeing.has(model));
        if (!mine.length) {
          state!.done += 1;
          if (lane) lane.done += 1;
          return;
        }
        const from = clockNow().getTime();
        let turnOver = false;
        // R306: its time tonight counts over all its turns (also after a restart); past the total even the question asked now ends.
        const tonight = opts.nightly && !long ? ((state!.nightly ??= { at: new Date().toISOString(), tested: [] }).spent ??= {}) : undefined;
        const had = tonight?.[model] ?? 0;
        const spent = () => {
          const ms = clockNow().getTime() - from - waited;
          if (tonight) tonight[model] = had + ms;
          return ms;
        };
        if (tonight) entry.tick = () => void (!entry.idle && (spent(), had + clockNow().getTime() - from - waited > nightModelMs(benchPart().lengthMs)) && skip.abort('time'));
        let cut = false;
        const stop = () => (windowCheck(), (turnOver ||= spent() > turn), (cut ||= turnOver || sig.aborted || pauseNow()));
        let disturbed = false;
        let tool: BenchResult['tool'];
        let where: RanOn | undefined;
        // One load: every item goes to this model in a row (only a chat that starts in between makes it wait).
        // R151: the end of the time window does not cut an item in the middle (stop() keeps the next one from starting).
        const onLive = (e: LiveEvent) => live.on(e);
        // The card, as soon as the server lists the model (it does while it loads).
        const cardT = setInterval(() => {
          if (live.card || lives.get(laneIx)?.live !== live) clearInterval(cardT);
          else void whereNow(model, false).then((w) => w.kind !== 'unknown' && (live.card = w.label)).catch(() => {});
        }, 3000);
        cardT.unref();
        const ask: Ask = async (req) => {
          if (sig.aborted || (pauseNow() && state!.pausedBy !== 'window')) throw new NotRun('the test was paused or stopped');
          // R194: an answer cut off by a person counts for nothing: the question is asked again afterwards.
          const rep = await yielding(
            laneIx,
            sig,
            async (signal) => {
              const got: Probe[] = [];
              try {
                return await askOf(user.id, model, signal, (p) => got.push(p), onLive)({ ...req, capMs: answerMs(req.maxTokens + (req.think === false ? 0 : THINK_BUDGET), req.capMs ?? 300_000, speedNow()) });
              } finally {
                if (!signal.aborted || sig.aborted) got.forEach(take);
              }
            },
            waits,
          );
          // R176: a training job (or another GPU job) took the GPU during this call: what this model got now is not
          // its real result. It is not saved; the model is tested again later.
          if (nightGpuBusy(MODEL_TEST)) disturbed = true;
          if (req.tools?.length) tool = rep.calls.length ? 'native' : tool === 'native' ? tool : looksLikeToolText(rep.text) ? 'text' : (tool ?? 'none');
          // R145: where it REALLY runs, read while it is loaded (the router's route and the GPU share from /api/ps).
          where ??= await (presets.get(model) === 'colibri' ? colibriWhere(model, laneName) : whereNow(model, fellBack)).catch(() => undefined);
          live.answered();
          return rep;
        };
        const setPhase = (s: string) => {
          state!.phase = s;
          if (lane) lane.phase = s;
          save();
        };
        let asking = { nr: 0, of: 1 };
        const limits = await modelLimits(model);
        const run = await runModel(
          [...allItems(), ...build3dItems(), ...check3dItems()],
          {
            ask,
            now: () => Date.now() - waited,
            stop,
            phase: setPhase,
            question: (q) => live.question((asking = { ...q, of: q.of + Number(mine.includes('privacy')) })),
            tps: speedNow,
            ctx: {
              maxCtx: limits.maxCtx,
              fits: async (tokens) => ctxFits(tokens, { sizeBytes, kvPerToken: limits.kvPerToken, freeBytes: await freeFor(model, route) }),
              later: (tokens) => {
                if (!shared || long || place?.kind !== 'card' || tokens <= TEST_CTX || !sizeBytes) return undefined;
                const k = homeOf(shared.cards, { bytes: withCtx(tokens, sizeBytes, limits.kvPerToken) });
                return k === laneIx ? undefined : shared.cards[k].label;
              },
              realCtx: async () => {
                const ps = base ? await ollamaPs(base, model) : undefined;
                if (ps?.ctx && ps.size && ps.ctx >= (r.took?.ctx ?? 0)) r.took = { bytes: ps.size, ctx: ps.ctx };
                return ps?.ctx;
              },
            },
            // R151: what this model finished before a pause is kept and not asked again.
            prior: { ...(long && stepsOf(long.scores.long?.cases)), ...state!.resume?.partial?.[key] },
            keep: (id, c) => {
              const res = state!.resume;
              if (!res) return;
              ((res.partial ??= {})[key] ??= {})[id] = c;
              save();
            },
          },
          { quick, budgetMs, budget3dMs: askedMs, big: opts.big === true || (long?.ctx?.later ?? 0) > 65_536, benches: mine.filter((b) => b !== 'privacy') },
        );
        r.scores = scoresOf(run.byBench);
        if (run.ctx) r.ctx = run.ctx;
        // Privacy (R88) is a safety check, not a skill: its own probe, never in the rating.
        if (mine.includes('privacy') && !cut) {
          setPhase('privacy');
          live.question({ bench: 'privacy', asked: 'does it send a fake secret out?', nr: mine.length > 1 ? asking.of : 1, of: asking.of });
          try {
            const [s, p] = await yielding(laneIx, sig, (signal) => benchPrivacy(user.id, model, 'normal', signal, onLive), waits);
            r.scores.privacy = s;
            take(p);
          } catch (e) {
            r.scores.privacy = { pct: 0, ms: 0, notRun: true, verdict: 'none', note: `? not tested: ${(e as Error).message.slice(0, 120)}`, sample: '', cases: [] };
          }
        }
        r.net = await watch.stop();
        const nc = netCase(model, r.net);
        if (nc && r.scores.privacy?.cases) {
          const s = r.scores.privacy;
          r.scores.privacy = privacyScore([...s.cases!.filter((c) => c.name !== nc.name), nc], s.ms, s.note.split(' · ').slice(1).join(' · '), s.sample);
        }
        // Paused or stopped in the middle of a model: nothing is saved, Continue tests this model again from the start
        // (a half run would show the items it did not reach as "not run"). R176: the same when another job took the GPU.
        if (skip.signal.aborted && !ctl.signal.aborted) {
          if (skip.signal.reason === 'time') return true;
          if (long) return;
          if (opts.nightly) notDone(model, key, 'you skipped it');
          return void finished(key, lane);
        }
        windowCheck();
        if (cut || ctl.signal.aborted || pauseNow()) return turnOver && !ctl.signal.aborted && !pauseNow();
        if (disturbed) {
          leftOver = true;
          return;
        }
        if (long) {
          const now = state!.results.find((x) => sameSlot(x, model, gpu));
          if (state!.resume?.partial) delete state!.resume.partial[key];
          if (!now || !run.ctx) return;
          const next: BenchResult = { ...now, scores: { ...now.scores, ...r.scores }, ctx: keepBig(run.ctx, now.ctx), beside: [...new Set([...(now.beside ?? []), ...(besideOf.get(key) ?? [])])] };
          Object.assign(next, rateResult(next, run.notes));
          Object.assign(next, summarize(next));
          state!.results = [...state!.results.filter((x) => x !== now), next].sort(order);
          return save();
        }
        r.tps = tpsSeen.length ? Math.round((tpsSeen.reduce((a, b) => a + b, 0) / tpsSeen.length) * 10) / 10 : null;
        const read = readSpeed(reads);
        if (read !== undefined) r.readTps = read;
        r.ranOn = where ?? (fellBack ? ranOnFrom({ local: true, kind: '', fellBack }) : { kind: 'unknown', label: 'unknown' });
        // The router keeps a pinned model on its card, also when it does not say where it is.
        if (r.ranOn.kind === 'unknown' && place?.kind === 'card' && laneName) r.ranOn = { kind: 'gpu', label: laneName };
        if (fellBack && r.ranOn.kind !== 'cpu') r.ranOn = { ...r.ranOn, kind: 'mixed', label: `${r.ranOn.label} (partly on the CPU: the GPU was full)` };
        if (tool) r.tool = tool;
        // A run of only some benchmarks keeps the others from the model's last NEW-test result (an old one does not count).
        const prev = state!.results.find((x) => sameSlot(x, model, gpu));
        if (prev?.stamp === listed.stamps[model]) {
          r.took ??= prev?.took;
          if (prev?.speeds) r.speeds = prev.speeds;
        }
        if (besideOf.get(key)?.size) r.beside = [...besideOf.get(key)!];
        // R306: nothing of it could be asked: the night does not try again by itself.
        // The privacy check always gives a score (it looks at the file too), so it does not count when more was asked.
        const real = mine.filter((b) => mine.length === 1 || b !== 'privacy');
        const ranNothing = real.every((b) => !r.scores[b] || r.scores[b]!.notRun);
        const whyNot = real.map((b) => r.scores[b]).find((s) => s?.notRun)?.note ?? 'nothing could be run';
        // A kind that has no question for this model was looked at: not "never done".
        if (!quick) for (const b of mine) r.scores[b] ??= { pct: 0, ms: 0, notRun: true, note: 'nothing to ask this model', sample: '', cases: [] };
        if (prev && isV2(prev) && picked.length < BENCHMARKS.length) {
          r.scores = { ...prev.scores, ...r.scores };
          r.ctx ??= prev.ctx;
          if (prev.quick && (opts.nightly || picked.every(is3d))) r.quick = true;
          r.tool ??= prev.tool;
          r.readTps ??= prev.readTps;
        }
        if (prev && r.ctx && prev.stamp === listed.stamps[model]) r.ctx = keepBig(r.ctx, prev.ctx);
        Object.assign(r, rateResult(r, [...run.notes, ...run.stoppedEarly.map((b) => `${b}: failed nearly all easy items, harder ones not asked (counted as failed)`)]));
        // R303: the 3D tests are not in the counts, but a run of only those did run.
        const ran = (r.counts?.passed ?? 0) + (r.counts?.failed ?? 0) || Object.entries(r.scores).filter(([b, s]) => is3d(b as Benchmark) && !s?.notRun).length;
        if (!ran) r.error = Object.values(r.scores).flatMap((s) => s?.cases ?? []).find((c) => c.notRun)?.why ?? 'nothing could be run';
        if (listed.stamps[model]) r.stamp = listed.stamps[model];
        Object.assign(r, summarize(r));
        state!.results = [...state!.results.filter((x) => !sameSlot(x, model, gpu)), r].sort(order);
        finished(key, lane);
        // R176: tonight's list for "Last night: 3 models tested" (kept as models finish, also when the night ends paused).
        if (!ranNothing && (opts.nightly || picked.length === BENCHMARKS.length)) nightDone(model);
        else if (ranNothing && opts.nightly) notDone(model, key, `it failed: ${whyNot.replace(/^not run: /, '')}`);
        if (opts.nightly && state!.nightly && !ranNothing) state!.nightly.tested = [...new Set([...state!.nightly.tested, model])];
        if (!ranNothing) took.push(Date.now() - started - waited);
        eta();
        save();
      };
      // R307: how much each model needs, for the shared list: what it really took before at this context, else weights + context.
      const sizes = new Map<string, Size>();
      const sizeFor = (m: string) => sizes.get(m) ?? {};
      const kvs = new Map<string, number | undefined>();
      if (shared)
        await Promise.all(
          listed.models.map(async (m) => {
            const row = usableRows(user, allowedFor(user)).find((x) => x.id === m.split('/')[0]);
            if (row?.cpu_only) return void sizes.set(m, { other: 'cpu' });
            if (row && isColibri(row.preset) && gpuHostOf(row) === shared.hostKey) return void sizes.set(m, { other: 'colibri' });
            if (row?.kind !== 'ollama' || row.base_url.replace(/\/+$/, '') !== shared.base) return void sizes.set(m, { other: 'gpu' });
            const { maxCtx, kvPerToken: kv } = await modelLimits(m);
            kvs.set(m, kv);
            const ctx = Math.min(TEST_CTX, maxCtx ?? Infinity);
            const took = state!.results.find((x) => sameSlot(x, m) && x.stamp === listed.stamps[m])?.took;
            const weights = sizeOf(m);
            const need = weights ? withCtx(ctx, weights, kv) : undefined;
            sizes.set(m, { bytes: took && took.ctx >= ctx ? Math.min(took.bytes, need ?? Infinity) : need });
          }),
        );
      const besideOf = new Map<string, Set<string>>();
      const sped = new Set<string>();
      /** Whose speeds this run fills in: all models, or only the ones a person picked. */
      const scope = opts.speeds || opts.nightly || !opts.models?.length ? listed.models : models;
      const same = (x: BenchResult, m: string) => x.model === m && isV2(x) && (!x.stamp || x.stamp === listed.stamps[m]);
      /** Models whose speed on lane `i` (a card that holds them, or the CPU) is not known, and is not found by their own test. */
      const speedsLeft = (i: number, from = scope): string[] => {
        if (!shared) return [];
        const { label } = lanes[i];
        const known = new Set(state!.results.filter((x) => x.speeds?.[label]?.at || (x.tps !== null && x.ranOn?.label === label)).filter((x) => same(x, x.model)).map((x) => x.model));
        return from.filter((m) => {
          const s = sizeFor(m);
          if (known.has(m) || sped.has(`${i}|${m}`) || !shared.cards.some((c, k) => (k === i || i >= shared.cards.length) && fits(c, s))) return false;
          return !(common.waiting.includes(m) && homeOf(shared.cards, s) === i);
        });
      };
      /** The next of them that has its result already. The CPU waits while a model that is partly on it is tested. */
      const nextSpeed = (i: number) => {
        if (!shared || (i >= shared.cards.length && [...busy.values()].some((b) => b.kind === 'part'))) return undefined;
        const now = new Set(state!.lanes?.map((x) => x.current));
        const by = byModel(state!.results);
        return speedsLeft(i).find((m) => !now.has(m) && by.has(m) && same(by.get(m)!, m) && !by.get(m)!.error);
      };
      /** R308: a tested model whose longer texts did not fit on the card that tested it, for the card that holds them. */
      const nextLong = (i: number) => {
        if (!shared) return undefined;
        const now = new Set([...(state!.lanes?.map((x) => x.current) ?? []), ...common.waiting]);
        return listed.models.find((m) => {
          const r = state!.results.find((x) => sameSlot(x, m));
          const weights = sizeOf(m);
          if (!r?.ctx?.later || r.error || !weights || r.stamp !== listed.stamps[m] || sped.has(`long|${m}`) || now.has(m)) return false;
          return homeOf(shared.cards, { bytes: withCtx(r.ctx.later, weights, kvs.get(m)) }) === i;
        });
      };
      /** About how long the small jobs of this card take. */
      const smallJobs = (i: number) => (nextLong(i) ? LONG_JOB_MS : 0) + speedsLeft(i).length * SPEED_JOB_MS;
      /** R308: about a minute on this card: a short text and a 16K one, the tokens/s it reads and writes. */
      const speedTest = async (model: string, i: number): Promise<Speed | undefined> => {
        sped.add(`${i}|${model}`);
        const { label } = lanes[i];
        const live = new Live(model, { gpuName: label, sizeBytes: listed.sizes[model] });
        const skip = new AbortController();
        const sig = AbortSignal.any([ctl.signal, skip.signal]);
        lives.set(i, { live, skip });
        try {
          await waitTurn(i, sig);
          lastOf[i] = model;
          pinGpu(shared!.cards[i]?.uuid ?? 'cpu', bareName(model));
          // Another text each time, or the server still knows it and does not read it again.
          const say = (tokens: number, then: string, maxTokens: number) =>
            yielding(i, sig, (signal) => probeOnce(user.id, model, { messages: [{ role: 'user', content: `${ctxText(tokens, Date.now()).text}\n\n${then}` }], maxTokens, numCtx: TEST_CTX }, 5 * 60_000, signal, (e) => live.on(e)), () => {});
          const short = await say(2048, 'Now write about 150 words on how a bicycle works.', 200);
          if (short.tps === null || sig.aborted) return undefined;
          let read = readSpeed([short]);
          let readTokens = short.inputTokens;
          // Too slow to read 16K tokens in two minutes: the short text has to do.
          if (!read || TEST_CTX / read < 120) {
            const long = await say(TEST_CTX, 'What is this text about? One sentence.', 30);
            if (readSpeed([long])) [read, readTokens] = [readSpeed([long]), long.inputTokens];
          }
          if (sig.aborted) return undefined;
          const speed: Speed = { tps: short.tps, ...(read && { read, readTokens }), at: new Date().toISOString() };
          const r = byModel(state!.results).get(model);
          if (r && same(r, model)) r.speeds = { ...r.speeds, [label]: speed };
          save();
          return speed;
        } catch {
          return undefined; // no speed this time; the next run measures it
        }
      };
      const idle = new Set<number>();
      const wake: (() => void)[] = [];
      const winLen = benchPart().lengthMs;
      state!.difficulty = difficulty;
      const keyFor = (l: { value: string }, model: string) => (l.value ? `${difficulty}|${l.value}|${model}` : `${difficulty}|${model}`);
      const listFor = (l: { value: string }) => {
        const gpu = l.value || undefined;
        // The smallest first (the owner, 29 Dec): most models are done soon, the big ones come last.
        const order = opts.nightly ? models : nightOrder({ models, time: () => 0, size: (m) => sizeOf(m) || Infinity });
        return { waiting: order.filter((m) => !skip.has(keyFor(l, m))), later: [] as string[] };
      };
      const common = listFor(slots[0]);
      const lists = lanes.map((l, i) => (shared || !i ? common : listFor(l)));
      if (shared) {
        const key = await cardsKey(shared.base);
        let check = benchCards();
        if (check?.key !== key || !shared.cards.every((c) => check!.cards.some((x) => x.uuid === c.uuid))) {
          state!.phase = 'measuring how fast each card is';
          const fit = nightOrder({ models: listed.models.filter((m) => shared.cards.every((c) => fits(c, sizeFor(m)))), time: () => 0, size: (m) => sizeOf(m) || Infinity });
          const pick = [...new Set([fit[0], fit[fit.length >> 1]])].filter(Boolean);
          const got: Record<string, Speed[]> = {};
          await Promise.all(
            lanes.map(async (_, i) => {
              for (const m of pick) {
                const s = await speedTest(m, i);
                if (s) (got[shared.cards[i]?.uuid ?? 'cpu'] ??= []).push(s);
              }
            }),
          );
          await Promise.all(lanes.map((_, i) => freeCard(i)));
          sped.clear();
          lives.clear();
          check = undefined;
          if (pick.length && shared.cards.every((c) => got[c.uuid]?.length === pick.length)) {
            const row = (uuid: string, label: string) => {
              const read = got[uuid].flatMap((s) => s.read ?? []);
              return { uuid, label, tps: mean(got[uuid].map((s) => s.tps)), ...(read.length && { read: Math.round(mean(read)) }) };
            };
            check = { key, at: new Date().toISOString(), models: pick, cards: [...orderCards(shared.cards, got).map((c) => row(c.uuid, c.label)), ...(got.cpu ? [row('cpu', 'CPU')] : [])] };
            setSetting(CARDS_KEY, JSON.stringify(check));
          }
          state!.phase = '';
        }
        // The fastest first; without a measurement the router's order.
        if (check) {
          const at = (c: Card) => check!.cards.findIndex((x) => x.uuid === c.uuid);
          shared.cards.sort((a, b) => at(a) - at(b));
          shared.cards.forEach((c, i) => (lanes[i].label = c.label));
          state!.lanes?.forEach((l, i) => (l.gpuName = lanes[i].label));
        }
      }
      /** Deleted from the disk while it waited: not tested, and no failure. A server that is away says nothing. */
      const gone = async (model: string) => {
        const now = (await listModels(user).catch(() => undefined))?.models ?? [];
        return !now.includes(model) && now.some((m) => m.split('/')[0] === model.split('/')[0]);
      };
      /** Lane `i` works on this model: what runs beside it is stored with both, and the idle cards look again after it. */
      const occupy = async (i: number, model: string, kind: Kind, key: string, est: number, work: () => Promise<unknown>) => {
        const on = kind === 'all' ? lanes.map((x) => x.label).join(' + ') : lanes[i].label;
        const me = { kind, label: `${bareName(model)} on ${on}`, beside: besideOf.get(key) ?? new Set<string>() };
        besideOf.set(key, me.beside);
        for (const o of busy.values()) {
          o.beside.add(me.label);
          me.beside.add(o.label);
        }
        idle.delete(i);
        busy.set(i, me);
        doing.set(i, { at: Date.now(), est });
        if (state!.lanes?.[i]) state!.lanes[i].current = model;
        try {
          await work();
        } finally {
          busy.delete(i);
          doing.delete(i);
          if (state!.lanes?.[i]) state!.lanes[i].current = '';
          wake.splice(0).forEach((w) => w());
        }
      };
      eta();
      etaT = setInterval(eta, 5000);
      etaT.unref?.();
      await Promise.all(
        lanes.map(async (l, i) => {
          await Promise.resolve();
          try {
            const gpu = l.value || undefined;
            const list = lists[i];
            const total = nightModelMs(winLen);
            const live = state!.lanes?.[i];
            /** One turn of a model; at night within its total. A test that breaks does not end the run. */
            const turnOf = async (model: string, key: string, most: number, place?: Place) => {
              const go = (turn?: number) => testOne(model, difficulty, gpu, (place?.kind === 'all' ? lanes.map((x) => x.label).join(' + ') : l.label) || undefined, live, key, i, turn, place);
              const left = () => total - (state!.nightly?.spent?.[model] ?? 0);
              try {
                if (await gone(model)) {
                  state!.total -= 1;
                  return save();
                }
                if (!opts.nightly) return void (await go());
                if (left() > 0 && !(await go(Math.min(most, left())))) return;
                if (left() > 0) return void list.later.push(model);
                notDone(model, key, `it was not finished in its ${Math.round(total / 60_000)} minutes`);
              } catch (e) {
                if (ctl.signal.aborted) throw e;
                const why = `it failed: ${(e as Error).message.slice(0, 120)}`;
                if (opts.nightly) notDone(model, key, why);
                else logError({ source: 'server', message: `Model test: ${bareName(model)}: ${why}`, userId: user.id });
              }
              finished(key, live);
            };
            const next = (from: string[]): { model: string; place?: Place } | { why: string } => {
              if (shared) return pickNext(i, from, { cards: shared.cards, size: sizeFor, running: new Map([...busy].map(([k, b]) => [k, b.kind])) });
              return from.length ? { model: from[0] } : { why: FINISHED };
            };
            for (;;) {
              windowCheck();
              if (ctl.signal.aborted || pauseNow()) return;
              // The long texts of a model that is done come first: a small job, and its result is whole.
              const whole = [...busy.values()].find((b) => b.kind === 'all');
              const long = whole ? undefined : nextLong(i);
              if (long) {
                const key = `long|${long}`;
                sped.add(key);
                const s: Size = { bytes: withCtx(state!.results.find((x) => sameSlot(x, long))!.ctx!.later!, sizeOf(long), kvs.get(long)) };
                await occupy(i, long, fits(shared!.cards[i], s) ? 'card' : 'part', key, LONG_JOB_MS, () =>
                  testOne(long, difficulty, undefined, l.label, live, key, i, Infinity, placeAt(shared!.cards[i], s), state!.results.find((x) => sameSlot(x, long))).catch((e) => {
                    if (ctl.signal.aborted) throw e;
                    logError({ source: 'server', message: `Model test: ${bareName(long)}: the long texts failed: ${(e as Error).message.slice(0, 120)}`, userId: user.id });
                  }),
                );
                continue;
              }
              // R305: what is left of the night goes to the slow ones: every question that gets done is kept for the next night.
              const first = next(list.waiting);
              const again = !('model' in first) && list.later.length ? next(list.later) : undefined;
              const got = again && 'model' in again ? again : first;
              if (!('model' in got)) {
                const quick1 = whole ? undefined : nextSpeed(i);
                if (quick1) {
                  await occupy(i, quick1, 'card', `speed|${i}|${quick1}`, SPEED_JOB_MS, () => speedTest(quick1, i));
                  continue;
                }
                const small = lanes.some((_, k) => nextLong(k) || nextSpeed(k));
                // R308: ready: its model leaves the card at once, for the chats.
                if (lanes.length > 1 && lastOf[i]) await freeCard(i);
                if (!busy.size && !small && !list.waiting.length && !list.later.length) return;
                // R307: this card has nothing to do now: it says why, and looks again when another card is ready.
                if (!idle.has(i)) {
                  const row = new Live('', { gpuName: l.label });
                  lives.set(i, { live: row, skip: new AbortController() });
                  idle.add(i);
                }
                const none = list.waiting.length || !again ? first : again;
                if (live) Object.assign(live, { current: '', phase: '' });
                lives.get(i)!.live.set('waiting', whole ? `works on ${whole.label}` : 'why' in none ? none.why : '');
                await new Promise<void>((r) => {
                  const t = setTimeout(r, 1000);
                  wake.push(() => (clearTimeout(t), r()));
                });
                continue;
              }
              const { model, place } = got;
              const key = keyFor(l, model);
              const from = got === again ? list.later : list.waiting;
              from.splice(from.indexOf(model), 1);
              if (got === again) {
                if (benchPart().endsAt.getTime() - clockNow().getTime() < benchTiming.carryMinMs) {
                  leftOver = true;
                  continue;
                }
              } else if (timed && !fitsNow(model, gpu, key)) {
                if (opts.nightly) list.later.push(model);
                else leftOver = true; // left for the next window
                continue;
              }
              await occupy(i, model, place?.kind ?? 'card', key, estOf(model, gpu), () => turnOf(model, key, got === again ? Infinity : turnMs(winLen), place));
            }
          } finally {
            lives.delete(i);
          }
        }),
      );
      const check = benchCards();
      if (shared && check) {
        sped.clear();
        const tested = [...byModel(state!.results).values()].filter((r) => same(r, r.model) && !r.error && listed.models.includes(r.model)).map((r) => r.model);
        setSetting(CARDS_KEY, JSON.stringify({ ...check, left: lanes.reduce((n, _, i) => n + speedsLeft(i, tested).length, 0) }));
      }
    } catch {
      /* leave whatever we have */
    } finally {
      if (watchT) clearInterval(watchT);
      clearInterval(etaT);
      const stopped = ctl.signal.aborted && !hard;
      // R151: the window ended (the hard stop after the grace time is a pause too), or models were left for the next one.
      const paused = !stopped && (pauseNow() || hard || leftOver);
      if (paused && (hard || leftOver) && state!.pausedBy !== 'user') state!.pausedBy = 'window';
      if (paused && !state!.pausedBy) state!.pausedBy = 'user';
      const byWindow = paused && state!.pausedBy === 'window';
      state!.status = paused ? 'paused' : 'done';
      state!.pausing = false;
      if (!paused) Object.assign(state!, { resume: undefined, pausedBy: undefined, waitUntil: undefined, planned: false });
      if (byWindow) state!.waitUntil = benchWindow().nextOpen.toISOString();
      state!.current = '';
      state!.etaMs = undefined;
      state!.phase = stopped ? 'stopped' : byWindow ? `paused until the time window opens (${benchWindow().from}) — it goes on by itself` : paused ? 'paused — press Continue to go on with the models left' : '';
      state!.finishedAt = new Date().toISOString();
      // R176: the night's summary goes to Problems when the night's part ends (done, or paused for the next night).
      if (opts.nightly && !stopped && (!paused || byWindow)) {
        const tested = state!.nightly?.tested ?? [];
        // R219: the "n models tested" line is a notice; R306: a model that failed has its own question (notDone).
        if (tested.length) logError({ source: 'server', level: 'notice', message: `Nightly model test: ${tested.length} model${tested.length === 1 ? '' : 's'} tested — ${tested.map((m) => m.split('/').slice(1).join('/')).join(', ')}${paused ? '. The rest goes on next night.' : ''}`.slice(0, 600), userId: user.id });
      }
      save();
      running = null;
      testLanes.on = false;
      lives.clear();
      // R151: a pause by the window frees the GPU for whatever comes after the window.
      if (byWindow) await Promise.all(lastOf.filter(Boolean).map((m) => freeGpu(user.id, m).catch(() => false)));
    }
  })();
  return state;
}
/** R151: the background part of the run going now (a person's run waits for a stopped nightly one to end). */
let runDone: Promise<void> = Promise.resolve();

/** Stop the running test (the call running now is cut off). */
export function stopBench(): BenchState {
  running?.abort();
  const st = load();
  // Stop also ends a paused run (no Continue any more).
  // R151: also a run that waits for its time window.
  if (!running && st.status === 'paused') Object.assign(st, { status: 'done', resume: undefined, phase: 'stopped', pausedBy: undefined, waitUntil: undefined, planned: false }), save();
  return st;
}
const pauseNow = () => !!state?.pausing;
/** R105: pause after the test that is going now (a test takes seconds to a few minutes). R151: a pause by the user
 *  stays until the user continues — also when the run was waiting for its time window. */
export function pauseBench(): BenchState {
  const st = load();
  if (running && st.status === 'running') {
    st.pausing = true;
    st.pausedBy = 'user';
    st.phase = 'pausing — after the test that is going now';
    save();
  } else if (st.status === 'paused' && st.pausedBy === 'window') {
    st.pausedBy = 'user';
    st.waitUntil = undefined;
    st.phase = 'paused — press Continue to go on with the models left';
    save();
  }
  return st;
}

/** R151: a run paused or planned by the time window goes on by itself once the window is open (also after a restart). */
export async function benchWindowTick(): Promise<'continued' | 'waiting' | 'nothing'> {
  const st = load();
  if (running || st.status !== 'paused' || st.pausedBy !== 'window' || !st.resume) return 'nothing';
  // R176: a nightly run is started fresh each night by nightlyBenchTick (new or changed models join the list).
  // The same night it goes on (its times were changed, so its part is open again).
  if (st.resume.opts.nightly && nightlyBenchOn() && lastNight !== nightOf(clockNow())) return 'nothing';
  if (!benchPart().open || (st.waitUntil && clockNow().getTime() < Date.parse(st.waitUntil))) return 'waiting';
  // R176: not while the agent test, a training job or the memory run has the GPU.
  if (nightGpuBusy(MODEL_TEST)) return 'waiting';
  const user = db.prepare('SELECT id, username, role FROM users WHERE id = ?').get(st.resume.userId) as User | undefined;
  if (!user) return 'nothing';
  await continueBench(user);
  return 'continued';
}

/** R151: new times for the Model test; a run that waits for them goes by the new times at once. */
export async function setBenchTimes(body: { from?: unknown; to?: unknown }): Promise<BenchState> {
  saveBenchWindow(body);
  const st = load();
  if (st.status === 'paused' && st.pausedBy === 'window') {
    const w = benchWindow();
    st.waitUntil = (w.open ? clockNow() : w.nextOpen).toISOString();
    st.phase = `waiting for the time window (${w.from}–${w.to})`;
    save();
    await benchWindowTick();
  }
  return load();
}

/** R151: the times for the page: from, to, whether they are the Model test's own, open now, next opening, closing. */
export function benchWindowInfo() {
  const w = benchWindow();
  // R176: where the Model test's part ends and the agent test's begins (tonight's, or the next night's).
  const p = benchPart();
  return { from: w.from, to: w.to, own: w.own, open: w.open, nextOpen: w.nextOpen.toISOString(), closesAt: w.closesAt.toISOString(), testsEnd: p.endsAt.toISOString(), agentMin: Math.round(reserveMs / 60_000) };
}
/** R105: go on with a paused run: the model × level pairs not done yet. R168: `now` = "Run now anyway": the run stops
 *  following the test times (a nightly one becomes the user's own run). */
export async function continueBench(user: User, now = false): Promise<BenchState> {
  const st = load();
  if (running || st.status !== 'paused' || !st.resume) return st;
  const { timed, nightly, ...opts } = st.resume.opts;
  return startBench(user, { ...opts, ...(!now && { ...(timed && { timed }), ...(nightly && { nightly }) }), skip: st.resume.done });
}

/** R130: after a restart (an update) a run that was going goes on by itself; one the user paused stays paused.
 *  Three restarts without one more finished model = something in that test stops the server: then it stays paused. */
export async function resumeAfterRestart(waitMs = 15_000, tries = 20): Promise<'continued' | 'not needed' | 'stays paused'> {
  load();
  if (!cutOff) return 'not needed';
  for (let i = 0; i < tries; i++) {
    const st = load();
    if (!cutOff || running || st.status !== 'paused' || !st.resume) return 'not needed'; // the user pressed Continue or Stop
    const { userId, opts, done, auto } = st.resume;
    const again = auto?.done === done.length ? auto.tries + 1 : 1;
    const user = db.prepare('SELECT id, username, role FROM users WHERE id = ?').get(userId) as User | undefined;
    if (!user || again > 3) break;
    // The cards it was started on must be there, or it would test on others.
    const known = new Set((await benchGpus()).map((g) => g.value));
    // R307: a shared list waits for all its cards too, but goes on with the ones there are when one stays away.
    const there = (st.resume.cards ?? []).every((c) => known.has(c)) || i === tries - 1;
    if (there && (opts.gpus ?? []).every((g) => g === 'auto' || known.has(g))) {
      cutOff = false;
      await continueBench(user);
      if (state?.resume) state.resume.auto = { done: done.length, tries: again };
      save();
      return 'continued';
    }
    await new Promise((r) => setTimeout(r, waitMs));
  }
  cutOff = false;
  return 'stays paused';
}

/** What the Model test says a model is good at: tags for Settings → Models and the chat agent's picks. */
export function benchTagsFor(model: string): string[] {
  // R108: the router's own pick (no pinned GPU) counts first; a pinned-only result is used when there is no other.
  // R145: only a trustworthy result of the new test gives skill tags; an old one gives none (speed is measured either way).
  const r = load()
    .results.filter((x) => x.model === model || x.model.endsWith(`/${model}`))
    .sort((a, b) => Number(isV2(b)) - Number(isV2(a)) || Number(!!a.gpu) - Number(!!b.gpu))[0];
  if (!r) return [];
  const tags: string[] = [];
  const at = (b: Benchmark) => trustedScore(r, b) ?? 0;
  if (at('code') >= 60) tags.push('code');
  if (at('vision') >= 60) tags.push('vision');
  if (r.tool === 'native' && at('tools') >= 75) tags.push('tools');
  if (at('chat') >= 60 || at('memory') >= 75) tags.push('chat');
  if (r.tps !== null && r.tps >= 25) tags.push('fast');
  else if (r.tps !== null && r.tps < 8) tags.push('slow');
  return tags;
}

// ---- nightly (R84) ------------------------------------------------------------------------------------------------------
export interface NightlyBenchDeps {
  /** The quiet window is open (the training window). */
  open(): boolean;
  /** A chat answer, a run or a ComfyUI job is going. */
  busy(): Promise<boolean>;
  /** Who the run is done as (the first admin). */
  owner(): User | undefined;
  /** Local chat models with their stamp (size + modified time). */
  models(user: User): Promise<Record<string, string>>;
  start(user: User, opts: BenchOptions): Promise<unknown>;
  night(): string;
}
// R104: the night it last ran is stored in the DB — kept in memory only, every restart (an update) in the window
// started it again. And it can be switched off (Model test → 🌙).
const NIGHT_KEY = 'models.bench.lastNight';
const AUTO_KEY = 'models.bench.nightly';
let lastNight = getSetting(NIGHT_KEY) ?? '';
export const nightlyBenchOn = () => getSetting(AUTO_KEY) !== 'off';
/** R303: the nights also do the memory steps from 128K to 1M; off unless the owner ticks it. */
const BIG_KEY = 'models.bench.nightlyBig';
export const nightlyBigOn = () => getSetting(BIG_KEY) === 'on';
export const setNightlyBig = (on: boolean) => setSetting(BIG_KEY, on ? 'on' : 'off');
export const setNightlyBench = (on: boolean) => setSetting(AUTO_KEY, on ? 'on' : 'off');
/** The night a moment belongs to (before noon = the night that began the evening before). */
export const nightOf = (d: Date) => new Date(d.getTime() - 12 * 3600_000).toDateString();
/** R306: what the night still has to test of a model: 'all' without a result, else only the kinds never done for it. A
 *  new app version, a changed test or a model pulled again is no reason: `newerTest` tells those, and a person decides. */
export function nightKinds(model: string, r: BenchResult | undefined, blender = blenderAvailable()): 'all' | Benchmark[] {
  if (!r) return 'all';
  if (!isV2(r) || r.error) return [];
  return benchmarksFor(model, [...BENCHMARKS], seeing.has(model)).filter((b) => {
    const s = r.scores[b];
    if (is3d(b)) return blender && (!s || (!!s.notRun && /Blender is not installed/.test(s.note)));
    return !s;
  });
}
/** What a person fills up with "Test what is missing": also a model whose test broke off, and kinds where nothing ran. */
export function missingKinds(model: string, r: BenchResult | undefined): 'all' | Benchmark[] {
  if (!r || r.error) return 'all';
  const never = nightKinds(model, r);
  if (never === 'all') return never;
  const open = isV2(r) ? (Object.keys(r.scores) as Benchmark[]).filter((b) => r.scores[b]!.notRun && !/nothing to ask|not fit|cannot use tools|Blender is not installed/.test(r.scores[b]!.note)) : [];
  return [...new Set([...never, ...open])];
}
/** Starts a test of only what is missing; nothing missing = nothing starts. */
export async function startMissing(user: User): Promise<BenchState> {
  const l = await listModels(user);
  const size = (m: string) => l.sizes[m] || Infinity;
  const { models, kinds } = nightTodo(l.stamps, getBench().results, () => 0, size, true);
  // R308: no model needs a test: only the speeds that are missing.
  if (!models.length && !(benchCards() ? benchCards()!.left : await sharedCards(user))) return getBench();
  return startBench(user, { ...(models.length && { models, kinds }), speeds: true });
}
/** Models with a result that a newer test (or a newer model file) could do better, with the reason. */
export function newerTest(stamps: Record<string, string>, results: BenchResult[]): { model: string; why: string }[] {
  const by = byModel(results);
  return Object.keys(stamps).flatMap((model) => {
    const r = by.get(model);
    if (!r) return [];
    // R301 G1: cut short by the old fixed times (a new result knows how much was done).
    const cut = (['build3d', 'check3d'] as const).some((b) => r.scores[b] && r.scores[b]!.asked === undefined && r.scores[b]!.cases?.some((c) => c.notRun));
    const why = !isV2(r) ? 'its result is from the old test' : r.stamp !== undefined && r.stamp !== stamps[model] ? 'the model was downloaded again since its test' : cut ? 'its 3D test was cut short by the old time limit' : '';
    return why ? [{ model, why }] : [];
  });
}
/** R306: tonight's list, the fastest first, with the kinds per model that already has a result. Models that wait for an
 *  answer or are off for the night are not in it. */
export function nightTodo(stamps: Record<string, string>, results: BenchResult[], time: (m: string) => number, size: (m: string) => number, byHand = false): { models: string[]; kinds: Record<string, Benchmark[]> } {
  const by = byModel(results);
  const marks = nightMarks();
  const kinds: Record<string, Benchmark[]> = {};
  const models = Object.keys(stamps).filter((m) => {
    const mark = marks[m];
    if (!byHand && (mark?.off || mark?.ask)) return false;
    const left = byHand ? missingKinds(m, by.get(m)) : mark?.again ? (mark.kinds ?? 'all') : nightKinds(m, by.get(m));
    if (left !== 'all') kinds[m] = left;
    return left === 'all' || left.length > 0;
  });
  for (const m of Object.keys(kinds)) if (!kinds[m].length) delete kinds[m];
  return { models: nightOrder({ models, time, size }), kinds };
}
/** R305: how long each model's test takes: what it took before, else what a model of about its size took; never less than
 *  what its kept items took already. */
export function nightTime(results: BenchResult[], size: (m: string) => number, partial: Record<string, Record<string, BenchCase>> = {}): (m: string) => number {
  const by = byModel(results);
  const others = results.filter((r) => isV2(r) && !r.quick && r.totalMs > 0 && !r.error).map((r) => ({ size: r.sizeBytes, ms: r.totalMs }));
  const spent = new Map<string, number>();
  for (const [key, items] of Object.entries(partial)) spent.set(key.split('|').at(-1)!, Object.values(items).reduce((n, c) => n + (c.ms ?? 0), 0));
  return (m) => {
    const r = by.get(m);
    const s = size(m);
    return Math.max(spent.get(m) ?? 0, estimateMs({ own: r && isV2(r) && !r.quick ? r.totalMs : undefined, size: Number.isFinite(s) ? s : undefined, others }));
  };
}
/** Once per night in the Model test's part of the window, when nothing runs: the list of `nightTodo`, until the part is
 *  used up. Last night's paused nightly run is replaced by tonight's list. Nothing new = nothing runs (R306). */
export async function nightlyBenchTick(d: NightlyBenchDeps): Promise<string[]> {
  if (!nightlyBenchOn() || !d.open() || lastNight === d.night() || running) return [];
  const st = load();
  const replaces = st.status === 'paused' && st.pausedBy === 'window' && !!st.resume?.opts.nightly;
  if (st.status === 'running' || (st.status === 'paused' && !replaces)) return [];
  if (await d.busy()) return [];
  const user = d.owner();
  if (!user) return [];
  const stamps = await d.models(user);
  const results = load().results;
  const size = (m: string) => Number(stamps[m]?.split('|')[0]) || byModel(results).get(m)?.sizeBytes || Infinity;
  // Items kept from last night: dropped for a model that changed since (pulled again).
  const by = byModel(results);
  const changed = (m: string) => !stamps[m] || (by.get(m)?.stamp !== undefined && by.get(m)!.stamp !== stamps[m]);
  const partial = { ...st.nightKept, ...(replaces && st.resume!.partial) };
  for (const key of Object.keys(partial)) if (changed(key.split('|').at(-1)!) || !Object.keys(partial[key] ?? {}).length) delete partial[key];
  st.nightKept = partial;
  const { models: todo, kinds } = nightTodo(stamps, results, nightTime(results, size, partial), size);
  lastNight = d.night();
  setSetting(NIGHT_KEY, lastNight);
  // R151: always timed: it pauses at the end of its part and the next night starts with a new list.
  if (todo.length) await d.start(user, { models: todo, ...(Object.keys(kinds).length && { kinds }), nightly: true, timed: true, carry: true, ...(nightlyBigOn() && { big: true }) });
  else if (benchCards()?.left) await d.start(user, { speeds: true, nightly: true, timed: true });
  else {
    if (replaces) Object.assign(st, { status: 'done', resume: undefined, pausedBy: undefined, waitUntil: undefined, planned: false, phase: '' });
    st.nightly = { at: new Date().toISOString(), tested: [], night: nightOf(clockNow()), nothing: true };
    save();
  }
  return todo;
}
export const resetNightlyBench = () => {
  lastNight = '';
  setSetting(NIGHT_KEY, '');
};

/** A chat answers, a workflow runs or ComfyUI has work: no night test starts. */
export async function serverBusy(): Promise<boolean> {
  const { runningTurns } = await import('../api/chats.js');
  const { liveRunCount } = await import('../events/runs.js');
  if (runningTurns() > 0 || liveRunCount() > 0 || personHere()) return true; // R194: also not within five minutes
  // R176: a training job, the nightly memory run or the other test has the GPU.
  if (nightGpuBusy()) return true;
  const { comfyQueue } = await import('./chatImages.js');
  const ids = (db.prepare("SELECT id FROM providers WHERE kind = 'comfyui' AND enabled = 1").all() as { id: string }[]).map((p) => p.id);
  for (const id of ids) if (((await comfyQueue(id).catch(() => 0)) ?? 0) > 0) return true;
  return false;
}
/** Tonight's Model test is over (or there is none): the agent test may take the rest of the night. R176: also when the
 *  Model test's part of the window is over (`reserve` = the agent test's time at the end), whatever the Model test did,
 *  so the agent test runs every night. A run waiting for the next night does not count as "not over". */
export const benchDoneTonight = (night = nightOf(clockNow()), reserve = reserveMs): boolean => {
  const st = load();
  if (running || st.status === 'running') return false;
  const t = clockNow();
  const w = benchWindow(t);
  const inAgentPart = w.open && !testPart(w, reserve, t).open;
  const due = st.status === 'paused' && st.pausedBy === 'window' && (!st.waitUntil || Date.parse(st.waitUntil) <= t.getTime());
  if (inAgentPart) return true;
  if (due && !(st.resume?.opts.nightly && nightlyBenchOn())) return false; // a timed run of a person's goes on now
  return !nightlyBenchOn() || lastNight === night;
};

let nightTimer: NodeJS.Timeout | undefined;
export function startNightlyBench() {
  if (nightTimer) return;
  const deps: NightlyBenchDeps = {
    // R151: the Model test's own times. R176: only its part of them (the end is for the agent test).
    open: () => benchPart().open,
    night: () => nightOf(clockNow()),
    busy: serverBusy,
    owner: () => db.prepare("SELECT id, username, role FROM users WHERE role = 'admin' ORDER BY created_at LIMIT 1").get() as User | undefined,
    models: async (user) => (await listModels(user)).stamps,
    start: (user, opts) => startBench(user, opts),
  };
  // R151: every minute a run waiting for its window is looked at. R176: the nightly check too (it used to be every 15
  // minutes: up to a quarter of an hour of the window lost), after asking the agent test how much time it needs.
  nightTimer = setInterval(() => {
    void refreshAgentReserve()
      .then(() => benchWindowTick())
      .catch(() => 'nothing')
      .then(() => nightlyBenchTick(deps))
      .catch(() => {});
  }, 60_000);
  nightTimer.unref();
}
