// R306: what the owner decided about the night test per model. A model that failed, or was not finished in its time, is
// not tested again by itself: it waits with a question. Yes = once more the next night; No or Never = off for the night
// until it is switched on again.
import { getSetting, setSetting } from '../db/index.js';
import type { Benchmark } from './modelBench.js';

export interface NightMark {
  /** Off for the night. */
  off?: true;
  /** Once more, the next night. */
  again?: true;
  /** The question that waits for an answer. */
  ask?: { why: string; at: string };
  /** The kinds of test it was about (missing: all of them). */
  kinds?: Benchmark[];
}
const KEY = 'models.bench.nightMarks';

export function nightMarks(): Record<string, NightMark> {
  try {
    return JSON.parse(getSetting(KEY) || '{}') as Record<string, NightMark>;
  } catch {
    return {};
  }
}
function put(model: string, mark?: NightMark) {
  const all = nightMarks();
  if (mark) all[model] = mark;
  else delete all[model];
  setSetting(KEY, JSON.stringify(all));
}

export const askNight = (model: string, why: string, kinds?: Benchmark[]) => put(model, { ask: { why: why.slice(0, 200), at: new Date().toISOString() }, ...(kinds && { kinds }) });

export const NIGHT_ANSWERS = ['yes', 'no', 'never', 'on', 'off'] as const;
export type NightAnswer = (typeof NIGHT_ANSWERS)[number];
export function answerNight(model: string, a: NightAnswer) {
  const was = nightMarks()[model];
  if (a === 'yes' || a === 'on') {
    // Switched on again: what failed before gets its new try; a model that never failed just follows the rules.
    if (was?.ask || was?.again || was?.kinds) put(model, { again: true, ...(was.kinds?.length && { kinds: was.kinds }) });
    else put(model);
  } else put(model, { off: true, ...(was && !(was.off && !was.kinds) && { kinds: was.kinds ?? [] }) });
}
/** Tested well: no question any more. Off stays off. */
export function nightDone(model: string) {
  const was = nightMarks()[model];
  if (was) put(model, was.off ? { off: true } : undefined);
}
export const forgetNight = (model: string) => put(model);
