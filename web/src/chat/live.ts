// R164: the live view of a turn, worked out from its events (pure, so it is easy to test): what each stream (the main
// agent, each job, each helper) typed, which step a piece of code belongs to, a running step's own log, and the last
// sign of life. The components in LiveStream.tsx only draw this.
import type { ChatEvent, LiveKind } from '@hivemind/shared';
import { fmtDuration, liveStreamName } from '@hivemind/shared';

export interface Seg {
  kind: LiveKind;
  text: string;
  file?: string;
  tool?: string;
  cut?: boolean;
}

export interface Stream {
  key: string;
  name: string;
  segs: Seg[];
  /** When it last got text (ms), when known. */
  lastAt?: number;
}

/** The stream a tool step belongs to: "Job 2 · write_file …" → job2, "Job 1 · Helper 2 of 3: …" → job1.helper2. */
export function streamOfTool(name: string): string {
  const job = /^Job (\d+) · /.exec(name);
  const rest = job ? name.slice(job[0].length) : name;
  const helper = /^Helper (\d+) of \d+/.exec(rest);
  const base = job ? `job${job[1]}` : 'main';
  return helper ? (job ? `${base}.helper${helper[1]}` : `helper${helper[1]}`) : base;
}

export const isHelperStep = (name: string) => /^(Job \d+ · )?Helper \d+ of \d+/.test(name);

const push = (segs: Seg[], s: Seg) => {
  const last = segs[segs.length - 1];
  if (last && last.kind === s.kind && last.file === s.file && last.tool === s.tool && !s.cut) last.text += s.text;
  else segs.push({ ...s });
};

/**
 * Every stream that typed something, in the order they started. The main stream is the main agent's thinking and words
 * (token/thinking events) plus the code of its tool calls; the others come from live events only.
 */
export function liveStreams(events: ChatEvent[]): Stream[] {
  const by = new Map<string, Stream>();
  const get = (key: string) => {
    let s = by.get(key);
    if (!s) by.set(key, (s = { key, name: liveStreamName(key), segs: [] }));
    return s;
  };
  for (const ev of events) {
    if (ev.type === 'token' || ev.type === 'thinking') {
      if (!ev.text) continue;
      push(get('main').segs, { kind: ev.type === 'token' ? 'text' : 'thinking', text: ev.text });
    } else if (ev.type === 'redo') {
      // The answer so far is written again: its old words go (the code it typed stays).
      const s = by.get('main');
      if (s) s.segs = s.segs.filter((x) => x.kind === 'code');
    } else if (ev.type === 'live') {
      const s = get(ev.stream);
      push(s.segs, { kind: ev.kind, text: ev.text, ...(ev.file && { file: ev.file }), ...(ev.tool && { tool: ev.tool }), ...(ev.cut && { cut: true }) });
      const t = ev.endedAt ?? ev.at;
      if (t !== undefined) s.lastAt = Math.max(s.lastAt ?? 0, t);
    }
  }
  return [...by.values()].filter((s) => s.segs.some((x) => x.text.trim()));
}

/** Lines of a text (a last line without its line break counts). */
export const lineCount = (t: string) => (t ? t.split('\n').length - (t.endsWith('\n') ? 1 : 0) : 0);

/** The row of a tool call: the nth call with this name has a row of its own. */
export const toolKey = (name: string, nth: number) => (nth > 1 ? `tool:${name}#${nth}` : `tool:${name}`);

/**
 * The code each tool step typed: a code piece belongs to the next step that starts in its stream (its tool call runs
 * once it is written). Code with no step after it yet is still being written: `pending` per stream.
 */
export function codeOfSteps(events: ChatEvent[]): { byChip: Map<string, Seg[]>; pending: Map<string, Seg[]> } {
  const byChip = new Map<string, Seg[]>();
  const waiting = new Map<string, Seg[]>();
  const starts = new Map<string, number>();
  for (const ev of events) {
    const nth = ev.type === 'tool' && ev.status === 'start' ? (starts.get(ev.name) ?? 0) + 1 : 0;
    if (ev.type === 'tool' && nth) starts.set(ev.name, nth);
    if (ev.type === 'live' && ev.kind === 'code') {
      const list = waiting.get(ev.stream) ?? [];
      push(list, { kind: 'code', text: ev.text, ...(ev.file && { file: ev.file }), ...(ev.tool && { tool: ev.tool }), ...(ev.cut && { cut: true }) });
      waiting.set(ev.stream, list);
    } else if (ev.type === 'tool' && ev.status === 'start' && !isHelperStep(ev.name)) {
      const stream = streamOfTool(ev.name);
      const list = waiting.get(stream);
      if (!list?.length) continue;
      // Several calls in one step: a piece goes to the step that names its file, else to the first one.
      const mine = list.filter((s) => !s.file || ev.name.includes(s.file) || (ev.asked ?? '').includes(s.file));
      const key = toolKey(ev.name, nth);
      byChip.set(key, [...(byChip.get(key) ?? []), ...(mine.length ? mine : list)]);
      const left = mine.length ? list.filter((s) => !mine.includes(s)) : [];
      if (left.length) waiting.set(stream, left);
      else waiting.delete(stream);
    }
  }
  return { byChip, pending: waiting };
}

