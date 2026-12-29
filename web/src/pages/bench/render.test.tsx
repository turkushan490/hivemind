// Renders the parts of the Model test page to HTML with made-up data (old and new test), so a crash or a lost text shows up.
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BenchHeader } from './BenchHeader';
import { BestFor } from './BestFor';
import { bestFor, groupRows, rowKey, withAgents } from './calc';
import { DEFAULT_VIEW } from './columns';
import { Compare } from './Compare';
import { ModelDetail } from './ModelDetail';
import { ModelList } from './ModelList';
import { PoorModels, poorModels } from './PoorModels';
import { TestDialog } from './TestDialog';
import type { Res, State } from './types';

const noop = () => {};
const AT = '2026-12-20T10:00:00.000Z';
const old: Res = {
  model: 'ollama/tiny:2b',
  at: AT,
  difficulty: 'normal',
  loadMs: 900,
  firstMs: 100,
  tps: 120,
  totalMs: 60_000,
  pct: 100,
  stamp: '4400000000|2026-12-01T00:00:00Z',
  scores: { code: { pct: 100, ms: 1000, note: '6/6 tests passed', sample: 'function f() {}', cases: [{ name: 'one function', ok: true, why: 'all tests passed' }] } },
  levels: { normal: { at: AT, pct: 10, tps: 120, scores: { code: 100 } } },
};
const v2: Res = {
  model: 'ollama/big:30b',
  at: AT,
  difficulty: 'normal',
  loadMs: 8000,
  firstMs: 900,
  tps: 30,
  totalMs: 900_000,
  pct: 0,
  v: 2,
  rating: 74,
  sure: 'high',
  sizeBytes: 18e9,
  ranOn: { kind: 'mixed', label: 'RTX 3080 + CPU', gpuPct: 70 },
  ctx: { asked: 65536, real: 32768, tested: [{ tokens: 4096, pct: 100 }, { tokens: 32768, pct: 90 }], good: 32768 },
  byLevel: { easy: { pct: 100, passed: 9, failed: 0, notRun: 0 }, normal: { pct: 75, passed: 6, failed: 2, notRun: 0 } },
  counts: { passed: 15, failed: 2, notRun: 1 },
  scores: {
    code: {
      pct: 80,
      ms: 50_000,
      note: '',
      sample: '',
      cases: [
        { name: 'fix paginate', ok: false, why: 'hidden test failed', level: 'normal', asked: 'Fix the off-by-one', expected: 'items 21-30', got: 'items 20-29', ms: 4000 },
        { name: 'parse a duration', ok: true, why: 'all tests passed', level: 'easy', ms: 1200 },
        { name: 'async queue', ok: false, why: 'not run: time-out', level: 'normal' },
      ],
    },
  },
};
const rows = groupRows([old, v2]);
const html = (el: React.ReactElement) => renderToStaticMarkup(el);

describe('Model test page parts', () => {
  it('R305: Delete only for models that never ran or score under 40 themselves, not for one the agent test did not see yet', () => {
    const as = (model: string, more: Partial<Res>): Res => ({ ...v2, model: `ollama/${model}`, ...more });
    const never = as('never:1b', { rating: undefined, byLevel: { normal: { pct: 0, passed: 0, failed: 0, notRun: 8 } } });
    const all = groupRows([old, v2, as('held:1b', { rating: 45 }), as('low:1b', { rating: 30, sizeBytes: 4e9 }), as('job:1b', { rating: 60 }), never]);
    const agent = { pct: 10, passed: 1, asked: 10 } as Parameters<typeof withAgents>[1][string];
    const rated = withAgents(all, { 'ollama/job:1b': agent });
    expect(poorModels(rated).map((r) => r.model).sort()).toEqual(['ollama/job:1b', 'ollama/low:1b', 'ollama/never:1b']);
    const out = html(<PoorModels rows={rated} onGone={noop} />);
    expect(out).toContain('4.0 GB · score 30 · 30 tok/s');
    expect(out).toContain('never ran properly');
    expect(html(<PoorModels rows={withAgents(groupRows([v2]), {})} onGone={noop} />)).toBe('');
  });

  it('lists one row per model with the old test greyed and named', () => {
    const out = html(<ModelList view={DEFAULT_VIEW.pc} agents={{}} rows={rows} total={2} sort={{ key: 'score', desc: true }} setSort={noop} filter={{ q: '', size: 'any', fits: '' }} setFilter={noop} fits={[]} onOpen={noop} open={null} />);
    expect(out).toContain('tiny:2b');
    expect(out).toContain('old test');
    expect(out).toContain('RTX 3080 + CPU (70% on the GPU)');
    expect(out).toContain('32K');
    expect(out).toContain('18 GB');
  });

  it('shows everything about a model: why, levels, the question, the memory cut-off', () => {
    const row = rows.find((r) => r.model === v2.model)!;
    const out = html(<ModelDetail row={row} rows={rows} busy={false} onClose={noop} onTestAgain={noop} onCompare={noop} />);
    expect(out).toContain('Solved 9 of 9 easy and 6 of 8 normal questions.');
    expect(out).toContain('not tested'); // hard
    expect(out).toContain('Fix the off-by-one');
    expect(out).toContain('items 20-29');
    expect(out).toContain('cut the text off at 32K');
    expect(out).toContain('Test again');
    const o = html(<ModelDetail row={rows.find((r) => r.model === old.model)!} rows={rows} busy={false} onClose={noop} onTestAgain={noop} onCompare={noop} />);
    expect(o).toContain('Old test, does not count');
    expect(o).toContain('function f() {}');
  });

  it('keeps Best for empty for old results, and fills it from the new test', () => {
    expect(html(<BestFor best={bestFor(groupRows([old]))} onOpen={noop} />)).toContain('not tested properly yet');
    expect(html(<BestFor best={bestFor(rows)} onOpen={noop} />)).toContain('big:30b');
  });

  it('compares without turning "not tested" into 0%', () => {
    const out = html(<Compare models={[old, v2]} levels={['easy', 'normal', 'hard']} setLevels={noop} running={false} onRun={noop} onClear={noop} />);
    // Hard was never run: "not tested", never 0%. The old result never gets the star.
    expect(out.match(/>not tested</g)!.length).toBeGreaterThanOrEqual(4);
    expect(out.match(/best in this row/g)!.length).toBe(3); // all the new model's: easy, normal, coding easy
    expect(out).not.toMatch(/★ <\/span><span[^>]*title="[^"]*old test/);
    expect(rowKey(v2)).toBe('ollama/big:30b');
  });

  it('has the top line, the main button, More, and the test choices', () => {
    const st: State = { status: 'done', total: 2, done: 2, current: '', phase: '', startedAt: AT, finishedAt: AT, difficulty: 'normal', benchmarks: [], results: [old, v2], skipped: [] };
    const top = html(<BenchHeader st={st} rows={rows} busy={false} onTest={noop} onPause={noop} onContinue={noop} onStop={noop} onPanel={noop} onNightly={noop} />);
    expect(top).toContain('2 models tested');
    expect(top).toContain('Test models');
    expect(top).toContain('More');
    const dlg = html(<TestDialog models={[{ model: v2.model, name: 'big:30b' }]} gpus={[{ value: 'g0', label: 'RTX 3080' }]} busy={false} onRun={noop} onClose={noop} />);
    expect(dlg).toContain('Quick');
    expect(dlg).toContain('Full');
    expect(dlg).toContain('RTX 3080');
  });
});
