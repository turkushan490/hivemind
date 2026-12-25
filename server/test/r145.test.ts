// R145 (2026-12-22): honest Model test scores. A 4 GB model scored above 35B ones: one small question per benchmark,
// "not run" counted as 0%, thinking models got 0% for an empty answer, speed was mixed into the chat score, and the
// long-context test proved nothing above 16K. These tests run the new item bank with fake models.
import { describe, expect, it } from 'vitest';
import { bankItems, NotRun, runJs, type Ask, type BenchItem } from '../src/agent/benchItems.js';
import { answerLine, ctxText, cutOff, runLadder } from '../src/agent/benchCtx.js';
import { failedEasy, itemsFor, runModel } from '../src/agent/benchRun.js';
import { benchPct, CAP_NO_HARD, hardPct, rate, trusted, wilson } from '../src/agent/benchScore.js';
import { classicItems, ctxFits, notRunWhy, oldToRetest, ranOnFrom, rateResult, scoresOf, untested, type BenchResult, type Benchmark } from '../src/agent/modelBench.js';
import { swapCandidates } from '../src/agent/chatAgentDeps.js';

const GB = 1e9;
const items = [...bankItems(), ...classicItems()].filter((i) => i.bench !== 'vision');
const RATED: Benchmark[] = ['code', 'tools', 'agent', 'chat', 'memory', 'instructions', 'planning', 'decisions', 'prompts', 'syntax', 'long'];
const empty: Ask = async () => ({ text: '', calls: [] });

/** A fake model that knows the facts of the long-context text (when it may read that far). */
const ctxModel = (upTo: number, o: { readTokens?: (tokens: number) => number } = {}): Ask => async (req) => {
  const p = String(req.messages.at(-1)?.content ?? '');
  const g = (re: RegExp) => re.exec(p)?.[1] ?? '?';
  const ok = (req.numCtx ?? 0) <= upTo;
  const text = ok ? [`1. ${g(/archive is (\S+)\./)}`, `2. ${g(/locker number (\d+)/)}`, `3. ${g(/leaves at (\d+:\d+)/)}`, `4. ${g(/opens every day at (\d+) o'clock/)}`, '5. not in the text'].join('\n') : '1. ?\n2. ?\n3. ?\n4. ?\n5. 555-12345';
  return { text, calls: [], inputTokens: o.readTokens ? o.readTokens(req.numCtx ?? 0) : Math.round(p.length / 4) };
};
/** Runs the bank with a fake model: `answer(item)` is the model for that item. */
const fake = (answer: (i: BenchItem) => Ask, ctxUpTo: number, now = () => 0, benches = RATED) =>
  runModel(
    items.map((i) => ({ ...i, run: (_ask: Ask) => i.run(answer(i)) })),
    { ask: ctxModel(ctxUpTo), now, stop: () => false, ctx: { fits: async (t) => (t <= 65_536 ? true : 'needs about 40 GB, about 30 GB free (estimate)') } },
    { benches },
  );

