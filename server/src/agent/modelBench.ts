// Model test: runs the LOCAL models through separate benchmarks, each with its own score 0-100%, so the user sees per
// model what it is good at — and how fast it is (cold load, time to first token, tokens per second, total time).
//
//   code    — writes a JavaScript function; the code is RUN against tests (score = tests passed).
//   tools   — must call the right tool with the right arguments (native tool calls; printed-as-text calls count a little).
//   chat    — a question with one right answer: quality (right or not) and speed (tokens per second).
//   memory  — a multi-turn conversation: a follow-up only answerable from earlier turns (hard: a fact gets corrected).
//   long    — a fact at the very start of a long context, asked at the end.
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
import { getSetting, setSetting } from '../db/index.js';

export const BENCHMARKS = ['code', 'tools', 'chat', 'memory', 'long'] as const;
export type Benchmark = (typeof BENCHMARKS)[number];
export type Difficulty = 'easy' | 'normal' | 'hard';

const STALL_MS = 120_000; // no token for this long = a stall; the probe is ended
const SKIP = /vl|vision|embed|whisper|tts|lyria|orpheus|qwen-image|[-/]image|guardian|prompt-guard|robotics|transcribe|native-audio|-live|realtime/i;
/** Providers that only answer the router's one-word decisions: not chat models. */
const DECISION_ONLY = /decision/i;

export interface BenchScore {
  pct: number;
  ms: number;
  note: string;
  sample: string;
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
}
export interface BenchState {
  status: 'idle' | 'running' | 'done';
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
}

const KEY = 'models.bench';
const EMPTY: BenchState = { status: 'idle', total: 0, done: 0, current: '', phase: '', startedAt: null, finishedAt: null, difficulty: 'normal', benchmarks: [...BENCHMARKS], results: [], skipped: [] };
let state: BenchState | null = null;

const avg = (s: BenchResult['scores']) => {
  const v = Object.values(s).map((x) => x!.pct);
  return v.length ? Math.round(v.reduce((a, b) => a + b, 0) / v.length) : 0;
};

/** Results of the first Model test (one coding + one tool probe) are shown as the code and tools benchmarks. */
function upgrade(r: Record<string, unknown>): BenchResult {
  if (r.scores) return r as unknown as BenchResult;
  const old = r as { model: string; tool: string; validArgs: boolean; hasCode: boolean; firstMs: number; totalMs: number; codeSample?: string; toolSample?: string };
  const tool = old.tool === 'native' || old.tool === 'text' ? old.tool : 'none';
  const scores: BenchResult['scores'] = {
    code: { pct: old.hasCode ? 70 : 0, ms: old.totalMs, note: 'first Model test', sample: old.codeSample ?? '' },
    tools: { pct: tool === 'native' ? (old.validArgs ? 100 : 60) : tool === 'text' ? 20 : 0, ms: 0, note: 'first Model test', sample: old.toolSample ?? '' },
  };
  return { model: old.model, at: '', difficulty: 'normal', loadMs: null, firstMs: old.firstMs || null, tps: null, totalMs: old.totalMs, tool, scores, pct: avg(scores) };
}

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
    if (state.status === 'running') state.status = 'done'; // a run never survives a restart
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
}

async function probe(uid: string, modelId: string, req: Omit<ChatRequest, 'model'>, capMs: number, signal: AbortSignal): Promise<Probe> {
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
  };
}

