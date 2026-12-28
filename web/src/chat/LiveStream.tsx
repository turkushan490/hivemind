// R164: follow the AI while it works — the "What it types now" box (in the work card) (one tab per stream that types: the main agent,
// each job, each helper) and the live content of a step that is opened (its code, its helper's text, its job's log).
// Live text is drawn as plain text, one element per piece (no markdown): a long stream stays smooth.
import type { ChatEvent } from '@hivemind/shared';
import { fmtDuration } from '@hivemind/shared';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { stepTimeText } from './Timing';
import { activeStream, ago, codeOfSteps, isHelperStep, jobLog, lastSign, lineCount, liveStreams, QUIET_MS, runningWorkflow, streamOfTool, type Seg } from './live';

const OPEN_KEY = 'hm.liveNow.open';

/** A stream's pieces: thinking dim, words plain, code monospace with its file and line count. Follows the end. */
export function LiveText({ segs, writing, className = 'max-h-56', testId }: { segs: Seg[]; writing?: boolean; className?: string; testId?: string }) {
  const box = useRef<HTMLDivElement>(null);
  const [follow, setFollow] = useState(true);
  const size = segs.reduce((n, s) => n + s.text.length, 0);
  useLayoutEffect(() => {
    const el = box.current;
    if (el && follow) el.scrollTop = el.scrollHeight;
  }, [size, follow, segs.length]);
  return (
    <div className="relative">
      <div
        ref={box}
        data-testid={testId}
        onScroll={(e) => {
          const el = e.currentTarget;
          setFollow(el.scrollHeight - el.scrollTop - el.clientHeight < 24);
        }}
        className={`${className} min-w-0 overflow-auto rounded-md bg-[#0d1117] p-2 text-[11px] leading-snug`}
      >
        {segs.map((s, i) => (
          <div key={i} className="min-w-0">
            {s.cut && <div className="mb-0.5 text-[10px] text-slate-600">… older text cut (only the newest part is kept)</div>}
            {s.kind === 'code' && (
              <div className="mb-0.5 mt-1 flex flex-wrap gap-x-2 text-[10px] text-sky-300/80 first:mt-0">
                <span className="break-all">📄 {s.file ?? s.tool ?? 'code'}</span>
                <span className="text-slate-500">
                  {lineCount(s.text)} line{lineCount(s.text) === 1 ? '' : 's'}
                  {s.tool && s.file ? ` · ${s.tool}` : ''}
                </span>
              </div>
            )}
            <div
              className={`whitespace-pre-wrap break-words ${s.kind === 'thinking' ? 'italic text-violet-300/70' : s.kind === 'code' ? 'rounded border border-[#30363d] bg-black/30 px-1.5 py-1 font-mono text-slate-200' : 'text-slate-300'}`}
            >
              {s.text}
              {writing && i === segs.length - 1 && <span className="animate-pulse">▍</span>}
            </div>
          </div>
        ))}
      </div>
      {!follow && (
        <button
          type="button"
          className="absolute bottom-1.5 right-2 rounded-full border border-indigo-500/50 bg-[#161b22] px-2 py-0.5 text-[10px] text-indigo-200 hover:bg-indigo-500/20"
          onClick={() => {
            setFollow(true);
            const el = box.current;
            if (el) el.scrollTop = el.scrollHeight;
          }}
        >
          ↓ newest
        </button>
      )}
    </div>
  );
}

/** When the turn last showed a sign of life: the newest event's time, or the moment its events last changed. */
function useLastChange(events: ChatEvent[]): number {
  const last = events[events.length - 1] as { text?: string } | undefined;
  const sig = `${events.length}:${last?.text?.length ?? 0}`;
  const ref = useRef<{ sig: string; at: number }>({ sig, at: Date.now() });
  if (ref.current.sig !== sig) ref.current = { sig, at: Date.now() };
  return ref.current.at;
}

