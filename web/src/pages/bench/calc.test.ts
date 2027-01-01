import { describe, expect, it } from 'vitest';
import { halfOf, pctOfColumn, sortList } from './columns';
import { bestFor, bestWork, benchAtLevel, benchPct, cardSpeeds, countsOf, etaMs, filterRows, fitChoices, groupRows, levelViews, memoryOf, niceName, orderCases, scoreOf, sizeOf, sortRows, statusLine, warnings, whyText } from './calc';
import type { Case, Res, State } from './types';

const AT = '2026-12-20T10:00:00.000Z';
const NOW = Date.parse('2026-12-22T10:00:00.000Z');
const cases = (level: Case['level'], ok: number, bad: number, notRun = 0): Case[] => [
  ...Array.from({ length: ok }, (_, i) => ({ name: `${level} ${i}`, ok: true, why: 'right', level, ms: 900, asked: 'q', expected: 'a', got: 'a' })),
  ...Array.from({ length: bad }, (_, i) => ({ name: `${level} bad ${i}`, ok: false, why: 'wrong answer', level })),
  ...Array.from({ length: notRun }, (_, i) => ({ name: `${level} skip ${i}`, ok: false, why: 'not run: time-out', level })),
];
const score = (c: Case[]) => ({ cases: c, pct: 0, ms: 1000, note: '', sample: '' });

/** An old result: one question per kind, hard ran only one kind. */
const old = (model: string, extra: Partial<Res> = {}): Res => ({
  model,
  at: AT,
  difficulty: 'normal',
  loadMs: 1000,
  firstMs: 200,
  tps: 80,
  totalMs: 60_000,
  pct: 100,
  stamp: '4400000000|2026-12-01T00:00:00Z',
  scores: { code: { ...score([{ name: 'parseDuration', ok: true, why: 'all tests passed' }]), pct: 100 }, long: { ...score([{ name: 'long (~12k tokens): code at the start', ok: true, why: 'found' }]), pct: 100, note: '~12k tokens' } },
  levels: {
    normal: { at: AT, pct: 20, tps: 80, scores: { code: 100, long: 100 } },
    hard: { at: AT, pct: 10, tps: 24, scores: { syntax: 100 } },
  },
  ...extra,
});
/** A new (v2) result. */
const v2 = (model: string, extra: Partial<Res> = {}): Res => ({
  model,
  at: AT,
  difficulty: 'normal',
  loadMs: 3000,
  firstMs: 400,
  tps: 40,
  totalMs: 600_000,
  pct: 0,
  v: 2,
  rating: 70,
  sure: 'high',
  sizeBytes: 17e9,
  ranOn: { kind: 'gpu', label: 'RTX 3080', gpuPct: 100 },
  ctx: { asked: 65536, real: 65536, tested: [{ tokens: 4096, pct: 100 }, { tokens: 32768, pct: 100 }, { tokens: 65536, pct: 40, note: 'missed the middle fact' }], good: 32768 },
  scores: { code: score([...cases('easy', 3, 0), ...cases('normal', 2, 1), ...cases('hard', 1, 2, 1)]), chat: score([...cases('easy', 2, 0), ...cases('normal', 1, 1)]), tools: score(cases('normal', 3, 1)) },
  byLevel: { easy: { pct: 100, passed: 9, failed: 0, notRun: 0 }, normal: { pct: 75, passed: 6, failed: 2, notRun: 0 }, hard: { pct: 11, passed: 1, failed: 8, notRun: 3 } },
  counts: { passed: 16, failed: 10, notRun: 3 },
  ...extra,
});

