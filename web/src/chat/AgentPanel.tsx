import type { AgentPhase, ChatEvent } from '@hivemind/shared';
import { CHAT_MODES } from '@hivemind/shared';
import { fmtDuration } from '@hivemind/shared';
import { useEffect, useRef, useState } from 'react';
import { StepTime, stepTimes } from './Timing';
import { StepLive, type StepRef } from './LiveStream';

const PHASE: Record<AgentPhase, { label: string; tone: string }> = {
  planning: { label: 'Reading your message', tone: 'text-sky-300' },
  loading: { label: 'Loading the model', tone: 'text-amber-300' },
  waiting: { label: 'Working out the next move', tone: 'text-sky-300' },
  thinking: { label: 'Thinking', tone: 'text-violet-300' },
  writing: { label: 'Writing', tone: 'text-emerald-300' },
  tools: { label: 'Using tools', tone: 'text-indigo-300' },
  checking: { label: 'Checking against skills', tone: 'text-sky-300' },
  pictures: { label: 'Making pictures', tone: 'text-pink-300' },
  finishing: { label: 'Finishing', tone: 'text-emerald-300' },
  supervisor: { label: 'Supervisor checking', tone: 'text-sky-300' },
};

const clock = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
};
const shortModel = (m: string) => m.split('/').slice(1).join('/') || m;

/**
 * The right-hand "Agent" panel: whether the agent is working, what it is doing right now (phase, step, the words it is
 * writing), how full its memory is, which skills and tools it uses, its background jobs and what the watchdog saw.
 */
