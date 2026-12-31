// R301 F: the chat uses the Model test by itself. The choice is made in packages/shared/src/pickModel.ts (the Model test
// page uses the same function); here are the results of real 3D work, what the AI is told, and its tool best_model_for.
import { candidatesOf, type Candidate, FULLY_RIGHT, isOut, PICK_LEVELS, type PickLevel, pickName, pickWork, type RealScores, type Row, rowsFor, SAME_POINTS, tableText, type WorkBest, WORK_KINDS, type WorkKind, WORKS } from '@hivemind/shared';
import { getSetting, setSetting } from '../db/index.js';
import type { AgentTool } from './chatAgent.js';

const REAL_KEY = 'bench.realWork';
/** Older results fade: the average is over about this many. */
const REAL_KEEP = 20;

export function realScores(): RealScores {
  try {
    return JSON.parse(getSetting(REAL_KEY) ?? '{}') as RealScores;
  } catch {
    return {};
  }
}
/** One finished piece of real work with its measured score (0..100). Numbers only: nothing of the chat is kept.
 *  R318 `tried`: the fast one of a try: as good as the better model, or clearly worse. */
export function noteReal(model: string, work: WorkKind, level: PickLevel, score: number, tried?: 'good' | 'worse'): void {
  if (!model || !Number.isFinite(score)) return;
  const all = realScores();
  const was = all[model]?.[work]?.[level] ?? { n: 0, avg: 0 };
  const n = Math.min(REAL_KEEP, was.n + 1);
  const avg = Math.round((was.avg + (Math.max(0, Math.min(100, score)) - was.avg) / n) * 10) / 10;
  setSetting(REAL_KEY, JSON.stringify({ ...all, [model]: { ...all[model], [work]: { ...all[model]?.[work], [level]: { ...was, n, avg, ...(tried && { [tried]: (was[tried] ?? 0) + 1 }) } } } }));
}

export interface WorkChoice {
  pick?: WorkBest;
  rows: Row[];
}
/** What the chat gets: the model, the reason, and the facts behind it. */
export interface WorkPick {
  model: string;
  why: string;
  choice?: WorkChoice;
  /** With a builder in 3D: who looks at the result, chosen together (swapping models costs time). */
  check?: WorkBest;
}
/** The table and the pick; `list` = the models that are installed, allowed and fit. */
export const choose = (work: WorkKind, level: PickLevel, list: readonly Candidate[], current?: string): WorkChoice => ({
  pick: pickWork(work, level, list, current),
  rows: rowsFor(work, level, list),
});
export { candidatesOf };

/** What the AI is told at the start of the work: facts and the pick of the code; it may choose otherwise with a reason. */
export function choiceNote(work: WorkKind, level: PickLevel, c: WorkChoice, o: { using: string; hand?: boolean; why?: string }): string {
  return [
    `WHICH MODEL DOES THIS WORK (facts; this task is ${level}${o.why ? `: ${o.why.slice(0, 160)}` : ''})`,
    tableText(work, level, c.rows, 5),
    o.hand ? `${o.using} does it: the user chose it by hand, so it stays.` : c.pick && !c.pick.known ? `${o.using} does it, the present choice. Honest: ${c.pick.note ?? 'nobody was tested at this level'}. Say so when the user asks which model is best.` : c.pick ? `The app takes ${c.pick.id}: ${c.pick.why}.${c.pick.note ? ` Honest: ${c.pick.note}.` : ''}${c.pick.offer ? ` ${c.pick.offer.why}: offer it when the user wants the best and has the time.` : ''}` : `No test says who is best at this, so ${o.using} does it.`,
    ...(o.hand ? [] : ['You may take another one with pick_model when you have a reason; say that reason.']),
  ].join('\n');
}

