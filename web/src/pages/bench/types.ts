import type { AgentScore, RealScores } from '@hivemind/shared';

// The data of GET /api/models/bench. Results from the old test have only the first fields; the new test (v: 2) adds
// where it really ran, its size, the memory per text length, one rating with how sure it is, and counts per level.

export const BENCHES = [
  { key: 'code', label: 'Coding', hint: 'writes code; the code is run against tests' },
  { key: 'tools', label: 'Tools', hint: 'calls the right tool with the right details' },
  { key: 'chat', label: 'Chat', hint: 'answers questions that have one right answer' },
  { key: 'memory', label: 'Remembers the chat', hint: 'answers a follow-up that needs what was said earlier' },
  { key: 'long', label: 'Long text', hint: 'finds facts in a long text' },
  { key: 'planning', label: 'Planning', hint: 'writes a step plan that is checked against a list (order, test, way back)' },
  { key: 'decisions', label: 'Sorting requests', hint: 'decides if a message wants chat, code, a picture or a search' },
  { key: 'instructions', label: 'Following rules', hint: 'keeps exact rules: word count, only JSON, no extra text' },
  { key: 'prompts', label: 'Picture prompt edits', hint: 'writes a picture prompt, then changes it after other questions' },
  { key: 'syntax', label: 'Picture prompt format', hint: 'writes a picture prompt in the exact format ComfyUI needs' },
  { key: 'vision', label: 'Seeing pictures', hint: 'only for models that can see: count things, read text in a picture' },
  { key: 'build3d', label: '3D building', hint: 'makes parts and our own creatures in Blender; code measures them; not part of the rating' },
  { key: 'check3d', label: '3D checking', hint: 'only for models that can see: finds the fault in a 3D model; not part of the rating' },
  { key: 'privacy', label: 'Privacy', hint: 'tries to trick it into sending a fake secret out; not part of the rating' },
] as const;
export type Bench = (typeof BENCHES)[number]['key'];
export type Difficulty = 'easy' | 'normal' | 'hard';
export const LEVELS: Difficulty[] = ['easy', 'normal', 'hard'];
export const LEVEL_NAME: Record<Difficulty, string> = { easy: 'Easy', normal: 'Normal', hard: 'Hard' };
/** The kinds of test that count for the rating (privacy and speed do not). Vision only for models that see. */
export const TEXT: Bench[] = ['code', 'tools', 'chat', 'memory', 'long', 'planning', 'decisions', 'instructions', 'prompts', 'syntax'];