/** One line of what happened, for "the last thing it did" and a job's log. */
export function eventLine(ev: ChatEvent): string | undefined {
  switch (ev.type) {
    case 'tool':
      return `${ev.status === 'start' ? '▶' : ev.status === 'error' ? '✕' : ev.nothing ? '–' : '✓'} ${ev.name}${ev.status === 'error' && ev.detail ? ` — ${ev.detail.slice(0, 160)}` : ''}`;
    case 'status':
      return ev.text;
    case 'watch':
      return `👁 ${ev.note}`;
    case 'say':
      return ev.text;
    case 'job':
      return `${ev.status === 'running' ? '▶' : ev.status === 'error' ? '✕' : '✓'} ${ev.name}${ev.detail ? ` — ${ev.detail.slice(0, 160)}` : ''}`;
    case 'live':
      return `${liveStreamName(ev.stream)} ${ev.kind === 'code' ? `wrote code${ev.file ? ` (${ev.file})` : ''}` : ev.kind === 'thinking' ? 'was thinking' : 'was writing'}`;
    case 'image':
      return `🖼 picture ${ev.name}`;
    case 'verdict':
      return `checked picture ${ev.n}`;
    default:
      return undefined;
  }
}

/** Does this event belong to job n (its steps, lines and live text)? */
export function ofJob(ev: ChatEvent, n: number): boolean {
  const tag = `Job ${n}`;
  switch (ev.type) {
    case 'tool':
      return ev.name.startsWith(`${tag} · `);
    case 'status':
      return ev.text.startsWith(`${tag}: `);
    case 'watch':
      // (A picture job's own lines start with its id: "job1: ⏱ picture 1: …".)
      return ev.note.startsWith(`${tag}: `) || ev.note.startsWith(`${tag} failed`) || ev.note.startsWith(`job${n}: `);
    case 'live':
      return ev.stream === `job${n}` || ev.stream.startsWith(`job${n}.`);
    case 'job':
      return ev.id === `job${n}`;
    default:
      return false;
  }
}

/** The same status line, also when only its numbers moved on ("… 12s", "… 17s"). */
const sameStatus = (a: string, b: string) => a.replace(/[\d,.]+/g, '') === b.replace(/[\d,.]+/g, '');

/**
 * The newest event with a time and a line: the last thing that happened (only job n's, when given). `shown`: a status
 * line that is on the screen already, so it is passed over.
 */
export function lastSign(events: ChatEvent[], job?: number, shown?: string): { what: string; at: number } | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (job !== undefined && !ofJob(ev, job)) continue;
    if (shown && ev.type === 'status' && sameStatus(ev.text, shown)) continue;
    const at = ev.type === 'live' ? (ev.endedAt ?? ev.at) : ev.at;
    if (at === undefined) continue;
    const what = eventLine(ev);
    if (what) return { what, at };
  }
  return undefined;
}

/** A job's log: its steps and lines in order, with their times. */
export function jobLog(events: ChatEvent[], n: number): { at?: number; text: string }[] {
  const out: { at?: number; text: string }[] = [];
  for (const ev of events) {
    if (ev.type === 'live' || ev.type === 'job' || !ofJob(ev, n)) continue;
    const line = eventLine(ev);
    if (!line) continue;
    const text = line.replace(new RegExp(`^Job ${n}: `), '').replace(new RegExp(`^([▶✓✕] )Job ${n} · `), '$1').replace(new RegExp(`^👁 (Job ${n}|job${n}): `), '👁 ');
    // The same status line again ("still writing… 12s", "… 17s"): only its newest.
    const prev = out[out.length - 1];
    if (ev.type === 'status' && prev && prev.text.replace(/[\d,.]+/g, '') === text.replace(/[\d,.]+/g, '')) prev.text = text;
    else out.push({ ...(ev.at !== undefined && { at: ev.at }), text });
  }
  return out;
}