/** The line the user sees: which model, which work, why. Short: it must fit a phone. */
export const choiceLine = (p: WorkBest, using = p.id) => {
  const { row, slower: s } = p;
  // R318: "X for hard coding: 100%, 58 tokens/s (Y also has 100% but is 6x slower)".
  const short = `${pickName(p.id)} for ${p.level} ${WORKS[p.work].label}: ${p.learned ? `as good in ${row.real?.good} real jobs` : `${row.score}%`}, ${pace(row)}${s ? ` (${pickName(s.id)} ${p.learned ? 'has' : 'also has'} ${s.score}% but is ${timesSlower(s, row)}x slower)` : ''}`;
  return `🏅 ${p.known ? short : p.id === using ? p.why : `${pickName(using)} for this ${p.level} ${WORKS[p.work].noun}: your present choice`}${p.note ? ` (${p.note})` : ''}`;
};
const pace = (r: Row) => (r.tps ? `${r.tps < 10 ? Math.round(r.tps * 10) / 10 : Math.round(r.tps)} tokens/s` : 'speed not measured');
const timesSlower = (slow: Row, fast: Row) => Math.round(slow.ms / Math.max(1, fast.ms));
/** R318: unsure, so the fast one goes first. */
export const tryLine = (p: WorkBest) => `🏅 Trying ${pickName(p.tryFirst!.id)} first for ${p.level} ${WORKS[p.work].label}: ${p.tryFirst!.score}%, ${pace(p.tryFirst!)} (${pickName(p.id)} has ${p.row.score}% but is ${timesSlower(p.row, p.tryFirst!)}x slower). The result is measured.`;

/** R318: how a try ended. `first` = the fast one's measured score, `second` = the better one's (undefined: it did not run or was not measured). */
export function tryResult(o: { fast: string; better: string; first: number; second?: number; ran: boolean; /** It kept getting one part wrong: any gain counts. */ stuck?: boolean }): { tried?: 'good' | 'worse'; keep: 'fast' | 'better'; line: string } {
  const [f, b] = [pickName(o.fast), pickName(o.better)];
  if (!o.ran) {
    const right = o.first >= FULLY_RIGHT;
    return { ...(right && { tried: 'good' as const }), keep: 'fast', line: `🏅 Tried ${f} (fast): ${right ? `measured right, so ${b} was not needed` : `${Math.round(o.first)}% measured; ${b} did not run`}` };
  }
  if (o.second === undefined) return { keep: 'fast', line: `🏅 Tried ${f} (fast) and ${b}: the result of ${b} was not measured, ${f}'s kept` };
  const worse = o.second - o.first > (o.stuck ? 0 : SAME_POINTS);
  const keep = o.second > o.first ? 'better' : 'fast';
  return { tried: worse ? 'worse' : 'good', keep, line: worse ? `🏅 Tried ${f} (fast) and ${b}: ${b} was better (${Math.round(o.second)}% against ${Math.round(o.first)}%), kept` : `🏅 Tried ${f} (fast) and ${b}: ${f} was as good, ${keep === 'fast' ? 'kept' : 'the last version kept'}` };
}
export const checkLine = (p: WorkBest) => `🏅 ${pickName(p.id)} checks: ${p.known ? `${p.row.right} of ${p.row.asked} ${p.level} jobs right in 3D checking` : `not tested at ${p.level} 3D checking`}`;

export interface Ranked {
  id: string;
  /** Share of everything that was measured at these levels, 0..100; undefined = nothing ran. */
  pct?: number;
  right: number;
  asked: number;
  /** Every job of every level ran. */
  known: boolean;
  levels: { level: PickLevel; pct?: number }[];
  row: Row;
  /** R318: it cannot do this work with tools, at any of these levels. */
  out?: boolean;
}
/**
 * R312: "which model is best" got 75% slow one time and 73% fast the next: the AI weighed it anew every time. The order is
 * code's: a complete test first, then the score of the test, then the speed. (What the app takes for its own work may be a
 * faster one that is about as good: pickModel.)
 */
export function ranking(at: readonly { level: PickLevel; rows: readonly Row[] }[]): Ranked[] {
  // A level nobody was tested at says nothing about anybody.
  const used = at.filter((l) => l.rows.some((r) => r.asked));
  const ids = [...new Set(used.flatMap((l) => l.rows.map((r) => r.id)))];
  return ids
    .map((id): Ranked => {
      const mine = used.map((l) => ({ level: l.level, row: l.rows.find((r) => r.id === id) }));
      const sum = (of: (r: Row) => number) => mine.reduce((n, x) => n + (x.row ? of(x.row) : 0), 0);
      const units = sum((r) => (r.pct === undefined ? 0 : r.units));
      return {
        id,
        ...(units && { pct: Math.round(sum((r) => (r.pct ?? 0) * r.units) / units) }),
        right: sum((r) => r.right),
        asked: sum((r) => r.asked),
        known: mine.every((x) => x.row?.known),
        levels: mine.map((x) => ({ level: x.level, ...(x.row?.pct !== undefined && { pct: x.row.pct }) })),
        row: mine.find((x) => x.row)!.row!,
        ...(mine.every((x) => !x.row || isOut(x.row)) && { out: true }),
      };
    })
    .sort((a, b) => Number(!!a.out) - Number(!!b.out) || Number(b.known) - Number(a.known) || (b.pct ?? -1) - (a.pct ?? -1) || (b.row.tps ?? 0) - (a.row.tps ?? 0) || (a.id < b.id ? -1 : 1));
}

