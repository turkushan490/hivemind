// One work card per turn: the numbered steps with their state and time, one line "now: …, because …", a row for every
// tool call, what is typed right now (the live box), and the watchdog and supervisor lines folded away.
// Everything the turn does is shown here once; the text outside the card is the answer.
import type { ChatEvent } from '@hivemind/shared';
import { fmtDuration } from '@hivemind/shared';
import { useMemo, useState } from 'react';
import { fileUrl } from '../components/AnswerView';
import { LiveNowBox, StepLive, type StepRef } from './LiveStream';
import { nowLine, planOf, type PlanStep } from './live';
import { StepTime, stepTimes, stepTimeText } from './Timing';
import { elapsedSince } from './turnLife';
import { WorkflowLive, workflowRuns } from './WorkflowLive';

const ROW_TONE: Record<string, string> = {
  start: 'text-indigo-200',
  running: 'text-indigo-200',
  done: 'text-slate-300',
  made: 'text-slate-300',
  error: 'text-red-200',
};
const isRunning = (status: string) => status === 'start' || status === 'running';

const STEP_LOOK: Record<PlanStep['status'], { mark: string; word: string; cls: string }> = {
  todo: { mark: '○', word: 'to do', cls: 'text-slate-400' },
  doing: { mark: '●', word: 'doing', cls: 'text-indigo-200' },
  done: { mark: '✓', word: 'done', cls: 'text-emerald-300' },
  dropped: { mark: '–', word: 'left out', cls: 'text-slate-500 line-through' },
  planned: { mark: '', word: 'planned', cls: 'text-slate-300' },
};

function Steps({ steps, live, now }: { steps: PlanStep[]; live?: boolean; now: number }) {
  return (
    <ol className="space-y-0.5" aria-label="The steps" data-testid="work-steps">
      {steps.map((s, i) => {
        const look = STEP_LOOK[s.status];
        const running = !!live && s.status === 'doing';
        return (
          <li key={`${i}-${s.text}`} className="flex min-w-0 items-baseline gap-1.5" data-state={s.status}>
            <span className="w-5 shrink-0 text-right tabular-nums text-slate-500">{i + 1}.</span>
            <span className={`min-w-0 flex-1 break-words ${look.cls}`}>
              {look.mark && (
                <span className={running ? 'animate-pulse' : ''} role="img" aria-label={look.word}>
                  {look.mark}{' '}
                </span>
              )}
              {s.text}
            </span>
            {s.start !== undefined && (s.end !== undefined || running) && (
              <span className="shrink-0 tabular-nums text-[10px] text-slate-500">{fmtDuration(s.end !== undefined ? s.end - s.start : elapsedSince(s.start, now))}</span>
            )}
          </li>
        );
      })}
    </ol>
  );
}

/** One tool call, workflow or job. Opens to what it was asked, what it typed and what came out. */
function Row({ c, open, onToggle, events, now }: { c: StepRef; open: boolean; onToggle: () => void; events: ChatEvent[]; now: number }) {
  const running = isRunning(c.status);
  const canOpen = c.kind !== 'workflow' && (!!c.detail || !!c.asked || running || c.start !== undefined);
  return (
    <li className="min-w-0 space-y-1">
      <div
        role={canOpen ? 'button' : undefined}
        tabIndex={canOpen ? 0 : undefined}
        aria-expanded={canOpen ? open : undefined}
        data-testid="step-chip"
        onClick={canOpen ? onToggle : undefined}
        onKeyDown={
          canOpen
            ? (e) => {
                if (e.key !== 'Enter' && e.key !== ' ') return;
                e.preventDefault();
                onToggle();
              }
            : undefined
        }
        title={`${canOpen ? 'Click to see what this step did' : (c.detail ?? '')}${c.start !== undefined ? `\n${stepTimeText(c.start, c.end, now, running)}` : ''}`}
        className={`flex min-w-0 items-baseline gap-1.5 rounded px-1 py-0.5 ${ROW_TONE[c.status] ?? 'text-slate-300'} ${canOpen ? 'cursor-pointer hover:bg-[#21262d]' : ''} ${open ? 'bg-[#21262d]' : ''}`}
      >
        <span className="min-w-0 flex-1 break-words">
          {c.kind === 'workflow' ? '⚙️ ' : c.kind === 'job' ? '' : '🛠️ '}
          {c.link ? (
            <a href={c.link} target="_blank" rel="noreferrer" className="underline decoration-dotted hover:text-white" onClick={(e) => e.stopPropagation()}>
              {c.label}
            </a>
          ) : (
            c.label
          )}
          {running ? <span className="animate-pulse">…</span> : c.status === 'error' ? <span className="line-clamp-2 text-red-300">✕ {c.detail ?? 'failed'}</span> : c.nothing ? <span className="text-slate-500"> – nothing done yet</span> : <span className="text-emerald-300"> ✓</span>}
        </span>
        {c.start !== undefined && (c.end !== undefined || running) && (
          <span className="shrink-0 tabular-nums text-[10px] text-slate-500">{c.end !== undefined ? fmtDuration(c.end - c.start) : `⏱ ${fmtDuration(elapsedSince(c.start, now))}`}</span>
        )}
        {canOpen && <span className="shrink-0 text-[10px] text-slate-500">{open ? '▾' : '▸'}</span>}
      </div>
      {!!c.shots?.length && (
        <div className="flex flex-wrap gap-1 pl-5" data-testid="step-shots" aria-label="Screenshots of this step">
          {c.shots.map((p) => (
            <a key={p} href={fileUrl(p)} target="_blank" rel="noreferrer" title="Open the screenshot">
              <img src={fileUrl(p)} alt="Screenshot" loading="lazy" className="h-16 w-24 rounded border border-[#30363d] bg-black object-cover object-top hover:opacity-90" />
            </a>
          ))}
        </div>
      )}
      {open && <StepLive events={events} step={c} now={now} />}
    </li>
  );
}

