// R176: how a night of tests is shared out. The Model test's window (default 05:00–09:00) has two parts:
//   1. the Model test: every model that is new, changed or only has an old score, the fastest first (R305), for as long
//      as its part lasts (no fixed number a night any more). One slow model gets a turn, not the whole night;
//   2. the agent test at the end: the time its last run took plus 20% (75 minutes when that is not known yet).
// The agent test runs every night: when the Model test's part is over it starts, whatever the Model test did.
// A model too big for the Model test's part is tested over more than one night: every finished item is kept, the
// item cut off by the end is asked again the next night.
// Pure maths only: modelBench.ts and agentEval.ts bring the facts.
import type { WindowNow } from './benchWindow.js';

/** The agent test's part when no run has been timed yet. */
export const AGENT_UNKNOWN_MS = 75 * 60_000;
/** Room on top of what the last agent test took. */
export const AGENT_MARGIN = 1.2;
/** The agent test never takes more than this share of the window: the Model test keeps a part too. */
export const AGENT_MAX_SHARE = 2 / 3;
/** A guess for one model when nothing similar was tested with the new test yet (the old guess, R145). */
export const GUESS_MS = 12 * 60_000;

/** The time kept free at the end of the window for tonight's agent test, in ms (0 = none needed tonight). */
export function agentReserve(o: { on: boolean; lastMs?: number; windowMin: number; doneTonight?: boolean }): number {
  if (!o.on || o.doneTonight) return 0;
  const want = o.lastMs && o.lastMs > 0 ? Math.round(o.lastMs * AGENT_MARGIN) : AGENT_UNKNOWN_MS;
  return Math.max(0, Math.min(want, Math.round(o.windowMin * 60_000 * AGENT_MAX_SHARE)));
}

export interface TestPart {
  /** Inside the Model test's part right now. */
  open: boolean;
  /** When the part opened (open only): the window's opening. */
  openedAt?: Date;
  /** When the Model test's part ends (open: tonight's; closed: the next one's). */
  endsAt: Date;
  /** How long the part lasts, in ms. */
  lengthMs: number;
}

/** The Model test's part of the window: from the opening to the end minus the agent test's time. */
export function testPart(w: WindowNow, reserveMs: number, t: Date): TestPart {
  const lengthMs = Math.max(0, w.lengthMin * 60_000 - reserveMs);
  const endsAt = new Date(w.closesAt.getTime() - reserveMs);
  return { open: w.open && t.getTime() < endsAt.getTime(), ...(w.open && w.openedAt && { openedAt: w.openedAt }), endsAt, lengthMs };
}

/** How long a model's test will take: its own last new-test run, else the new-test run of the model nearest in size. */
export function estimateMs(o: { size?: number; own?: number; others: { size?: number; ms: number }[]; fallback?: number }): number {
  if (o.own && o.own > 0) return o.own;
  const known = o.others.filter((x) => x.ms > 0 && x.size);
  if (o.size && known.length) {
    const near = known.reduce((a, b) => (Math.abs(Math.log(b.size! / o.size!)) < Math.abs(Math.log(a.size! / o.size!)) ? b : a));
    return near.ms;
  }
  return o.fallback && o.fallback > 0 ? o.fallback : GUESS_MS;
}

/** About how many nights the list takes (in this order), each night `partMs` long. A model longer than a night takes
 *  as many nights as it needs (its finished items are kept). Null when there is no time at all. */
export function nightsFor(estimates: number[], partMs: number): number | null {
  if (!estimates.length) return 0;
  if (partMs <= 0) return null;
  let nights = 1;
  let left = partMs;
  for (const est of estimates) {
    if (est <= left) {
      left -= est;
      continue;
    }
    if (est > partMs) {
      // A big one: it starts at a night's opening and runs over as many nights as needed.
      const more = Math.ceil(est / partMs);
      nights += left === partMs ? more - 1 : more;
      left = partMs - (est % partMs || partMs);
      continue;
    }
    nights++;
    left = partMs - est;
  }
  return nights;
}

/** R305: one model may hold the night this long while others wait; then it goes to the back (its items are kept). */
export const turnMs = (partMs: number) => Math.max(20 * 60_000, partMs / 6);

/** The order of the nightly list (R305): the fastest first, so a night always finishes something. The same time: new or
 *  changed models before those with an old score, then the smallest. */
export function nightOrder(o: { fresh: string[]; old: string[]; time: (m: string) => number; size: (m: string) => number }): string[] {
  const isNew = new Set(o.fresh);
  // Infinity - Infinity is NaN: two unknown sizes are the same.
  const by = (x: number, y: number) => (x === y ? 0 : x - y);
  return [...new Set([...o.fresh, ...o.old])].sort((a, b) => by(o.time(a), o.time(b)) || Number(isNew.has(b)) - Number(isNew.has(a)) || by(o.size(a), o.size(b)));
}
