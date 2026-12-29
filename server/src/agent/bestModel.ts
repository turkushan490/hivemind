// R301 F: the chat uses the Model test by itself. The choice is made in packages/shared/src/pickModel.ts (the Model test
// page uses the same function); here are the results of real 3D work, what the AI is told, and its tool best_model_for.
import { candidatesOf, type Candidate, PICK_LEVELS, type PickLevel, pickName, pickWork, type RealScores, type Row, rowsFor, tableText, type WorkBest, WORK_KINDS, type WorkKind, WORKS } from '@hivemind/shared';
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
/** One finished piece of real work with its measured score (0..100). Numbers only: nothing of the chat is kept. */
export function noteReal(model: string, work: WorkKind, level: PickLevel, score: number): void {
  if (!model || !Number.isFinite(score)) return;
  const all = realScores();
  const was = all[model]?.[work]?.[level] ?? { n: 0, avg: 0 };
  const n = Math.min(REAL_KEEP, was.n + 1);
  const avg = Math.round((was.avg + (Math.max(0, Math.min(100, score)) - was.avg) / n) * 10) / 10;
  setSetting(REAL_KEY, JSON.stringify({ ...all, [model]: { ...all[model], [work]: { ...all[model]?.[work], [level]: { n, avg } } } }));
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
export const choiceLine = (p: WorkBest, using = p.id) => `🏅 ${p.known || p.id === using ? p.why : `${pickName(using)} for this ${p.level} ${WORKS[p.work].noun}: your present choice`}${p.note ? ` (${p.note})` : ''}`;
export const checkLine = (p: WorkBest) => `🏅 ${pickName(p.id)} checks: ${p.known ? `${p.row.right} of ${p.row.asked} ${p.level} jobs right in 3D checking` : `not tested at ${p.level} 3D checking`}`;

export function bestModelTool(look: (work: WorkKind, level: PickLevel) => Promise<WorkChoice>, now: () => PickLevel): AgentTool {
  return {
    def: {
      type: 'function',
      function: {
        name: 'best_model_for',
        description: 'Which installed model is best for a kind of work, by the Model test: score at that level, jobs done of jobs asked, speed, load time, context, real work and test date, and the pick of the app with its reason. Use it to answer "which model is good for this?" and before you say one model is better than another.',
        parameters: {
          type: 'object',
          properties: {
            work: { type: 'string', enum: WORK_KINDS, description: WORK_KINDS.map((w) => `${w} = ${WORKS[w].label}`).join(', ') },
            level: { type: 'string', enum: PICK_LEVELS, description: 'How hard the task is: an original creature or a figure from pictures is hard, a plate with holes is easy. Left out = as hard as the task now.' },
          },
          required: ['work'],
        },
      },
    },
    label: (a) => `Looking up the best model for ${WORKS[a.work as WorkKind]?.label ?? 'this work'}`,
    run: async (a) => {
      const work = a.work as WorkKind;
      if (!WORK_KINDS.includes(work)) throw new Error(`work must be one of ${WORK_KINDS.join(', ')}`);
      const level = PICK_LEVELS.includes(a.level as PickLevel) ? (a.level as PickLevel) : now();
      const c = await look(work, level);
      if (!c.rows.length) return { text: `No installed model that the app may choose was tested for ${WORKS[work].label}. Say that honestly: Model test (menu) can test them.`, nothing: true };
      return {
        text: [tableText(work, level, c.rows), c.pick ? `Pick: ${c.pick.id}. ${c.pick.why}.${c.pick.note ? ` Honest: ${c.pick.note}.` : ''}${c.pick.offer ? ` ${c.pick.offer.why}.` : ''}` : 'Pick: none, no score says anything at this level.', 'A score with jobs not done does not count; scores within 5 points or one job are equally good, then the faster one wins.'].join('\n'),
        nothing: true,
      };
    },
  };
}