export interface CardNotice {
  kind: 'loop' | 'redo' | 'watch' | 'supervisor';
  text: string;
  ok?: boolean;
  ev?: ChatEvent;
}
const NOTICE: Record<CardNotice['kind'], string> = { loop: '↻ ', redo: '↻ Writing it again: ', watch: '👁 Watchdog: ', supervisor: '🧭 Supervisor: ' };

function Folded({ notices, events, live, now }: { notices: CardNotice[]; events: ChatEvent[]; live?: boolean; now: number }) {
  const [open, setOpen] = useState(false);
  const times = useMemo(() => (open ? stepTimes(events) : undefined), [events, open]);
  const warnings = notices.filter((n) => (n.kind === 'watch' || n.kind === 'supervisor') && !n.ok).length;
  return (
    <div data-testid="work-notes">
      <button type="button" className="rounded px-1 py-0.5 text-left text-slate-500 hover:bg-[#21262d] hover:text-slate-300" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? '▾' : '▸'} Watchdog and supervisor ({notices.length}
        {warnings > 0 && <span className="text-amber-300/80">, {warnings === 1 ? '1 warning' : `${warnings} warnings`}</span>})
      </button>
      {open && (
        <ul className="mt-0.5 max-h-64 space-y-0.5 overflow-auto border-l border-[#30363d] pl-2">
          {notices.map((n, i) => {
            const t = n.ev && times?.get(n.ev);
            return (
              <li key={i} className={`break-words ${n.kind === 'redo' ? 'text-amber-300/80' : n.kind === 'loop' ? 'text-slate-400' : n.ok ? (n.kind === 'watch' ? 'text-sky-300/80' : 'text-emerald-300/80') : 'text-amber-300'}`}>
                {NOTICE[n.kind]}
                {n.text}
                {t && <StepTime start={t.start} end={t.end} running={live} now={now} />}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/** A long turn shows its newest rows; the earlier ones are one click away. */
const ROWS_SHOWN = 8;

export function WorkCard({ events, rows, notices, live, own, now }: { events: ChatEvent[]; rows: StepRef[]; notices: CardNotice[]; live?: boolean; own?: boolean; now: number }) {
  const [openRow, setOpenRow] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  const steps = useMemo(() => planOf(events), [events]);
  // R197: every workflow run of this answer as a small live picture (folded to one line once it ended).
  const runs = useMemo(() => workflowRuns(events).filter((w) => w.runId || w.canvasId), [events]);
  const doing = live ? nowLine(events) : undefined;
  if (!live && !steps.length && !rows.length && !notices.length && !runs.length) return null;
  const hidden = all ? 0 : Math.max(0, rows.length - ROWS_SHOWN);
  // A row that is open, or still runs, never hides behind "earlier".
  const shown = rows.filter((c, i) => i >= hidden || c.key === openRow || isRunning(c.status));
  const earlier = rows.length - shown.length;
  return (
    <section className="min-w-0 space-y-1.5 rounded-md border border-[#30363d] bg-[#0d1117]/60 p-2 text-xs" data-testid="work-card" aria-label="What it does for this answer">
      {doing && (
        <div className="min-w-0 break-words text-slate-200" data-testid="work-now">
          <span className="font-medium text-emerald-300">now: </span>
          {doing.what}
          {doing.why && <span className="text-slate-400">, because {doing.why}</span>}
          {doing.since !== undefined && <span className="tabular-nums text-slate-500"> · ⏱ {fmtDuration(elapsedSince(doing.since, now))}</span>}
        </div>
      )}
      {steps.length > 0 && <Steps steps={steps} live={live} now={now} />}
      {rows.length > 0 && (
        <div className={steps.length ? 'border-t border-[#30363d] pt-1.5' : ''}>
          {(earlier > 0 || (all && rows.length > ROWS_SHOWN)) && (
            <button type="button" className="rounded px-1 py-0.5 text-slate-500 hover:bg-[#21262d] hover:text-slate-300" onClick={() => setAll(!all)}>
              {all ? '▾ Show only the newest' : `▸ ${earlier} earlier`}
            </button>
          )}
          <ul className="space-y-0.5" aria-label="Tool calls">
            {shown.map((c) => (
              <Row key={c.key} c={c} open={openRow === c.key} onToggle={() => setOpenRow(openRow === c.key ? null : c.key)} events={events} now={now} />
            ))}
          </ul>
        </div>
      )}
      {runs.length > 0 && (
        <div className="space-y-1" data-testid="work-workflows">
          {runs.map((w) => (
            <WorkflowLive key={w.id} ev={w} own={own} />
          ))}
        </div>
      )}
      {live && own && <LiveNowBox events={events} now={now} status={doing?.status} />}
      {notices.length > 0 && <Folded notices={notices} events={events} live={live} now={now} />}
    </section>
  );
}