const flags = (p: Probe) => [p.stalled && 'stalled', p.timeout && 'timed out', p.error && `error: ${p.error}`].filter(Boolean).join('; ');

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
  return [{ pct: Math.round((r.passed / r.total) * 100), ms: p.totalMs, note, sample: p.text.slice(0, 600) }, p];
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
export const TOOL_TASKS: Record<Difficulty, { ask: string; tools: number; check: (calls: Call[]) => number }> = {
  // check returns 0..1: how much of the expected calls (name + arguments) are right.
  easy: {
    tools: 1,
    ask: 'Create a file named index.html containing a minimal "Hello World" HTML page. Use the write_file tool.',
    check: (c) => {
      const w = c.find((x) => x.name === 'write_file');
      return w ? (w.args.path === 'index.html' ? 0.5 : 0.25) + (/hello world/i.test(String(w.args.content ?? '')) ? 0.5 : 0) : 0;
    },
  },
  normal: {
    tools: 4,
    ask: 'Look at what is in the file notes/todo.md of the project before doing anything else. Use the right tool.',
    check: (c) => {
      if (c.some((x) => x.name === 'write_file')) return 0; // would overwrite the file it was asked to read
      const r = c.find((x) => x.name === 'read_file');
      return r ? (/^\.?\/?notes\/todo\.md$/.test(String(r.args.path ?? '')) ? 1 : 0.5) : 0;
    },
  },
  hard: {
    tools: 4,
    ask: 'Make two files at once, in this one answer: src/a.js with the content `export const a = 1;` and src/b.js with the content `export const b = 2;`. Then nothing else.',
    check: (c) => {
      const w = c.filter((x) => x.name === 'write_file');
      const a = w.some((x) => x.args.path === 'src/a.js' && /export const a = 1/.test(String(x.args.content ?? '')));
      const b = w.some((x) => x.args.path === 'src/b.js' && /export const b = 2/.test(String(x.args.content ?? '')));
      return (a ? 0.5 : 0) + (b ? 0.5 : 0) - (c.length > w.length ? 0.25 : 0);
    },
  },
};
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
  if (calls.length) {
    mode = 'native';
    // A real tool call is half the job; the right tool with the right arguments is the other half.
    pct = Math.round(50 + 50 * Math.max(0, t.check(calls)));
    note = `${calls.length} tool call${calls.length > 1 ? 's' : ''}: ${calls.map((c) => c.name).join(', ')}`;
  } else if (looksLikeToolText(p.text)) {
    mode = 'text';
    pct = 20;
    note = 'wrote the tool call as text (HiveMind can only partly rescue that)';
  } else note = 'no tool call';
  return [{ pct, ms: p.totalMs, note: [note, flags(p)].filter(Boolean).join('; '), sample: (calls.length ? JSON.stringify(calls) : p.text).slice(0, 400) }, p, mode];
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
  return [{ pct, ms: p.totalMs, note: [right ? 'right answer' : 'wrong answer', p.tps !== null && `${p.tps} tok/s`, flags(p)].filter(Boolean).join(' · '), sample: p.text.slice(0, 300) }, p];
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
  return [{ pct, ms: p.totalMs, note: [`${hits}/${t.want.length} facts remembered`, wrong && 'used the old (corrected) fact', flags(p)].filter(Boolean).join(' · '), sample: p.text.slice(0, 300) }, p];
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
  return [{ pct: right ? 100 : close ? 50 : 0, ms: p.totalMs, note: [`~${Math.round(n / 1000)}k tokens`, right ? 'found the fact' : close ? 'partly found the fact' : 'did not find the fact', flags(p)].filter(Boolean).join(' · '), sample: p.text.slice(0, 200) }, p];
}

// ---- the run ----------------------------------------------------------------------------------------------------------
async function listModels(user: User): Promise<{ models: string[]; skipped: BenchState['skipped'] }> {
  const access = allowedFor(user);
  const rows = usableRows(user, access).filter((r) => r.local && !/comfyui/i.test(r.preset));
  const ids: string[] = [];
  const skipped: BenchState['skipped'] = [];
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
    }
  }
  return { models: [...new Set(ids)], skipped };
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
  difficulty?: Difficulty;
  benchmarks?: Benchmark[];
  /** Only these models (ids as provider/model); default all local chat models. */
  models?: string[];
}

