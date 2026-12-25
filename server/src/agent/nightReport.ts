// R176: the night in one glance, for the top of the Model test page: what last night did ("3 models tested, agent test
// 22 of 40"), how many models still have only an old score and about how many nights that takes, and tonight's times
// (the Model test's part and the agent test's part of the window). Counts only, no model names.
import type { User } from '../api/auth.js';
import { now as clockNow } from '../clock.js';
import { db } from '../db/index.js';
import { agentEvalNightly, agentLastNight, type AgentNight } from './agentEval.js';
import { isV2 } from './benchScore.js';
import { benchWindow } from './benchWindow.js';
import { benchPart, byModel, getBench, listModels, nightlyBenchOn, nightOf, oldToRetest, refreshAgentReserve, untested } from './modelBench.js';
import { estimateMs, nightOrder, nightsFor } from './nightPlan.js';

export interface NightReport {
  /** The night that ended last (or is going now), as nightOf gives it. */
  night: string;
  /** false: no night was written down yet (an older version ran), so nothing can be said about last night. */
  known: boolean;
  /** What the nightly Model test did in that night (missing: it did not run). */
  bench?: { tested: number; at: string };
  /** What the agent test did in that night (missing: it did not run). */
  agent?: AgentNight;
  /** Models with only an old score / new or changed models that wait for their test. */
  oldLeft: number;
  freshLeft: number;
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
    benchOn: boolean;
    agentOn: boolean;
  };
}

let cache: { at: number; counts: { oldLeft: number; freshLeft: number; estimates: number[] } } | undefined;
const CACHE_MS = 5 * 60_000;

/** The models left and their estimates, as the nightly run sees them (the first admin's list), cached 5 minutes. */
async function counts(): Promise<{ oldLeft: number; freshLeft: number; estimates: number[] }> {
  const t = Date.now();
  if (cache && t - cache.at < CACHE_MS) return cache.counts;
  const owner = db.prepare("SELECT id, username, role FROM users WHERE role = 'admin' ORDER BY created_at LIMIT 1").get() as User | undefined;
  let out = { oldLeft: 0, freshLeft: 0, estimates: [] as number[] };
  if (owner) {
    try {
      const { stamps, sizes } = await listModels(owner);
      const results = getBench().results;
      const by = byModel(results);
      const fresh = untested(stamps, results);
      const old = oldToRetest(stamps, results);
      const size = (m: string) => sizes[m] || Number(stamps[m]?.split('|')[0]) || 0;
      const known = results.filter((r) => isV2(r) && !r.quick && r.totalMs > 0 && !r.error).map((r) => ({ size: r.sizeBytes, ms: r.totalMs }));
      const order = nightOrder({ fresh, old, carried: [], size: (m) => size(m) || Infinity });
      const estimates = order.map((m) => {
        const r = by.get(m);
        return estimateMs({ own: r && isV2(r) && !r.quick ? r.totalMs : undefined, size: size(m) || undefined, others: known });
      });
      out = { oldLeft: old.length, freshLeft: fresh.length, estimates };
    } catch {
      /* the counts are only shown */
    }
  }
  cache = { at: t, counts: out };
  return out;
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
  const partMs = p.lengthMs;
  return {
    night,
    known: !!st.nightly?.night || !!agent,
    ...(st.nightly && st.nightly.night === night && { bench: { tested: st.nightly.tested.length, at: st.nightly.at } }),
    ...(agent && agent.night === night && { agent }),
    oldLeft: c.oldLeft,
    freshLeft: c.freshLeft,
    nightsLeft: nightsFor(c.estimates, partMs),
    tonight: {
      from: w.from,
      to: w.to,
      open: w.open,
      testsEnd: p.endsAt.toISOString(),
      testsEndText: `${String(p.endsAt.getHours()).padStart(2, '0')}:${String(p.endsAt.getMinutes()).padStart(2, '0')}`,
      agentMin: Math.round((w.lengthMin * 60_000 - p.lengthMs) / 60_000),
      benchOn: nightlyBenchOn(),
      agentOn: agentEvalNightly(),
    },
  };
}

/** Tests: forget the cached counts. */
export const resetNightReport = () => (cache = undefined);
