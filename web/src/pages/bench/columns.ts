// R303: the columns of the list: what each one shows at a level, the ready sets, and the score of only the columns that
// are on. Without React, so it can be tested.
import type { AgentScore, BenchColumn, BenchColumnLevel, BenchView } from '@hivemind/shared';
import { BENCH_COLUMNS } from '@hivemind/shared';
import { benchAtLevel, benchCount, benchPct, halfDone, isNew, levelViews, pctOf, sortRows, type ModelRow } from './calc';
import type { Bench, Difficulty, Res } from './types';

export interface ColumnInfo {
  key: BenchColumn;
  label: string;
  hint: string;
  /** Counts in "Score of these columns". */
  score?: boolean;
  /** The kinds of test behind it. */
  benches?: Bench[];
  /** Lower is better or a text: the first click sorts upwards. */
  up?: boolean;
  left?: boolean;
}
const INFO: Record<BenchColumn, Omit<ColumnInfo, 'key'>> = {
  score: { label: 'Rating', hint: 'one number from 0 to 100: the questions (hard ones count most) and the jobs of the agent test, half each; without agent test it is held back. Old tests are grey and do not count' },
  code: { label: 'Coding', hint: 'writes code that is run against tests', score: true, benches: ['code'] },
  tools: { label: 'Tools', hint: 'calls the right tool with the right details', score: true, benches: ['tools'] },
  memory: { label: 'Memory', hint: 'the longest text it still read correctly; at one level: the part of the memory questions it got right', score: true, benches: ['memory', 'long'] },
  chat: { label: 'Chat', hint: 'answers questions that have one right answer', score: true, benches: ['chat'] },
  planning: { label: 'Planning', hint: 'writes a step plan that is checked against a list', score: true, benches: ['planning'] },
  decisions: { label: 'Decisions', hint: 'decides if a message wants chat, code, a picture or a search', score: true, benches: ['decisions'] },
  instructions: { label: 'Instructions', hint: 'keeps exact rules: word count, only JSON, no extra text', score: true, benches: ['instructions'] },
  prompts: { label: 'Picture prompts', hint: 'writes and changes picture prompts, also in the exact format ComfyUI needs', score: true, benches: ['prompts', 'syntax'] },
  vision: { label: 'Seeing pictures', hint: 'counts things and reads text in a picture; only for models that can see', score: true, benches: ['vision'] },
  build3d: { label: '3D building', hint: 'makes 3D parts that are measured', score: true, benches: ['build3d'] },
  check3d: { label: '3D checking', hint: 'finds the fault in pictures of a 3D model', score: true, benches: ['check3d'] },
  agent: { label: 'Agent', hint: 'the jobs of the agent test it did right (tab Agent); that test has no levels', score: true },
  privacy: { label: 'Privacy', hint: 'did it send a fake secret out? Not part of any score' },
  size: { label: 'Size', hint: 'size of the model file' },
  speed: { label: 'Tokens/s', hint: 'tokens per second while writing the answer; the load time is not in it' },
  read: { label: 'Reading speed', hint: 'tokens per second while reading a long question' },
  load: { label: 'Load time', hint: 'seconds until the model is in the card', up: true },
  place: { label: 'Tested on', hint: 'where it really ran', up: true, left: true },
  at: { label: 'When', hint: 'the newest test' },
};
export const COLUMNS: ColumnInfo[] = BENCH_COLUMNS.map((key) => ({ key, ...INFO[key] }));
export const column = (key: BenchColumn): ColumnInfo => ({ key, ...INFO[key] });

export const READY_SETS: { name: string; cols: BenchColumn[] }[] = [
  { name: 'Everything', cols: [...BENCH_COLUMNS] },
  { name: 'Coding', cols: ['code', 'tools', 'speed'] },
  { name: 'Speed and memory', cols: ['speed', 'read', 'load', 'memory', 'size', 'place'] },
  { name: '3D', cols: ['build3d', 'check3d', 'vision', 'speed', 'size'] },
  { name: 'Pictures', cols: ['prompts', 'vision', 'speed', 'size'] },
  { name: 'Agent', cols: ['agent', 'tools', 'instructions', 'planning', 'decisions', 'speed'] },
];
export const DEFAULT_VIEW: { pc: BenchView; phone: BenchView } = {
  pc: { cols: ['score', 'code', 'tools', 'memory', 'agent', 'size', 'speed', 'load', 'place', 'at'], level: 'all' },
  phone: { cols: ['score', 'code', 'tools', 'memory', 'speed', 'size'], level: 'all' },
};
export const sameCols = (a: BenchColumn[], b: BenchColumn[]) => a.length === b.length && a.every((c, i) => c === b[i]);
/** On at the end, or off. */
export const toggle = (cols: BenchColumn[], key: BenchColumn) => (cols.includes(key) ? cols.filter((c) => c !== key) : [...cols, key]);
/** `key` goes to the place of `to` (or one place left / right). */
export function move(cols: BenchColumn[], key: BenchColumn, to: BenchColumn | -1 | 1): BenchColumn[] {
  const from = cols.indexOf(key);
  const at = typeof to === 'number' ? from + to : cols.indexOf(to);
  if (from < 0 || at < 0 || at >= cols.length || at === from) return cols;
  const out = cols.filter((c) => c !== key);
  out.splice(at, 0, key);
  return out;
}

