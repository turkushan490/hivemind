// R145: one model through the Model test v2. Every model gets the SAME items (fixed seeds). To save time it runs the
// easy items of every benchmark first; a model that fails (nearly) all easy items of a benchmark is not asked that
// benchmark's harder items, and those count as failed (the case says so). Never the other way round: hard items are
// always asked when easy went well, and without them the rating is capped (benchScore.ts).
// A time budget per model: items left when it is used up are NOT RUN (they lower `sure`, never the rating).
import type { BenchCase, Benchmark } from './modelBench.js';
import { LEVELS, rate, type Rated } from './benchScore.js';
import { caseOf, ModelFailed, NotRun, type Ask, type BenchItem } from './benchItems.js';
import { ladderLengths, runLadder, type CtxDeps, type CtxReport } from './benchCtx.js';

export interface RunDeps {
  ask: Ask;
  now(): number;
  /** Stop asking (stopped or paused): the rest is not run. */
  stop(): boolean;
  /** What is going on, for the page. */
  phase?(s: string): void;
  /** R306: the question asked now: its number and how many there are. */
  question?(q: { bench: Benchmark; level?: string; asked: string; nr: number; of: number }): void;
  /** R301 G1: tokens a second measured so far: a slow model gets more time. */
  tps?(): number | undefined;
  /** Long context ladder; none = the long benchmark is not run. */
  ctx?: Omit<CtxDeps, 'ask' | 'now' | 'stop' | 'prior' | 'keep'>;
  /** R151: items this model already finished before a pause (by item id): used as they are, not asked again. */
  prior?: Record<string, BenchCase>;
  /** R151: an item finished (passed or failed, not "not run"): kept so a pause does not lose it. */
  keep?(id: string, c: BenchCase): void;
}
export interface RunOpts {
  quick?: boolean;
  /** Time for the items (long context has its own budget). */
  budgetMs?: number;
  ctxBudgetMs?: number;
  /** R303: also the memory steps from 128K to 1M (slow; each step has its own time limit). */
  big?: boolean;
  /** R316: the time for each 3D test (default BUDGET_3D_MS). */
  budget3dMs?: number;
  /** Only these benchmarks (default all of the items given). */
  benches?: Benchmark[];
}
export interface ModelRun extends Rated {
  byBench: Partial<Record<Benchmark, BenchCase[]>>;
  ctx?: CtxReport;
  /** Benchmarks whose harder items were not asked after the easy ones failed. */
  stoppedEarly: Benchmark[];
  /** Harness notes ("answered without thinking ..."), once each. */
  notes: string[];
}

export const BUDGET_MS = 25 * 60_000;
export const QUICK_BUDGET_MS = 2 * 60_000;
export const CTX_BUDGET_MS = 12 * 60_000;
/** R303: the 3D tests come last with their own time: they never take it from the questions the rating is made of. R316: building and checking each have it. */
export const BUDGET_3D_MS = 25 * 60_000;
/** R301 G1: Muse Glimmer (a slow one) ran out of time on 2 of 6 building jobs. Time goes by the measured speed, up to 4 times as much. */
export const FAIR_TPS = 30;
export const slowness = (tps?: number) => (tps && tps > 0 ? Math.min(4, Math.max(1, FAIR_TPS / tps)) : 1);
/** The time one answer may take: what the tokens need at this speed with a third extra, never less than what was asked, at most 30 minutes. */
export const answerMs = (maxTokens: number, askedMs: number, tps?: number) => Math.max(askedMs, tps && tps > 0 ? Math.min(30 * 60_000, Math.round((maxTokens / tps) * 1300 + 60_000)) : 0);
export const is3d = (b: Benchmark) => b === 'build3d' || b === 'check3d';

/** The items a run asks: all of them, or the quick ones; only the benchmarks picked. */
export function itemsFor(items: BenchItem[], o: Pick<RunOpts, 'quick' | 'benches'>): BenchItem[] {
  return items.filter((i) => (!o.quick || i.quick) && (!o.benches?.length || o.benches.includes(i.bench)));
}

