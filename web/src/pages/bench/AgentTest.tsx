// The "Agent" tab of the Model test: 20 small jobs the chat agent does in a test user of its own, each twice, judged by
// code. Per model the last run, what changed since the one before, and per task the numbers. /api/models/agent-test.
import { agentEvalMark, fmtDuration, plainWhy, type AgentEvalRun, type AgentEvalState, type AgentEvalTry, type AgentScore } from '@hivemind/shared';
import { useCallback, useEffect, useState } from 'react';
import { api } from '../../api';
import { niceName } from './calc';
import { dateText, Pct } from './ui';
import { Loading } from '../../components/Motion';

export interface AgentTestState extends AgentEvalState {
  nightly: boolean;
  /** The models the nights take turns with. */
  models: string[];
  /** Every installed model that can call tools; `all`: all of them are ticked, also ones installed later. */
  choices: string[];
  all: boolean;
  /** Per model its newest score. */
  scores: Record<string, AgentScore>;
  /** The models this person's chat uses now, per level. */
  chat: Record<'locked' | 'unlocked', { easy: string; normal: string; hard: string }>;
  /** Auto may take the best tested agent for work with tools. */
  useBest: boolean;
  best?: { id: string; pct: number };
  tasks: { id: number; title: string; say: string }[];
  window: { from: string; to: string };
  /** How often a step that only talked had to be asked for a real tool call, per model. */
  forced?: Record<string, { talked: number; schema: number; schemaRan: number; schemaNone: number; schemaBad: number; required: number; requiredRan: number }>;
}

const MARK_LOOK = (mark: string) => (mark === 'pass' ? 'text-emerald-300' : mark === 'fail' ? 'text-red-300' : mark === 'not run' ? 'text-slate-500' : 'text-amber-300');
const mean = (l: (number | undefined)[]) => {
  const n = l.filter((x): x is number => typeof x === 'number');
  return n.length ? n.reduce((a, b) => a + b, 0) / n.length : undefined;
};

/** The numbers of a task, the average of its tries. */
export function numbersOf(tries: AgentEvalTry[]): string {
  const ran = tries.filter((t) => t && !t.notRun);
  if (!ran.length) return '';
  const avg = (f: (t: AgentEvalTry) => number | undefined) => mean(ran.map(f));
  const calls = ran.reduce((n, t) => n + t.toolCalls, 0);
  const first = avg((t) => t.firstMs);
  const one = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1));
  return [
    `${one(avg((t) => t.calls)!)} model calls`,
    `${Math.round(avg((t) => t.promptTokens)!).toLocaleString('en')} prompt tokens`,
    first !== undefined && `first words ${fmtDuration(first)}`,
    `${fmtDuration(avg((t) => t.ms)!)} in total`,
    `${one(avg((t) => t.lines)!)} lines shown`,
    calls > 0 && `${calls - ran.reduce((n, t) => n + t.badCalls, 0)} of ${calls} tool calls well-formed`,
  ]
    .filter(Boolean)
    .join(' · ');
}