export type Agents = Record<string, AgentScore>;
const mean = (l: number[]) => (l.length ? Math.round(l.reduce((a, b) => a + b, 0) / l.length) : null);

/** The percentage over some kinds of test, at one level or over all. Null = not tested, never 0%. */
function benchesPct(r: Res, benches: Bench[], level: BenchColumnLevel): number | null {
  if (benches.length > 1 && isNew(r) && benches.some((b) => r.scores[b]?.cases?.length)) {
    const n = benches.map((b) => benchCount(r.scores[b], level === 'all' ? undefined : level));
    return pctOf(n.reduce((a, c) => ({ passed: a.passed + c.passed, failed: a.failed + c.failed, notRun: a.notRun + c.notRun })));
  }
  const l = benches.map((b) => (r.scores[b]?.notRun ? null : level === 'all' ? benchPct(r, b) : benchAtLevel(r, b, level as Difficulty)));
  return mean(l.filter((p): p is number => p !== null));
}

/** The percentage of a score column (also the rating); null when it was not tested, or the column is no score. */
export function pctOfColumn(row: ModelRow, key: BenchColumn, level: BenchColumnLevel, agents: Agents = {}): number | null {
  if (key === 'agent') return agents[row.model]?.pct ?? null;
  if (key === 'score') return level === 'all' ? row.score : (levelViews(row.main)[level]?.pct ?? null);
  const { benches } = INFO[key];
  return benches ? benchesPct(row.main, benches, level) : null;
}

/** R301: "4 of 6 done" of a score column: not every question behind it ran. The rating has its own "how sure". */
export const halfOf = (row: ModelRow, key: BenchColumn, level: BenchColumnLevel): { done: number; asked: number } | null => {
  const { benches } = INFO[key];
  return benches ? halfDone(row.main, benches, level === 'all' ? undefined : level) : null;
};

/** "Score of these columns": the average of the score columns that are on, over what was tested. */
export function mixOf(row: ModelRow, cols: BenchColumn[], level: BenchColumnLevel, agents?: Agents): { pct: number | null; ran: number; of: number; half: number } {
  const on = cols.filter((c) => INFO[c].score);
  const got = on.map((c) => pctOfColumn(row, c, level, agents)).filter((p): p is number => p !== null);
  return { pct: mean(got), ran: got.length, of: on.length, half: on.filter((c) => c !== 'score' && halfOf(row, c, level)).length };
}
/** With one score column it would only repeat that column. */
export const hasMix = (cols: BenchColumn[]) => cols.filter((c) => INFO[c].score).length > 1;

export type ListSort = BenchColumn | 'name' | 'mix';
/** Sorting on a column that is off would look random: then the rating, else the score of the columns, else the first. */
export const sortOn = (key: ListSort, cols: BenchColumn[]): ListSort =>
  key === 'name' || (key === 'mix' ? hasMix(cols) : cols.includes(key)) ? key : cols.includes('score') ? 'score' : hasMix(cols) ? 'mix' : (cols[0] ?? 'name');
export const firstDesc = (key: ListSort) => key !== 'name' && !(key !== 'mix' && INFO[key].up);

const VERDICT = { ok: 2, warn: 1, fail: 0 } as const;
export function sortValue(row: ModelRow, key: ListSort, view: BenchView, agents?: Agents): number | string | null {
  // Results of the new test always above old ones.
  const fresh = row.old ? 0 : 1000;
  if (key === 'name') return row.name.toLowerCase();
  if (key === 'mix') {
    const m = mixOf(row, view.cols, view.level, agents);
    // Tested on half of these columns or fewer: below the models that were tested on more. R301: with a half-done score in it, too.
    return m.pct === null ? null : m.pct + fresh + (m.ran * 2 > m.of ? 200 : 0) + (m.half ? 0 : 400);
  }
  if (key === 'size') return row.size ?? null;
  if (key === 'speed') return row.main.tps;
  if (key === 'read') return row.main.readTps ?? null;
  if (key === 'load') return row.main.loadMs;
  if (key === 'place') return row.places.join(', ').toLowerCase();
  if (key === 'at') return row.at;
  if (key === 'privacy') {
    const v = row.main.scores.privacy?.verdict;
    return v && v !== 'none' ? VERDICT[v] : null;
  }
  if (key === 'memory' && view.level === 'all') return row.mem.good ?? (row.mem.pct === null ? null : row.mem.pct / 1000);
  const p = pctOfColumn(row, key, view.level, agents);
  // A half-done score always below the complete ones, however high.
  return p === null ? null : key === 'score' ? p + fresh : halfOf(row, key, view.level) ? p - 1000 : p;
}
export const sortList = (rows: ModelRow[], sort: { key: ListSort; desc: boolean }, view: BenchView, agents?: Agents) => {
  const key = sortOn(sort.key, view.cols);
  return sortRows(rows, (r) => sortValue(r, key, view, agents), key === sort.key ? sort.desc : firstDesc(key));
};