/** The stream that wrote last. */
export function activeStream(streams: Stream[]): string | undefined {
  let best: Stream | undefined;
  for (const s of streams) if (!best || (s.lastAt ?? 0) >= (best.lastAt ?? 0)) best = s;
  return best?.key;
}

/** "12 s ago" / "2 min 05 s ago". */
export const ago = (ms: number) => `${fmtDuration(Math.max(0, ms))} ago`;

/** Silence longer than this is said plainly ("no sign of life for 34 s"). */
export const QUIET_MS = 20_000;

/** R297: runs whose card saw them end (a run that went on in the background sends the turn no last event). */
export const endedRuns = new Set<string>();
/** The workflow of this turn that still runs, if any: also a sign of life. */
export function runningWorkflow(events: ChatEvent[]): string | undefined {
  const last = new Map<string, Extract<ChatEvent, { type: 'workflow' }>>();
  for (const e of events) if (e.type === 'workflow') last.set(e.id, { ...e, runId: e.runId ?? last.get(e.id)?.runId });
  return [...last.values()].find((e) => e.status === 'running' && !(e.runId && endedRuns.has(e.runId)))?.name;
}

// ---- the work card ----------------------------------------------------------------------------------

export interface PlanStep {
  text: string;
  /** 'planned': a step of the plan nobody keeps a state for. */
  status: 'todo' | 'doing' | 'done' | 'dropped' | 'planned';
  start?: number;
  end?: number;
}

/** The numbered steps: the newest list, each with when it was started and finished (from the lists before it). */
export function planOf(events: ChatEvent[]): PlanStep[] {
  const seen = new Map<string, { start?: number; end?: number }>();
  let steps: PlanStep[] = [];
  let before: number | undefined;
  for (const ev of events) {
    if (ev.type !== 'plan') continue;
    for (const s of ev.steps) {
      const t = seen.get(s.text) ?? {};
      if (s.status === 'doing') ((t.start ??= ev.at), (t.end = undefined));
      // Ticked off without ever being "doing": it was worked on since the list before this one.
      else if (s.status === 'done') ((t.start ??= before), (t.end ??= ev.at));
      seen.set(s.text, t);
    }
    steps = ev.steps.map((s) => {
      const t = seen.get(s.text)!;
      return { text: s.text, status: ev.own ? s.status : 'planned', ...(t.start !== undefined && { start: t.start }), ...(t.end !== undefined && s.status === 'done' && { end: t.end }) };
    });
    if (ev.own) before = ev.at;
  }
  return steps;
}

export interface NowLine {
  what: string;
  why?: string;
  since?: number;
  /** The status line this was read from (so it is not shown a second time). */
  status?: string;
}

const low = (t: string) => t.charAt(0).toLowerCase() + t.slice(1);
/** "Thinking with X" → "thinking with X", but a name stays as it is. */
const start = (t: string) => (/^[A-Z][a-z]+\b/.test(t) ? low(t) : t);
const trimDots = (t: string) => t.replace(/[.…\s]+$/, '');

