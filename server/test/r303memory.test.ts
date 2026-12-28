// R303 C: "Big memory (slow)": 128K, 200K, 256K, 400K, 512K, 1M.
import { describe, expect, it } from 'vitest';
import { BIG_LENGTHS, ctxText, keepBig, runLadder, stepCapMs, type CtxDeps } from '../src/agent/benchCtx.js';
import { ctxFits, kvPerToken } from '../src/agent/modelBench.js';

/** Reads the facts out of the text up to `good` tokens; longer texts are answered with nonsense. */
const model = (good: number, asked: number[] = []): CtxDeps['ask'] => async (req) => {
  asked.push(req.numCtx!);
  const p = String(req.messages[0].content);
  const t = [0, 1].map((v) => ctxText(req.numCtx!, v)).find((x) => p.startsWith(x.text.slice(0, 3000)))!;
  return { text: t.expected.map((e, i) => `${i + 1}. ${req.numCtx! <= good ? e : 'no idea at all'}`).join('\n'), calls: [], inputTokens: Math.round(p.length / 4) };
};
const deps = (ask: CtxDeps['ask'], x: Partial<CtxDeps> = {}): CtxDeps => ({ ask, now: () => 0, stop: () => false, fits: async () => true, ...x });
const o = { budgetMs: 1e9, big: true };

describe('R303: big memory', () => {
  it('without the tick (and in a quick run) nothing above 64K is asked', async () => {
    const asked: number[] = [];
    await runLadder(deps(model(1e9, asked)), { budgetMs: 1e9 });
    await runLadder(deps(model(1e9, asked)), { ...o, quick: true });
    expect(Math.max(...asked)).toBe(65_536);
  });
  it('goes up to 1M, hides nine questions in a big text, and stays out of the rating', async () => {
    const r = await runLadder(deps(model(1e9)), o);
    expect(r.ctx.good).toBe(1_000_000);
    expect(r.ctx.tested.map((t) => t.tokens).slice(4)).toEqual(BIG_LENGTHS);
    expect(r.cases.map((c) => c.name)).toEqual(['long.4K', 'long.16K', 'long.32K', 'long.64K']);
    const t = ctxText(200_000);
    expect(t.questions).toHaveLength(9);
    const at = [...t.text.matchAll(/suitcase in the cellar/g)].map((m) => m.index / t.text.length);
    expect(at).toHaveLength(4);
    expect(at[3] - at[0]).toBeGreaterThan(0.6);
  });
  it('stops at the first step that fails twice', async () => {
    const asked: number[] = [];
    const r = await runLadder(deps(model(200_000, asked)), o);
    expect(asked.filter((n) => n === 262_144)).toHaveLength(2);
    expect(Math.max(...asked)).toBe(262_144);
    expect(r.ctx.good).toBe(200_000);
    expect(r.ctx.tested.at(-1)).toMatchObject({ tokens: 262_144, note: 'failed twice' });
  });
  it("above the model's own maximum or this computer: does not fit here, no failure", async () => {
    const own = await runLadder(deps(model(1e9), { maxCtx: 262_144 }), o);
    expect(own.ctx.tested.at(-1)).toMatchObject({ tokens: 400_000, notRun: true, note: expect.stringMatching(/does not fit here.*own maximum/) });
    const here = await runLadder(deps(model(1e9), { fits: async (n) => (n <= 131_072 ? true : 'needs about 90 GB') }), o);
    expect(here.ctx.good).toBe(131_072);
    expect(here.ctx.tested.at(-1)).toMatchObject({ tokens: 200_000, notRun: true });
    expect([...own.cases, ...here.cases].every((c) => c.ok)).toBe(true);
  });
  it('each step has its own time; one that is too slow for a second try is not run', async () => {
    let t = 0;
    const slow: CtxDeps['ask'] = async (q) => ((t += q.numCtx! > 65_536 ? 0.99 * stepCapMs(q.numCtx!) : 1), model(65_536)(q));
    const r = await runLadder(deps(slow, { now: () => t }), o);
    expect(r.ctx.tested.at(-1)).toMatchObject({ tokens: 131_072, notRun: true, note: expect.stringMatching(/no time left/) });
    expect(stepCapMs(1_000_000)).toBeGreaterThan(stepCapMs(131_072));
  });
  it('a pause keeps finished steps; a later test without the tick keeps the big result', async () => {
    const kept: Record<string, never> = {};
    const first = await runLadder(deps(model(1e9), { keep: (id, c) => void ((kept as Record<string, unknown>)[id] = c) }), o);
    const asked: number[] = [];
    const again = await runLadder(deps(model(1e9, asked), { prior: kept }), o);
    expect(asked).toEqual([]);
    expect(again.ctx.good).toBe(first.ctx.good);
    const plain = (await runLadder(deps(model(1e9)), { budgetMs: 1e9 })).ctx;
    expect(keepBig(plain, first.ctx).good).toBe(1_000_000);
    expect(keepBig({ ...plain, good: 16_384 }, first.ctx).good).toBe(16_384);
  });
  it("memory per token comes from the model's own numbers", () => {
    const info = { 'general.architecture': 'llama', 'llama.block_count': 32, 'llama.attention.head_count': 32, 'llama.attention.head_count_kv': 8, 'llama.embedding_length': 4096 };
    expect(kvPerToken(info)).toBe(131_072);
    expect(kvPerToken({})).toBeUndefined();
    expect(ctxFits(262_144, { sizeBytes: 20e9, freeBytes: 70e9, kvPerToken: 131_072 })).toBe(true);
    expect(ctxFits(1_000_000, { sizeBytes: 20e9, freeBytes: 70e9, kvPerToken: 131_072 })).toMatch(/needs about/);
  });
});