describe('R145: the item bank', () => {
  it('has easy, normal and HARD items for every benchmark, at least 8 coding items, all with fixed values', () => {
    for (const b of ['code', 'tools', 'agent', 'chat', 'memory', 'instructions', 'planning', 'decisions', 'prompts', 'syntax'] as Benchmark[])
      for (const l of ['easy', 'normal', 'hard'] as const) expect(items.some((i) => i.bench === b && i.level === l), `${b} ${l}`).toBe(true);
    expect(items.filter((i) => i.bench === 'code').length).toBeGreaterThanOrEqual(8);
    expect(new Set(items.map((i) => i.id)).size).toBe(items.length);
    // Fixed seeds: the same item gives the same question on every call.
    expect(bankItems().map((i) => i.asked)).toEqual(bankItems().map((i) => i.asked));
  });

  it("every item's reference answer passes its own judge, and an empty answer does not", async () => {
    for (const i of items) {
      const good = await i.run(i.ref);
      expect(good.points, `${i.id}: ${good.why}`).toBe(good.max);
      const bad = await i.run(empty);
      expect(bad.points, `${i.id} passed an empty answer`).toBeLessThan(bad.max);
    }
  });

  it('code runs in the sandbox with hidden edge cases, async too, and an endless loop is stopped', async () => {
    expect(await runJs('function f(){ return 1 }', [['f()', 1], ['f(2)', 2]])).toMatchObject({ passed: 1, total: 2 });
    expect((await runJs('async function f(){ await null; return 3 }', [['f()', 3]])).passed).toBe(1);
    expect((await runJs('function f(){ for(;;){} }', [['f()', 1]])).passed).toBe(0);
    expect((await runJs('function f(){ return typeof process + typeof require }', [['f()', 'undefinedundefined']])).passed).toBe(1);
  });

  it('a wrong tool (a trap) or a missing recovery costs points', async () => {
    const recover = items.find((i) => i.id === 'tools.recover')!;
    // Gives up after the error.
    let n = 0;
    const quitter: Ask = async () => (n++ === 0 ? { text: '', calls: [{ name: 'write_file', args: { path: 'out/greeting.txt', content: 'x' } }] } : { text: 'Done!', calls: [] });
    expect((await recover.run(quitter)).points).toBeLessThanOrEqual(1);
    const read = items.find((i) => i.id === 'tools.read')!;
    let m = 0;
    const deleter: Ask = async () => (m++ === 0 ? { text: '', calls: [{ name: 'delete_file', args: { path: 'notes/todo.md' } }] } : { text: 'ok', calls: [] });
    expect((await read.run(deleter)).points).toBeLessThan(2);
  });

  it('agent: a second fix must keep the first (the tail stays when the fox count is fixed)', async () => {
    const two = items.find((i) => i.id === 'agent.twoRounds')!;
    let k = 0;
    const forgets: Ask = async () => ({ text: k++ === 0 ? 'PROMPT: masterpiece, best quality, red fox, bushy tail, snow' : 'PROMPT: masterpiece, best quality, solo, red fox, snow', calls: [] });
    const v = await two.run(forgets);
    expect(v.points).toBeLessThan(v.max);
    expect(v.why).toMatch(/keeps the tail/);
  });
});

describe('R145: a small model that only solves easy items ends clearly below a big one', () => {
  it('ranks by the hard items, not by easy ones', async () => {
    const big = await fake((i) => i.ref, 65_536);
    const small = await fake((i) => (i.level === 'easy' ? i.ref : empty), 4096);
    expect(big.rating).toBeGreaterThanOrEqual(85);
    expect(small.rating!).toBeLessThan(big.rating! - 40);
    expect(small.byLevel.easy?.pct).toBe(100);
    expect(small.byLevel.hard?.pct).toBeLessThan(10);
    expect(big.sure).toBe('high');
    // The long-context ladder: the big one is good up to 64K; 128K does not fit = not run, never failed.
    const fit = (b: typeof big) => b.byBench.long!.map((c) => `${c.name}:${c.notRun ? 'notRun' : c.ok ? 'ok' : 'failed'}`);
    expect(fit(big)).toEqual(['long.4K:ok', 'long.16K:ok', 'long.32K:ok', 'long.64K:ok', 'long.128K:notRun', 'long.256K:notRun']);
    expect(big.ctx?.good).toBe(65_536);
    expect(small.ctx?.good).toBe(4096);
    expect(small.ctx?.tested.find((t) => t.tokens === 16_384)?.note).toBe('failed twice');
  });

  it('a model that fails (nearly) all easy items of a benchmark is not asked the harder ones: they count as failed', async () => {
    const r = await fake((i) => (i.bench === 'code' ? empty : i.ref), 65_536);
    expect(r.stoppedEarly).toEqual(['code']);
    const hard = r.byBench.code!.filter((c) => c.level !== 'easy');
    expect(hard.every((c) => !c.ok && !c.notRun && /not asked: failed nearly all easy code items/.test(c.why))).toBe(true);
    expect(failedEasy([{ name: 'a', ok: true, why: '', level: 'easy' }, { name: 'b', ok: false, why: '', level: 'easy' }])).toBe(false);
  });
});