export function rankText(work: WorkKind, levels: string, list: readonly Ranked[], max = 8): string {
  const line = (r: Ranked, i: number) =>
    [
      `${i + 1}. ${r.id}: ${r.pct === undefined ? 'not tested' : `${r.pct}%, ${r.right} of ${r.asked} jobs right`}${r.levels.length > 1 ? ` (${r.levels.map((l) => `${l.level} ${l.pct === undefined ? '-' : `${l.pct}%`}`).join(', ')})` : ''}${r.known || r.pct === undefined ? '' : ' (test not complete)'}`,
      r.row.tps ? `${r.row.tps < 10 ? Math.round(r.row.tps * 10) / 10 : Math.round(r.row.tps)} tokens/s` : 'speed not measured',
      `about ${Math.max(1, Math.round(r.row.ms / 60_000))} min for a whole ${r.levels[0].level} task`,
      ...(r.row.tools ? [r.out ? `tools: no (${r.row.tools.why})` : 'tools: yes'] : []),
      ...(r.row.loaded ? ['in the card now'] : r.row.loadMs ? [`loads in ${Math.round(r.row.loadMs / 1000)} s`] : []),
      ...(r.row.real ? [`real work: ${r.row.real.n} done, ${Math.round(r.row.real.avg)}% on average`] : []),
      ...(r.row.at ? [`tested ${r.row.at.slice(0, 10)}`] : []),
    ].join('; ');
  return [
    `RANKING for ${WORKS[work].label}, Model test, ${levels} (made by code: ${WORKS[work].tools ? 'who can use tools first, then ' : ''}a complete test first, then the score, then the speed):`,
    ...list.slice(0, max).map(line),
    `${list[0].pct === undefined ? 'None of them was tested, so nobody can be called the best: say so.' : `The best is number 1, ${list[0].id}${list[0].known ? '' : ', although its test is not complete: say that'}. Keep this order, give its score and its speed, and explain it in your own words. A faster one lower in the list is faster, not better: name it as that, with both scores, when speed matters to the user.`}`,
  ].join('\n');
}

export function bestModelTool(look: (work: WorkKind, level: PickLevel) => Promise<WorkChoice>): AgentTool {
  return {
    def: {
      type: 'function',
      function: {
        name: 'best_model_for',
        description: 'Which installed model is best for a kind of work, by the Model test: the ranking (best score first, code made it) with score, jobs right, speed, load time, real work and test date. Use it to answer "which model is good for this?" and before you say one model is better than another.',
        parameters: {
          type: 'object',
          properties: {
            work: { type: 'string', enum: WORK_KINDS, description: WORK_KINDS.map((w) => `${w} = ${WORKS[w].label}`).join(', ') },
            level: { type: 'string', enum: PICK_LEVELS, description: 'Only when the user asks about easy, normal or hard work. Left out = all levels together, the answer to "which one is best".' },
          },
          required: ['work'],
        },
      },
    },
    label: (a) => `Looking up the best model for ${WORKS[a.work as WorkKind]?.label ?? 'this work'}`,
    run: async (a) => {
      const work = a.work as WorkKind;
      if (!WORK_KINDS.includes(work)) throw new Error(`work must be one of ${WORK_KINDS.join(', ')}`);
      const levels = PICK_LEVELS.includes(a.level as PickLevel) ? [a.level as PickLevel] : PICK_LEVELS;
      const list = ranking(await Promise.all(levels.map(async (level) => ({ level, rows: (await look(work, level)).rows }))));
      if (!list.length) return { text: `No installed model that the app may choose was tested for ${WORKS[work].label}. Say that honestly: Model test (menu) can test them.`, nothing: true };
      return { text: rankText(work, levels.length > 1 ? 'all levels together' : `${levels[0]} level`, list), nothing: true };
    },
  };
}
