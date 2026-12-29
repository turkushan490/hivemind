// R309: a model that fails gets 0, and "Test what is missing" fills up only what is not there.
import { describe, expect, it } from 'vitest';
import { caseOf } from '../src/agent/benchItems.js';
import { benchPct } from '../src/agent/benchScore.js';
import { missingKinds, nightTodo, type BenchResult } from '../src/agent/modelBench.js';

const s = (pct: number, note = '', notRun = false) => ({ pct, ms: 1, note, sample: '', cases: [], ...(notRun && { notRun: true }) });
const res = (over: object) => ({ model: 'o/a', at: '2026-12-29', difficulty: 'normal', loadMs: 1, firstMs: 1, tps: 1, totalMs: 1, v: 2, scores: {}, ...over }) as unknown as BenchResult;
describe('R309', () => {
  it('a failed question counts as 0, one that was not run does not count', () => {
    const item = { id: 'x', level: 'easy' as const, asked: 'q', expected: 'a' };
    const right = caseOf(item, { points: 1, max: 1, why: 'right' }, 1);
    expect(benchPct([right, caseOf(item, { points: 0, max: 1, why: 'failed: timed out' }, 1)])).toBe(50);
    expect(benchPct([right, caseOf(item, { notRun: 'the GPU stayed busy' }, 1)])).toBe(100);
  });
  it('missing: never tested, broke off or never ran; not what cannot be asked', () => {
    expect(missingKinds('o/a', undefined)).toBe('all');
    expect(missingKinds('o/a', res({ error: 'crashed' }))).toBe('all');
    const m = missingKinds('o/a', res({ scores: { code: s(0), chat: s(0, 'the test was stopped', true), tools: s(0, 'the server says this model cannot use tools', true) } }));
    expect(m).toContain('chat');
    expect(m).not.toContain('code');
    expect(m).not.toContain('tools');
    expect(nightTodo({ 'o/big': '9', 'o/small': '1' }, [], () => 0, (x) => (x === 'o/big' ? 9 : 1), true).models).toEqual(['o/small', 'o/big']);
  });
});
