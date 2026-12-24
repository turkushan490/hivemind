// How long each step of a chat turn took (from the times the server stamps on its events), a running timer for the
// step in progress, the turn's timing summary, and a picture's verdict under the picture.
import type { ChatEvent, PictureVerdictEvent, TurnTiming } from '@hivemind/shared';
import { fmtDuration, isUnsure, laneOf } from '@hivemind/shared';
import { useEffect, useState } from 'react';
import { elapsedSince } from './turnLife';

/** The time now, updated every `everyMs` (relative times and running timers stay current); false: not updated. */
export function useNow(everyMs: number | false = 1000): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!everyMs) return;
    const t = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(t);
  }, [everyMs]);
  return now;
}

const ago = (ms: number) => {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s ago`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`;
};

const clockOf = (t: number) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

/** "3.2 s · finished 00:41:07 · 2 min ago", or a running timer ("⏱ 12 s…") while the step is in progress. */
export function stepTimeText(start: number | undefined, end: number | undefined, now: number, running: boolean): string {
  if (start === undefined) return '';
  // Server times vs the browser clock: never a negative timer ("⏱ -1.5 s" while loading).
  if (end === undefined) return running ? `⏱ ${fmtDuration(elapsedSince(start, now))}…` : '';
  return `${fmtDuration(Math.max(0, end - start))} · finished ${clockOf(end)} · ${ago(elapsedSince(end, now))}`;
}

export function StepTime({ start, end, running, now }: { start?: number; end?: number; running?: boolean; now: number }) {
  const t = stepTimeText(start, end, now, !!running);
  return t ? <span className="ml-1 tabular-nums text-[10px] text-slate-500">{t}</span> : null;
}

/**
 * When each event's step began and ended: the server's startedAt/endedAt when saved; while live, a step ends when the
 * next step of its chain begins (laneOf). Keyed by the event object.
 */
export function stepTimes(events: ChatEvent[]): Map<ChatEvent, { start?: number; end?: number }> {
  const out = new Map<ChatEvent, { start?: number; end?: number }>();
  const open = new Map<string, ChatEvent>();
  for (const e of events) {
    if (e.at === undefined) continue;
    const lane = laneOf(e);
    if (lane) {
      const prev = open.get(lane);
      if (prev && !out.get(prev)?.end) out.set(prev, { ...out.get(prev), end: e.at });
      open.set(lane, e);
    }
    out.set(e, { start: e.startedAt ?? e.at, ...(e.endedAt !== undefined && { end: e.endedAt }) });
    if (e.type === 'done' || e.type === 'error' || e.type === 'timing') for (const p of open.values()) if (!out.get(p)?.end) out.set(p, { ...out.get(p), end: e.at });
  }
  return out;
}

/** The turn's timing at its end: total, per phase, the biggest wait. */
export function TimingSummary({ timing }: { timing: TurnTiming }) {
  return (
    <div className="text-[11px] text-slate-500">
      ⏱ {fmtDuration(timing.totalMs)} in total
      {timing.phases.length > 0 && ` · ${timing.phases.slice(0, 6).map((p) => `${p.phase} ${fmtDuration(p.ms)}`).join(' · ')}`}
      {timing.biggestWait && <span className="text-amber-300/70"> · biggest wait: {timing.biggestWait.what} ({fmtDuration(timing.biggestWait.ms)})</span>}
    </div>
  );
}

/** Under a picture: score, ✓ good / ✗ wrong / ? doubt, what is wrong, and what it changes for the next try. */
export function VerdictLine({ v }: { v: PictureVerdictEvent }) {
  const mark = v.disagree ? '?' : v.ok === true ? '✓' : v.ok === false ? '✗' : '?';
  const tone = v.disagree || v.ok === undefined ? 'text-amber-300' : v.ok ? 'text-emerald-300' : 'text-red-300';
  const word = v.disagree ? 'doubt' : v.ok === true ? 'good' : v.ok === false ? 'wrong' : isUnsure(v) ? 'not sure' : 'not checked';
  return (
    <div className={`px-1 py-0.5 text-left text-[10px] leading-snug ${tone}`} title={v.seen ? `The checker sees: ${v.seen}` : undefined}>
      <span className="font-semibold">
        {mark} {word}
        {v.score !== undefined && ` · ${v.score}%`}
      </span>
      {v.disagree && <span> · the vision model says it is right, the score is low</span>}
      {v.problems.length > 0 && <span> · {v.problems.join('; ')}</span>}
      {v.next && <span className="text-slate-400"> → {v.next}</span>}
    </div>
  );
}