/** Failed nearly all easy items: none of one, or at most a quarter of two or more. */
export function failedEasy(cases: BenchCase[]): boolean {
  const run = cases.filter((c) => c.level === 'easy' && !c.notRun);
  if (!run.length) return false;
  const passed = run.filter((c) => c.ok).length;
  return run.length === 1 ? (run[0].points ?? 0) === 0 : passed / run.length <= 0.25;
}

export async function runModel(items: BenchItem[], d: RunDeps, o: RunOpts = {}): Promise<ModelRun> {
  const list = itemsFor(items, o);
  const byBench: Partial<Record<Benchmark, BenchCase[]>> = {};
  let count = 0;
  const add = (b: Benchmark, c: BenchCase) => (count++, (byBench[b] ??= []).push(c));
  const lengths = d.ctx && (!o.benches?.length || o.benches.includes('long')) ? ladderLengths(d.ctx.maxCtx, o) : [];
  const of = list.length + lengths.length;
  const notes = new Set<string>();
  const stoppedEarly = new Set<Benchmark>();
  const ask: Ask = async (req) => {
    const r = await d.ask(req);
    if (r.note) notes.add(r.note);
    return r;
  };
  const pass = async (these: BenchItem[], base: number, grows: boolean) => {
    const t0 = d.now();
    let budget = base;
    for (const level of LEVELS) {
      for (const item of these.filter((i) => i.level === level)) {
        if (stoppedEarly.has(item.bench)) {
          add(item.bench, { ...caseOf(item, { points: 0, max: 1, why: '' }, 0), why: `not asked: failed nearly all easy ${item.bench} items` });
          continue;
        }
        const had = d.prior?.[item.id];
        if (had && !had.notRun) {
          add(item.bench, had);
          continue;
        }
        if (d.stop()) {
          add(item.bench, caseOf(item, { notRun: 'the test was stopped' }, 0));
          continue;
        }
        if (grows) budget = Math.round(base * slowness(d.tps?.()));
        if (d.now() - t0 > budget) {
          add(item.bench, caseOf(item, { notRun: `the time budget (${Math.round(budget / 60_000)} min) was used up` }, 0));
          continue;
        }
        d.phase?.(`${item.bench} (${level}): ${item.id}`);
        d.question?.({ bench: item.bench, level, asked: item.asked, nr: count + 1, of });
        const s = d.now();
        try {
          const c = caseOf(item, await item.run(ask), d.now() - s);
          add(item.bench, c);
          if (!c.notRun) d.keep?.(item.id, c);
        } catch (e) {
          add(item.bench, caseOf(item, e instanceof ModelFailed ? { points: 0, max: 1, why: `failed: ${e.message}` } : { notRun: e instanceof NotRun ? e.message : `harness error: ${(e as Error).message.slice(0, 120)}` }, d.now() - s));
        }
      }
      if (level === 'easy') for (const [b, cs] of Object.entries(byBench)) if (failedEasy(cs)) stoppedEarly.add(b as Benchmark);
    }
  };
  await pass(list.filter((i) => !is3d(i.bench)), o.budgetMs ?? (o.quick ? QUICK_BUDGET_MS : BUDGET_MS), !o.quick);
  let ctx: CtxReport | undefined;
  if (d.ctx && lengths.length) {
    const before = count;
    d.phase?.('long context');
    const askLong: Ask = (req) => {
      const tokens = req.numCtx ?? 0;
      d.question?.({ bench: 'long', asked: `a text of ${Math.round(tokens / 1024)}K tokens`, nr: before + lengths.indexOf(tokens) + 1, of });
      return ask(req);
    };
    const lad = await runLadder({ ...d.ctx, ask: askLong, now: d.now, stop: d.stop, prior: d.prior, keep: d.keep }, { quick: o.quick, big: o.big, budgetMs: o.ctxBudgetMs ?? (o.quick ? 60_000 : CTX_BUDGET_MS) });
    for (const c of lad.cases) add('long', c);
    ctx = lad.ctx;
    count = before + lengths.length;
  }
  for (const b of ['build3d', 'check3d'] as const) await pass(list.filter((i) => i.bench === b), o.budget3dMs ?? BUDGET_3D_MS, !o.quick);
  return { ...rate(byBench, { quick: o.quick }), byBench, ...(ctx && { ctx }), stoppedEarly: [...stoppedEarly], notes: [...notes] };
}