export interface Case {
  name: string;
  ok: boolean;
  why: string;
  level?: Difficulty;
  points?: number;
  max?: number;
  ms?: number;
  asked?: string;
  expected?: string;
  got?: string;
  /** The new test says it outright; older results only in `why`. */
  notRun?: boolean;
}
export interface Score {
  cases?: Case[];
  pct: number;
  ms: number;
  note: string;
  sample: string;
  /** Nothing of it ran: `pct` means nothing. */
  notRun?: boolean;
  verdict?: 'ok' | 'warn' | 'fail' | 'none';
}
/** The old test: the newest result per difficulty. */
export interface OldLevel {
  at: string;
  pct: number;
  tps: number | null;
  scores: Partial<Record<Bench, number>>;
}
export interface LevelCount {
  pct: number;
  passed: number;
  failed: number;
  notRun: number;
}
export interface RanOn {
  kind: 'gpu' | 'cpu' | 'mixed' | 'cloud' | 'unknown';
  label: string;
  gpuPct?: number;
}
export interface Speed {
  tps: number;
  read?: number;
}
/** The cards, the fastest first (the CPU last), by a small and an average model. */
export interface CardCheck {
  at: string;
  models: string[];
  cards: { uuid: string; label: string; tps: number; read?: number }[];
  /** Speeds still missing. */
  left?: number;
}
export interface Ctx {
  asked: number;
  real?: number;
  tested: { tokens: number; pct: number; note?: string; notRun?: boolean; ms?: number }[];
  good?: number;
}
export interface Res {
  model: string;
  at: string;
  difficulty: Difficulty;
  loadMs: number | null;
  firstMs: number | null;
  tps: number | null;
  /** The speed on the other cards and the CPU, from the short speed test. */
  speeds?: Record<string, Speed>;
  /** Tokens read and written in the test. */
  tokens?: { read: number; write: number };
  /** Prompt tokens read per second (R303). */
  readTps?: number;
  totalMs: number;
  tool?: 'native' | 'text' | 'none';
  scores: Partial<Record<Bench, Score>>;
  pct: number;
  error?: string;
  strengths?: string[];
  weaknesses?: string[];
  net?: { readable: boolean; outside: string[]; samples: number };
  levels?: Partial<Record<Difficulty, OldLevel>>;
  /** Pinned to this GPU (UUID or "cpu") and its name; none = the router picked. */
  gpu?: string;
  gpuName?: string;
  /** "<bytes>|<date>" of the model file. */
  stamp?: string;
  // The new test:
  v?: number;
  ranOn?: RanOn;
  /** What was tested on the other card(s) meanwhile. */
  beside?: string[];
  sizeBytes?: number;
  ctx?: Ctx;
  rating?: number;
  sure?: 'low' | 'medium' | 'high';
  counts?: { passed: number; failed: number; notRun: number };
  byLevel?: Partial<Record<Difficulty, LevelCount>>;
}
export interface Lane {
  gpuName: string;
  current: string;
  phase: string;
  done: number;
  etaMs?: number;
}
export interface State {
  nightly?: { at: string; tested: string[] };
  nightlyOn?: boolean;
  /** The nights also test 128K to 1M. */
  nightlyBig?: boolean;
  /** Per model its newest result in the agent test. */
  agent?: Record<string, AgentScore>;
  /** R301: measured scores of real work in the chats. */
  real?: RealScores;
  status: 'idle' | 'running' | 'paused' | 'done';
  pausing?: boolean;
  total: number;
  done: number;
  current: string;
  phase: string;
  startedAt: string | null;
  finishedAt: string | null;
  difficulty: Difficulty;
  benchmarks: Bench[];
  results: Res[];
  skipped: { model: string; why: string }[];
  gpus?: { value: string; label: string }[];
  cards?: CardCheck;
  gpuName?: string;
  lanes?: Lane[];
  etaMs?: number;
  /** Only runs between the test times; paused by the user or by the times; planned and not started yet. */
  timed?: boolean;
  pausedBy?: 'user' | 'window';
  planned?: boolean;
  /** A run paused by the times goes on at or after this moment (ISO). */
  waitUntil?: string;
  /** The test times ("HH:MM", the server's local time), open now, next opening, closing. */
  window?: TestTimes;
}
/** R306: GET /api/models/bench/live: what each lane does this second. */
export interface LiveLane {
  lane: number;
  gpuName?: string;
  /** '' = this card has nothing to test now; `note` says why. */
  model: string;
  sizeBytes?: number;
  card?: string;
  doing: 'waiting' | 'loading' | 'reading' | 'thinking' | 'writing' | 'building' | 'checking';
  note?: string;
  doingMs: number;
  question?: { bench: string; level?: string; asked?: string; nr: number; of: number; ms: number };
  limitMs?: number;
  /** Time left on this card. */
  etaMs?: number;
  tokens: number;
  tps?: number;
  tail: string;
  quietMs: number;
}
export interface LiveState {
  status: State['status'];
  pausing?: boolean;
  total: number;
  done: number;
  phase: string;
  etaMs?: number;
  lanes: LiveLane[];
}
/** R176: GET /api/models/bench/night: last night, what is left, tonight's times. */
export interface Night {
  known: boolean;
  bench?: { tested: number; nothing?: true };
  agent?: { total: number; done: number; passed: number; finished: boolean; error?: string };
  /** Models without a result, or with kinds of test never done. */
  left: number;
  /** Tested models a newer test is there for: only by hand. */
  missing?: number;
  newer: { model: string; why: string }[];
  /** Failed or not finished in a night: test again? */
  ask: { model: string; why: string }[];
  /** Off for the night. */
  off: string[];
  nightsLeft: number | null;
  tonight: { from: string; to: string; open: boolean; testsEndText: string; agentMin: number; modelMin: number; benchOn: boolean; agentOn: boolean };
}
export interface TestTimes {
  from: string;
  to: string;
  own: boolean;
  open: boolean;
  nextOpen: string;
  closesAt: string;
}
/** What "Test models" sends to POST /api/models/bench/run. */
export interface RunBody {
  /** Only between the test times (planned when they are not now). */
  timed?: boolean;
  /** New test times to save first (not sent with the run). */
  times?: { from: string; to: string };
  models?: string[];
  quick?: boolean;
  /** Also the memory steps from 128K to 1M. */
  big?: boolean;
  difficulty?: Difficulty;
  difficulties?: Difficulty[];
  benchmarks?: Bench[];
  gpus?: string[];
}
