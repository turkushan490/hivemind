// Timings for every step of a chat turn: the server stamps each event as it streams (when it happened, and for a step
// how long it took once the next step began), adds an "idle" line for a silent wait after a result, and sums the turn
// up at the end. The web reads the same fields. Pure, so it is easy to test.
import type { ChatEvent, TurnTiming } from './chat.js';

/** A silent wait after a result (tool, picture, check) longer than this gets its own "idle" line. */
export const IDLE_MS = 15_000;

type Ev = ChatEvent;

/** Which chain of steps an event belongs to: a step lasts until the next step of its chain begins. */
export function laneOf(ev: Ev): string | undefined {
  switch (ev.type) {
    case 'agent':
      return 'phase';
    case 'job':
      return `job:${ev.id}`;
    case 'watch': {
      const m = /^(job\d+): /.exec(ev.note);
      return m ? `job:${m[1]}` : 'main';
    }
    case 'status':
    case 'say':
      return 'main';
    default:
      return undefined;
  }
}

const isResult = (ev: Ev) =>
  (ev.type === 'tool' && ev.status !== 'start') || (ev.type === 'job' && ev.status !== 'running') || ev.type === 'image' || ev.type === 'verdict';

const close = (open: Ev, end: number) => {
  open.startedAt ??= open.at;
  open.endedAt = end;
  open.durationMs = Math.max(0, end - (open.startedAt ?? end));
};

/** What a silent wait was spent on, from the event that ended it. */
function waitingFor(ev: Ev, model?: string): string {
  const m = model ? model.split('/').pop() : 'the model';
  if ((ev.type === 'agent' && ev.phase === 'loading') || (ev.type === 'status' && /\bload/i.test(ev.text))) return `waiting for ${m} to load`;
  if (ev.type === 'status') return `before: ${ev.text}`;
  if (ev.type === 'tool') return `${m} working out the next action (${ev.name})`;
  if (ev.type === 'model') return `switching to ${ev.model.split('/').pop()}`;
  return `waiting for ${m} to answer`;
}

/**
 * Stamps the events of one turn as they stream. stamp(ev) sets ev.at (an `at` already set, when the event happened
 * earlier than it was sent, is kept), closes the step before it in the same chain (startedAt/endedAt/durationMs), pairs
 * a tool's or job's end with its start, and returns events to send BEFORE ev (an "idle" line after a silent wait).
 */
export function createStamper(o: { idleMs?: number } = {}) {
  const idleMs = o.idleMs ?? IDLE_MS;
  const open = new Map<string, Ev>();
  const toolStarts = new Map<string, Ev[]>();
  const jobStarts = new Map<string, Ev>();
  let lastAny: number | undefined;
  let lastResult: { at: number; what: string } | undefined;
  let model: string | undefined;
  return function stamp(ev: Ev, now = Date.now()): Ev[] {
    const extra: Ev[] = [];
    const at = ev.at ?? now;
    if (ev.type === 'token' || ev.type === 'thinking' || ev.type === 'live') {
      // R164: live text is a sign of life like words are (no idle line, no step); it keeps its time for "last seen".
      if (ev.type === 'live') ev.at = at;
      lastAny = at;
      lastResult = undefined;
      return extra;
    }
    ev.at = at;
    // A silent wait after a result: nothing at all came between (no words, no steps).
    if (lastResult && lastAny === lastResult.at && at - lastResult.at >= idleMs && ev.type !== 'done' && ev.type !== 'timing') {
      const ms = at - lastResult.at;
      extra.push({ type: 'watch', level: 'info', note: `⏱ idle ${Math.round(ms / 1000)} s after ${lastResult.what}: ${waitingFor(ev, model)}`, at: lastResult.at, startedAt: lastResult.at, endedAt: at, durationMs: ms });
    }
    if (ev.type === 'model') model = ev.model;
    const lane = laneOf(ev);
    if (lane) {
      const prev = open.get(lane);
      if (prev && prev !== ev) close(prev, at);
      ev.startedAt ??= at;
      open.set(lane, ev);
      // A job's later "running" lines and its end: the job as a whole ran from its first line.
      if (ev.type === 'job') {
        const first = jobStarts.get(ev.id);
        if (!first) jobStarts.set(ev.id, ev);
        if (ev.status !== 'running') {
          ev.startedAt = first?.at ?? at;
          ev.endedAt = at;
          ev.durationMs = at - ev.startedAt;
          open.delete(lane);
        }
      }
    }
    if (ev.type === 'tool') {
      const list = toolStarts.get(ev.name) ?? [];
      if (ev.status === 'start') {
        ev.startedAt = at;
        list.push(ev);
        toolStarts.set(ev.name, list);
      } else {
        const start = list.shift();
        ev.startedAt = start?.at ?? at;
        ev.endedAt = at;
        ev.durationMs = at - ev.startedAt;
        if (start) ((start.endedAt = at), (start.durationMs = ev.durationMs));
      }
    }
    if (ev.type === 'done' || ev.type === 'error') for (const [k, p] of open) (close(p, at), open.delete(k));
    lastAny = at;
    lastResult = isResult(ev) ? { at, what: ev.type === 'tool' ? `${ev.name}` : ev.type === 'image' ? 'the picture arrived' : ev.type === 'verdict' ? `the check of picture ${ev.n}` : 'the job finished' } : undefined;
    return extra;
  };
}

/** What a step was, in a few words (for the biggest wait). */
export function stepLabel(ev: Ev): string {
  const cut = (t: string) => (t.length > 80 ? `${t.slice(0, 78)}…` : t);
  switch (ev.type) {
    case 'tool':
      return `tool ${ev.name}`;
    case 'job':
      return `job ${ev.name}`;
    case 'status':
      return cut(ev.text);
    case 'watch':
      return cut(ev.note);
    case 'say':
      return cut(ev.text);
    case 'agent':
      return ev.phase;
    default:
      return ev.type;
  }
}

/** The turn's timing summary: total, time per agent phase (and background pictures), and the biggest single wait. */
export function turnTiming(events: Ev[]): TurnTiming | undefined {
  const ats = events.map((e) => e.at).filter((x): x is number => typeof x === 'number');
  if (ats.length < 2) return undefined;
  const totalMs = Math.max(...ats) - Math.min(...ats);
  const per = new Map<string, number>();
  for (const e of events) {
    if (e.type === 'agent' && e.durationMs) per.set(e.phase, (per.get(e.phase) ?? 0) + e.durationMs);
    if (e.type === 'job' && e.status !== 'running' && e.durationMs) per.set('pictures (background)', (per.get('pictures (background)') ?? 0) + e.durationMs);
  }
  let biggest: TurnTiming['biggestWait'];
  for (const e of events) {
    if (e.type === 'agent' || e.type === 'job' || !e.durationMs) continue;
    if (e.type === 'tool' && e.status === 'start') continue;
    if (!biggest || e.durationMs > biggest.ms) biggest = { what: stepLabel(e), ms: e.durationMs };
  }
  return { totalMs, phases: [...per.entries()].map(([phase, ms]) => ({ phase, ms })).sort((a, b) => b.ms - a.ms), ...(biggest && { biggestWait: biggest }) };
}

/** 3.2 s · 41 s · 2 min 05 s */
export function fmtDuration(ms: number): string {
  if (ms < 0) ms = 0; // the browser's clock runs a little behind the server's
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)} s`;
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')} s`;
}
