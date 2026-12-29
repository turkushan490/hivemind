// R301 F: which model does which work, decided ONE way for the chat, its tool best_model_for and the Model test page.
//
//   1. Only the score of this kind of work AT THE LEVEL OF THE TASK counts, never the total.
//   2. It counts by what was really done: with jobs of that level not run it is "not known", however high. Few jobs are
//      less certain: compared is the lower end of what the score can mean.
//   3. Quality first, then speed: models within the uncertainty (5 points, or one job) are equally good, and of those the
//      one that has the whole task done first wins (load time + tokens / tokens per second).
//   4. A model that cannot finish in the time there is does not win; it is named, so that it can be offered.
// Pure: no I/O. Whoever calls it knows what is installed, fits and is allowed.

export type PickLevel = 'easy' | 'normal' | 'hard';
export const PICK_LEVELS: PickLevel[] = ['easy', 'normal', 'hard'];
export type WorkKind = 'build3d' | 'check3d' | 'code' | 'pictures' | 'tools';

export interface WorkInfo {
  /** "Best for hard …". */
  label: string;
  /** "Qwen4 … this hard …". */
  noun: string;
  /** The kinds of test of the Model test behind it. */
  benches: readonly string[];
  /** About how many tokens a whole task writes, per level (thinking, rounds and repairs with it). */
  tokens: Record<PickLevel, number>;
  /** The context such a task needs. */
  ctx: number;
}
export const WORKS: Record<WorkKind, WorkInfo> = {
  build3d: { label: '3D building', noun: '3D model', benches: ['build3d'], tokens: { easy: 3000, normal: 8000, hard: 30_000 }, ctx: 16_384 },
  check3d: { label: '3D checking', noun: '3D check', benches: ['check3d'], tokens: { easy: 600, normal: 1500, hard: 4000 }, ctx: 8192 },
  code: { label: 'coding', noun: 'coding job', benches: ['code'], tokens: { easy: 2000, normal: 8000, hard: 25_000 }, ctx: 16_384 },
  pictures: { label: 'picture prompts', noun: 'picture job', benches: ['prompts', 'syntax'], tokens: { easy: 500, normal: 1500, hard: 3000 }, ctx: 8192 },
  tools: { label: 'tool work', noun: 'tool job', benches: ['tools'], tokens: { easy: 800, normal: 3000, hard: 10_000 }, ctx: 16_384 },
};
export const WORK_KINDS = Object.keys(WORKS) as WorkKind[];

/** Points that make no difference. */
export const SAME_POINTS = 5;
/** Under this share of the work right a model is not good enough. */
export const GOOD_ENOUGH = 50;
/** What a model writes per second when nobody measured it. */
const UNKNOWN_TPS = 5;
/** Real work counts this much per result, up to a quarter of the score. */
const REAL_EACH = 0.05;
const REAL_MAX = 0.25;

/** One question of the test, as both the server and the page have it. */
export interface PickCase {
  ok: boolean;
  why?: string;
  level?: PickLevel;
  points?: number;
  max?: number;
  notRun?: boolean;
}
const didNotRun = (c: PickCase) => c.notRun ?? (!c.ok && /\bnot run\b/i.test(c.why ?? ''));

export interface LevelFacts {
  done: number;
  asked: number;
  /** Jobs completely right. */
  right: number;
  /** Share of what was measured that was right, 0..100; undefined = nothing ran. */
  pct?: number;
  /** How many things were measured: a 3D job has many, a coding job one. */
  units: number;
}
export function levelFacts(cases: readonly PickCase[] | undefined, level: PickLevel): LevelFacts {
  const all = (cases ?? []).filter((c) => (c.level ?? 'normal') === level);
  const ran = all.filter((c) => !didNotRun(c) && (c.max ?? 1) > 0);
  const units = ran.reduce((a, c) => a + (c.max ?? 1), 0);
  const got = ran.reduce((a, c) => a + Math.max(0, Math.min(c.points ?? (c.ok ? (c.max ?? 1) : 0), c.max ?? 1)), 0);
  return { done: ran.length, asked: all.length, right: ran.filter((c) => c.ok).length, units, ...(units && { pct: Math.round((got / units) * 100) }) };
}