export function RunCard({ run, tasks, open, onToggle }: { run: AgentEvalRun; tasks: AgentTestState['tasks']; open: boolean; onToggle: () => void }) {
  const marks = tasks.map((t) => agentEvalMark(run.tasks[t.id]));
  const passed = marks.filter((m) => m === 'pass').length;
  const asked = marks.filter((m) => m !== 'not run').length;
  return (
    <section className="mb-2 min-w-0 rounded-md border border-[#30363d] bg-[#161b22]" data-testid="agent-run">
      <button type="button" className="flex w-full min-w-0 flex-wrap items-baseline gap-x-3 px-3 py-2 text-left hover:bg-[#21262d]" aria-expanded={open} onClick={onToggle}>
        <span className="min-w-0 break-all font-medium text-slate-100">{niceName(run.model)}</span>
        <span className="text-sm text-slate-300">
          {passed} of {asked} passed
        </span>
        <span className="text-xs text-slate-500">
          {dateText(run.finishedAt ?? run.startedAt)} · {run.version}
        </span>
        <span className="ml-auto text-xs text-slate-500">{open ? '▾' : '▸'}</span>
      </button>
      {!!run.changes?.length && (
        <ul className="px-3 pb-2 text-xs" aria-label="Changed since the last run">
          {run.changes.map((c) => (
            <li key={c} className={/-> pass$/.test(c) ? 'text-emerald-300' : 'text-amber-300'}>
              {c.replace('->', '→')}
            </li>
          ))}
        </ul>
      )}
      {open && (
        <ol className="space-y-2 border-t border-[#30363d] px-3 py-2">
          {tasks.map((t, i) => {
            const tries = run.tasks[t.id] ?? [];
            const why = [...new Set(tries.flatMap((x) => plainWhy(x) ?? []))];
            const said = tries.find((x) => x?.said)?.said;
            return (
              <li key={t.id} className="min-w-0 text-sm">
                <div className="flex min-w-0 items-baseline gap-2">
                  <span className="w-5 shrink-0 text-right text-xs tabular-nums text-slate-500">{t.id}</span>
                  <span className="min-w-0 flex-1 break-words text-slate-200" title={t.say}>
                    {t.title}
                  </span>
                  <span className={`shrink-0 ${MARK_LOOK(marks[i])}`}>{marks[i]}</span>
                </div>
                <div className="ml-7 break-words text-xs text-slate-500">
                  {why.length > 0 && <div className="text-slate-400">{why.join(' / ')}</div>}
                  {said && <div className="italic">It said: “{said}”</div>}
                  {numbersOf(tries)}
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}

/** Which models the chat uses now, who is best at the jobs, and the switch that lets Auto take that one. */
export function ChatNow({ st, onUseBest }: { st: Pick<AgentTestState, 'chat' | 'scores' | 'best' | 'useBest'>; onUseBest: (on: boolean) => void }) {
  const c = st.chat.locked;
  const same = (['easy', 'normal', 'hard'] as const).every((l) => c[l] === st.chat.unlocked[l]);
  const score = (m: string) => (st.scores[m] ? `${st.scores[m].pct}% of the jobs right` : 'not tested as agent');
  const line = (x: typeof c) =>
    (['easy', 'normal', 'hard'] as const)
      .filter((l) => x[l])
      .map((l) => ({ l, m: x[l] }))
      .map(({ l, m }) => (
        <li key={l} className="min-w-0 break-words">
          <span className="text-slate-500">{l} questions:</span> <span className="break-all text-slate-200">{niceName(m)}</span> <span className="text-xs text-slate-400">({score(m)})</span>
        </li>
      ));
  return (
    <section className="mb-3 min-w-0 rounded-md border border-[#30363d] bg-[#161b22] px-3 py-2 text-sm">
      <h3 className="font-medium text-slate-100">Your chat uses now</h3>
      <ul>{line(c)}</ul>
      {!same && (
        <>
          <div className="mt-1 text-xs text-slate-400">In unlocked chats</div>
          <ul>{line(st.chat.unlocked)}</ul>
        </>
      )}
      <label className="mt-2 flex items-start gap-2 text-slate-300">
        <input type="checkbox" className="mt-1" checked={st.useBest} onChange={(e) => onUseBest(e.target.checked)} />
        <span className="min-w-0">
          Use the best tested model for each kind of work
          <span className="block break-words text-xs text-slate-400">
            {st.best ? (
              <>
                Best in this test: <span className="break-all">{niceName(st.best.id)}</span>, {st.best.pct}% of the jobs right.{' '}
              </>
            ) : (
              'No model without content limits has done enough jobs well yet. '
            )}
            For 3D building and checking, coding, picture prompts and tools. Only in Auto, only a model that fits the cards, and the chat says why. A model you pick in a chat always stays.
          </span>
        </span>
      </label>
    </section>
  );
}

/** Every installed model that can call tools: a tick for the nights, its score, and a test now. */
export function AgentModels({ st, isAdmin, onTick, onTest }: { st: Pick<AgentTestState, 'choices' | 'all' | 'models' | 'scores' | 'status'>; isAdmin: boolean; onTick: (models: string[] | 'all') => void; onTest: (model: string) => void }) {
  const on = new Set(st.models);
  if (!st.choices.length) return <p className="mb-3 text-sm text-slate-400">No installed model that can call tools was found.</p>;
  return (
    <section className="mb-3 min-w-0 rounded-md border border-[#30363d] bg-[#161b22]" aria-label="Models for the agent test">
      <label className="flex items-center gap-2 border-b border-[#30363d] px-3 py-1.5 text-sm text-slate-200">
        <input type="checkbox" checked={st.all} disabled={!isAdmin} onChange={(e) => onTick(e.target.checked ? 'all' : [])} />
        All {st.choices.length} models that can call tools
      </label>
      <ul className="max-h-80 divide-y divide-[#21262d] overflow-y-auto">
        {st.choices.map((m) => (
          <li key={m} className="flex min-w-0 items-center gap-2 px-3 py-1 text-sm">
            <label className="flex min-w-0 flex-1 items-center gap-2" title={m}>
              <input type="checkbox" checked={on.has(m)} disabled={!isAdmin} onChange={(e) => onTick(e.target.checked ? [...st.models, m] : st.models.filter((x) => x !== m))} />
              <span className="min-w-0 break-all text-slate-200">{niceName(m)}</span>
            </label>
            <span className="shrink-0 text-right text-xs">{st.scores[m] ? <Pct v={st.scores[m].pct} title={`${st.scores[m].passed} of ${st.scores[m].asked} jobs right every time`} /> : <span className="italic text-slate-500">not tested</span>}</span>
            {isAdmin && (
              <button type="button" className="btn-ghost shrink-0 whitespace-nowrap py-0.5 text-xs" disabled={st.status === 'running'} onClick={() => onTest(m)}>
                Test now
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

export function AgentTest({ active, isAdmin }: { active: boolean; isAdmin: boolean }) {
  const [st, setSt] = useState<AgentTestState | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      setSt(await api<AgentTestState>('/api/models/agent-test'));
    } catch {
      /* keep what we have */
    }
  }, []);
  useEffect(() => {
    if (!active) return;
    void load();
    const t = setInterval(() => void load(), st?.status === 'running' ? 3000 : 30_000);
    return () => clearInterval(t);
  }, [active, load, st?.status]);
  const send = async (path: string, method: 'POST' | 'PUT', body?: object) => {
    try {
      setSt(await api<AgentTestState>(`/api/models/agent-test${path}`, { method, ...(body && { body }) }));
    } catch {
      /* toast shown */
    }
  };
  if (!st) return <Loading className="mx-auto max-w-6xl text-sm text-slate-500" />;
  const doneTries = Object.values(st.current?.tasks ?? {}).reduce((n, l) => n + l.length, 0);
  const forced = Object.entries(st.forced ?? {}).filter(([, c]) => c.talked > 0);
  return (
    <div className="mx-auto max-w-6xl min-w-0">
      <p className="mb-2 text-sm text-slate-400">
        An agent is HiveMind's tools and rules plus an AI model that thinks. The tools and rules are the same for every model, so this test shows which model does that work best: {st.tasks.length} small jobs, each done twice, by a test user with its own empty projects, chats and memory. It never opens yours. Code checks what
        was really done.
      </p>
      <ChatNow st={st} onUseBest={(on) => void send('/use-best', 'PUT', { on })} />
      {st.status !== 'idle' && st.current && (
        <div className="mb-3 flex flex-wrap items-center gap-2 rounded-md border border-[#30363d] bg-[#161b22] px-3 py-2 text-sm text-slate-300" role="status">
          <span className="min-w-0 flex-1 break-words">
            {st.status === 'running' ? '▶' : '⏸'} <b className="break-all text-slate-100">{niceName(st.current.model)}</b>: {st.phase} ({doneTries} of {st.tasks.length * 2} done)
          </span>
          {isAdmin && st.status === 'paused' && (
            <button className="btn-ghost" onClick={() => void send('/run', 'POST', { model: st.current!.model })}>
              Go on now
            </button>
          )}
          {isAdmin && (
            <button className="btn-ghost" onClick={() => void send('/stop', 'POST')}>
              Stop
            </button>
          )}
        </div>
      )}
      {st.error && <div className="mb-3 break-words rounded-md border border-amber-700/60 bg-[#161b22] px-3 py-2 text-sm text-amber-200">{st.error}</div>}
      {isAdmin && (
        <div className="mb-3 flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 text-sm">
          <label className="flex items-center gap-2 text-slate-300">
            <input type="checkbox" checked={st.nightly} onChange={(e) => void send('', 'PUT', { nightly: e.target.checked })} />
            Every night between {st.window.from} and {st.window.to}, after the Model test, one model a night: the ticked ones take turns, untested ones first
          </label>
        </div>
      )}
      <AgentModels st={st} isAdmin={isAdmin} onTick={(models) => void send('', 'PUT', { models })} onTest={(model) => void send('/run', 'POST', { model })} />
      {!st.runs.length && <div className="rounded-md border border-[#30363d] bg-[#161b22] px-4 py-8 text-center text-sm text-slate-400">No results yet.</div>}
      {st.runs.map((r) => {
        const key = `${r.model}|${r.startedAt}`;
        return <RunCard key={key} run={r} tasks={st.tasks} open={open === key} onToggle={() => setOpen(open === key ? null : key)} />;
      })}
      {forced.length > 0 && (
        <details className="mt-4 text-xs text-slate-400">
          <summary className="cursor-pointer">Steps that only talked about doing something</summary>
          <ul className="mt-1 space-y-1">
            {forced.map(([m, c]) => (
              <li key={m} className="break-words">
                <span className="break-all text-slate-300">{niceName(m)}</span>: {c.talked}×, then asked for a real tool call. {c.schemaRan + c.requiredRan} gave one
                {c.schemaNone > 0 && `, ${c.schemaNone} said no tool fits`}
                {c.schemaBad > 0 && `, ${c.schemaBad} were not usable and did not run`}.
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
