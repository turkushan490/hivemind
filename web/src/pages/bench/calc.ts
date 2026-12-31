// The calculations of the Model test page, without React, so they can be tested. Everything here works with results of
// the old test (no `v: 2`: shown, but they never count) and of the new one. A test that did not run is never 0%.
import { candidatesOf, fullRating, fullSure, isOut, pickWork, rowsFor, withAgentJobs, WORK_KINDS, WORKS, type AgentScore, type RealScores, type WorkBest, type WorkKind } from '@hivemind/shared';
import type { ExportRow } from '../benchExport';
import { BENCHES, LEVELS, LEVEL_NAME, TEXT, type Bench, type Case, type Difficulty, type OldLevel, type RanOn, type Res, type Score, type State } from './types';

export const short = (m: string) => m.split('/').slice(1).join('/') || m;
export const provider = (m: string) => m.split('/')[0];
/** A name a person can read: without the download path, "-GGUF" and ":latest". The full id goes on hover. */
export const niceName = (model: string) =>
  short(model)
    .replace(/^hf\.co\/[^/]+\//i, '')
    .replace(/-GGUF(?=:|$)/i, '')
    .replace(/:latest$/, '');
export const benchLabel = (b: Bench) => BENCHES.find((x) => x.key === b)?.label ?? b;

/** One result = one model on one GPU choice. */
export const rowKey = (r: Res) => (r.gpu ? `${r.model}@${r.gpu}` : r.model);

/** Made by the new test: only these count for a rating and for "Best for". */
export const isNew = (r: Res) => (r.v ?? 0) >= 2;

/** The size of the model file in bytes: the new field, else the first part of the old "<bytes>|<date>" stamp. */
export function sizeOf(r: Res): number | undefined {
  if (r.sizeBytes && r.sizeBytes > 0) return r.sizeBytes;
  const n = Number(r.stamp?.split('|')[0]);
  return n > 0 ? n : undefined;
}
export const gbText = (bytes: number | undefined) => (bytes ? `${(bytes / 1e9).toFixed(bytes < 1e10 ? 1 : 0)} GB` : '—');

/** Where it ran: what the new test saw, else the GPU the old test was pinned to, else "not recorded". */
export function placeOf(r: Res): RanOn {
  if (r.ranOn) return r.ranOn;
  if (r.gpu === 'cpu' || /^cpu$/i.test(r.gpuName ?? '')) return { kind: 'cpu', label: 'CPU' };
  if (r.gpuName) return { kind: 'unknown', label: r.gpuName.replace(/\s*\(GPU \d+\)$/, '') };
  return { kind: 'unknown', label: 'not recorded' };
}
export function placeText(p: RanOn): string {
  if (p.kind === 'mixed' && p.gpuPct !== undefined) return `${p.label} (${p.gpuPct}% on the GPU)`;
  return p.label;
}

/** A question that did not run (time-out, crash, GPU busy) is not failed. */
export const notRunCase = (c: Case) => c.notRun ?? (!c.ok && /\bnot run\b/i.test(c.why));

export interface Count {
  passed: number;
  failed: number;
  notRun: number;
}
/** Passed / failed / not run of one kind of test, optionally only at one level. */
export function benchCount(s: Score | undefined, level?: Difficulty): Count {
  const out = { passed: 0, failed: 0, notRun: 0 };
  for (const c of s?.cases ?? []) {
    if (level && c.level !== level) continue;
    if (c.ok) out.passed++;
    else if (notRunCase(c)) out.notRun++;
    else out.failed++;
  }
  return out;
}
/** R301: questions of some kinds of test that ran, of those that were asked; null = all of them ran (or an old result,
 *  which never says). Such a score is shown as "4 of 6 done", goes below the complete ones and is never the best. */
export function halfDone(r: Res, benches: Bench[], level?: Difficulty): { done: number; asked: number } | null {
  if (!isNew(r)) return null;
  const n = benches.map((b) => benchCount(r.scores[b], level)).reduce((a, c) => ({ done: a.done + c.passed + c.failed, asked: a.asked + c.passed + c.failed + c.notRun }), { done: 0, asked: 0 });
  return n.done < n.asked ? n : null;
}
export const pctOf = (c: Count) => (c.passed + c.failed ? Math.round((c.passed / (c.passed + c.failed)) * 100) : null);

/** The kinds of test that count: the ten text ones, plus vision for a model that was tested on it. */
export function scoredBenches(r: Res): Bench[] {
  const sees = !!r.scores.vision || Object.values(r.levels ?? {}).some((l) => l?.scores.vision !== undefined);
  return sees ? [...TEXT, 'vision'] : TEXT;
}

/** Passed / failed / not run over the whole result. In the old test a kind of test that did not run counts as one "not run". */
export function countsOf(r: Res): Count {
  if (r.counts) return r.counts;
  const out = { passed: 0, failed: 0, notRun: 0 };
  for (const b of scoredBenches(r)) {
    const s = r.scores[b];
    if (!s) {
      out.notRun++;
      continue;
    }
    const c = benchCount(s);
    out.passed += c.passed;
    out.failed += c.failed;
    out.notRun += c.notRun;
  }
  return out;
}

/** The 3D tests measure many things per question: their score is the share of the measures that were right, not of the
 *  questions that were perfect (as on the server: a hard one counts most). */
const LEVEL_WEIGHT = { easy: 1, normal: 2, hard: 4 } as const;
const measured = (b: Bench) => b === 'build3d' || b === 'check3d';
function measuredPct(s: Score, level?: Difficulty): number | null {
  let got = 0;
  let all = 0;
  for (const c of s.cases ?? []) {
    if (notRunCase(c) || (level && c.level !== level)) continue;
    const w = LEVEL_WEIGHT[c.level ?? 'normal'];
    all += w * (c.max ?? 1);
    got += w * Math.max(0, c.points ?? (c.ok ? (c.max ?? 1) : 0));
  }
  return all ? Math.round((got / all) * 100) : null;
}

/** The score of one kind of test, or null when it did not run. */
export function benchPct(r: Res, b: Bench): number | null {
  const s = r.scores[b];
  if (!s) return null;
  if (measured(b) && s.cases?.length) return measuredPct(s);
  if (isNew(r) && s.cases?.length) return pctOf(benchCount(s));
  return s.pct;
}

/** One level of one result. `pct` is only over what ran; a level that did not run is absent (never 0%). */
export interface LevelView {
  /** Null = questions were set but none ran. */
  pct: number | null;
  /** Questions (new test). */
  passed?: number;
  failed?: number;
  notRun?: number;
  /** Kinds of test that ran / that exist (old test). */
  ran?: number;
  of?: number;
  at?: string;
}
function oldLevels(r: Res): Partial<Record<Difficulty, OldLevel>> {
  if (r.levels) return r.levels;
  const scores = Object.fromEntries(Object.entries(r.scores).map(([k, v]) => [k, v?.pct])) as OldLevel['scores'];
  return { [r.difficulty]: { at: r.at, pct: r.pct, tps: r.tps, scores } };
}
export function levelViews(r: Res): Partial<Record<Difficulty, LevelView>> {
  const out: Partial<Record<Difficulty, LevelView>> = {};
  if (isNew(r)) {
    for (const d of LEVELS) {
      // The server's own counts: a level it left out was not run.
      if (r.byLevel) {
        const l = r.byLevel[d];
        if (l && (l.passed + l.failed > 0 || l.notRun > 0)) out[d] = { pct: l.passed + l.failed ? l.pct : null, passed: l.passed, failed: l.failed, notRun: l.notRun };
        continue;
      }
      // No byLevel: count the questions of that level.
      const c = scoredBenches(r).reduce<Count>((a, b) => {
        const x = benchCount(r.scores[b], d);
        return { passed: a.passed + x.passed, failed: a.failed + x.failed, notRun: a.notRun + x.notRun };
      }, { passed: 0, failed: 0, notRun: 0 });
      const p = pctOf(c);
      if (p !== null || c.notRun) out[d] = { pct: p, ...c };
    }
    return out;
  }
  const of = scoredBenches(r).length;
  for (const [d, l] of Object.entries(oldLevels(r)) as [Difficulty, OldLevel][]) {
    const ran = scoredBenches(r)
      .map((b) => l.scores[b])
      .filter((v): v is number => typeof v === 'number');
    if (!ran.length) continue;
    out[d] = { pct: Math.round(ran.reduce((a, b) => a + b, 0) / ran.length), ran: ran.length, of, at: l.at };
  }
  return out;
}

/**
 * The one number of a result. New test: its rating. Old test: the average of only the kinds of test that ran at its
 * newest level (the old score counted the ones that did not run as 0). Null = nothing ran.
 */
export function scoreOf(r: Res): number | null {
  if (isNew(r)) {
    if (typeof r.rating === 'number') return r.rating;
    const v = Object.values(levelViews(r))
      .map((l) => l?.pct)
      .filter((p): p is number => typeof p === 'number');
    return v.length ? Math.round(v.reduce((a, p) => a + p, 0) / v.length) : null;
  }
  const l = levelViews(r)[r.difficulty];
  return l?.pct ?? null;
}

/** WHY the score is what it is, in one or two plain sentences. */
export function whyText(r: Res): string {
  const lv = levelViews(r);
  if (isNew(r)) {
    const parts = LEVELS.filter((d) => lv[d] && (lv[d]!.passed ?? 0) + (lv[d]!.failed ?? 0) > 0).map((d) => `${lv[d]!.passed} of ${lv[d]!.passed! + lv[d]!.failed!} ${d}`);
    const missing = LEVELS.filter((d) => !lv[d] || (lv[d]!.passed ?? 0) + (lv[d]!.failed ?? 0) === 0);
    const notRun = countsOf(r).notRun;
    let s = parts.length ? `Solved ${join(parts)} questions.` : 'No question was answered.';
    if (missing.length) s += ` ${cap(join(missing))} not tested${missing.includes('hard') ? ', so the rating is held back' : ''}.`;
    if (notRun) s += ` ${notRun} question${notRun === 1 ? '' : 's'} did not run (time-out or error) and do${notRun === 1 ? 'es' : ''} not count either way.`;
    return s;
  }
  const own = lv[r.difficulty];
  let s = 'Old test: it asked one short question per kind of test, so even a small model could get 100%. It does not count.';
  if (own) s += ` At ${r.difficulty} it ran ${own.ran} of ${own.of} kinds of test and got ${own.pct}% of those right.`;
  for (const d of LEVELS) if (d !== r.difficulty && lv[d]) s += ` At ${d}: ${lv[d]!.ran} of ${lv[d]!.of} ran (${lv[d]!.pct}%).`;
  return s;
}
const join = (a: string[]) => (a.length < 2 ? (a[0] ?? '') : `${a.slice(0, -1).join(', ')} and ${a[a.length - 1]}`);
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Good at (80% or more) and bad at (under 50%), only from kinds of test that ran. */
export function goodBad(r: Res): { good: string[]; bad: string[] } {
  const good: string[] = [];
  const bad: string[] = [];
  for (const b of scoredBenches(r)) {
    const p = benchPct(r, b);
    if (p === null) continue;
    if (p >= 80) good.push(benchLabel(b).toLowerCase());
    else if (p < 50) bad.push(benchLabel(b).toLowerCase());
  }
  return { good, bad };
}

export const fmtTokens = (n: number) => (n >= 1_000_000 ? `${Math.round(n / 100_000) / 10}M` : n >= 1024 && n % 1024 === 0 ? `${n / 1024}K` : n >= 1000 ? `${Math.round(n / 1000)}K` : String(n));

const avg = (l: number[]) => (l.length ? Math.round(l.reduce((a, x) => a + x, 0) / l.length) : null);

/** Memory: the longest text it still passed (new test: per length; old test: the one long text, if passed). */
export function memoryOf(r: Res): { good?: number; pct: number | null } {
  if (r.ctx) return { good: r.ctx.good, pct: benchPct(r, 'long') ?? avg(r.ctx.tested.filter((t) => !t.notRun).map((t) => t.pct)) };
  const s = r.scores.long;
  if (!s) return { pct: null };
  const m = /~?\s*(\d+)\s*k\s*tokens/i.exec(`${s.cases?.[0]?.name ?? ''} ${s.note}`);
  return { good: m && s.pct >= 50 ? Number(m[1]) * 1000 : undefined, pct: s.pct };
}

/** A model, once, with all its results (one per GPU it was tested on), the most trustworthy first. */
export interface ModelRow {
  model: string;
  name: string;
  results: Res[];
  main: Res;
  old: boolean;
  score: number | null;
  sure?: Res['sure'];
  counts: Count;
  size?: number;
  places: string[];
  /** The GPUs it ran on completely (only known from the new test). */
  fullyOn: string[];
  tps: number | null;
  at: string;
  code: number | null;
  tools: number | null;
  mem: { good?: number; pct: number | null };
  /** The agent test's score that is in `score` (withAgents); null = not tested as agent, so held back. */
  agent?: AgentScore | null;
  /** Old test: how many kinds of test ran at its level. */
  ran?: { ran: number; of: number };
}
const rank = (r: Res) => [isNew(r) ? 1 : 0, scoreOf(r) ?? -1, Date.parse(r.at) || 0];
function better(a: Res, b: Res): number {
  const x = rank(a);
  const y = rank(b);
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return y[i] - x[i];
  return 0;
}
function coverage(r: Res) {
  const l = levelViews(r)[r.difficulty];
  return { ran: l?.ran ?? 0, of: l?.of ?? scoredBenches(r).length };
}
export function groupRows(results: Res[]): ModelRow[] {
  const by = new Map<string, Res[]>();
  for (const r of results) by.set(r.model, [...(by.get(r.model) ?? []), r]);
  return [...by.values()].map((list) => rowOf([...list].sort(better)));
}
/** One model's row; the first result is the one shown. */
function rowOf(rs: Res[]): ModelRow {
  const main = rs[0];
  const model = main.model;
  const places = [...new Set(rs.map((r) => placeText(placeOf(r))))];
  return {
    model,
    name: niceName(model),
    results: rs,
    main,
    old: !isNew(main),
    score: scoreOf(main),
    sure: isNew(main) ? main.sure : undefined,
    counts: countsOf(main),
    size: rs.map(sizeOf).find((s) => s !== undefined),
    places: places.length > 1 ? places.filter((p) => p !== 'not recorded') : places,
    fullyOn: [...new Set(rs.filter((r) => r.ranOn?.kind === 'gpu' && (r.ranOn.gpuPct ?? 100) >= 100).map((r) => r.ranOn!.label))],
    tps: main.tps,
    at: rs.map((r) => r.at).sort().pop() ?? main.at,
    code: benchPct(main, 'code'),
    tools: benchPct(main, 'tools'),
    mem: memoryOf(main),
    ran: isNew(main) ? undefined : coverage(main),
  };
}
/** The rating with the agent test in it, and how sure it then is. Old results do not count anyway and stay as they are. */
export const withAgents = (rows: ModelRow[], agents: Record<string, AgentScore>): ModelRow[] =>
  rows.map((r) => (r.old || r.score === null ? r : { ...r, score: fullRating(r.score, agents[r.model]), sure: fullSure(r.sure, agents[r.model]), agent: agents[r.model] ?? null }));
/** What the rating in the list is made of. */
export const ratingText = (r: ModelRow): string | undefined =>
  r.agent ? `${scoreOf(r.main)} for the questions and ${r.agent.pct} for the jobs of the agent test (${r.agent.passed} of ${r.agent.asked} right), each counts half`
  : r.agent === null ? `${scoreOf(r.main)} for the questions. Not tested as agent: held back until it is` : undefined;
/** The speed of a model per card: where it was tested first, then the others, with how long this test would take there. */
export function cardSpeeds(row: Pick<ModelRow, 'main' | 'results'>): { card: string; tps: number; read?: number; testMs?: number; calculated: boolean }[] {
  const r = row.main;
  const out: ReturnType<typeof cardSpeeds> = [];
  const add = (card: string, tps: number, read: number | undefined, testMs: number | undefined, calculated: boolean) => !out.some((x) => x.card === card) && out.push({ card, tps, ...(read && { read }), ...(testMs && { testMs }), calculated });
  const time = (s: { tps: number; read?: number }) => (r.tokens?.write ? Math.round((r.tokens.write / s.tps + (s.read ? r.tokens.read / s.read : 0)) * 1000) : r.tps ? Math.round((r.totalMs * r.tps) / s.tps) : undefined);
  if (r.tps && r.ranOn) add(r.ranOn.label, r.tps, r.readTps, r.totalMs, false);
  for (const [card, s] of Object.entries(r.speeds ?? {})) add(card, s.tps, s.read, time(s), true);
  // Older results of the same model on another card.
  for (const x of row.results) if (x !== r && x.tps && x.ranOn && x.ranOn.kind !== 'unknown') add(x.ranOn.label, x.tps, x.readTps, time({ tps: x.tps, read: x.readTps }), true);
  return out;
}
const fullyOnCard = (r: Res, card: string) => r.ranOn?.kind === 'gpu' && (r.ranOn.gpuPct ?? 100) >= 100 && r.ranOn.label === card;
/** The same model with its result on this card in front: speed, load time and scores are then that card's own. */
export function onCard(row: ModelRow, card: string): ModelRow {
  const there = row.results.filter((r) => fullyOnCard(r, card));
  if (!there.length) return row;
  return { ...rowOf([...there, ...row.results.filter((r) => !there.includes(r))]), places: [card], at: there[0].at };
}

/** Only results that may be trusted: the new test, and not unsure. */
export const trusted = (r: ModelRow) => !r.old && r.sure !== 'low';

export interface Best {
  key: string;
  label: string;
  row?: ModelRow;
  value?: string;
}
export function bestFor(rows: ModelRow[]): Best[] {
  const ok = rows.filter(trusted);
  const top = (get: (r: ModelRow) => number | null | undefined) => {
    let best: ModelRow | undefined;
    for (const r of ok) {
      const v = get(r);
      if (v === null || v === undefined || v <= 0) continue;
      const b = best && get(best)!;
      if (!best || v > b! || (v === b && (r.score ?? 0) > (best.score ?? 0))) best = r;
    }
    return best;
  };
  const pct = (b: Bench) => (r: ModelRow) => (halfDone(r.main, [b]) ? null : benchPct(r.main, b));
  const chat = top(pct('chat'));
  const mem = top((r) => r.mem.good);
  const fast = top((r) => ((r.score ?? 0) >= 50 ? r.tps : null));
  return [
    { key: 'chat', label: 'Chat', row: chat, value: chat && `${benchPct(chat.main, 'chat')}%` },
    { key: 'memory', label: 'Long text', row: mem, value: mem && `up to ${fmtTokens(mem.mem.good!)}` },
    { key: 'fast', label: 'Fastest', row: fast, value: fast && `${Math.round(fast.tps!)} tokens/s` },
  ].map((b) => ({ ...b, value: b.value || undefined }));
}

/** R301 F: who does each kind of work best at this level. The chat decides with the same function (packages/shared). */
export function bestWork(rows: ModelRow[], level: Difficulty, real: RealScores = {}, agents: Record<string, AgentScore> = {}): { work: WorkKind; label: string; pick?: WorkBest; out: { id: string; why: string }[] }[] {
  const res = rows.map((r) => r.main);
  return WORK_KINDS.map((work) => {
    const list = candidatesOf(work, level, res, work === 'tools' || work === 'agent' ? withAgentJobs(real, agents, level) : real);
    const pick = pickWork(work, level, list);
    // R318: who would score as well, but cannot do it with tools.
    const out = rowsFor(work, level, list).filter((r) => isOut(r) && r.known && r.id !== pick?.id && r.score! >= (pick?.row.score ?? 0));
    return { work, label: WORKS[work].label, pick, out: out.slice(0, 2).map((r) => ({ id: r.id, why: r.tools!.why! })) };
  });
}

export type SortKey = 'name' | 'size' | 'score' | 'passed' | 'failed' | 'notRun' | 'code' | 'tools' | 'memory' | 'speed' | 'place' | 'at';
function sortVal(r: ModelRow, k: SortKey): number | string | null {
  switch (k) {
    case 'name':
      return r.name.toLowerCase();
    case 'size':
      return r.size ?? null;
    case 'score':
      // New results always above old ones.
      return r.score === null ? null : r.score + (r.old ? 0 : 1000);
    case 'passed':
      return r.counts.passed;
    case 'failed':
      return r.counts.failed;
    case 'notRun':
      return r.counts.notRun;
    case 'code':
      return r.code;
    case 'tools':
      return r.tools;
    case 'memory':
      return r.mem.good ?? (r.mem.pct === null ? null : r.mem.pct / 1000);
    case 'speed':
      return r.tps;
    case 'place':
      return r.places.join(', ').toLowerCase();
    case 'at':
      return r.at;
  }
}
/** Sort by a column or by a value of your own; an empty value always goes last. */
export function sortRows(rows: ModelRow[], key: SortKey | ((r: ModelRow) => number | string | null), desc: boolean): ModelRow[] {
  const val = typeof key === 'function' ? key : (r: ModelRow) => sortVal(r, key);
  return [...rows].sort((a, b) => {
    const x = val(a);
    const y = val(b);
    if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
    const c = typeof x === 'string' ? x.localeCompare(String(y)) : x - (y as number);
    // Same value: the one that answered more questions first (100% of 4 is less than 100% of 40).
    if (c === 0) return b.counts.passed + b.counts.failed - (a.counts.passed + a.counts.failed) || a.name.localeCompare(b.name);
    return desc ? -c : c;
  });
}

export const SIZES = [
  { v: 'any', label: 'Any size' },
  { v: 's', label: 'Up to 5 GB', max: 5e9 },
  { v: 'm', label: '5 to 10 GB', min: 5e9, max: 10e9 },
  { v: 'l', label: '10 to 20 GB', min: 10e9, max: 20e9 },
  { v: 'xl', label: 'Over 20 GB', min: 20e9 },
] as const;
export type SizeFilter = (typeof SIZES)[number]['v'];
export interface Filter {
  q: string;
  size: SizeFilter;
  /** Only models that ran completely on this GPU ('' = any). */
  fits: string;
}
export function filterRows(rows: ModelRow[], f: Filter): ModelRow[] {
  const words = f.q.toLowerCase().split(/\s+/).filter(Boolean);
  const sz = SIZES.find((s) => s.v === f.size);
  const left = rows.filter((r) => {
    const hay = `${r.model} ${r.name}`.toLowerCase();
    if (!words.every((w) => hay.includes(w))) return false;
    if (sz && sz.v !== 'any') {
      if (r.size === undefined) return false;
      if ('min' in sz && r.size < sz.min) return false;
      if ('max' in sz && r.size > sz.max) return false;
    }
    return !f.fits || r.fullyOn.includes(f.fits);
  });
  return f.fits ? left.map((r) => onCard(r, f.fits)) : left;
}
/** The GPUs some model is known to have run on completely: the "fits on … alone" filter. */
export const fitChoices = (rows: ModelRow[]) => [...new Set(rows.flatMap((r) => r.fullyOn))].sort();

const DAY = 86_400_000;
/** Things to know before trusting a result. */
export function warnings(row: ModelRow, r: Res, now = Date.now()): string[] {
  const out: string[] = [];
  if (!isNew(r)) out.push('Old test: it does not count. Test it again for a real rating.');
  else {
    const c = countsOf(r);
    if (c.passed + c.failed < 15) out.push(`Few questions: only ${c.passed + c.failed} were answered, so the rating can be off.`);
    if (r.sure === 'low') out.push('Not sure: too many questions did not run.');
    if (!levelViews(r).hard) out.push('Hard questions were not tested.');
  }
  if (r.error) out.push(`The test stopped with an error: ${r.error.slice(0, 160)}`);
  const p = placeOf(r);
  if (p.kind === 'cpu') out.push('It ran on the CPU, which is much slower than a GPU.');
  else if (p.kind === 'mixed') out.push(`It did not fit on the GPU alone${p.gpuPct !== undefined ? ` (${p.gpuPct}% on the GPU)` : ''}, so part ran on the slower CPU.`);
  const faster = row.results.find((x) => x !== r && x.tps && r.tps && x.tps > r.tps * 1.4);
  if (faster) out.push(`Tested on the slower card here: on ${placeText(placeOf(faster))} it wrote ${Math.round(faster.tps!)} tokens/s instead of ${Math.round(r.tps!)}.`);
  const age = Math.floor((now - Date.parse(r.at)) / DAY);
  if (age >= 30) out.push(`Tested ${age} days ago.`);
  return out;
}

export function fmtDuration(ms: number): string {
  const m = Math.round(ms / 60_000);
  if (m < 1) return 'less than a minute';
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}
export const secs = (n: number | null | undefined) => (n ? (n >= 60_000 ? fmtDuration(n) : `${(n / 1000).toFixed(1)} s`) : '—');

/** Time left of a run: what the server says, else a guess from the models done so far. */
export function etaMs(st: State, now = Date.now()): number | undefined {
  if (st.status !== 'running') return undefined;
  if (typeof st.etaMs === 'number') return st.etaMs;
  const start = st.startedAt ? Date.parse(st.startedAt) : NaN;
  if (!st.done || !st.total || !Number.isFinite(start)) return undefined;
  return ((now - start) / st.done) * (st.total - st.done);
}

/** "tonight at 03:00", "today at 13:00" or "tomorrow at 13:00" for the next opening of the test times. */
export function whenText(iso: string, hhmm: string, now = Date.now()): string {
  const away = (Date.parse(iso) - now) / 3600_000;
  const h = Number(hhmm.slice(0, 2));
  if (away <= 18 && (h < 9 || h >= 18)) return `tonight at ${hhmm}`;
  if (new Date(iso).toDateString() === new Date(now).toDateString()) return `today at ${hhmm}`;
  return away <= 48 ? `tomorrow at ${hhmm}` : `at ${hhmm}`;
}

/** The line for a test that keeps to its times: running until …, waiting for them, or paused until they open. */
export function windowLine(st: State | null, now = Date.now()): string | null {
  const w = st?.window;
  if (!st || !w) return null;
  if (st.status === 'running' && st.timed) return `Running until ${w.to}`;
  if (st.status !== 'paused' || st.pausedBy !== 'window') return null;
  const left = Math.max(0, st.total - st.done);
  if (st.planned) return `Waiting: starts ${whenText(st.waitUntil ?? w.nextOpen, w.from, now)}, ${left} model${left === 1 ? '' : 's'} to go`;
  return `Paused until ${w.from}: ${st.done} of ${st.total} done`;
}

/** The one line at the top of the page. */
export function statusLine(st: State | null, rows: ModelRow[], now = Date.now(), date: (iso: string) => string = (s) => new Date(s).toLocaleDateString()): string {
  if (!st) return 'Loading…';
  const tested = `${rows.length} model${rows.length === 1 ? '' : 's'} tested on coding, tools, chat, memory and more`;
  if (st.status === 'running') {
    const eta = etaMs(st, now);
    const who = st.lanes?.length ? st.lanes.filter((l) => l.current).map((l) => `${niceName(l.current)} on ${l.gpuName}`).join(', ') : st.current ? `${niceName(st.current)}${st.gpuName ? ` on ${st.gpuName}` : ''}` : '';
    return `Testing now${who ? `: ${who}` : ''} — ${st.total ? `${st.done} of ${st.total} models done` : 'only speeds'}${eta !== undefined ? `, about ${fmtDuration(eta)} left` : ''}.${st.timed && st.window ? ` Running until ${st.window.to}.` : ''} ${tested}.`;
  }
  if (st.status === 'paused' && st.pausedBy === 'window') return `${windowLine(st, now)}. ${tested}.`;
  if (st.status === 'paused') return `Test paused after ${st.done} of ${st.total} models. ${tested}.`;
  if (!rows.length) return 'No model has been tested yet.';
  const last = st.finishedAt ?? rows.map((r) => r.at).sort().pop();
  const took = st.startedAt && st.finishedAt ? Date.parse(st.finishedAt) - Date.parse(st.startedAt) : 0;
  const old = rows.filter((r) => r.old).length;
  return `${tested}. Last test ${last ? date(last) : '—'}${took > 0 ? ` (took ${fmtDuration(took)})` : ''}.${old ? ` ${old === rows.length ? 'All' : old} of these are from the old test and do not count yet.` : ''}`;
}

/** The questions of one kind of test: failed first, then not run, then passed. */
export function orderCases(cases: Case[], onlyFailed: boolean): Case[] {
  const w = (c: Case) => (c.ok ? 2 : notRunCase(c) ? 1 : 0);
  return cases.filter((c) => !onlyFailed || !c.ok).sort((a, b) => w(a) - w(b) || LEVELS.indexOf(a.level ?? 'normal') - LEVELS.indexOf(b.level ?? 'normal'));
}

/** The score of one kind of test at one level, or null when it was not tested there. */
export function benchAtLevel(r: Res, b: Bench, d: Difficulty): number | null {
  if (measured(b) && r.scores[b]?.cases?.length) return measuredPct(r.scores[b]!, d);
  if (isNew(r)) {
    const s = r.scores[b];
    if (s?.cases?.some((c) => c.level)) return pctOf(benchCount(s, d));
    return r.difficulty === d ? benchPct(r, b) : null;
  }
  const v = oldLevels(r)[d]?.scores[b];
  return typeof v === 'number' ? v : null;
}

/** Speed counts up to this; faster cannot be read any quicker (used by the export only). */
const FAST_ENOUGH = 60;
export const efficiency = (r: { pct: number; tps: number | null }) => (r.tps ? Math.round(r.pct * Math.sqrt(Math.min(r.tps, FAST_ENOUGH) / FAST_ENOUGH)) : null);
export const total = (r: { pct: number; tps: number | null }) => {
  const e = efficiency(r);
  return e === null ? r.pct : Math.round((2 * r.pct + e) / 3);
};

/** The results as export rows: one per model per level it was tested at. */
export function exportRows(results: Res[]): ExportRow[] {
  const leakOf = (p?: Score): ExportRow['leak'] => p && { verdict: p.verdict ?? 'none', what: (p.cases ?? []).filter((c) => !c.ok).map((c) => c.why).join('; ') };
  return results.flatMap((r) =>
    (Object.entries(oldLevels(r)) as [Difficulty, OldLevel][]).map(([level, l]) => {
      const pct = isNew(r) ? (r.byLevel?.[level]?.pct ?? l.pct) : l.pct;
      return {
        model: r.gpuName ? `${r.model} @ ${r.gpuName}` : r.model,
        level,
        at: l.at,
        total: total({ pct, tps: l.tps }),
        score: pct,
        efficiency: efficiency({ pct, tps: l.tps }),
        tps: l.tps,
        loadS: r.loadMs === null ? null : Math.round(r.loadMs / 100) / 10,
        tool: r.tool,
        scores: Object.fromEntries(Object.entries(l.scores).filter(([, v]) => typeof v === 'number')) as Record<string, number>,
        leak: leakOf(r.scores.privacy),
        strengths: r.strengths ?? [],
        weaknesses: r.weaknesses ?? [],
        failed: Object.fromEntries(Object.entries(r.scores).map(([k, v]) => [k, (v?.cases ?? []).filter((c) => !c.ok)]).filter(([, c]) => (c as unknown[]).length)),
      };
    }),
  );
}

export { LEVEL_NAME };