/** "Last: ✓ write_file index.html · 4 s ago", and plainly when nothing came for a while. */
export function LastSign({ last, now, quietSince, workflow }: { last?: { what: string; at: number }; now: number; quietSince?: number; /** R297: the workflow that runs now. */ workflow?: string }) {
  const since = quietSince ?? last?.at;
  const quiet = since !== undefined ? now - since : 0;
  return (
    <div className="space-y-0.5 text-[10px]" data-testid="live-last">
      {last && (
        <div className="min-w-0 break-words text-slate-500">
          Last: <span className="text-slate-400">{last.what.slice(0, 220)}</span> · {ago(now - last.at)}
        </div>
      )}
      {quiet > QUIET_MS && (workflow ? <div className="text-slate-400">The workflow "{workflow}" is running.</div> : <div className="text-amber-300/90">No sign of life for {fmtDuration(quiet)}.</div>)}
    </div>
  );
}

/**
 * "What it types now": in the work card while a turn runs — the newest lines of the stream that writes, one
 * tab per stream (a dot on the ones writing now). Collapsible; the choice is remembered.
 */
export function LiveNowBox({ events, now, status }: { events: ChatEvent[]; now: number; /** The status line shown above the box: not said again in it. */ status?: string }) {
  const streams = useMemo(() => liveStreams(events), [events]);
  const changed = useLastChange(events);
  const [open, setOpen] = useState(() => {
    try {
      return localStorage.getItem(OPEN_KEY) !== '0';
    } catch {
      return true;
    }
  });
  const [picked, setPicked] = useState<string | null>(null);
  useEffect(() => {
    try {
      localStorage.setItem(OPEN_KEY, open ? '1' : '0');
    } catch {
      /* private mode: only for this page */
    }
  }, [open]);
  const auto = activeStream(streams);
  const shown = streams.find((s) => s.key === picked) ?? streams.find((s) => s.key === auto) ?? streams[0];
  const last = lastSign(events, undefined, status);
  const newest = lastSign(events);
  const writingNow = (key: string) => {
    const s = streams.find((x) => x.key === key);
    return s?.lastAt !== undefined ? now - s.lastAt < 3000 : key === 'main' && now - changed < 3000;
  };
  return (
    <section className="min-w-0 rounded-md border border-[#30363d] bg-[#161b22]/70 text-xs" data-testid="live-now">
      <button type="button" className="flex w-full items-center gap-2 px-2 py-1 text-left text-slate-300 hover:text-white" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <span className="relative flex h-2 w-2 shrink-0">
          <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-50" />
          <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-400" />
        </span>
        <span className="font-medium">What it types now</span>
        {!open && shown && <span className="min-w-0 truncate text-slate-500">· {shown.name}</span>}
        <span className="ml-auto text-[10px] text-slate-500">{open ? '▾' : '▸'}</span>
      </button>
      {open && (
        <div className="space-y-1.5 px-2 pb-2">
          {streams.length > 1 && (
            <div className="flex flex-wrap gap-1" role="tablist" aria-label="What each part is writing">
              {streams.map((s) => {
                const on = s.key === shown?.key;
                return (
                  <button
                    key={s.key}
                    type="button"
                    role="tab"
                    aria-selected={on}
                    onClick={() => setPicked(s.key === auto ? null : s.key)}
                    className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] ${on ? 'border-indigo-400/70 bg-indigo-500/20 text-indigo-100' : 'border-[#30363d] text-slate-400 hover:text-slate-200'}`}
                  >
                    {writingNow(s.key) && <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" aria-label="writing now" />}
                    {s.name}
                  </button>
                );
              })}
            </div>
          )}
          {shown ? <LiveText segs={shown.segs} writing={writingNow(shown.key)} className="max-h-48" testId="live-now-text" /> : <div className="text-slate-500">Nothing typed yet — the lines above say what it waits for.</div>}
          <LastSign last={last} now={now} quietSince={Math.max(changed, newest?.at ?? 0)} workflow={runningWorkflow(events)} />
        </div>
      )}
    </section>
  );
}

/** A step (chip) as the live view needs it. */
export interface StepRef {
  key: string;
  kind: 'tool' | 'workflow' | 'job';
  label: string;
  status: string;
  detail?: string;
  asked?: string;
  link?: string;
  start?: number;
  end?: number;
  /** R175: screenshots the chat's browser took in this step (file paths). */
  shots?: string[];
  /** R297: the call only answered: nothing was made or changed. */
  nothing?: boolean;
}

/**
 * What an opened step shows: its time; while it runs never only a timer — what it was asked, what it typed so far (the
 * code of a file it writes, a helper's text, a job's own log and words), the last thing it did and when.
 */
export function StepLive({ events, step, now }: { events: ChatEvent[]; step: StepRef; now: number }) {
  const running = step.status === 'start' || step.status === 'running';
  const jobN = step.kind === 'job' ? Number(/^job:job(\d+)$/.exec(step.key)?.[1] ?? NaN) : NaN;
  const isJob = Number.isFinite(jobN);
  const code = useMemo(() => codeOfSteps(events), [events]);
  const streams = useMemo(() => liveStreams(events), [events]);
  let segs: Seg[] = [];
  let log: { at?: number; text: string }[] = [];
  if (isJob) {
    log = jobLog(events, jobN);
    const mine = streams.filter((s) => s.key === `job${jobN}` || s.key.startsWith(`job${jobN}.`));
    segs = mine.flatMap((s) => (mine.length > 1 ? [{ kind: 'text' as const, text: `— ${s.name} —\n` }, ...s.segs] : s.segs));
  } else if (step.kind === 'tool' && isHelperStep(step.label)) {
    segs = streams.find((s) => s.key === streamOfTool(step.label))?.segs ?? [];
  } else if (step.key === 'writing:main') {
    segs = code.pending.get('main') ?? [];
  } else if (step.kind === 'tool') {
    segs = code.byChip.get(step.key) ?? [];
  }
  const last = running ? lastSign(events, isJob ? jobN : undefined) : undefined;
  const t0 = log[0]?.at ?? step.start;
  return (
    <div className="min-w-0 space-y-1.5 rounded-md border border-[#30363d] bg-[#0d1117] p-2 text-[11px] text-slate-300" data-testid="step-live">
      {step.start !== undefined && <div className="text-[10px] text-slate-500">{stepTimeText(step.start, step.end, now, running)}</div>}
      {step.asked && (
        <div className="min-w-0 whitespace-pre-wrap break-words">
          <span className="text-slate-500">Asked: </span>
          {step.asked}
        </div>
      )}
      {log.length > 0 && (
        <ol className="max-h-40 space-y-0.5 overflow-auto" aria-label="This job's steps">
          {log.map((l, i) => (
            <li key={i} className="flex min-w-0 gap-2">
              <span className="shrink-0 tabular-nums text-slate-600">{l.at !== undefined && t0 !== undefined ? `+${fmtDuration(l.at - t0)}` : ''}</span>
              <span className="min-w-0 break-words">{l.text}</span>
            </li>
          ))}
        </ol>
      )}
      {segs.length > 0 && <LiveText segs={segs} writing={running} className="max-h-72" testId="step-live-text" />}
      {step.detail && !(segs.length && running) && <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words text-slate-300">{step.detail}</pre>}
      {running && !segs.length && !step.asked && !log.length && <div className="text-slate-500">Nothing typed for this step yet.</div>}
      {running && <LastSign last={last} now={now} {...(!isJob && { workflow: runningWorkflow(events) })} />}
    </div>
  );
}

/** A step that types code before its tool call runs (a file being written): shown as a running step of its own. */
export function writingStep(events: ChatEvent[]): StepRef | undefined {
  const segs = codeOfSteps(events).pending.get('main');
  if (!segs?.length) return undefined;
  let from = 0;
  events.forEach((e, i) => {
    if (e.type === 'tool' && e.status === 'start' && streamOfTool(e.name) === 'main') from = i + 1;
  });
  const first = events.slice(from).find((e) => e.type === 'live' && e.stream === 'main' && e.kind === 'code');
  const s = segs[segs.length - 1];
  return { key: 'writing:main', kind: 'tool', label: `✍ Writing ${s.file ?? s.tool ?? 'a tool call'}`, status: 'start', ...(first?.at !== undefined && { start: first.at }) };
}