describe('Model test page calculations', () => {
  it('reads a readable name and the size from the old stamp', () => {
    expect(niceName('ollama/hf.co/unsloth/Devstral-Small-24B-GGUF:Q3_K_M')).toBe('Devstral-Small-24B:Q3_K_M');
    expect(niceName('ollama/hivebot-desk:latest')).toBe('hivebot-desk');
    expect(sizeOf(old('ollama/a'))).toBe(4.4e9);
    expect(sizeOf(v2('ollama/b'))).toBe(17e9);
  });

  it('never counts a test that did not run as 0%', () => {
    const lv = levelViews(old('ollama/a'));
    // The old score said hard 10%; only one kind ran, and it got that one right.
    expect(lv.hard).toMatchObject({ pct: 100, ran: 1 });
    expect(lv.normal).toMatchObject({ pct: 100, ran: 2 });
    expect(lv.easy).toBeUndefined();
    expect(scoreOf(old('ollama/a'))).toBe(100);
    // New test: a level that did not run is absent, a level with only "not run" questions has no percentage.
    const n = v2('ollama/b', { byLevel: { easy: { pct: 100, passed: 9, failed: 0, notRun: 0 }, hard: { pct: 0, passed: 0, failed: 0, notRun: 9 } } });
    expect(levelViews(n).normal).toBeUndefined();
    expect(levelViews(n).hard?.pct).toBeNull();
  });

  it('counts questions per level from the cases when byLevel is missing, and keeps not run apart', () => {
    const r = v2('ollama/b', { byLevel: undefined, counts: undefined });
    expect(levelViews(r).hard).toEqual({ pct: 33, passed: 1, failed: 2, notRun: 1 });
    expect(countsOf(r)).toEqual({ passed: 12, failed: 5, notRun: 1 + 7 }); // 7 kinds of test not run at all
    expect(benchAtLevel(r, 'code', 'easy')).toBe(100);
    expect(benchAtLevel(r, 'tools', 'easy')).toBeNull();
    expect(benchAtLevel(old('ollama/a'), 'code', 'hard')).toBeNull();
  });

  it('says why the score is what it is', () => {
    expect(whyText(v2('ollama/b'))).toContain('Solved 9 of 9 easy, 6 of 8 normal and 1 of 9 hard questions.');
    expect(whyText(v2('ollama/b'))).toContain('3 questions did not run');
    expect(whyText(v2('ollama/b', { byLevel: { easy: { pct: 100, passed: 4, failed: 0, notRun: 0 } } }))).toContain('Normal and hard not tested, so the rating is held back');
    expect(whyText(old('ollama/a'))).toMatch(/Old test: .*one short question.*does not count/);
  });

  it('shows one row per model, the new result first, with every GPU it ran on', () => {
    const rows = groupRows([old('ollama/a', { gpuName: 'Tesla T4 (GPU 1)', gpu: 'x' }), v2('ollama/a'), v2('ollama/a', { ranOn: { kind: 'mixed', label: 'Tesla T4 + CPU', gpuPct: 70 }, tps: 9, rating: 60 }), old('ollama/c')]);
    expect(rows).toHaveLength(2);
    const a = rows.find((r) => r.model === 'ollama/a')!;
    expect(a.old).toBe(false);
    expect(a.score).toBe(70);
    expect(a.places).toEqual(['RTX 3080', 'Tesla T4 + CPU (70% on the GPU)', 'Tesla T4']);
    expect(a.fullyOn).toEqual(['RTX 3080']);
    expect(a.mem.good).toBe(32768);
    expect(rows.find((r) => r.model === 'ollama/c')!.places).toEqual(['not recorded']);
    // The slow card and the CPU share are warned about.
    expect(warnings(a, a.results[1], NOW).join(' ')).toMatch(/part ran on the slower CPU.*slower card here: on RTX 3080 it wrote 40/);
  });

  it('gives Best for only from trustworthy results, never from the old test', () => {
    const onlyOld = bestFor(groupRows([old('ollama/a')]));
    expect(onlyOld.every((b) => !b.row)).toBe(true);
    const rows = groupRows([old('ollama/small', { tps: 200 }), v2('ollama/big'), v2('ollama/unsure', { sure: 'low', tps: 300 }), v2('ollama/fast', { tps: 90, rating: 55, ctx: undefined, scores: {} })]);
    const b = Object.fromEntries(bestFor(rows).map((x) => [x.key, x]));
    expect(b.memory.value).toBe('up to 32K');
    expect(b.fast.row?.model).toBe('ollama/fast');
  });

  it('sorts with new above old and empty values last, searches and filters', () => {
    const rows = groupRows([old('ollama/small'), v2('ollama/big'), v2('ollama/mid', { rating: 40, sizeBytes: 7e9, ranOn: { kind: 'mixed', label: 'RTX 3080 + CPU', gpuPct: 80 } })]);
    expect(sortRows(rows, 'score', true).map((r) => r.model)).toEqual(['ollama/big', 'ollama/mid', 'ollama/small']);
    expect(sortRows(rows, 'size', false).map((r) => r.model)).toEqual(['ollama/small', 'ollama/mid', 'ollama/big']);
    expect(filterRows(rows, { q: 'BI', size: 'any', fits: '' }).map((r) => r.model)).toEqual(['ollama/big']);
    expect(filterRows(rows, { q: '', size: 'm', fits: '' }).map((r) => r.model)).toEqual(['ollama/mid']);
    expect(fitChoices(rows)).toEqual(['RTX 3080']);
    expect(filterRows(rows, { q: '', size: 'any', fits: 'RTX 3080' }).map((r) => r.model)).toEqual(['ollama/big']);
  });

  it('reads the longest text passed from the old long test', () => {
    expect(memoryOf(old('ollama/a')).good).toBe(12000);
    expect(memoryOf(old('ollama/a', { scores: {} })).pct).toBeNull();
  });

  it('puts failed questions first and can show only those', () => {
    const c = cases('easy', 2, 1, 1);
    expect(orderCases(c, false).map((x) => x.why)).toEqual(['wrong answer', 'not run: time-out', 'right', 'right']);
    expect(orderCases(c, true)).toHaveLength(2);
  });

  it('writes the top line with the time left', () => {
    const st: State = { status: 'running', total: 10, done: 2, current: 'ollama/big', phase: '', startedAt: '2026-12-22T09:00:00.000Z', finishedAt: null, difficulty: 'normal', benchmarks: [], results: [], skipped: [] };
    expect(etaMs(st, NOW)).toBe(4 * 3_600_000);
    expect(etaMs({ ...st, etaMs: 90_000 }, NOW)).toBe(90_000);
    expect(statusLine({ ...st, etaMs: 25 * 60_000 }, [], NOW)).toBe('Testing now: big — 2 of 10 models done, about 25 min left. 0 models tested on coding, tools, chat, memory and more.');
    const done: State = { ...st, status: 'done', finishedAt: '2026-12-22T09:30:00.000Z' };
    expect(statusLine(done, groupRows([old('ollama/a')]), NOW, () => '22 Dec')).toBe('1 model tested on coding, tools, chat, memory and more. Last test 22 Dec (took 30 min). All of these are from the old test and do not count yet.');
  });
  it('R301: a half-done score says so, goes below the complete ones and is never the best', () => {
    const c = (level: 'easy' | 'normal' | 'hard', ok: boolean, notRun = false): Case => ({ name: level, ok, why: '', level, ...(notRun && { notRun }) });
    const res = (model: string, cases: Case[]) => v2(model, { ctx: undefined, scores: { build3d: { pct: 0, ms: 1, note: '', sample: '', cases }, code: { pct: 0, ms: 1, note: '', sample: '', cases } } });
    const half = res('o/half', [c('easy', true), c('easy', true), c('normal', true), c('normal', true), c('hard', false, true), c('hard', false, true)]);
    const whole = res('o/whole', [c('easy', true), c('normal', true), c('hard', true), c('hard', false)]);
    const rows = groupRows([half, whole]);
    const row = rows.find((r) => r.model === 'o/half')!;
    expect(pctOfColumn(row, 'build3d', 'all')).toBe(100);
    expect(halfOf(row, 'build3d', 'all')).toEqual({ done: 4, asked: 6 });
    expect(halfOf(row, 'build3d', 'easy')).toBeNull();
    const two = { cols: ['build3d' as const, 'code' as const], level: 'all' as const };
    expect(sortList(rows, { key: 'mix', desc: true }, two).map((r) => r.model)).toEqual(['o/whole', 'o/half']);
    const view = { cols: ['build3d' as const], level: 'all' as const };
    expect(sortList(rows, { key: 'build3d', desc: true }, view).map((r) => r.model)).toEqual(['o/whole', 'o/half']);

  });
  it('R301 F: the page picks as the chat does, per kind of work and level', () => {
    const c = (level: 'easy' | 'hard', ok: boolean, notRun = false): Case => ({ name: level, ok, why: '', level, ...(notRun && { notRun }) });
    const res = (model: string, tps: number, cases: Case[]) => v2(model, { tps, scores: { code: { pct: 0, ms: 1, note: '', sample: '', cases } } });
    const six = (n: number) => Array.from({ length: 8 }, (_, i) => c('hard', i < n));
    const rows = groupRows([res('o/slow-uncensored', 9, [c('easy', true), ...six(7)]), res('o/fast-uncensored', 50, [c('easy', true), ...six(7)]), res('o/half-uncensored', 90, [c('easy', true), c('hard', false, true)]), res('o/closed', 200, [c('easy', true), ...six(8)])]);
    const at = (l: 'easy' | 'hard') => bestWork(rows, l).find((b) => b.work === 'code')!.pick;
    expect(at('hard')?.id).toBe('o/fast-uncensored');
    expect(at('hard')?.why).toBe('fast-uncensored for this hard coding job: 7 of 8 hard jobs right, 50 tokens/s on the RTX 3080');
    expect(at('easy')?.id).toBe('o/half-uncensored');
    expect(bestWork(rows, 'hard').find((b) => b.work === 'build3d')!.pick).toBeUndefined();
    // R318: 100% for code, but no hand for tools: out, with the reason.
    const tooled = (model: string, code: number, tools: number) => v2(model, { tps: 50, scores: Object.fromEntries([['code', code], ['tools', tools]].map(([k, n]) => [k, { pct: 0, ms: 1, note: '', sample: '', cases: Array.from({ length: 8 }, (_, i) => c('hard', i < Number(n))) }])) as never });
    const work = bestWork(groupRows([tooled('o/clumsy-uncensored', 8, 2), tooled('o/handy-uncensored', 6, 8)]), 'hard').find((b) => b.work === 'code')!;
    expect(work.pick?.id).toBe('o/handy-uncensored');
    expect(work.out).toEqual([{ id: 'o/clumsy-uncensored', why: 'cannot use tools: 25%' }]);
  });
  it('R303: a 3D test counts every right measure, also in a model that is not perfect', () => {
    const c = (level: 'easy' | 'hard', points: number, max: number): Case => ({ name: level, ok: points === max, why: '', level, points, max });
    const r = { model: 'o/a', v: 2, scores: { build3d: { pct: 0, ms: 1, note: '', sample: '', cases: [c('easy', 6, 6), c('hard', 6, 12)] } } } as unknown as Res;
    expect(benchPct(r, 'build3d')).toBe(56); // (6 + 4 x 6) of (6 + 4 x 12)
    expect(benchAtLevel(r, 'build3d', 'hard')).toBe(50);
  });
  it('R308: one line per card: tested on the first, calculated for the others from the tokens it read and wrote', () => {
    const on = (label: string, o: Partial<Res> = {}) => v2('o/a', { tps: 50, readTps: 1000, totalMs: 60_000, ranOn: { kind: 'gpu', label }, ...o });
    const [row] = groupRows([on('RTX 3080', { rating: 90, tokens: { read: 10_000, write: 1000 }, speeds: { 'Tesla T4': { tps: 10, read: 200 } } }), on('Tesla T4', { gpu: 'x', rating: 1, tps: 12 })]);
    expect(cardSpeeds(row)).toEqual([
      { card: 'RTX 3080', tps: 50, read: 1000, testMs: 60_000, calculated: false },
      { card: 'Tesla T4', tps: 10, read: 200, testMs: 150_000, calculated: true },
    ]);
  });
});
