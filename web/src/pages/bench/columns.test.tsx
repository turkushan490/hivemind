// R303: the columns the user chooses: level, own score, order, card filter, and what the list shows for them.
import type { BenchView } from '@hivemind/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { filterRows, groupRows, ratingText, withAgents } from './calc';
import { ColumnBar } from './ColumnBar';
import { DEFAULT_VIEW, mixOf, move, pctOfColumn, READY_SETS, sortList, sortOn, toggle, type ListSort } from './columns';
import { ModelList } from './ModelList';
import type { Case, Res } from './types';

const q = (level: Case['level'], ok: boolean, notRun = false): Case => ({ name: 'q', ok, why: notRun ? 'time-out' : '', level, ...(notRun && { notRun }) });
const s = (...cases: Case[]) => ({ pct: 0, ms: 1, note: '', sample: '', cases });
const res = (model: string, o: Partial<Res> = {}): Res => ({ model, at: '2026-12-27T10:00:00Z', difficulty: 'normal', loadMs: 5000, firstMs: 1, tps: 40, totalMs: 1, pct: 0, v: 2, rating: 50, sure: 'high', scores: {}, ...o });
const A = res('o/a', { rating: 60, loadMs: 9000, tps: 80, scores: { code: s(q('easy', true), q('hard', false)), tools: s(q('easy', true), q('hard', false, true)) }, byLevel: { easy: { pct: 100, passed: 2, failed: 0, notRun: 0 } } });
const B = res('o/b', { rating: 80, loadMs: 2000, tps: 20, readTps: 900, scores: { code: s(q('easy', false), q('hard', true)), tools: s(q('easy', true), q('hard', false)) } });
const agents = { 'o/b': { pct: 45, passed: 8, asked: 20, at: '2026-12-26T10:00:00Z' } };
const rows = groupRows([A, B]);
const a = rows.find((r) => r.model === 'o/a')!;
const b = rows.find((r) => r.model === 'o/b')!;
const order = (key: ListSort, desc: boolean, view: BenchView = DEFAULT_VIEW.pc) => sortList(rows, { key, desc }, view, agents).map((r) => r.model);
const noop = () => {};

describe('columns of the Model test', () => {
  it('shows a level per score column and never calls "not run" 0%', () => {
    expect(pctOfColumn(a, 'code', 'all')).toBe(50);
    expect(pctOfColumn(a, 'code', 'easy')).toBe(100);
    expect(pctOfColumn(a, 'code', 'hard')).toBe(0);
    expect(pctOfColumn(a, 'tools', 'hard')).toBeNull();
    expect(pctOfColumn(a, 'score', 'easy')).toBe(100);
    expect(pctOfColumn(a, 'score', 'hard')).toBeNull();
    expect(pctOfColumn(a, 'build3d', 'all')).toBeNull();
  });

  it('scores only the columns that are on, and says how many were tested', () => {
    expect(mixOf(a, ['code', 'tools', 'speed', 'score'], 'all')).toMatchObject({ pct: 75, ran: 2, of: 2 });
    expect(mixOf(b, ['code', 'tools', 'agent'], 'all', agents)).toMatchObject({ pct: 48, ran: 3, of: 3 });
    expect(mixOf(a, ['code', 'agent'], 'all', agents)).toMatchObject({ pct: 50, ran: 1, of: 2 });
  });

  it('sorts load time and tokens per second on their own, and half tested models below', () => {
    expect(order('load', false)).toEqual(['o/b', 'o/a']);
    expect(order('speed', true)).toEqual(['o/a', 'o/b']);
    const view: BenchView = { cols: ['tools', 'agent'], level: 'all' };
    expect(mixOf(a, view.cols, 'all', agents).pct).toBe(100);
    expect(order('mix', true, view)).toEqual(['o/b', 'o/a']);
    // A column that is off is not sorted on.
    expect(sortOn('load', ['code', 'tools'])).toBe('mix');
    expect(sortOn('load', ['size'])).toBe('size');
  });

  it('switches and moves columns', () => {
    expect(toggle(['code', 'tools'], 'code')).toEqual(['tools']);
    expect(toggle(['code'], 'load')).toEqual(['code', 'load']);
    expect(move(['code', 'tools', 'load'], 'load', 'code')).toEqual(['load', 'code', 'tools']);
    expect(move(['code', 'tools', 'load'], 'code', 1)).toEqual(['tools', 'code', 'load']);
    expect(move(['code', 'tools'], 'code', -1)).toEqual(['code', 'tools']);
  });

  it('shows the result of the chosen card, not the best one of another card', () => {
    const on = (gpu: string, label: string, tps: number, rating: number) => res('o/c', { gpu, gpuName: label, tps, rating, ranOn: { kind: 'gpu', label, gpuPct: 100 } });
    const two = groupRows([on('1', 'RTX 3080', 90, 70), on('2', 'RTX 3060', 40, 60)]);
    expect(two[0].main.tps).toBe(90);
    const only = filterRows(two, { q: '', size: 'any', fits: 'RTX 3060' });
    expect(only[0].main.tps).toBe(40);
    expect(only[0].places).toEqual(['RTX 3060']);
    expect(only[0].score).toBe(60);
  });

  it('draws the list with the chosen columns only, and the bar', () => {
    const list = (view: BenchView = DEFAULT_VIEW.pc) =>
      renderToStaticMarkup(<ModelList rows={rows} total={2} sort={{ key: 'score', desc: true }} setSort={noop} view={view} agents={agents} filter={{ q: '', size: 'any', fits: '' }} setFilter={noop} fits={[]} onOpen={noop} open={null} />);
    const all = list();
    for (const t of ['Load time', '9.0 s', 'not tested as agent', 'Score of these columns']) expect(all).toContain(t);
    const few = list({ cols: ['load', 'read'], level: 'all' });
    expect(few).toContain('900 tok/s');
    expect(few).not.toContain('Coding');
    expect(few).not.toContain('Score of these columns');
    const bar = renderToStaticMarkup(<ColumnBar view={{ cols: READY_SETS[1].cols, level: 'hard' }} setView={noop} sets={[{ name: 'Mine', cols: ['load'] }]} setSets={noop} />);
    for (const t of ['Everything', 'Speed and memory', 'Pictures', 'Mine', 'Save as set', '+ Load time', 'Change order', 'hard questions only']) expect(bar.replace(/<!-- -->/g, '')).toContain(t);
  });

  it('a model that does the jobs badly, or was never tested as agent, does not stay on top', () => {
    const list = withAgents(groupRows([res('o/small', { rating: 94 }), res('o/works', { rating: 82 }), res('o/new', { rating: 90 })]), {
      'o/small': { pct: 40, passed: 8, asked: 20, at: 'x' },
      'o/works': { pct: 90, passed: 17, asked: 20, at: 'x' },
    });
    expect(sortList(list, { key: 'score', desc: true }, DEFAULT_VIEW.pc).map((r) => [r.name, r.score, r.sure])).toEqual([['works', 86, 'high'], ['new', 72, 'medium'], ['small', 67, 'high']]);
    expect(ratingText(list.find((r) => r.name === 'new')!)).toContain('Not tested as agent');
  });
});
