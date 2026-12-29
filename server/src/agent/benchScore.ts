// R145: how a Model test (v2) result becomes one honest number. Pure functions, no I/O.
//
//   - Every item is passed, failed or NOT RUN. Not run (timeout, crash, GPU busy, refused by the server, out of time)
//     is never counted as failed: it only lowers `sure`.
//   - A benchmark's score weighs its items by level: hard counts 4x, normal 2x, easy 1x.
//   - `rating` is the weighted mean of the benchmarks that ran. Without hard items it is capped (60): easy and normal
//     alone cannot show what a model can do.
//   - Speed and privacy are never part of the rating.
//   - `sure` comes from how many items ran (a Wilson interval on the pass rate), how many were not run, and how many of
//     the hard items were really asked. A quick run is never sure.
import type { BenchCase, BenchResult, Benchmark } from './modelBench.js';

export type Level = 'easy' | 'normal' | 'hard';
export const LEVELS: Level[] = ['easy', 'normal', 'hard'];
export const LEVEL_WEIGHT: Record<Level, number> = { easy: 1, normal: 2, hard: 4 };
/** Benchmarks that count more: the work Auto hands to a model (code, tools, acting on feedback). */
const BENCH_WEIGHT: Partial<Record<Benchmark, number>> = { code: 2, tools: 2, agent: 2 };
/** Never part of the rating. */
// R303: the 3D tests have their own columns: in the rating, a model tested on them would no longer compare with the rest.
const NOT_RATED: Benchmark[] = ['privacy', 'build3d', 'check3d'];
/** The rating without any hard item, and with fewer than half of them. */
export const CAP_NO_HARD = 60;
export const CAP_FEW_HARD = 80;

export interface LevelScore {
  pct: number;
  passed: number;
  failed: number;
  notRun: number;
}
export type Sure = 'low' | 'medium' | 'high';

const ran = (c: BenchCase) => !c.notRun && (c.max ?? 1) > 0;
const pointsOf = (c: BenchCase) => (c.points !== undefined ? c.points : c.ok ? 1 : 0);
const maxOf = (c: BenchCase) => c.max ?? 1;
const weightOf = (c: BenchCase) => LEVEL_WEIGHT[c.level ?? 'normal'] ?? 2;

/** One benchmark's score 0..100 over the items that ran (hard counts most); undefined when none ran. */
export function benchPct(cases: BenchCase[]): number | undefined {
  const run = cases.filter(ran);
  if (!run.length) return undefined;
  const got = run.reduce((a, c) => a + weightOf(c) * Math.max(0, Math.min(pointsOf(c), maxOf(c))), 0);
  const all = run.reduce((a, c) => a + weightOf(c) * maxOf(c), 0);
  return all ? Math.round((got / all) * 100) : undefined;
}

/** R301 G1: how much of a benchmark was really done. A score with questions that were not run is never complete. */
export function doneOf(cases: readonly BenchCase[] | undefined, level?: Level): { done: number; asked: number } {
  const l = (cases ?? []).filter((c) => !level || (c.level ?? 'normal') === level);
  return { done: l.filter(ran).length, asked: l.length };
}
export const isComplete = (cases: readonly BenchCase[] | undefined, level?: Level) => {
  const d = doneOf(cases, level);
  return d.asked > 0 && d.done === d.asked;
};

/** 95% Wilson interval of `k` passes out of `n` (works with few items, unlike k/n ± ...). */
export function wilson(k: number, n: number, z = 1.96): { low: number; high: number } {
  if (n <= 0) return { low: 0, high: 1 };
  const p = k / n;
  const d = 1 + (z * z) / n;
  const mid = (p + (z * z) / (2 * n)) / d;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return { low: Math.max(0, mid - half), high: Math.min(1, mid + half) };
}

export interface Rated {
  rating?: number;
  sure: Sure;
  counts: { passed: number; failed: number; notRun: number };
  byLevel: Partial<Record<Level, LevelScore>>;
  /** Short reasons behind `sure` and a cap, for the page and the agent. */
  why: string[];
}