/** Start a run in the background (no-op if one is already running). Results of earlier runs are kept per model. */
export async function startBench(user: User, opts: BenchOptions = {}): Promise<BenchState> {
  const st = load();
  if (running || st.status === 'running') return st;
  const difficulty: Difficulty = opts.difficulty && ['easy', 'normal', 'hard'].includes(opts.difficulty) ? opts.difficulty : 'normal';
  const picked = (opts.benchmarks ?? []).filter((b) => (BENCHMARKS as readonly string[]).includes(b));
  const benchmarks = picked.length ? picked : [...BENCHMARKS];
  const ctl = new AbortController();
  running = ctl;
  state = { ...st, status: 'running', total: 0, done: 0, current: '', phase: 'listing the models', startedAt: new Date().toISOString(), finishedAt: null, difficulty, benchmarks, skipped: [] };
  save();
  void (async () => {
    try {
      const listed = await listModels(user);
      const models = opts.models?.length ? listed.models.filter((m) => opts.models!.includes(m)) : listed.models;
      state!.skipped = listed.skipped;
      state!.total = models.length;
      save();
      for (const model of models) {
        if (ctl.signal.aborted) break;
        state!.current = model;
        await chatQuiet(ctl.signal);
        const r: BenchResult = { model, at: new Date().toISOString(), difficulty, loadMs: null, firstMs: null, tps: null, totalMs: 0, scores: {}, pct: 0 };
        const tpsSeen: number[] = [];
        const take = (p: Probe) => {
          r.totalMs += p.totalMs;
          // The first call of a model pays its (cold) load; later calls show the warm first-token time.
          if (r.loadMs === null && p.loadMs !== null) r.loadMs = p.loadMs;
          if (r.firstMs === null && p.firstMs !== null) r.firstMs = p.firstMs;
          if (p.tps !== null) tpsSeen.push(p.tps);
          if (p.error && !r.error) r.error = p.error;
        };
        for (const b of benchmarks) {
          if (ctl.signal.aborted) break;
          await chatQuiet(ctl.signal);
          state!.phase = `${b} (${difficulty})`;
          save();
          try {
            if (b === 'code') {
              const [s, p] = await benchCode(user.id, model, difficulty, ctl.signal);
              r.scores.code = s;
              take(p);
            } else if (b === 'tools') {
              const [s, p, mode] = await benchTools(user.id, model, difficulty, ctl.signal);
              r.scores.tools = s;
              r.tool = mode;
              take(p);
            } else if (b === 'chat') {
              const [s, p] = await benchChat(user.id, model, difficulty, ctl.signal);
              r.scores.chat = s;
              take(p);
            } else if (b === 'memory') {
              const [s, p] = await benchMemory(user.id, model, difficulty, ctl.signal);
              r.scores.memory = s;
              take(p);
            } else {
              const [s, p] = await benchLong(user.id, model, difficulty, ctl.signal);
              r.scores.long = s;
              take(p);
            }
          } catch (e) {
            r.scores[b] = { pct: 0, ms: 0, note: `error: ${(e as Error).message.slice(0, 160)}`, sample: '' };
          }
          // A model that cannot answer at all (wrong server, not loaded) is not tried on every benchmark again.
          if (r.error && !r.firstMs) break;
        }
        if (ctl.signal.aborted && !Object.keys(r.scores).length) break;
        r.tps = tpsSeen.length ? Math.round((tpsSeen.reduce((a, b) => a + b, 0) / tpsSeen.length) * 10) / 10 : null;
        // Keep the benchmarks this run did not do from the model's earlier result.
        const prev = state!.results.find((x) => x.model === model);
        if (prev) r.scores = { ...prev.scores, ...r.scores };
        r.pct = avg(r.scores);
        state!.results = [...state!.results.filter((x) => x.model !== model), r].sort((a, b) => b.pct - a.pct || (a.firstMs ?? 1e9) - (b.firstMs ?? 1e9));
        state!.done += 1;
        save();
      }
    } catch {
      /* leave whatever we have */
    } finally {
      state!.status = 'done';
      state!.current = '';
      state!.phase = ctl.signal.aborted ? 'stopped' : '';
      state!.finishedAt = new Date().toISOString();
      save();
      running = null;
    }
  })();
  return state;
}

/** Stop the running test (the call running now is cut off). */
export function stopBench(): BenchState {
  running?.abort();
  return load();
}

/** What the Model test says a model is good at: tags for Settings → Models and the chat agent's picks. */
export function benchTagsFor(model: string): string[] {
  const r = load().results.find((x) => x.model === model || x.model.endsWith(`/${model}`));
  if (!r) return [];
  const tags: string[] = [];
  if ((r.scores.code?.pct ?? 0) >= 60) tags.push('code');
  if (r.tool === 'native' && (r.scores.tools?.pct ?? 0) >= 75) tags.push('tools');
  if ((r.scores.chat?.pct ?? 0) >= 60 || (r.scores.memory?.pct ?? 0) >= 75) tags.push('chat');
  if (r.tps !== null && r.tps >= 25) tags.push('fast');
  else if (r.tps !== null && r.tps < 8) tags.push('slow');
  return tags;
}
