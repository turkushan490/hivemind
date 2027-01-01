// R333: "No night work today": one button for when the owner is still up (or other AIs need the cards). Everything that
// works by the clock stops at once and stays away until the next noon; then it is normal again by itself. Kept in the
// settings, so an update or a restart in the night does not bring the night work back.
import { agentEvalNightly } from '../agent/agentEval.js';
import { benchWindowSettings, windowAt } from '../agent/benchWindow.js';
import { getHiveTest, nightSetting, stopHiveTest } from '../agent/hiveTest.js';
import { nightlyBenchOn } from '../agent/modelBench.js';
import { hhmm, minutesOf, now } from '../clock.js';
import { db, getSetting, setSetting } from '../db/index.js';
import { trainingWindow } from '../lab/window.js';
import { nightlyTimes } from './nightlyMemory.js';
import { nightSettings } from './nightWork.js';
import { nightOffUntil, setNightOffUntil } from './personFirst.js';

const KEY = 'night.offUntil';
/** The button shows this long before the first night job. */
const SOON_MS = 2 * 3600_000;

/** At start-up: what was chosen before the restart. */
export const loadNightOff = () => setNightOffUntil(Number(getSetting(KEY)) || 0);

/** On = no night work until the next 12:00 (the night belongs to the day before, like nightWork.nightOf). */
export function setNightOff(on: boolean): NightNow {
  const noon = new Date(now());
  if (noon.getHours() >= 12) noon.setDate(noon.getDate() + 1);
  noon.setHours(12, 0, 0, 0);
  const until = on ? noon.getTime() : 0;
  setSetting(KEY, String(until));
  setNightOffUntil(until);
  if (on) stopHiveTest(); // started by hand it would only wait until noon
  return nightNow();
}

/** "HH:MM" plus minutes, round the clock. */
const plus = (t: string, min: number) => {
  const m = (minutesOf(t) + min) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
};
const hour = (h: number) => `${String(h % 24).padStart(2, '0')}:00`;

/** The night jobs that are switched on, with their times. HiveBot's short nightly tidy-up is not worth a button. */
function planned(): { name: string; from: string; to: string }[] {
  const bench = benchWindowSettings();
  const train = trainingWindow();
  const work = nightSettings();
  const test = nightSetting();
  return [
    ...(nightlyBenchOn() || agentEvalNightly() ? [{ name: 'Model test', from: bench.from, to: bench.to }] : []),
    ...(test.on ? [{ name: 'Test HiveMind', from: test.time, to: plus(test.time, 180) }] : []),
    ...(db.prepare("SELECT 1 FROM lab_trains WHERE state = 'queued' LIMIT 1").get() ? [{ name: 'training', from: train.start, to: train.end }] : []),
    ...(work.enabled && work.fromHour !== work.toHour % 24 ? [{ name: 'Night work', from: hour(work.fromHour), to: hour(work.toHour) }] : []),
    ...nightlyTimes().map((t) => ({ name: 'the memory run', from: t, to: plus(t, 60) })),
  ];
}

export interface NightNow {
  /** Is there something to click now: night work goes on or starts within two hours, or it is switched off. */
  show: boolean;
  /** "HH:MM" until which it is off. */
  off?: string;
  /** The job that is on, or comes first, and when ("HH:MM", only when it has not begun). */
  job?: string;
  startsAt?: string;
}

export function nightNow(): NightNow {
  const until = nightOffUntil();
  if (until) return { show: true, off: hhmm(new Date(until)) };
  if (getHiveTest().running) return { show: true, job: 'Test HiveMind' };
  const t = now();
  const all = planned().map((j) => ({ ...j, w: windowAt(j, t) }));
  const open = all.find((j) => j.w.open);
  if (open) return { show: true, job: open.name };
  const next = all.sort((a, b) => a.w.nextOpen.getTime() - b.w.nextOpen.getTime())[0];
  return next && next.w.nextOpen.getTime() - t.getTime() <= SOON_MS ? { show: true, job: next.name, startsAt: next.from } : { show: false };
}