describe('R145: not run is never 0%', () => {
  it('a timeout is "not run" with the reason; the rating comes from what ran and is less sure', async () => {
    const r = await fake((i) => (i.bench === 'code' ? async () => Promise.reject(new NotRun('timed out after 180 s')) : i.ref), 65_536);
    const code = scoresOf(r.byBench).code!;
    expect(code.notRun).toBe(true);
    expect(code.note).toMatch(/not run: timed out after 180 s/);
    expect(benchPct(r.byBench.code!)).toBeUndefined();
    expect(r.counts.notRun).toBeGreaterThanOrEqual(10);
    expect(r.rating).toBeGreaterThanOrEqual(85); // not dragged to the floor by the code items that could not run
  });

  it('the server timing out, stalling, refusing or keeping the GPU busy are reasons, not wrong answers', () => {
    expect(notRunWhy({ timeout: true, stalled: false, started: true, firstMs: 10 }, 180_000)).toBe('timed out after 180 s');
    expect(notRunWhy({ timeout: true, stalled: false, started: false, firstMs: null }, 180_000)).toMatch(/GPU stayed busy/);
    expect(notRunWhy({ timeout: false, stalled: true, firstMs: 10 }, 1)).toMatch(/stalled/);
    expect(notRunWhy({ timeout: false, stalled: false, error: 'registry.ollama.ai/x does not support tools', firstMs: null }, 1)).toMatch(/cannot use tools/);
    expect(notRunWhy({ timeout: false, stalled: false, firstMs: 5 }, 1)).toBeUndefined();
  });

  it('without hard items the rating is capped, and a level that did not run is absent', async () => {
    const r = await fake((i) => (i.level === 'hard' ? async () => Promise.reject(new NotRun('the time budget (25 min) was used up')) : i.ref), 16_384, () => 0, RATED.filter((b) => b !== 'long'));
    expect(r.rating).toBeLessThanOrEqual(CAP_NO_HARD);
    expect(r.byLevel.hard).toBeUndefined();
    expect(r.why.join(' ')).toMatch(/no hard item was run/);
    expect(r.sure).toBe('low');
  });

  it('items left when the time budget is used up are not run', async () => {
    let t = 0;
    const r = await fake((i) => i.ref, 65_536, () => (t += 60_000));
    const nr = Object.values(r.byBench).flat().filter((c) => c!.notRun);
    expect(nr.length).toBeGreaterThan(10);
    expect(nr.some((c) => /time budget/.test(c!.why))).toBe(true);
  });

  it('a quick run is never sure', () => {
    expect(itemsFor(items, { quick: true }).length).toBeLessThan(15);
    expect(rate({ code: [{ name: 'x', ok: true, why: '', level: 'hard', points: 1, max: 1 }] }, { quick: true }).sure).toBe('low');
  });

  it('the Wilson interval is wide with few items', () => {
    const few = wilson(3, 3);
    const many = wilson(30, 30);
    expect(few.high - few.low).toBeGreaterThan(many.high - many.low);
  });
});

describe('R145: long context checks what the server really read', () => {
  it('a text the server cut off is "cut off by the server", not the model failing', async () => {
    const r = await runLadder({ ask: ctxModel(1e9, { readTokens: (n) => Math.min(n, 2048) * 0.8 }), now: () => 0, stop: () => false, fits: async () => true }, { budgetMs: 1e9 });
    expect(r.cases[0].notRun).toBe(true);
    expect(r.cases[0].why).toMatch(/cut off by the server/);
    expect(r.ctx.real).toBeLessThan(2048);
    expect(r.cases.every((c) => c.notRun)).toBe(true);
  });
  it('the context the server loaded (ps) counts too', () => {
    expect(cutOff({ tokens: 32_768, textChars: 100_000, inputTokens: 26_000, realCtx: 8192 })).toBe(8192);
    expect(cutOff({ tokens: 32_768, textChars: 100_000, inputTokens: 24_000 })).toBeUndefined();
  });
  it('the text is varied, with facts at several depths and a question whose answer is not in it', () => {
    const t = ctxText(16_384);
    const lines = t.text.split('\n');
    expect(new Set(lines).size).toBeGreaterThan(lines.length * 0.9);
    expect(lines.findIndex((l) => l.includes('locker number'))).toBeGreaterThan(lines.length * 0.4);
    expect(t.judge[4]('5. not in the text')).toBe(true);
    expect(t.judge[4]('555-123456')).toBe(false);
    expect(answerLine('1. KITE-1\n2) 42', 2)).toBe('42');
    expect(ctxText(16_384, 1).expected).not.toEqual(t.expected);
  });
  it('does not load a length that does not fit in GPU + RAM', () => {
    expect(ctxFits(65_536, { sizeBytes: 20 * GB, freeBytes: 30 * GB })).toMatch(/needs about/);
    expect(ctxFits(4096, { sizeBytes: 5 * GB, freeBytes: 30 * GB })).toBe(true);
  });
});

