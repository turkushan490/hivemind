// R176: the night in one glance, for the top of the Model test page: what last night did ("3 models tested, agent test
// 22 of 40"), how many models still have something never tested and about how many nights that takes, and tonight's times
// (the Model test's part and the agent test's part of the window). R306: the questions about
// models that failed, the ones that are off, and those with a newer test.
import type { User } from '../api/auth.js';
import { now as clockNow } from '../clock.js';
import { db } from '../db/index.js';
import { agentEvalNightly, agentLastNight, type AgentNight } from './agentEval.js';
import { benchWindow } from './benchWindow.js';
import { benchPart, getBench, listModels, nightlyBenchOn, newerTest, nightOf, nightTime, nightTodo, refreshAgentReserve } from './modelBench.js';
import { nightMarks } from './nightMarks.js';
import { nightModelMs, nightsFor } from './nightPlan.js';

export interface NightReport {
  /** The night that ended last (or is going now), as nightOf gives it. */
  night: string;
  /** false: no night was written down yet (an older version ran), so nothing can be said about last night. */
  known: boolean;
  /** What the nightly Model test did in that night (missing: it did not run). */
  bench?: { tested: number; at: string; nothing?: true };
  /** What the agent test did in that night (missing: it did not run). */
  agent?: AgentNight;
  /** Models without a result, or with kinds of test never done for them. */
  left: number;
  /** R306: tested models a newer test could do better: only by hand. */
  /** Models with something to fill up by hand ("Test what is missing"). */
  missing: number;
  newer: { model: string; why: string }[];
  /** R306: failed or not finished: test it again? */
  ask: { model: string; why: string }[];
  /** R306: off for the night. */
  off: string[];
  /** About how many nights the models left take (null: no time for the Model test in the window). */
  nightsLeft: number | null;
  tonight: {
    from: string;
    to: string;
    /** Inside the window now. */
    open: boolean;
    /** When the Model test's part ends and the agent test's begins (ISO). */
    testsEnd: string;
    /** The same as "HH:MM", the server's clock. */
    testsEndText: string;
    agentMin: number;
    /** R306: the most minutes one model gets. */
    modelMin: number;
    benchOn: boolean;
    agentOn: boolean;
  };
}

let cache: { at: number; stamps: Record<string, string>; sizes: Record<string, number> } | undefined;
const CACHE_MS = 5 * 60_000;

/** What is left and its estimates, as the nightly run sees it (the first admin's list, cached 5 minutes). */
async function counts(): Promise<{ left: number; missing: number; newer: { model: string; why: string }[]; estimates: number[] }> {
  if (!cache || Date.now() - cache.at >= CACHE_MS) {
    const owner = db.prepare("SELECT id, username, role FROM users WHERE role = 'admin' ORDER BY created_at LIMIT 1").get() as User | undefined;
    const l = owner && (await listModels(owner).catch(() => undefined));
    cache = { at: Date.now(), stamps: l?.stamps ?? {}, sizes: l?.sizes ?? {} };
  }
  const { stamps, sizes } = cache;
  const { results, resume, nightKept } = getBench();
  const size = (m: string) => sizes[m] || Number(stamps[m]?.split('|')[0]) || Infinity;
  const time = nightTime(results, size, { ...nightKept, ...resume?.partial });
  const todo = nightTodo(stamps, results, time, size).models;
  return { left: todo.length, missing: nightTodo(stamps, results, time, size, true).models.length, newer: newerTest(stamps, results), estimates: todo.map(time) };
}

export async function nightReport(): Promise<NightReport> {
  const t = clockNow();
  await refreshAgentReserve();
  const w = benchWindow(t);
  const p = benchPart(t);
  // The last night that began: tonight's when the window is open, else the one before the next opening.
  const lastOpen = w.open && w.openedAt ? w.openedAt : new Date(w.nextOpen.getTime() - 24 * 3600_000);
  const night = nightOf(lastOpen);
  const st = getBench();
  const agent = agentLastNight();
  const c = await counts();
  const marks = Object.entries(nightMarks());
  const partMs = p.lengthMs;
  return {
    night,
    known: !!st.nightly?.night || !!agent,
    ...(st.nightly && st.nightly.night === night && { bench: { tested: st.nightly.tested.length, at: st.nightly.at, ...(st.nightly.nothing && { nothing: true as const }) } }),
    ...(agent && agent.night === night && { agent }),
    left: c.left,
    missing: c.missing,
    newer: c.newer,
    ask: marks.flatMap(([model, m]) => (m.ask ? [{ model, why: m.ask.why }] : [])),
    off: marks.filter(([, m]) => m.off).map(([model]) => model),
    nightsLeft: nightsFor(c.estimates, partMs),
    tonight: {
      from: w.from,
      to: w.to,
      open: w.open,
      testsEnd: p.endsAt.toISOString(),
      testsEndText: `${String(p.endsAt.getHours()).padStart(2, '0')}:${String(p.endsAt.getMinutes()).padStart(2, '0')}`,
      agentMin: Math.round((w.lengthMin * 60_000 - p.lengthMs) / 60_000),
      modelMin: Math.round(nightModelMs(partMs) / 60_000),
      benchOn: nightlyBenchOn(),
      agentOn: agentEvalNightly(),
    },
  };
}

/** Tests: forget the cached counts. */
export const resetNightReport = () => (cache = undefined);