export function AgentPanel({ events, skills }: { events: ChatEvent[] | null; skills: string[] }) {
  const active = !!events;
  const started = useRef<number>(Date.now());
  const lastChange = useRef<{ n: number; at: number }>({ n: 0, at: Date.now() });
  const [now, setNow] = useState(Date.now());
  // R164: the tool or job row that is open (the same content as its step in the chat: asked, typed, its log).
  const [open, setOpen] = useState<string | null>(null);
  useEffect(() => {
    if (!active) return;
    started.current = Date.now();
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active]);
  if (events && events.length !== lastChange.current.n) lastChange.current = { n: events.length, at: Date.now() };

  if (!events) {
    return (
      <div className="rounded-md border border-[#30363d] bg-[#161b22] px-2 py-2 text-xs text-slate-400">
        <div className="flex items-center gap-2">
          <span className="h-2.5 w-2.5 rounded-full bg-slate-600" />
          <span className="font-medium text-slate-300">Agent idle</span>
        </div>
        <p className="mt-1 text-slate-500">Waiting for your message.</p>
        {skills.length > 0 && <p className="mt-1">Skills ready: {skills.join(', ')}</p>}
      </div>
    );
  }

  const rev = [...events].reverse();
  const where = rev.find((e) => e.type === 'agent') as Extract<ChatEvent, { type: 'agent' }> | undefined;
  const status = rev.find((e) => e.type === 'status') as Extract<ChatEvent, { type: 'status' }> | undefined;
  const model = rev.find((e) => e.type === 'model') as Extract<ChatEvent, { type: 'model' }> | undefined;
  const phase = PHASE[where?.phase ?? 'planning'];
  // What it is writing right now: the newest answer words, or its thinking when it only thinks.
  const lastTool = events.map((e) => e.type).lastIndexOf('tool');
  const since = events.slice(lastTool + 1);
  const writing = since.filter((e) => e.type === 'token').map((e) => (e as { text: string }).text).join('');
  const thinking = since.filter((e) => e.type === 'thinking').map((e) => (e as { text: string }).text).join('');
  const tail = (writing.trim() ? writing : thinking).slice(-420);
  // Tools: the newest state of each, newest first.
  const tools = new Map<string, { status: string; detail?: string; link?: string; start?: number; end?: number; asked?: string }>();
  for (const e of events)
    if (e.type === 'tool')
      tools.set(e.name, {
        status: e.status,
        detail: e.detail,
        link: e.link ?? tools.get(e.name)?.link,
        start: e.status === 'start' ? e.at : (e.startedAt ?? tools.get(e.name)?.start),
        end: e.status === 'start' ? undefined : (e.endedAt ?? e.at),
        asked: e.asked ?? tools.get(e.name)?.asked,
      });
  const times = stepTimes(events);
  const jobStart = new Map<string, number>();
  for (const e of events) if (e.type === 'job' && e.at !== undefined && !jobStart.has(e.id)) jobStart.set(e.id, e.at);
  const toolList = [...tools.entries()].reverse();
  const running = toolList.filter(([, t]) => t.status === 'start').length;
  const jobs = new Map<string, Extract<ChatEvent, { type: 'job' }>>();
  for (const e of events) if (e.type === 'job') jobs.set(e.id, e);
  const watch = events.filter((e) => e.type === 'watch') as Extract<ChatEvent, { type: 'watch' }>[];
  const inUse = where?.skills?.length ? where.skills : skills;
  const quiet = now - lastChange.current.at;
  const ctx = where?.ctxUsed && where.ctxSize ? Math.min(100, Math.round((where.ctxUsed / where.ctxSize) * 100)) : undefined;
  const modeLabel = model?.mode ? CHAT_MODES.find((m) => m.id === model.mode)?.label : undefined;
  const rowButton = (key: string, label: string) => ({
    type: 'button' as const,
    'aria-expanded': open === key,
    title: `${label} — click to see what it was asked and what it typed`,
    onClick: () => setOpen(open === key ? null : key),
  });

  return (
    <div className="space-y-2 text-xs">
      <div className="rounded-md border border-emerald-700/50 bg-emerald-950/30 px-2 py-2">
        <div className="flex items-center gap-2">
          <span className="relative flex h-2.5 w-2.5">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-60" />
            <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-emerald-400" />
          </span>
          <span className="font-semibold text-emerald-200">Agent active</span>
          <span className="ml-auto tabular-nums text-slate-400">{clock(now - started.current)}</span>
        </div>
        <div className={`mt-1 font-medium ${phase.tone}`}>
          {phase.label}
          {where?.step ? ` · step ${where.step}${where.maxSteps ? ` of ${where.maxSteps}` : ''}` : ''}
          {running > 1 ? ` · ${running} tools at once` : ''}
        </div>
        {model && (
          <div className="mt-0.5 truncate text-slate-400" title={model.reason}>
            ◆ {shortModel(model.model)} {modeLabel ? `· ${modeLabel}` : ''} ({model.level})
          </div>
        )}
        {status && (
          <div className="mt-1 text-slate-300">
            {status.text}
            {status.at !== undefined && <span className="tabular-nums text-slate-500"> · ⏱ {fmtDuration(now - status.at)}</span>}
          </div>
        )}
        {quiet > 60_000 && <div className="mt-1 text-amber-300">No new output for {clock(quiet)} — the watchdog steps in at 12 minutes.</div>}
      </div>

      {tail && (
        <div>
          <div className="mb-0.5 text-[10px] uppercase tracking-wide text-slate-500">{writing.trim() ? 'Writing now' : 'Thinking now'}</div>
          <pre className={`max-h-40 overflow-hidden whitespace-pre-wrap break-words rounded-md bg-[#0d1117] p-2 font-mono text-[11px] leading-snug ${writing.trim() ? 'text-slate-300' : 'italic text-violet-300/80'}`}>
            …{tail}
            <span className="animate-pulse">▍</span>
          </pre>
        </div>
      )}

      {ctx !== undefined && (
        <div>
          <div className="mb-0.5 flex text-[10px] uppercase tracking-wide text-slate-500">
            Memory <span className="ml-auto normal-case tracking-normal">{ctx}% of {Math.round(where!.ctxSize! / 1024)}k</span>
          </div>
          <div className="h-1.5 overflow-hidden rounded bg-[#21262d]">
            <div className={`h-full ${ctx > 85 ? 'bg-red-500' : ctx > 60 ? 'bg-amber-400' : 'bg-emerald-500'}`} style={{ width: `${ctx}%` }} />
          </div>
        </div>
      )}

      <div>
        <div className="mb-0.5 text-[10px] uppercase tracking-wide text-slate-500">Skills</div>
        {inUse.length ? (
          <div className="flex flex-wrap gap-1">
            {inUse.map((s) => (
              <span key={s} className={`rounded-full border px-2 py-0.5 ${where?.phase === 'checking' ? 'animate-pulse border-sky-500/60 text-sky-200' : 'border-[#30363d] text-slate-300'}`}>
                📜 {s}
              </span>
            ))}
          </div>
        ) : (
          <p className="text-slate-500">No skills attached.</p>
        )}
      </div>

      <div>
        <div className="mb-0.5 text-[10px] uppercase tracking-wide text-slate-500">Tools ({toolList.length})</div>
        {toolList.length ? (
          <ul className="max-h-48 space-y-0.5 overflow-auto">
            {toolList.slice(0, 30).map(([name, t]) => {
              const key = `tool:${name}`;
              const step: StepRef = { key, kind: 'tool', label: name, status: t.status, ...(t.detail && { detail: t.detail }), ...(t.asked && { asked: t.asked }), ...(t.start !== undefined && { start: t.start }), ...(t.end !== undefined && { end: t.end }) };
              return (
                <li key={name} className="min-w-0 space-y-1">
                  <div className="flex items-center gap-1.5">
                    <span className={t.status === 'start' ? 'animate-pulse text-indigo-300' : t.status === 'error' ? 'text-red-300' : 'text-emerald-300'}>
                      {t.status === 'start' ? '●' : t.status === 'error' ? '✕' : '✓'}
                    </span>
                    <button {...rowButton(key, name)} className="min-w-0 truncate text-left text-slate-300 hover:text-white hover:underline">
                      {name}
                    </button>
                    {t.link && (
                      <a href={t.link} target="_blank" rel="noreferrer" className="shrink-0 text-[10px] text-indigo-300 hover:underline" title="Open what it made">
                        ↗
                      </a>
                    )}
                    {t.start !== undefined && (
                      <span className="ml-auto shrink-0 tabular-nums text-[10px] text-slate-500">{t.end !== undefined ? fmtDuration(t.end - t.start) : `⏱ ${fmtDuration(now - t.start)}`}</span>
                    )}
                  </div>
                  {open === key && <StepLive events={events} step={step} now={now} />}
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="text-slate-500">None used yet.</p>
        )}
      </div>

      {jobs.size > 0 && (
        <div>
          <div className="mb-0.5 text-[10px] uppercase tracking-wide text-slate-500">Background jobs</div>
          <ul className="space-y-0.5">
            {[...jobs.values()].map((j) => {
              const key = `job:${j.id}`;
              const start = j.startedAt ?? jobStart.get(j.id);
              const end = j.status === 'running' ? undefined : (j.endedAt ?? j.at);
              const step: StepRef = { key, kind: 'job', label: j.name, status: j.status, ...(j.detail && { detail: j.detail }), ...(start !== undefined && { start }), ...(end !== undefined && { end }) };
              return (
                <li key={j.id} className={`min-w-0 space-y-1 ${j.status === 'running' ? 'text-pink-200' : j.status === 'error' ? 'text-red-300' : 'text-emerald-300'}`}>
                  <button {...rowButton(key, j.name)} className="min-w-0 break-words text-left hover:underline">
                    {j.status === 'running' ? <span className="animate-pulse">● </span> : j.status === 'error' ? '✕ ' : '✓ '}
                    {/^Job \d+: /.test(j.name) ? '🔀' : '🖼'} {j.name}
                    {j.detail ? <span className="text-slate-500"> — {j.detail}</span> : null}
                  </button>
                  <StepTime start={start} end={end} running={j.status === 'running'} now={now} />
                  {open === key && <StepLive events={events} step={step} now={now} />}
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {watch.length > 0 && (
        <div>
          <div className="mb-0.5 text-[10px] uppercase tracking-wide text-slate-500">Watchdog</div>
          <ul className="space-y-0.5">
            {watch.slice(-5).map((w, i) => (
              <li key={i} className={w.level === 'warn' ? 'text-amber-300' : 'text-sky-300/80'}>
                👁 {w.note}
                {times.get(w) && <StepTime start={times.get(w)!.start} end={times.get(w)!.end} running now={now} />}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