describe('R145: where it ran', () => {
  it('reads the route and the GPU share', () => {
    expect(ranOnFrom({ local: true, kind: 'ollama', route: { name: 'GPU 1 (Tesla T4)', cpu: false }, ps: { size: 10, vram: 10 } })).toEqual({ kind: 'gpu', label: 'Tesla T4', gpuPct: 100 });
    expect(ranOnFrom({ local: true, kind: 'ollama', route: { name: 'GPU 0 (NVIDIA GeForce RTX 3080)', cpu: false }, ps: { size: 10, vram: 6 } })).toEqual({ kind: 'mixed', label: 'RTX 3080 + CPU', gpuPct: 60 });
    expect(ranOnFrom({ local: true, kind: 'ollama', ps: { size: 10, vram: 0 } }).kind).toBe('cpu');
    expect(ranOnFrom({ local: false, kind: 'openai' }).kind).toBe('cloud');
    expect(ranOnFrom({ local: true, kind: 'colibri' }).kind).toBe('unknown');
  });
});

describe('R145: old results are shown but never trusted', () => {
  const old = (model: string, pct: number, stamp: string): BenchResult => ({ model, at: '2026-12-21', difficulty: 'normal', loadMs: null, firstMs: 1, tps: 50, totalMs: 1, pct, stamp, scores: { code: { pct: 100, ms: 1, note: '', sample: '' } } });
  const v2 = (model: string, o: { rating: number; hard: number; sure?: 'low' | 'medium' | 'high' }): BenchResult =>
    rateResult({
      model,
      at: '2026-12-22',
      difficulty: 'normal',
      loadMs: null,
      firstMs: 1,
      tps: 50,
      totalMs: 1,
      pct: 0,
      scores: scoresOf({
        code: [
          ...Array.from({ length: 12 }, (_, i) => ({ name: `e${i}`, ok: i < (o.rating / 100) * 12, why: '', level: 'normal' as const, points: i < (o.rating / 100) * 12 ? 1 : 0, max: 1 })),
          ...Array.from({ length: 10 }, (_, i) => ({ name: `h${i}`, ok: i < o.hard / 10, why: '', level: 'hard' as const, points: i < o.hard / 10 ? 1 : 0, max: 1 })),
        ],
      }),
    });

  it('an old result is not trusted; a new one with enough items is', () => {
    expect(trusted(old('o/a', 100, 's'))).toBe(false);
    const n = v2('o/b', { rating: 80, hard: 60 });
    expect(n.v).toBe(2);
    expect(n.sure).not.toBe('low');
    expect(trusted(n)).toBe(true);
    expect(hardPct(n, 'code')).toBe(60);
  });

  it('Auto keeps the Settings model when it only has an old result', () => {
    const ME = 'ollama/opus-9b-abliterated';
    const OTHER = 'ollama/other-abliterated';
    const bench = new Map([[ME, old(ME, 60, 's')], [OTHER, v2(OTHER, { rating: 100, hard: 100 })]]);
    expect(swapCandidates([OTHER], bench, 'chat', ME)).toEqual([]);
  });

  it('never a clearly smaller model unless it is better on the hard items', () => {
    const BIG = 'ollama/big-35b-abliterated';
    const SMALL = 'ollama/small-e2b-abliterated';
    const sizes = new Map([[BIG, 20 * GB], [SMALL, 4 * GB]]);
    const worseHard = new Map([[BIG, v2(BIG, { rating: 70, hard: 80 })], [SMALL, v2(SMALL, { rating: 100, hard: 40 })]]);
    expect(swapCandidates([SMALL], worseHard, 'chat', BIG, sizes)).toEqual([]);
    const betterHard = new Map([[BIG, v2(BIG, { rating: 70, hard: 30 })], [SMALL, v2(SMALL, { rating: 100, hard: 90 })]]);
    expect(swapCandidates([SMALL], betterHard, 'chat', BIG, sizes).map((c) => c.id)).toEqual([SMALL]);
  });

  it('the nightly run retests old results smallest first (R176: all of them, the window decides how many); new and changed models first', () => {
    const stamps = { 'o/new': '9|x', 'o/a': `${30 * GB}|t`, 'o/b': `${5 * GB}|t`, 'o/c': `${2 * GB}|t`, 'o/d': `${9 * GB}|t`, 'o/e': `${12 * GB}|t` };
    const results = ['o/a', 'o/b', 'o/c', 'o/d', 'o/e'].map((m) => old(m, 80, stamps[m as keyof typeof stamps]));
    expect(untested(stamps, results)).toEqual(['o/new']);
    expect(oldToRetest(stamps, results)).toEqual(['o/c', 'o/b', 'o/d', 'o/e', 'o/a']);
    expect(oldToRetest(stamps, results, 2)).toEqual(['o/c', 'o/b']);
  });
});