/** Real work of a model in the chat: how many results, and their average measured score (0..100). */
export interface RealWork {
  n: number;
  avg: number;
}
export interface Candidate {
  /** "<provider>/<model>". */
  id: string;
  /** The questions of this kind of work; none = never tested on it. */
  cases?: readonly PickCase[];
  /** Tokens per second. */
  tps?: number | null;
  loadMs?: number | null;
  /** In the card now: no load time. */
  loaded?: boolean;
  /** Longest context it takes. */
  ctx?: number;
  /** Real work at this level. */
  real?: RealWork;
  at?: string;
}
export interface Row extends LevelFacts {
  id: string;
  /** Every job of this level ran: only then the score is a score. */
  known: boolean;
  /** The score with the real work in it. */
  score?: number;
  /** The careful end of the score; this is what is compared. */
  sure?: number;
  tps?: number;
  loadMs?: number;
  loaded?: boolean;
  ctx?: number;
  real?: RealWork;
  at?: string;
  /** The whole task, expected. */
  ms: number;
}
export interface WorkBest {
  id: string;
  level: PickLevel;
  work: WorkKind;
  /** False = it has no complete score at this level. */
  known: boolean;
  /** For the chat's line, short enough for a phone. */
  why: string;
  /** What more there is to say: not tested at this level, none good enough. */
  note?: string;
  /** Clearly better, but too slow for the time there is. */
  offer?: { id: string; why: string };
  row: Row;
}

/** Lower end of a share seen in `n` jobs (Wilson, one standard deviation), 0..100. */
export function lowEnd(pct: number, n: number): number {
  if (n <= 0) return 0;
  const p = pct / 100;
  return Math.max(0, ((p + 1 / (2 * n) - Math.sqrt((p * (1 - p)) / n + 1 / (4 * n * n))) / (1 + 1 / n)) * 100);
}