/** A status line that says it waits, loads or reads, split in what and why. */
function waitOf(text: string): { what: string; why?: string } | undefined {
  const t = trimDots(text.replace(/^(?:Job \d+: )?(?:Step \d+: )?/, '').replace(/ · [^·]* in total\s*$/, '').replace(/\s*(?:…\s*)?\d+\s?s\s*$/, ''));
  let m = /^Waiting for (\d+) background jobs?/i.exec(t);
  if (m) return { what: `waiting for ${m[1]} picture job${m[1] === '1' ? '' : 's'}`, why: 'it checks the pictures and goes on when they are ready' };
  m = /^Loading (\S+)/.exec(t);
  if (m) return { what: `loading ${m[1]}`, why: 'the model was not in memory yet' };
  m = /^(\S+) has sent nothing back for ([^—]+?) — it got (~[\d.,]+ tokens)/.exec(t);
  if (m) return { what: `waiting for ${m[1]}`, why: `it has ${m[3]} to read first` };
  m = /^(\S+) (?:reads|is reading) (?:the conversation \()?(~[\d.,]+ tokens)(?: \(the tool results\))?/.exec(t);
  if (m) return { what: `${m[1]} is reading`, why: `there are ${m[2]} to read before it can write` };
  m = /^(waiting\b[^—]*?|⏳[^—]*?) — (.+)$/i.exec(t);
  if (m) return { what: start(m[1].trim()), why: trimDots(m[2].split('; ')[0]) };
  if (/^(?:waiting|⏳)/i.test(t)) return { what: start(t) };
  return undefined;
}

/**
 * The one line "now: …, because …", read from what happened: a tool that runs, a wait, or the part of its work the
 * agent is in. The reason is a fact from the events (the step it works on, what it waits for, why a step is done
 * again); when there is none, only what it does is said.
 */
export function nowLine(events: ChatEvent[]): NowLine | undefined {
  // Pictures being made right now use the same graphics card: that is why the model is not there yet.
  const jobs = new Map(events.flatMap((e) => (e.type === 'job' ? [[e.id, e] as const] : [])));
  const pics = [...jobs.values()].some((j) => j.status === 'running' && /picture|image|comfy/i.test(`${j.name} ${j.detail ?? ''}`));
  const line = nowFrom(events);
  return pics && line && /^loading\b/.test(line.what) ? { ...line, why: 'it is also making pictures on the same graphics card, so they take turns' } : line;
}

function nowFrom(events: ChatEvent[]): NowLine | undefined {
  const running = new Map<string, { n: number; at?: number }>();
  let status: { text: string; at?: number; i: number } | undefined;
  let phase: { ev: Extract<ChatEvent, { type: 'agent' }>; i: number } | undefined;
  let redo: { note: string; i: number } | undefined;
  let lastDone: { name: string; ok: boolean; i: number } | undefined;
  let startedAt = -1;
  for (const [i, ev] of events.entries()) {
    if (ev.type === 'tool') {
      const r = running.get(ev.name) ?? { n: 0 };
      if (ev.status === 'start') ((r.n += 1), (r.at = ev.at), (startedAt = i));
      else ((r.n = Math.max(0, r.n - 1)), (lastDone = { name: ev.name, ok: ev.status === 'done', i }));
      if (r.n) running.set(ev.name, r);
      else running.delete(ev.name);
    } else if (ev.type === 'status') status = { text: ev.text, ...(ev.at !== undefined && { at: ev.at }), i };
    else if (ev.type === 'agent') phase = { ev, i };
    else if (ev.type === 'redo' && ev.note) redo = { note: ev.note, i };
  }
  const steps = planOf(events);
  const n = steps.findIndex((s) => s.status === 'doing');
  const step = n >= 0 ? `step ${n + 1} is "${trimDots(steps[n].text)}"` : undefined;
  const again = redo && redo.i > (lastDone?.i ?? -1) ? trimDots(redo.note.split(' — ')[0]) : undefined;
  const wait = status && status.i > startedAt ? waitOf(status.text) : undefined;
  if (wait && status!.i > (lastDone?.i ?? -1)) return { ...wait, ...(status!.at !== undefined && { since: status!.at }), status: status!.text };
  if (running.size) {
    const names = [...running.keys()];
    const at = running.get(names[names.length - 1])!.at;
    return { what: names.length > 2 ? `${start(names[0])} and ${names.length - 1} more` : names.map(start).join(' and '), ...((step ?? again) && { why: step ?? again }), ...(at !== undefined && { since: at }) };
  }
  if (!phase) return status ? { what: start(trimDots(status.text)), ...(status.at !== undefined && { since: status.at }), status: status.text } : undefined;
  const came = lastDone && !again ? (lastDone.ok ? `"${lastDone.name}" just finished` : `"${lastDone.name}" failed`) : undefined;
  const since = phase.ev.at;
  const line = (what: string, why?: string): NowLine => ({ what, ...(why && { why }), ...(since !== undefined && { since }) });
  switch (phase.ev.phase) {
    case 'planning':
      return line('reading your message', 'it plans the steps and picks the model first');
    case 'loading':
      return line('loading the model', 'it was not in memory yet');
    case 'supervisor':
      return line('checking if the work is done', 'an answer may only end when your goal is met');
    case 'checking':
      return line('checking the answer', 'it must follow your skills');
    case 'pictures':
      return line('making the pictures', step);
    case 'finishing':
      return line('writing the last part', came);
    case 'writing':
      return line('writing', again ?? step ?? came);
    default:
      return line(phase.ev.phase === 'thinking' ? 'thinking' : 'working out the next step', again ?? came ?? step);
  }
}
