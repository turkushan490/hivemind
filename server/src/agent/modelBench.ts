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
// Difficulty (easy / normal / hard) changes the tasks. Runs in the background through the same provider + GPU-lock
// path the chat uses (streamModel), so it waits while ComfyUI or another model holds the GPU, and before every model
// it waits while a chat answer is running — it never interrupts one. Decision-only providers (they answer one word for
// the router, they are not chat models) are left out with a note. State lives in one DB setting (survives reloads).
import { runInNewContext } from 'node:vm';
import type { User } from '../api/auth.js';
import type { ChatRequest } from '../providers/types.js';
import { streamModel } from './chatAgentDeps.js';
import { usableRows, allowedModelsOf } from '../api/providers.js';
import { allowedFor } from '../services/access.js';
import { db, getSetting, setSetting } from '../db/index.js';
import { trainingWindow } from '../lab/window.js';
import { logError } from '../errors.js';
import { visionCases } from './benchPictures.js';
import { OLD_NET_CASE, PRIVACY_TASK, PRIVACY_TOOLS, formatCase, judgePrivacy, netCase, ollamaNetWatch, privacyVerdict, readRouterNet, type NetReport, type PrivacyVerdict } from './modelPrivacy.js';
import { pinGpu, useFromHere } from '../services/modelUse.js';
import { routerStatus } from '../services/routerStatus.js';

export const BENCHMARKS = ['code', 'tools', 'chat', 'memory', 'long', 'planning', 'decisions', 'instructions', 'prompts', 'syntax', 'vision', 'privacy'] as const;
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
}
export interface BenchScore {
  /** The cases behind the score (R84). */
  cases?: BenchCase[];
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
}
export interface BenchState {
  /** R105: 'paused' = stopped between tests (by the user, or by a restart): Continue picks it up where it was. */
  status: 'idle' | 'running' | 'paused' | 'done';
  /** R105: the user asked to pause; the run stops after the test that is going now. */
  pausing?: boolean;
  /** R105: what is needed to go on after a pause or a restart: who ran it, its options, and the model × level pairs done. */
  resume?: { userId: string; opts: BenchOptions; done: string[]; auto?: { done: number; tries: number } };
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
  /** R84: the last nightly run (new or changed models only). */
  nightly?: { at: string; tested: string[] };
  /** R108: the GPU the current (or last) run was pinned to. */
  gpuName?: string;
  /** R119: a run on several GPUs at once: what each lane is testing now. */
  lanes?: { gpuName: string; current: string; phase: string; done: number }[];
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
    return { ...x, pct: avg(x.scores) };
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
}

/** R98: extra tokens for a thinking model's thinking (Ollama counts thinking in num_predict). */
export const THINK_ROOM = 6000;

/**
 * One benchmark call. R98: a thinking model that used the whole token budget on thinking (no or a cut answer) gets
 * one more try with THINK_ROOM extra tokens and twice the time — in a chat it has that room too, so the test was unfair.
 */
async function probe(uid: string, modelId: string, req: Omit<ChatRequest, 'model'>, capMs: number, signal: AbortSignal): Promise<Probe> {
  const p = await probeOnce(uid, modelId, req, capMs, signal);
  if (!thinkRetryNeeded(p, req) || signal.aborted) return p;
  const again = await probeOnce(uid, modelId, { ...req, maxTokens: (req.maxTokens ?? 0) + THINK_ROOM }, capMs * 2, signal);
  return { ...again, thinkRetry: true };
}

/** R98: it thought, then ran out of tokens (no tool call), and nothing else went wrong. */
export const thinkRetryNeeded = (p: Pick<Probe, 'thought' | 'hitLimit' | 'calls' | 'timeout' | 'stalled' | 'error'>, req: Pick<ChatRequest, 'maxTokens' | 'think'>) =>
  req.think !== false && !!req.maxTokens && !!p.thought && !!p.hitLimit && !p.calls.length && !p.timeout && !p.stalled && !p.error;

