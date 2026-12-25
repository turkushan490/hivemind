// R151: the times the Model test may run ("Only between 05:00 and 09:00"). Its own setting `models.bench.window`
// ({from, to}, server-local time, may cross midnight). R176: not set = 05:00–09:00 (it used to be the training window;
// the training window is its own setting and the two never share the GPU, see services/nightGpu.ts). The nightly
// agent test runs in the last part of these times (nightPlan.ts).
import { hhmm, minutesOf, now, validTime } from '../clock.js';
import { getSetting, setSetting } from '../db/index.js';

const KEY = 'models.bench.window';
/** R176: the test times of a new install. */
export const DEFAULT_BENCH_WINDOW = { from: '05:00', to: '09:00' } as const;

export interface BenchWindow {
  from: string;
  to: string;
  /** true = times the user set; false = the default (05:00–09:00). */
  own: boolean;
}

export function benchWindowSettings(): BenchWindow {
  try {
    const s = JSON.parse(getSetting(KEY) ?? 'null') as { from?: unknown; to?: unknown } | null;
    if (s && validTime(s.from) && validTime(s.to) && s.from !== s.to) return { from: s.from, to: s.to, own: true };
  } catch {
    /* the default */
  }
  return { ...DEFAULT_BENCH_WINDOW, own: false };
}

/** Saves the Model test's own times. Throws a plain message (statusCode 400) for times that are not right. */
export function saveBenchWindow(body: { from?: unknown; to?: unknown }): BenchWindow {
  const cur = benchWindowSettings();
  const from = body.from === undefined ? cur.from : body.from;
  const to = body.to === undefined ? cur.to : body.to;
  if (!validTime(from) || !validTime(to)) throw Object.assign(new Error('Times look like 03:00 (24-hour clock)'), { statusCode: 400 });
  if (from === to) throw Object.assign(new Error('The start and end time must not be the same'), { statusCode: 400 });
  setSetting(KEY, JSON.stringify({ from, to }));
  return benchWindowSettings();
}

/** The local time `t` ("HH:MM") on the day of `base`, plus `days`. */
function at(base: Date, t: string, days = 0): Date {
  const d = new Date(base);
  d.setDate(d.getDate() + days);
  d.setHours(Number(t.slice(0, 2)), Number(t.slice(3, 5)), 0, 0);
  return d;
}

export interface WindowNow {
  from: string;
  to: string;
  own: boolean;
  open: boolean;
  /** Minutes the window lasts (22:00-06:00 = 480). */
  lengthMin: number;
  /** When this session opened (only when open). */
  openedAt?: Date;
  /** When it closes (open), or when the next session closes (closed). */
  closesAt: Date;
  /** The next opening strictly after this moment (open: the next session's). */
  nextOpen: Date;
}

/** The window at a moment: open or not, when it closes, when it opens next. Pure maths on the given times. */
export function windowAt(w: { from: string; to: string; own?: boolean }, t: Date = now()): WindowNow {
  const m = minutesOf(hhmm(t));
  const s = minutesOf(w.from);
  const e = minutesOf(w.to);
  const cross = s > e;
  const open = cross ? m >= s || m < e : m >= s && m < e;
  const lengthMin = (e - s + 1440) % 1440;
  const nextOpen = m < s ? at(t, w.from) : at(t, w.from, 1);
  let openedAt: Date | undefined;
  let closesAt: Date;
  if (open) {
    openedAt = cross && m < e ? at(t, w.from, -1) : at(t, w.from);
    closesAt = m < e ? at(t, w.to) : at(t, w.to, 1);
  } else {
    closesAt = at(nextOpen, w.to, cross ? 1 : 0);
  }
  return { from: w.from, to: w.to, own: w.own ?? true, open, lengthMin, ...(openedAt && { openedAt }), closesAt, nextOpen };
}

/** The Model test's window right now. */
export const benchWindow = (t: Date = now()) => windowAt(benchWindowSettings(), t);
