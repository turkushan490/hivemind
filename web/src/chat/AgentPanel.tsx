import type { AgentPhase, ChatEvent } from '@hivemind/shared';
import { CHAT_MODES } from '@hivemind/shared';
import { useEffect, useRef, useState } from 'react';
import { nowLine } from './live';
import { elapsedSince } from './turnLife';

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
 * The right-hand "Agent" panel: whether the agent is working, its phase and step, the model, how full its memory is and
 * the skills it uses. What it does (steps, tool calls, live text, watchdog) is in the turn's work card, not here again.
 */
export function AgentPanel({ events, skills }: { events: ChatEvent[] | null; skills: string[] }) {
  const active = !!events;
  const started = useRef<number>(Date.now());
  const lastChange = useRef<{ n: number; at: number }>({ n: 0, at: Date.now() });
  const [now, setNow] = useState(Date.now());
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
  const model = rev.find((e) => e.type === 'model') as Extract<ChatEvent, { type: 'model' }> | undefined;
  const phase = PHASE[where?.phase ?? 'planning'];
  const calls = events.filter((e) => e.type === 'tool' && e.status === 'start').length;
  const jobs = new Set(events.flatMap((e) => (e.type === 'job' ? [e.id] : []))).size;
  const inUse = where?.skills?.length ? where.skills : skills;
  const quiet = now - lastChange.current.at;
  // Since the message, not since this page was opened (a 48-minute answer showed "20s" after a refresh).
  const firstAt = events.find((e) => e.at !== undefined)?.at;
  const total = firstAt !== undefined ? elapsedSince(firstAt, now) : now - started.current;
  const doing = nowLine(events);
  const ctx = where?.ctxUsed && where.ctxSize ? Math.min(100, Math.round((where.ctxUsed / where.ctxSize) * 100)) : undefined;
  const modeLabel = model?.mode ? CHAT_MODES.find((m) => m.id === model.mode)?.label : undefined;

  return (
    <div className="space-y-2 text-xs">
      <div className="rounded-md border border-emerald-700/50 bg-emerald-950/30 px-2 py-2">
        <div className="flex items-center gap-2">
          <span className="relative flex h-2.5 w-2.5">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-60" />
            <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-emerald-400" />
          </span>
          <span className="font-semibold text-emerald-200">Agent active</span>
          <span className="ml-auto tabular-nums text-slate-400">{clock(total)} in total</span>
        </div>
        <div className={`mt-1 font-medium ${phase.tone}`}>
          {phase.label}
          {where?.step ? ` · step ${where.step}${where.maxSteps ? ` of ${where.maxSteps}` : ''}` : ''}
        </div>
        {doing && (
          <div className="mt-0.5 break-words text-slate-200" data-testid="agent-now">
            {doing.what}
            {doing.since !== undefined && <span className="tabular-nums text-slate-400"> · {clock(elapsedSince(doing.since, now))}</span>}
            {doing.why && <div className="text-slate-400">because {doing.why}</div>}
          </div>
        )}
        {model && (
          <div className="mt-0.5 truncate text-slate-400" title={model.reason}>
            ◆ {shortModel(model.model)} {modeLabel ? `· ${modeLabel}` : ''} ({model.level})
          </div>
        )}
        {(calls > 0 || jobs > 0) && (
          <div className="mt-0.5 text-slate-500">
            {[calls && `${calls} tool call${calls === 1 ? '' : 's'}`, jobs && `${jobs} job${jobs === 1 ? '' : 's'}`].filter(Boolean).join(' · ')} — see the work card in the chat
          </div>
        )}
        {quiet > 60_000 && <div className="mt-1 text-amber-300">No new output for {clock(quiet)} — the watchdog steps in at 12 minutes.</div>}
      </div>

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
    </div>
  );
}