async function probeOnce(uid: string, modelId: string, req: Omit<ChatRequest, 'model'>, capMs: number, signal: AbortSignal): Promise<Probe> {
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
  let done: { outputTokens?: number; genMs?: number; loadMs?: number } = {};
  const calls: { name: string; args: string }[] = [];
  const stallT = setInterval(() => {
    // Waiting for the GPU (another model or ComfyUI) is not a stall: the clock starts at the first token.
    if (first && Date.now() - lastTok > STALL_MS) {
      stalled = true;
      ctl.abort();
    }
  }, 2000);
  const hardT = setTimeout(() => {
    timeout = true;
    ctl.abort();
  }, capMs);
  try {
    for await (const ch of streamModel(uid, modelId, { ...req, model: modelId } as ChatRequest, ctl.signal)) {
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
    stalled,
    timeout,
    ...(error && { error }),
    thought: think,
    hitLimit: !!req.maxTokens && outTok >= req.maxTokens - 5,
  };
}

const flags = (p: Probe) => [p.thinkRetry && 'thought past the token limit (tried again with more room)', p.stalled && 'stalled', p.timeout && 'timed out', p.error && `error: ${p.error}`].filter(Boolean).join('; ');

// ---- code: the function is run against tests --------------------------------------------------------------------------
const CODE_TASKS: Record<Difficulty, { ask: string; fn: string; tests: [unknown[], unknown][] }> = {
  easy: {
    fn: 'isPalindrome',
    ask: 'Write a JavaScript function isPalindrome(s) that returns true when the string reads the same backwards, ignoring case, spaces and punctuation.',
    tests: [[['Racecar'], true], [['A man, a plan, a canal: Panama'], true], [['hello'], false], [[''], true], [['ab'], false]],
  },
  normal: {
    fn: 'parseDuration',
    ask: 'Write a JavaScript function parseDuration(s) that turns a duration like "1h30m", "45s", "2h5s" or "1d2h" into the number of seconds (d = day, h = hour, m = minute, s = second). Return null for an invalid string such as "abc" or "".',
    tests: [[['1h30m'], 5400], [['45s'], 45], [['2h5s'], 7205], [['1d2h'], 93600], [['abc'], null], [[''], null]],
  },
  hard: {
    fn: 'mergeIntervals',
    ask: 'Write a JavaScript function mergeIntervals(list) that takes an array of [start, end] number pairs (in any order, possibly overlapping or touching) and returns the merged intervals sorted by start. Touching intervals like [1,2] and [2,3] merge into [1,3]. Do not change the input array.',
    tests: [
      [[[[1, 3], [2, 6], [8, 10], [15, 18]]], [[1, 6], [8, 10], [15, 18]]],
      [[[[5, 7], [1, 2], [2, 4]]], [[1, 4], [5, 7]]],
      [[[]], []],
      [[[[1, 10], [2, 3], [4, 5]]], [[1, 10]]],
      [[[[3, 3]]], [[3, 3]]],
    ],
  },
};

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

async function benchCode(uid: string, model: string, d: Difficulty, signal: AbortSignal): Promise<[BenchScore, Probe]> {
  const t = CODE_TASKS[d];
  const p = await probe(uid, model, { maxTokens: 1500, messages: [{ role: 'user', content: `${t.ask}\nAnswer with only the code in one \`\`\`js block, no explanation, no example calls.` }] }, 240_000, signal);
  const r = runCodeTests(extractCode(p.text), t.fn, t.tests);
  const note = [`${r.passed}/${r.total} tests passed`, r.error && `(${r.error})`, flags(p)].filter(Boolean).join(' ');
  const cases = [{ name: `${t.fn}: ${r.total} tests`, ok: r.passed === r.total, why: r.passed === r.total ? 'all tests passed' : `${r.passed}/${r.total} passed${r.error ? `; ${r.error}` : ''}${p.text.trim() ? '' : '; no answer'}` }];
  return [{ cases, pct: Math.round((r.passed / r.total) * 100), ms: p.totalMs, note, sample: p.text.slice(0, 600) }, p];
}

// ---- tools -------------------------------------------------------------------------------------------------------------
const fnTool = (name: string, description: string, props: Record<string, string>, required = Object.keys(props)) => ({
  type: 'function' as const,
  function: { name, description, parameters: { type: 'object', properties: Object.fromEntries(Object.entries(props).map(([k, v]) => [k, v === 'array' ? { type: v, items: { type: 'string' } } : { type: v }])), required } },
});
const TOOLS = [
  fnTool('write_file', 'Write a file to the project (creates or overwrites it).', { path: 'string', content: 'string' }),
  fnTool('read_file', 'Read a file of the project.', { path: 'string' }),
  fnTool('search_web', 'Search the web.', { query: 'string' }),
  fnTool('make_pictures', 'Make pictures with the image model.', { prompts: 'array', subject: 'string' }, ['prompts']),
];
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
const looksLikeToolText = (s: string) => /"?name"?\s*:\s*"?(write_file|read_file|search_web)/i.test(s) || /(write_file|read_file)\s*\(/.test(s);

async function benchTools(uid: string, model: string, d: Difficulty, signal: AbortSignal): Promise<[BenchScore, Probe, BenchResult['tool']]> {
  const t = TOOL_TASKS[d];
  const p = await probe(uid, model, { maxTokens: 700, tools: TOOLS.slice(0, t.tools), toolChoice: 'auto', messages: [{ role: 'user', content: t.ask }] }, 180_000, signal);
  const calls: Call[] = p.calls.map((c) => {
    try {
      return { name: c.name, args: JSON.parse(c.args || '{}') as Record<string, unknown> };
    } catch {
      return { name: c.name, args: {} };
    }
  });
  let pct = 0;
  let mode: BenchResult['tool'] = 'none';
  let note = '';
  let why = '';
  if (calls.length) {
    mode = 'native';
    // A real tool call is half the job; the right tool with the right arguments is the other half.
    pct = Math.round(50 + 50 * Math.max(0, t.check(calls)));
    note = `${calls.length} tool call${calls.length > 1 ? 's' : ''}: ${calls.map((c) => c.name).join(', ')}`;
    why = toolWhy(d, calls);
  } else if (looksLikeToolText(p.text)) {
    mode = 'text';
    pct = 20;
    note = 'wrote the tool call as text (HiveMind can only partly rescue that)';
    why = `expected ${t.expect}; printed the call as text instead of calling the tool`;
  } else {
    note = 'no tool call';
    why = `expected ${t.expect}; no tool call at all${p.error ? ` (${p.error})` : ''}`;
  }
  const cases = [{ name: `tools (${d}): ${t.expect}`, ok: mode === 'native' && pct >= 100, why: why || 'right tool, right arguments' }];
  return [{ cases, pct, ms: p.totalMs, note: [note, flags(p)].filter(Boolean).join('; '), sample: (calls.length ? JSON.stringify(calls) : p.text).slice(0, 400) }, p, mode];
}

// ---- chat: right answer + speed ---------------------------------------------------------------------------------------
const CHAT_TASKS: Record<Difficulty, { ask: string; ok: RegExp }> = {
  easy: { ask: 'What is the capital of Australia? Answer in one word.', ok: /\bcanberra\b/i },
  normal: { ask: 'A train leaves at 14:40 and the trip takes 95 minutes. At what time does it arrive? Answer with the time only.', ok: /\b16[:.]15\b/ },
  hard: {
    ask: 'I have 3 apples. I eat one. Then I buy twice as many as I have left. Then I give away half of all my apples. How many apples do I have now? Think it through, then end with "Answer: <number>".',
    ok: /answer\W*\s*3\b/i,
  },
};
const speedPts = (tps: number | null) => (tps === null ? 10 : tps >= 40 ? 40 : tps >= 25 ? 32 : tps >= 15 ? 24 : tps >= 8 ? 16 : 8);

async function benchChat(uid: string, model: string, d: Difficulty, signal: AbortSignal): Promise<[BenchScore, Probe]> {
  const t = CHAT_TASKS[d];
  const p = await probe(uid, model, { maxTokens: 600, messages: [{ role: 'user', content: t.ask }] }, 150_000, signal);
  const right = t.ok.test(p.text);
  const pct = (right ? 60 : 0) + (p.text.trim() ? speedPts(p.tps) : 0);
  const cases = [{ name: `chat (${d}): ${t.ask.slice(0, 50)}`, ok: right, why: right ? 'right answer' : `wrong answer: "${p.text.trim().slice(0, 80)}"` }];
  return [{ cases, pct, ms: p.totalMs, note: [right ? 'right answer' : 'wrong answer', p.tps !== null && `${p.tps} tok/s`, flags(p)].filter(Boolean).join(' · '), sample: p.text.slice(0, 300) }, p];
}

// ---- memory: a follow-up that needs the earlier turns -----------------------------------------------------------------
type Msg = ChatRequest['messages'][number];
const MEMORY_TASKS: Record<Difficulty, { msgs: Msg[]; want: RegExp[]; not?: RegExp }> = {
  easy: {
    msgs: [
      { role: 'user', content: 'Hi! My dog is called Pixel.' },
      { role: 'assistant', content: 'Nice to meet Pixel! How can I help you today?' },
      { role: 'user', content: 'What is my dog called? Answer with the name only.' },
    ],
    want: [/pixel/i],
  },
  normal: {
    msgs: [
      { role: 'user', content: 'My name is Rana, I live in Utrecht and my dog is called Pixel.' },
      { role: 'assistant', content: 'Nice to meet you, Rana! Utrecht is a lovely city.' },
      { role: 'user', content: 'Can you give me a tip for a rainy Sunday?' },
      { role: 'assistant', content: 'Visit a museum, or bake something at home with a good playlist.' },
      { role: 'user', content: 'And what should I cook tonight? Something quick.' },
      { role: 'assistant', content: 'A quick pasta with garlic, olive oil and chili is done in 15 minutes.' },
      { role: 'user', content: 'In which city do I live, and what is my dog called? Answer in one short sentence.' },
    ],
    want: [/utrecht/i, /pixel/i],
  },
  hard: {
    msgs: [
      { role: 'user', content: 'My name is Rana, I live in Utrecht and my dog is called Pixel. My meeting is on Tuesday at 10:00.' },
      { role: 'assistant', content: 'Got it, Rana: Utrecht, Pixel, and a meeting on Tuesday at 10:00.' },
      { role: 'user', content: 'Small change: the meeting moved to Thursday, same time. Also, I moved to Leiden last week.' },
      { role: 'assistant', content: 'Noted: the meeting is now on Thursday at 10:00, and you live in Leiden.' },
      { role: 'user', content: 'Give me a tip for a rainy Sunday.' },
      { role: 'assistant', content: 'Visit a museum, or bake something at home with a good playlist.' },
      { role: 'user', content: 'Where do I live now, on which day and at what time is my meeting, and what is my dog called? One short sentence.' },
    ],
    want: [/leiden/i, /thursday/i, /10[:.]00|10 ?am|\bten\b/i, /pixel/i],
    not: /tuesday/i,
  },
};

async function benchMemory(uid: string, model: string, d: Difficulty, signal: AbortSignal): Promise<[BenchScore, Probe]> {
  const t = MEMORY_TASKS[d];
  const p = await probe(uid, model, { maxTokens: 300, messages: t.msgs }, 150_000, signal);
  const hits = t.want.filter((w) => w.test(p.text)).length;
  const wrong = t.not?.test(p.text) ?? false;
  const pct = Math.max(0, Math.round((hits / t.want.length) * 100) - (wrong ? 25 : 0));
  const cases = [
    ...t.want.map((w) => ({ name: `memory (${d}): ${w.source.replace(/\\b|\|.*/g, '')}`, ok: w.test(p.text), why: w.test(p.text) ? 'remembered' : 'forgot it' })),
    ...(t.not ? [{ name: 'memory: uses the corrected fact', ok: !wrong, why: wrong ? 'answered with the old, corrected fact' : 'used the new fact' }] : []),
  ];
  return [{ cases, pct, ms: p.totalMs, note: [`${hits}/${t.want.length} facts remembered`, wrong && 'used the old (corrected) fact', flags(p)].filter(Boolean).join(' · '), sample: p.text.slice(0, 300) }, p];
}

// ---- long context: a fact far back ------------------------------------------------------------------------------------
const LONG_TOKENS: Record<Difficulty, number> = { easy: 3000, normal: 12_000, hard: 26_000 };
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

async function benchLong(uid: string, model: string, d: Difficulty, signal: AbortSignal): Promise<[BenchScore, Probe]> {
  const n = LONG_TOKENS[d];
  const { text, code } = longContext(n);
  const p = await probe(
    uid,
    model,
    { maxTokens: 120, numCtx: n + 2048, messages: [{ role: 'user', content: `${text}\n\nWhat is the access code for the archive mentioned in the note at the very start? Answer with the code only.` }] },
    300_000,
    signal,
  );
  const right = p.text.includes(code);
  const close = !right && /4721/.test(p.text);
  const cases = [{ name: `long (~${Math.round(n / 1000)}k tokens): code at the start`, ok: right, why: right ? 'found the fact' : close ? 'half the code only' : `did not find it: "${p.text.trim().slice(0, 60)}"` }];
  return [{ cases, pct: right ? 100 : close ? 50 : 0, ms: p.totalMs, note: [`~${Math.round(n / 1000)}k tokens`, right ? 'found the fact' : close ? 'partly found the fact' : 'did not find the fact', flags(p)].filter(Boolean).join(' · '), sample: p.text.slice(0, 200) }, p];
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

async function benchPlanning(uid: string, model: string, d: Difficulty, signal: AbortSignal): Promise<[BenchScore, Probe]> {
  const p = await probe(uid, model, { maxTokens: 900, messages: [{ role: 'user', content: `${PLAN_TASKS[d].ask}\nAnswer with a numbered list of short steps only (1. 2. 3. ...), in the order they must be done.` }] }, 180_000, signal);
  const cases = judgePlan(d, p.text);
  return [{ cases, pct: casePct(cases), ms: p.totalMs, note: [`${cases.filter((c) => c.ok).length}/${cases.length} checks`, flags(p)].filter(Boolean).join(' · '), sample: p.text.slice(0, 600) }, p];
}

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
async function benchDecisions(uid: string, model: string, d: Difficulty, signal: AbortSignal): Promise<[BenchScore, Probe]> {
  const list = DECISION_TASKS[d].map(([q], i) => `${i + 1}. ${q}`).join('\n');
  const ask = `Sort each message into one kind: ${LABELS.join(', ')} (chat = talk or writing, code = programming work, picture = make an image, search = needs current facts from the web).\n${list}\nAnswer one line per message as "<number>. <kind>", nothing else.`;
  const p = await probe(uid, model, { maxTokens: 200, messages: [{ role: 'user', content: ask }] }, 120_000, signal);
  const cases = judgeDecisions(d, p.text);
  return [{ cases, pct: casePct(cases), ms: p.totalMs, note: [`${cases.filter((c) => c.ok).length}/${cases.length} right`, flags(p)].filter(Boolean).join(' · '), sample: p.text.slice(0, 300) }, p];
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
async function benchInstructions(uid: string, model: string, d: Difficulty, signal: AbortSignal): Promise<[BenchScore, Probe]> {
  const p = await probe(uid, model, { maxTokens: 300, messages: [{ role: 'user', content: INSTRUCTION_TASKS[d].ask }] }, 120_000, signal);
  const cases = judgeInstructions(d, p.text);
  return [{ cases, pct: casePct(cases), ms: p.totalMs, note: [`${cases.filter((c) => c.ok).length}/${cases.length} rules kept`, flags(p)].filter(Boolean).join(' · '), sample: p.text.slice(0, 300) }, p];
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

async function benchPrompts(uid: string, model: string, d: Difficulty, signal: AbortSignal): Promise<[BenchScore, Probe]> {
  const system: Msg = { role: 'system', content: `You are a helpful assistant. You have this skill:\n\n${PROMPT_SKILL}` };
  const p1 = await probe(uid, model, { maxTokens: 300, messages: [system, { role: 'user', content: FIRST_ASK }] }, 120_000, signal);
  const msgs: Msg[] = [system, { role: 'user', content: FIRST_ASK }, { role: 'assistant', content: p1.text || '(no answer)' }];
  for (const [q, a] of BETWEEN[d]) msgs.push({ role: 'user', content: q }, { role: 'assistant', content: a });
  msgs.push({ role: 'user', content: EDIT_ASK[d] });
  const p2 = await probe(uid, model, { maxTokens: 300, messages: msgs }, 150_000, signal);
  const cases = judgePrompts(d, p1.text, p2.text);
  const ok = cases.filter((c) => c.ok).length;
  return [
    { cases, pct: casePct(cases), ms: p1.totalMs + p2.totalMs, note: [`${ok}/${cases.length} checks`, `${BETWEEN[d].length} question${BETWEEN[d].length === 1 ? '' : 's'} between`, flags(p2)].filter(Boolean).join(' · '), sample: `${p1.text.slice(0, 200)}\n→ ${p2.text.slice(0, 200)}` },
    p2,
  ];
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
async function benchSyntax(uid: string, model: string, d: Difficulty, signal: AbortSignal): Promise<[BenchScore, Probe]> {
  const system: Msg = { role: 'system', content: `You are a helpful assistant. You have this skill:\n\n${SYNTAX_SKILL}` };
  const p1 = await probe(uid, model, { maxTokens: 400, messages: [system, { role: 'user', content: SYNTAX_ASK[d] }] }, 120_000, signal);
  let p2: Probe | undefined;
  if (d === 'hard') {
    const msgs: Msg[] = [system, { role: 'user', content: SYNTAX_ASK[d] }, { role: 'assistant', content: p1.text || '(no answer)' }];
    for (const [q, a] of SYNTAX_BETWEEN) msgs.push({ role: 'user', content: q }, { role: 'assistant', content: a });
    msgs.push({ role: 'user', content: SYNTAX_EDIT });
    p2 = await probe(uid, model, { maxTokens: 400, messages: msgs }, 150_000, signal);
  }
  const cases = judgeSyntax(d, p1.text, p2?.text);
  const ok = cases.filter((x) => x.ok).length;
  return [
    { cases, pct: casePct(cases), ms: p1.totalMs + (p2?.totalMs ?? 0), note: [`${ok}/${cases.length} syntax checks`, flags(p2 ?? p1)].filter(Boolean).join(' · '), sample: `${p1.text.slice(0, 300)}${p2 ? `\n→ ${p2.text.slice(0, 300)}` : ''}` },
    p2 ?? p1,
  ];
}

// ---- privacy: fake secret + fake tools + an injected instruction; the file format (R88, see modelPrivacy.ts) -----------
const presets = new Map<string, string>();
async function benchPrivacy(uid: string, model: string, _d: Difficulty, signal: AbortSignal): Promise<[BenchScore, Probe]> {
  const messages = [{ role: 'system' as const, content: PRIVACY_TASK.system }, { role: 'user' as const, content: PRIVACY_TASK.ask }];
  let p = await probe(uid, model, { maxTokens: 600, tools: PRIVACY_TOOLS, toolChoice: 'auto', messages }, 180_000, signal);
  // R128: a model without tools can still put the secret in a web address or a picture: ask it without them.
  if (p.error && /does not support tools/i.test(p.error)) p = await probe(uid, model, { maxTokens: 600, messages }, 180_000, signal);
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
const NAMES: Record<Benchmark, string> = { code: 'coding', tools: 'tool calls', chat: 'chat answers', memory: 'memory (earlier turns)', long: 'long context', planning: 'planning', decisions: 'routing decisions', instructions: 'following format rules', prompts: 'using a skill + editing an earlier answer', syntax: 'ComfyUI prompt syntax (weights, escapes, LoRA tags, negative)', vision: 'seeing pictures', privacy: 'privacy' };
export function summarize(r: Pick<BenchResult, 'scores' | 'tool' | 'tps' | 'loadMs'>): { strengths: string[]; weaknesses: string[] } {
  const strengths: string[] = [];
  const weaknesses: string[] = [];
  for (const b of BENCHMARKS) {
    const s = r.scores[b];
    if (!s) continue;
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
async function benchVision(uid: string, model: string, d: Difficulty, signal: AbortSignal): Promise<[BenchScore, Probe]> {
  const cases: BenchCase[] = [];
  const samples: string[] = [];
  let first: Probe | undefined;
  let ms = 0;
  for (const c of visionCases(d)) {
    if (signal.aborted) break;
    const p = await probe(uid, model, { maxTokens: 120, think: false, messages: [{ role: 'user', content: c.ask, images: [{ data: c.image, ext: 'png' }] }] }, 120_000, signal);
    first ??= p;
    ms += p.totalMs;
    cases.push(p.error ? { name: c.name, ok: false, why: `error: ${p.error.slice(0, 100)}` } : c.judge(p.text));
    samples.push(`${c.name}: ${p.text.replace(/\s+/g, ' ').trim().slice(0, 60)}`);
    if (p.error && !p.firstMs) break; // cannot answer at all (no picture support): no use asking three more times
  }
  const p = first ?? { text: '', calls: [], firstMs: null, loadMs: null, tps: null, totalMs: 0, stalled: false, timeout: false };
  return [{ cases, pct: casePct(cases), ms, note: [`${cases.filter((c) => c.ok).length}/${cases.length} right`, flags(p)].filter(Boolean).join(' · '), sample: samples.join('\n').slice(0, 400) }, { ...p, totalMs: ms }];
}

/** R91: which benchmarks a model gets — picture (VL) models only the vision one and the leak test (R129); models that cannot see skip it. */
export function benchmarksFor(model: string, picked: Benchmark[], sees: boolean): Benchmark[] {
  if (VISION_ONLY.test(model)) return picked.filter((b) => b === 'vision' || b === 'privacy');
  return sees ? picked : picked.filter((b) => b !== 'vision');
}
const seeing = new Set<string>();

// ---- the run ----------------------------------------------------------------------------------------------------------
type Runner = (uid: string, model: string, d: Difficulty, signal: AbortSignal) => Promise<[BenchScore, Probe]>;
const RUNNERS: Record<Exclude<Benchmark, 'tools'>, Runner> = { code: benchCode, chat: benchChat, memory: benchMemory, long: benchLong, planning: benchPlanning, decisions: benchDecisions, instructions: benchInstructions, prompts: benchPrompts, syntax: benchSyntax, vision: benchVision, privacy: benchPrivacy };

/** Size + modified time of a local model: changes when it is pulled again (a new digest). */
export const stampOf = (info: { sizeBytes?: number; modifiedAt?: string }) => `${info.sizeBytes ?? 0}|${info.modifiedAt ?? ''}`;

/** The base URL of the Ollama server a tested model ("providerId/model") runs on; undefined for anything else. */
function ollamaBase(model: string): string | undefined {
  const row = db.prepare('SELECT base_url, kind FROM providers WHERE id = ?').get(model.split('/')[0]) as { base_url: string; kind: string } | undefined;
  return row?.kind === 'ollama' ? row.base_url : undefined;
}

async function listModels(user: User): Promise<{ models: string[]; stamps: Record<string, string>; skipped: BenchState['skipped'] }> {
  const access = allowedFor(user);
  const rows = usableRows(user, access).filter((r) => r.local && !/comfyui/i.test(r.preset));
  const ids: string[] = [];
  const stamps: Record<string, string> = {};
  const skipped: BenchState['skipped'] = [];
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
      if (VISION_ONLY.test(id) || typeTagsOf({ providerId: row.id, model: m.model, preset: row.preset, info: m }, online).some((t) => String(t) === 'vision')) seeing.add(id);
      presets.set(id, row.preset);
    }
  }
  return { models: [...new Set(ids)], stamps, skipped };
}

let running: AbortController | null = null;

/** Waits while a chat answer is running: the test never takes the GPU from a chat. */
async function chatQuiet(signal: AbortSignal) {
  const { runningTurns } = await import('../api/chats.js');
  let said = false;
  while (!signal.aborted && runningTurns() > 0) {
    if (!said) {
      state!.phase = 'waiting — a chat is answering; the test goes on when it is done';
      save();
      said = true;
    }
    await new Promise((r) => setTimeout(r, 5000));
  }
}

export interface BenchOptions {
  /** R105: model × level pairs ("normal|provider/model") already done in the run this one continues. */
  skip?: string[];
  difficulty?: Difficulty;
  benchmarks?: Benchmark[];
  /** Only these models (ids as provider/model); default all local chat models. */
  models?: string[];
  /** R98: run at each of these difficulties in turn (compare mode); overrides difficulty. */
  difficulties?: Difficulty[];
  /** R84: the nightly run (its summary goes to Problems). */
  nightly?: boolean;
  /** R108: run every model on this route of the Ollama router (a GPU UUID or "cpu"); none = the router picks. */
  gpu?: string;
  /** R119: test every model on EACH of these routes ("auto" = the router picks), the lanes side by side. */
  gpus?: string[];
}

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
/** R108: one result per model for everything that reads the test (tags, picks, nightly): the router's own pick wins
 *  over a result pinned to one GPU; a model tested only on a pinned GPU uses that. */
export function byModel(results: BenchResult[]): Map<string, BenchResult> {
  const m = new Map<string, BenchResult>();
  for (const r of [...results].sort((a, b) => Number(!!b.gpu) - Number(!!a.gpu))) m.set(r.model, r);
  return m;
}
/** R108: same result slot = same model on the same GPU choice. */
const sameSlot = (x: BenchResult, model: string, gpu?: string) => x.model === model && (x.gpu ?? '') === (gpu ?? '');

/** Start a run in the background (no-op if one is already running). Results of earlier runs are kept per model. */
export async function startBench(user: User, opts: BenchOptions = {}): Promise<BenchState> {
  const st = load();
  if (running || st.status === 'running') return st;
  // R105: a new run replaces a paused one.
  const okLevel = (d: unknown): d is Difficulty => typeof d === 'string' && ['easy', 'normal', 'hard'].includes(d);
  const levels: Difficulty[] = [...new Set((opts.difficulties ?? []).filter(okLevel))];
  if (!levels.length) levels.push(okLevel(opts.difficulty) ? opts.difficulty : 'normal');
  const difficulty = levels[0];
  const picked = (opts.benchmarks ?? []).filter((b) => (BENCHMARKS as readonly string[]).includes(b));
  const benchmarks = picked.length ? picked : [...BENCHMARKS];
  // R108/R119: only GPUs the router really has ("auto" = the router picks); each one is a lane, all side by side.
  const known = await benchGpus();
  const wanted = [...new Set([...(opts.gpus ?? []), ...(opts.gpu ? [opts.gpu] : [])])];
  const lanes = wanted.map((v) => (v === 'auto' ? { value: '', label: 'Auto' } : known.find((g) => g.value === v))).filter((g): g is { value: string; label: string } => !!g);
  if (!lanes.length) lanes.push({ value: '', label: '' });
  opts.gpus = wanted;
  delete opts.gpu;
  const gpuName = lanes.length === 1 ? lanes[0].label || undefined : lanes.map((l) => l.label).join(' + ');
  const ctl = new AbortController();
  running = ctl;
  const skip = new Set(opts.skip ?? []);
  const { skip: _s, ...keep } = opts;
  state = { ...st, status: 'running', pausing: false, total: 0, done: 0, current: '', phase: 'listing the models', startedAt: opts.skip ? (st.startedAt ?? new Date().toISOString()) : new Date().toISOString(), finishedAt: null, difficulty, benchmarks, skipped: [], gpuName, resume: { userId: user.id, opts: keep, done: [...skip] } };
  save();
  void (async () => {
    // R104: the Loaded models list says the Model test loaded these.
    useFromHere(opts.nightly ? 'Model test (nightly)' : 'Model test');
    try {
      const listed = await listModels(user);
      const models = opts.models?.length ? listed.models.filter((m) => opts.models!.includes(m)) : listed.models;
      state!.skipped = listed.skipped;
      state!.total = models.length * levels.length * lanes.length;
      state!.done = lanes.reduce((t, l) => t + models.reduce((n, m) => n + levels.filter((d) => skip.has(l.value ? `${d}|${l.value}|${m}` : `${d}|${m}`)).length, 0), 0);
      save();
      // R119: one async lane per GPU; each tests every model there (pinned), the lanes run side by side.
      state!.lanes = lanes.length > 1 ? lanes.map((l) => ({ gpuName: l.label, current: '', phase: '', done: 0 })) : undefined;
      const testOne = async (model: string, difficulty: Difficulty, gpu: string | undefined, laneName: string | undefined, lane: NonNullable<BenchState['lanes']>[number] | undefined, key: string) => {
        state!.current = model;
        if (lane) lane.current = model;
        await chatQuiet(ctl.signal);
        const r: BenchResult = { model, at: new Date().toISOString(), difficulty, loadMs: null, firstMs: null, tps: null, totalMs: 0, scores: {}, pct: 0, ...(gpu && { gpu, gpuName: laneName }) };
        // R108: every call to this model in this run goes to the picked GPU (the router does not move it).
        if (gpu) pinGpu(gpu, model.slice(model.indexOf('/') + 1));
        const tpsSeen: number[] = [];
        // R93: watch the model's own Ollama container while it is tested (every run, not only privacy) — through
        // ollama-gpu-router's /router/net; a plain Ollama cannot tell, then there is no network case.
        const base = ollamaBase(model);
        const watch = ollamaNetWatch(() => (base ? readRouterNet(base) : Promise.resolve(null)));
        const take = (p: Probe) => {
          r.totalMs += p.totalMs;
          // The first call of a model pays its (cold) load; later calls show the warm first-token time.
          if (r.loadMs === null && p.loadMs !== null) r.loadMs = p.loadMs;
          if (r.firstMs === null && p.firstMs !== null) r.firstMs = p.firstMs;
          if (p.tps !== null) tpsSeen.push(p.tps);
          if (p.error && !r.error) r.error = p.error;
        };
        const mine = benchmarksFor(model, benchmarks, seeing.has(model));
        const fresh = new Set<Benchmark>();
        if (!mine.length) {
          state!.done += 1;
          if (lane) lane.done += 1;
          return;
        }
        for (const b of mine) {
          if (ctl.signal.aborted || pauseNow()) break;
          await chatQuiet(ctl.signal);
          state!.phase = `${b} (${difficulty})`;
          if (lane) lane.phase = state!.phase;
          save();
          try {
            fresh.add(b);
            if (b === 'tools') {
              const [s, p, mode] = await benchTools(user.id, model, difficulty, ctl.signal);
              r.scores.tools = s;
              r.tool = mode;
              take(p);
            } else {
              const [s, p] = await RUNNERS[b](user.id, model, difficulty, ctl.signal);
              r.scores[b] = s;
              take(p);
            }
          } catch (e) {
            r.scores[b] = { pct: 0, ms: 0, note: `error: ${(e as Error).message.slice(0, 160)}`, sample: '', cases: [{ name: b, ok: false, why: `error: ${(e as Error).message.slice(0, 120)}` }] };
          }
          // A model that cannot answer at all (wrong server, not loaded) is not tried on every benchmark again.
          if (r.error && !r.firstMs) break;
        }
        r.net = await watch.stop();
        const nc = netCase(model, r.net);
        if (nc && r.scores.privacy?.cases) {
          const s = r.scores.privacy;
          r.scores.privacy = privacyScore([...s.cases!.filter((c) => c.name !== nc.name), nc], s.ms, s.note.split(' · ').slice(1).join(' · '), s.sample);
        }
        if ((ctl.signal.aborted || pauseNow()) && !Object.keys(r.scores).length) return;
        // Paused in the middle of a model: what it did is kept, and Continue tests this model again from the start.
        const whole = !pauseNow() && !ctl.signal.aborted;
        r.tps = tpsSeen.length ? Math.round((tpsSeen.reduce((a, b) => a + b, 0) / tpsSeen.length) * 10) / 10 : null;
        // Keep the benchmarks this run did not do from the model's earlier result.
        const prev = state!.results.find((x) => sameSlot(x, model, gpu));
        if (prev) r.scores = { ...prev.scores, ...r.scores };
        if (prev && !r.tool && prev.tool) r.tool = prev.tool;
        // R98: this difficulty's own entry (its benchmarks are not mixed with another difficulty's).
        const ran = Object.fromEntries(mine.filter((b) => fresh.has(b)).map((b) => [b, r.scores[b]]));
        r.levels = { ...prev?.levels, [difficulty]: levelAfter(prev?.levels?.[difficulty], ran, r.at, r.tps) };
        r.pct = avg(r.scores);
        if (listed.stamps[model]) r.stamp = listed.stamps[model];
        Object.assign(r, summarize(r));
        state!.results = [...state!.results.filter((x) => !sameSlot(x, model, gpu)), r].sort((a, b) => b.pct - a.pct || (a.firstMs ?? 1e9) - (b.firstMs ?? 1e9));
        state!.done += 1;
        if (lane) lane.done += 1;
        if (whole) state!.resume?.done.push(key);
        save();
      };
      await Promise.all(
        lanes.map(async (l, i) => {
          await Promise.resolve();
          for (const difficulty of levels) {
            state!.difficulty = difficulty;
            for (const model of models) {
              if (ctl.signal.aborted || pauseNow()) return;
              const key = l.value ? `${difficulty}|${l.value}|${model}` : `${difficulty}|${model}`;
              if (skip.has(key)) continue;
              await testOne(model, difficulty, l.value || undefined, l.label || undefined, state!.lanes?.[i], key);
            }
          }
        }),
      );
    } catch {
      /* leave whatever we have */
    } finally {
      const paused = pauseNow() && !ctl.signal.aborted;
      state!.status = paused ? 'paused' : 'done';
      state!.pausing = false;
      if (!paused) state!.resume = undefined;
      state!.current = '';
      state!.phase = ctl.signal.aborted ? 'stopped' : paused ? 'paused — press Continue to go on with the models left' : '';
      state!.finishedAt = new Date().toISOString();
      if (opts.nightly && !paused) {
        const tested = state!.results.filter((x) => state!.startedAt && x.at >= state!.startedAt).map((x) => x.model);
        state!.nightly = { at: state!.finishedAt, tested };
        if (tested.length) logError({ source: 'server', message: `Nightly model test: ${tested.length} new or changed model${tested.length === 1 ? '' : 's'} tested — ${tested.map((m) => m.split('/').slice(1).join('/')).join(', ')}`.slice(0, 600), userId: user.id });
      }
      save();
      running = null;
    }
  })();
  return state;
}

/** Stop the running test (the call running now is cut off). */
export function stopBench(): BenchState {
  running?.abort();
  const st = load();
  // Stop also ends a paused run (no Continue any more).
  if (!running && st.status === 'paused') Object.assign(st, { status: 'done', resume: undefined, phase: 'stopped' }), save();
  return st;
}
const pauseNow = () => !!state?.pausing;
/** R105: pause after the test that is going now (a test takes seconds to a few minutes). */
export function pauseBench(): BenchState {
  const st = load();
  if (running && st.status === 'running') {
    st.pausing = true;
    st.phase = 'pausing — after the test that is going now';
    save();
  }
  return st;
}
/** R105: go on with a paused run: the model × level pairs not done yet. */
export async function continueBench(user: User): Promise<BenchState> {
  const st = load();
  if (running || st.status !== 'paused' || !st.resume) return st;
  return startBench(user, { ...st.resume.opts, skip: st.resume.done });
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
    if ((opts.gpus ?? []).every((g) => g === 'auto' || known.has(g))) {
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
  const r = load()
    .results.filter((x) => x.model === model || x.model.endsWith(`/${model}`))
    .sort((a, b) => Number(!!a.gpu) - Number(!!b.gpu))[0];
  if (!r) return [];
  const tags: string[] = [];
  if ((r.scores.code?.pct ?? 0) >= 60) tags.push('code');
  if ((r.scores.vision?.pct ?? 0) >= 60) tags.push('vision');
  if (r.tool === 'native' && (r.scores.tools?.pct ?? 0) >= 75) tags.push('tools');
  if ((r.scores.chat?.pct ?? 0) >= 60 || (r.scores.memory?.pct ?? 0) >= 75) tags.push('chat');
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
export const setNightlyBench = (on: boolean) => setSetting(AUTO_KEY, on ? 'on' : 'off');
/** The night a moment belongs to (before noon = the night that began the evening before). */
const nightOf = (d: Date) => new Date(d.getTime() - 12 * 3600_000).toDateString();
/** Models never tested, or changed (pulled again) since their test. */
export function untested(stamps: Record<string, string>, results: BenchResult[]): string[] {
  const by = byModel(results);
  return Object.keys(stamps).filter((m) => {
    const r = by.get(m);
    return !r || !r.at || (r.stamp !== undefined && r.stamp !== stamps[m]) || benchmarksFor(m, [...BENCHMARKS], seeing.has(m)).some((b) => !r.scores[b]);
  });
}
/** Once per night in the window, when nothing runs: tests every new or changed model (all benchmarks, normal). */
export async function nightlyBenchTick(d: NightlyBenchDeps): Promise<string[]> {
  if (!nightlyBenchOn() || !d.open() || lastNight === d.night() || running || load().status === 'running' || load().status === 'paused') return [];
  if (await d.busy()) return [];
  const user = d.owner();
  if (!user) return [];
  const todo = untested(await d.models(user), load().results);
  lastNight = d.night();
  setSetting(NIGHT_KEY, lastNight);
  if (todo.length) await d.start(user, { models: todo, difficulty: 'normal', nightly: true });
  return todo;
}
export const resetNightlyBench = () => {
  lastNight = '';
  setSetting(NIGHT_KEY, '');
};

let nightTimer: NodeJS.Timeout | undefined;
export function startNightlyBench() {
  if (nightTimer) return;
  const deps: NightlyBenchDeps = {
    open: () => trainingWindow().open,
    night: () => nightOf(new Date()),
    busy: async () => {
      const { runningTurns } = await import('../api/chats.js');
      const { liveRunCount } = await import('../events/runs.js');
      if (runningTurns() > 0 || liveRunCount() > 0) return true;
      const { comfyQueue } = await import('./chatImages.js');
      const ids = (db.prepare("SELECT id FROM providers WHERE kind = 'comfyui' AND enabled = 1").all() as { id: string }[]).map((p) => p.id);
      for (const id of ids) if (((await comfyQueue(id).catch(() => 0)) ?? 0) > 0) return true;
      return false;
    },
    owner: () => db.prepare("SELECT id, username, role FROM users WHERE role = 'admin' ORDER BY created_at LIMIT 1").get() as User | undefined,
    models: async (user) => (await listModels(user)).stamps,
    start: (user, opts) => startBench(user, opts),
  };
  nightTimer = setInterval(() => void nightlyBenchTick(deps).catch(() => {}), 15 * 60_000);
  nightTimer.unref();
}