export const pickName = (id: string) =>
  (id.split('/').slice(1).join('/') || id)
    .replace(/^hf\.co\/[^/]+\//i, '')
    .replace(/-GGUF(?=:|$)/i, '')
    .replace(/:latest$/, '');

/** Every candidate with its numbers at this level, best first. */
export function rowsFor(work: WorkKind, level: PickLevel, list: readonly Candidate[]): Row[] {
  const rows = list.map((c): Row => {
    const f = levelFacts(c.cases, level);
    const known = f.asked > 0 && f.done === f.asked;
    const w = c.real ? Math.min(REAL_MAX, c.real.n * REAL_EACH) : 0;
    const score = f.pct === undefined ? undefined : Math.round(f.pct * (1 - w) + (c.real?.avg ?? 0) * w);
    return {
      ...f,
      id: c.id,
      known,
      ...(score !== undefined && { score, sure: lowEnd(score, f.done) }),
      ...(c.tps && { tps: c.tps }),
      ...(c.loadMs && { loadMs: c.loadMs }),
      ...(c.loaded && { loaded: true }),
      ...(c.ctx && { ctx: c.ctx }),
      ...(c.real && { real: c.real }),
      ...(c.at && { at: c.at }),
      ms: (c.loaded ? 0 : (c.loadMs ?? 0)) + (WORKS[work].tokens[level] / (c.tps || UNKNOWN_TPS)) * 1000,
    };
  });
  return rows.sort((a, b) => Number(b.known) - Number(a.known) || (b.sure ?? -1) - (a.sure ?? -1) || a.ms - b.ms);
}

/** Equally good as the best of these: within 5 points, or within one job when there are few. */
export function equalTo(top: Row, rows: readonly Row[]): Row[] {
  return rows.filter((r) => {
    // The same number of jobs done: the plain scores compare. Else the careful end does: 4 of 4 says less than 40 of 40.
    const less = r.done === top.done ? (top.score ?? 0) - (r.score ?? 0) : (top.sure ?? 0) - (r.sure ?? 0);
    return less <= Math.max(SAME_POINTS, Math.ceil(100 / Math.max(1, Math.min(top.units, r.units))));
  });
}
/** A speed nobody measured is no proof that it is too slow. */
const inTimeOf = (r: Row, maxMs?: number) => !maxMs || !r.tps || r.ms <= maxMs;
const fastest = (rows: readonly Row[]) => [...rows].sort((a, b) => a.ms - b.ms || (b.sure ?? 0) - (a.sure ?? 0))[0];
const speed = (r: Row) => (r.tps ? `${r.tps < 10 ? Math.round(r.tps * 10) / 10 : Math.round(r.tps)} tokens/s` : 'speed not measured');
const jobs = (r: Row, level: PickLevel) => `${r.right} of ${r.asked} ${level} jobs right${r.pct !== undefined && Math.abs(r.pct - (100 * r.right) / Math.max(1, r.asked)) >= SAME_POINTS ? ` (${r.pct}% of the measures)` : ''}`;
/** How well it does at a lower level, for a model that is not known at this one. */
const easier = (c: Candidate, level: PickLevel): { level: PickLevel; pct: number } | undefined => {
  for (const l of PICK_LEVELS.slice(0, PICK_LEVELS.indexOf(level)).reverse()) {
    const f = levelFacts(c.cases, l);
    if (f.asked && f.done === f.asked && f.pct !== undefined) return { level: l, pct: f.pct };
  }
  return undefined;
};

export interface PickOptions {
  /** The model that would do it now. */
  current?: string;
  /** The time there is for the whole task. */
  maxMs?: number;
  /** Context this task needs, when it is more than usual. */
  ctx?: number;
}
/** The best model for this work at this level; undefined = nobody can be named (no test says anything). */
export function pickModel(work: WorkKind, level: PickLevel, list: readonly Candidate[], o: PickOptions = {}): WorkBest | undefined {
  const need = Math.max(o.ctx ?? 0, 0);
  const fit = list.filter((c) => !c.ctx || c.ctx >= need);
  const rows = rowsFor(work, level, fit);
  const known = rows.filter((r) => r.known);
  const good = known.filter((r) => r.score! >= GOOD_ENOUGH);
  const inTime = (r: Row) => inTimeOf(r, o.maxMs);
  const noun = WORKS[work].noun;
  const made = (row: Row, why: string, note?: string, offer?: Row): WorkBest => ({
    id: row.id,
    level,
    work,
    known: row.known,
    why,
    row,
    ...(note && { note }),
    ...(offer && { offer: { id: offer.id, why: `${pickName(offer.id)} is better (${jobs(offer, level)}) but needs about ${Math.round(offer.ms / 60_000)} min for it (${speed(offer)})` } }),
  });
  const can = good.filter(inTime);
  if (can.length) {
    const same = equalTo(can[0], can);
    const row = fastest(same);
    // Slower than the time there is, and clearly better: not taken, but said.
    const slow = good.find((r) => !inTime(r) && !equalTo(r, [row]).length);
    return made(row, `${pickName(row.id)} for this ${level} ${noun}: ${jobs(row, level)}, ${speed(row)}`, undefined, slow);
  }
  // Nobody known is good enough: the present choice when nobody measured it, else the best there is. It is always said.
  const asked = known.length ? `no model that was tested is good enough at ${level} ${WORKS[work].label}` : `no model has a complete ${level} score for ${WORKS[work].label}`;
  const slow = good[0];
  const now = rows.find((r) => r.id === o.current && !r.known);
  if (now) return made(now, `${pickName(now.id)} for this ${level} ${noun}: not tested at this level, your present choice`, asked, slow);
  const unknown = fit.map((c) => ({ c, e: easier(c, level), row: rows.find((r) => r.id === c.id)! })).filter((x) => !x.row.known && x.e && x.e.pct >= GOOD_ENOUGH && inTime(x.row));
  if (unknown.length) {
    // Best at the level below; there too 5 points are no difference.
    const top = Math.max(...unknown.map((x) => PICK_LEVELS.indexOf(x.e!.level) * 1000 + x.e!.pct));
    const x = unknown.filter((u) => PICK_LEVELS.indexOf(u.e!.level) * 1000 + u.e!.pct >= top - SAME_POINTS).sort((a, b) => a.row.ms - b.row.ms)[0];
    return made(x.row, `${pickName(x.row.id)} for this ${level} ${noun}: not tested at this level, ${x.e!.pct}% at ${x.e!.level}`, asked, slow);
  }
  const weak = known.filter((r) => inTime(r) && r.score! > 0);
  if (!weak.length) return undefined;
  const row = fastest(equalTo(weak[0], weak));
  return made(row, `${pickName(row.id)} for this ${level} ${noun}: only ${jobs(row, level)}`, asked, slow);
}

/** Time of a swap counts: builder and checker take turns this often. */
const TURNS: Record<PickLevel, number> = { easy: 1, normal: 2, hard: 5 };
/**
 * Builder and checker apart: each from the models that are equally good at its own work, together the pair that is done
 * first. Two models on one card load again at every turn, unless `together` says both stay in.
 */
export function pickPair(level: PickLevel, builders: readonly Candidate[], checkers: readonly Candidate[], o: PickOptions & { together?: (a: string, b: string) => boolean } = {}): { build?: WorkBest; check?: WorkBest } {
  const { together, ...rest } = o;
  const build = pickModel('build3d', level, builders, rest);
  const check = pickModel('check3d', level, checkers, { ...rest, current: undefined });
  if (!build?.known || !check?.known || (build.row.score ?? 0) < GOOD_ENOUGH || (check.row.score ?? 0) < GOOD_ENOUGH) return { build, check };
  const group = (work: 'build3d' | 'check3d', list: readonly Candidate[]) => {
    const rows = rowsFor(work, level, list).filter((r) => r.known && r.score! >= GOOD_ENOUGH && inTimeOf(r, o.maxMs) && (!r.ctx || r.ctx >= (o.ctx ?? 0)));
    return equalTo(rows[0], rows);
  };
  let best: { b: Row; c: Row; ms: number } | undefined;
  for (const b of group('build3d', builders))
    for (const c of group('check3d', checkers)) {
      const swap = b.id === c.id || together?.(b.id, c.id) ? 0 : (TURNS[level] - 1) * ((b.loadMs ?? 0) + (c.loadMs ?? 0));
      const ms = b.ms + c.ms - (b.id === c.id && !c.loaded ? (c.loadMs ?? 0) : 0) + swap;
      if (!best || ms < best.ms) best = { b, c, ms };
    }
  const as = (p: WorkBest, row: Row): WorkBest => (row.id === p.id ? p : { ...p, id: row.id, row, why: `${pickName(row.id)} for this ${level} ${WORKS[p.work].noun}: ${jobs(row, level)}, ${speed(row)}` });
  return best ? { build: as(build, best.b), check: as(check, best.c) } : { build, check };
}

/** The short table for the AI: score at this level, done/asked, speed, load time, context, real work, date. */
export function tableText(work: WorkKind, level: PickLevel, rows: readonly Row[], max = 8): string {
  const line = (r: Row) =>
    [
      r.id,
      r.pct === undefined ? `not tested at ${level}` : `${r.pct}% at ${level}, ${r.right} right, ${r.done} of ${r.asked} jobs done${r.known ? '' : ' (not complete: does not count)'}`,
      speed(r),
      r.loaded ? 'in the card now' : r.loadMs ? `loads in ${Math.round(r.loadMs / 1000)} s` : 'load time not measured',
      ...(r.ctx ? [`context ${Math.round(r.ctx / 1024)}K`] : []),
      ...(r.real ? [`real work: ${r.real.n} done, ${Math.round(r.real.avg)}% on average`] : []),
      `about ${Math.max(1, Math.round(r.ms / 60_000))} min for such a task`,
      ...(r.at ? [`tested ${r.at.slice(0, 10)}`] : []),
    ].join('; ');
  return [`Model test, ${WORKS[work].label}, ${level} level:`, ...rows.slice(0, max).map((r) => `- ${line(r)}`)].join('\n');
}

// ---- from results of the Model test --------------------------------------------------------------------------------------
/** What a result must have; the server and the page both hold more. */
export interface PickResult {
  model: string;
  at?: string;
  v?: number;
  error?: string;
  tps: number | null;
  loadMs: number | null;
  scores: Partial<Record<string, { cases?: readonly PickCase[] }>>;
}
/** Real work of the chats: model → work → level. */
export type RealScores = Record<string, Partial<Record<WorkKind, Partial<Record<PickLevel, RealWork>>>>>;

/** A model without content limits, by its name. */
export const isOpenName = (id: string) => /uncensored|abliterat|heretic|unrestricted|unfiltered|decensored|desk-unlocked/i.test(id);
/** The owner allows this one for building in 3D. */
export const BUILDER_3D = 'ollama/qwen3.6:35b-a3b-coding';
/** May the app choose this model for this work by itself? Never one with content limits, never a desk model. */
export const mayPick = (work: WorkKind, id: string) => (isOpenName(id) || (work === 'build3d' && id === BUILDER_3D)) && !/-desk(?:[-:]|$)/i.test(id);

/** Results of the new test as candidates for one kind of work. A test counts the moment it is stored. */
export function candidatesOf(work: WorkKind, level: PickLevel, results: Iterable<PickResult>, real: RealScores = {}): Candidate[] {
  return [...results]
    .filter((r) => r.v === 2 && mayPick(work, r.model))
    .map((r) => {
      const done = real[r.model]?.[work]?.[level];
      return { id: r.model, cases: WORKS[work].benches.flatMap((b) => r.scores[b]?.cases ?? []), tps: r.tps, loadMs: r.loadMs, ...(r.at && { at: r.at }), ...(done && { real: done }) };
    });
}
/** How long the whole task may take in a chat. */
export const WORK_MAX_MS: Record<WorkKind, number> = { build3d: 60 * 60_000, check3d: 15 * 60_000, code: 45 * 60_000, pictures: 10 * 60_000, tools: 20 * 60_000 };
/** The pick as the chat makes it, and the page shows it. */
export const pickWork = (work: WorkKind, level: PickLevel, list: readonly Candidate[], current?: string): WorkBest | undefined => pickModel(work, level, list, { ...(current && { current }), maxMs: WORK_MAX_MS[work], ctx: WORKS[work].ctx });
/** The jobs of the agent test are real work with tools. */
export function withAgentJobs(real: RealScores, agents: Record<string, { asked: number; pct: number }>, level: PickLevel): RealScores {
  const out = { ...real };
  for (const [id, a] of Object.entries(agents)) out[id] = { ...out[id], tools: { ...out[id]?.tools, [level]: { n: a.asked, avg: a.pct } } };
  return out;
}