/** The rating, how sure it is, the counts and the score per level, from the cases of every benchmark. */
export function rate(byBench: Partial<Record<Benchmark, BenchCase[]>>, o: { quick?: boolean } = {}): Rated {
  const benches = (Object.keys(byBench) as Benchmark[]).filter((b) => !NOT_RATED.includes(b));
  const all = benches.flatMap((b) => byBench[b] ?? []);
  const counts = { passed: all.filter((c) => ran(c) && c.ok).length, failed: all.filter((c) => ran(c) && !c.ok).length, notRun: all.filter((c) => !ran(c)).length };
  const byLevel: Partial<Record<Level, LevelScore>> = {};
  for (const l of LEVELS) {
    const cs = all.filter((c) => (c.level ?? 'normal') === l);
    const run = cs.filter(ran);
    // A level with nothing run is absent, never 0%.
    if (!run.length) continue;
    const pts = run.reduce((a, c) => a + Math.max(0, pointsOf(c)), 0);
    const max = run.reduce((a, c) => a + maxOf(c), 0);
    byLevel[l] = { pct: max ? Math.round((pts / max) * 100) : 0, passed: run.filter((c) => c.ok).length, failed: run.filter((c) => !c.ok).length, notRun: cs.length - run.length };
  }
  let sum = 0;
  let wsum = 0;
  for (const b of benches) {
    const p = benchPct(byBench[b] ?? []);
    if (p === undefined) continue;
    const w = BENCH_WEIGHT[b] ?? 1;
    sum += w * p;
    wsum += w;
  }
  const why: string[] = [];
  let rating = wsum ? Math.round(sum / wsum) : undefined;
  const hard = all.filter((c) => c.level === 'hard');
  const hardRun = hard.filter(ran).length;
  const hardShown = hard.length ? hardRun / hard.length : 0;
  if (rating !== undefined && hardRun === 0 && rating > CAP_NO_HARD) {
    rating = CAP_NO_HARD;
    why.push(`no hard item was run: capped at ${CAP_NO_HARD}`);
  } else if (rating !== undefined && hardShown < 0.5 && rating > CAP_FEW_HARD) {
    rating = CAP_FEW_HARD;
    why.push(`fewer than half of the hard items were run: capped at ${CAP_FEW_HARD}`);
  }
  const n = counts.passed + counts.failed;
  const total = n + counts.notRun;
  const coverage = total ? n / total : 0;
  const w = wilson(counts.passed, n);
  const width = w.high - w.low;
  let sure: Sure = 'low';
  if (!o.quick && n >= 30 && coverage >= 0.85 && hardShown >= 0.75 && width <= 0.36) sure = 'high';
  else if (!o.quick && n >= 15 && coverage >= 0.6 && hardShown >= 0.4 && width <= 0.5) sure = 'medium';
  if (o.quick) why.push('quick run: not sure');
  if (counts.notRun) why.push(`${counts.notRun} of ${total} items not run`);
  if (n) why.push(`${n} items run, pass rate ${Math.round(w.low * 100)}–${Math.round(w.high * 100)}% (95%)`);
  return { ...(rating !== undefined && { rating }), sure, counts, byLevel, why };
}

// ---- what pickers may trust ---------------------------------------------------------------------------------------------
/** A result of the new test (R145). Older results are shown, but never rank or pick a model. */
export const isV2 = (r: Pick<BenchResult, 'v'> | undefined): boolean => r?.v === 2;

/** May this result rank or pick a model? A v2 result with a rating that is not "low" sure. `bench`: that benchmark must have run. */
export function trusted(r: BenchResult | undefined, bench?: Benchmark): r is BenchResult & { rating: number } {
  if (!r || !isV2(r) || r.rating === undefined || r.sure === undefined || r.sure === 'low') return false;
  if (!bench) return true;
  return benchPct(r.scores[bench]?.cases ?? []) !== undefined;
}

/** The score of one benchmark in a trusted v2 result (undefined when not trusted or not run). */
export function trustedScore(r: BenchResult | undefined, bench: Benchmark): number | undefined {
  return trusted(r, bench) ? benchPct(r.scores[bench]?.cases ?? []) : undefined;
}

/** The hard items only: of one benchmark, or of all rated ones. Undefined when none ran. */
export function hardPct(r: BenchResult | undefined, bench?: Benchmark): number | undefined {
  if (!r || !isV2(r)) return undefined;
  const cases = (bench ? [bench] : (Object.keys(r.scores) as Benchmark[]).filter((b) => !NOT_RATED.includes(b))).flatMap((b) => r.scores[b]?.cases ?? []);
  const hard = cases.filter((c) => c.level === 'hard' && ran(c));
  if (!hard.length) return undefined;
  const pts = hard.reduce((a, c) => a + Math.max(0, pointsOf(c)), 0);
  const max = hard.reduce((a, c) => a + maxOf(c), 0);
  return max ? Math.round((pts / max) * 100) : undefined;
}
