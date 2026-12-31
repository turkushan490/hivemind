// R313: the "Test HiveMind" tab: a local AI asks the whole app a list of questions as a test user, code checks the
// answers, and the report is short enough to paste. Admins only. /api/test-hivemind.
import { fmtDuration, type HiveTestResult, type HiveTestRun, type HiveTestState } from '@hivemind/shared';
import { useCallback, useEffect, useState } from 'react';
import { api } from '../../api';
import { Loading } from '../../components/Motion';
import { dateText } from './ui';

const LOOK: Record<HiveTestResult['mark'], [string, string]> = { right: ['right', 'text-emerald-300'], wrong: ['wrong', 'text-red-300'], open: ['not finished', 'text-amber-300'] };
const count = (r: HiveTestRun, mark: HiveTestResult['mark']) => r.results.filter((x) => x.mark === mark).length;

/** A page opened over plain http has no clipboard: then the old way. */
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const box = document.createElement('textarea');
    box.value = text;
    document.body.append(box);
    box.select();
    const ok = document.execCommand('copy');
    box.remove();
    return ok;
  }
}

function Results({ results }: { results: HiveTestResult[] }) {
  return (
    <ul className="space-y-1.5">
      {results.map((r) => (
        <li key={r.id} className="min-w-0 text-sm">
          <div className="flex min-w-0 items-baseline gap-2">
            <span className="min-w-0 flex-1 break-words text-slate-200">{r.title}</span>
            <span className="shrink-0 text-xs tabular-nums text-slate-500">{fmtDuration(r.ms)}</span>
            <span className={`shrink-0 ${LOOK[r.mark][1]}`}>{LOOK[r.mark][0]}</span>
          </div>
          {(r.why || r.judgedBy) && (
            <div className="break-words text-xs text-slate-400">
              {r.why}
              {r.judgedBy && <span className="text-slate-500">{r.why ? ' · ' : ''}judged by AI</span>}
            </div>
          )}
          {r.trace && (
            <details className="mt-1 min-w-0 text-xs text-slate-400">
              <summary className="cursor-pointer py-1 text-sky-300">What it did and said</summary>
              <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words rounded border border-[#30363d] p-2">{r.trace}</pre>
            </details>
          )}
          {!!r.pictures?.length && (
            <div className="mt-1 flex flex-wrap gap-2">
              {r.pictures.map((p) => (
                <a key={p} href={`/api/files/raw?inline=1&path=${encodeURIComponent(p)}`} target="_blank" rel="noreferrer">
                  <img src={`/api/files/raw?inline=1&path=${encodeURIComponent(p)}`} alt={`What came out of "${r.title}"`} className="h-24 max-w-full rounded border border-[#30363d] object-contain" />
                </a>
              ))}
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}

export function ReportCard({ run, open, onToggle }: { run: HiveTestRun; open: boolean; onToggle: () => void }) {
  const [copied, setCopied] = useState('');
  return (
    <section className="mb-2 min-w-0 rounded-md border border-[#30363d] bg-[#161b22]">
      <div className="flex min-w-0 items-center gap-2 pr-2">
        <button type="button" className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-3 px-3 py-2 text-left hover:bg-[#21262d]" aria-expanded={open} onClick={onToggle}>
          <span className="text-sm font-medium text-slate-100">
            {count(run, 'right')} right, {count(run, 'wrong')} wrong, {count(run, 'open')} not finished
          </span>
          <span className="text-xs text-slate-500">
            {dateText(run.startedAt)} · {run.version}
            {run.night ? ' · at night' : ''}
          </span>
        </button>
        <button type="button" className="btn-ghost shrink-0 py-0.5" onClick={() => void copyText(run.report ?? '').then((ok) => setCopied(ok ? 'Copied' : 'Select the text below'))}>
          {copied || 'Copy report'}
        </button>
      </div>
      {open && (
        <div className="space-y-3 border-t border-[#30363d] px-3 py-2">
          <Results results={run.results} />
          <pre className="whitespace-pre-wrap break-words rounded bg-[#0d1117] p-2 text-xs text-slate-300">{run.report}</pre>
        </div>
      )}
    </section>
  );
}

type Send = (path: string, method: 'POST' | 'PUT' | 'DELETE', body?: object) => void;
export function HiveTestView({ st, send }: { st: HiveTestState; send: Send }) {
  const [open, setOpen] = useState<string | null>(st.runs[0]?.id ?? null);
  const [time, setTime] = useState(st.night.time);
  const done = st.current?.results.length ?? 0;
  return (
    <div className="mx-auto max-w-6xl min-w-0">
      <p className="mb-3 text-sm text-slate-400">
        A test user asks HiveMind {st.questions.length} questions, one at a time, with your own local models. Code checks the answers. A real chat always goes first.
      </p>
      <div className="mb-3 flex min-w-0 flex-wrap items-center gap-2">
        {!st.user ? (
          <button className="btn" onClick={() => send('/user', 'POST')}>
            Make test user
          </button>
        ) : st.running ? (
          <button className="btn-ghost" onClick={() => send('/stop', 'POST')}>
            Stop
          </button>
        ) : (
          <>
            <button className="btn" onClick={() => send('/run', 'POST')}>
              Test HiveMind
            </button>
            <button className="btn-ghost" onClick={() => send('/user', 'DELETE')} title="Takes away the test user and its own things. The reports stay.">
              Remove test user
            </button>
          </>
        )}
        <span className="min-w-0 flex-1 basis-60 text-xs text-slate-500">The test user can chat with local models and make files, 3D models and workflows of its own. It has no password and sees nothing of you.</span>
      </div>
      {st.running && (
        <section className="mb-3 min-w-0 rounded-md border border-[#30363d] bg-[#161b22] px-3 py-2" aria-label="What the test does now">
          <div className="mb-1 flex min-w-0 items-baseline gap-2 text-sm text-slate-300" role="status">
            <span className="min-w-0 flex-1 break-words">{st.phase}</span>
            <span className="shrink-0 tabular-nums text-slate-500">
              {done} of {st.questions.length}
            </span>
          </div>
          <div className="mb-2 h-1.5 overflow-hidden rounded bg-[#30363d]" role="progressbar" aria-label="Questions done" aria-valuemin={0} aria-valuemax={st.questions.length} aria-valuenow={done}>
            <div className="h-full bg-indigo-500" style={{ width: `${(100 * done) / Math.max(1, st.questions.length)}%` }} />
          </div>
          <Results results={st.current?.results ?? []} />
        </section>
      )}
      {st.user && (
        <div className="mb-3 flex min-w-0 flex-wrap items-center gap-2 text-sm text-slate-300">
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={st.night.on} onChange={(e) => send('/night', 'PUT', { on: e.target.checked, time })} />
            Also every night at
          </label>
          <input type="time" className="input w-[6.5rem] py-0.5" value={time} aria-label="Night time" onChange={(e) => setTime(e.target.value)} onBlur={() => time && time !== st.night.time && send('/night', 'PUT', { time })} />
          <span className="text-xs text-slate-500">never during the Model test</span>
        </div>
      )}
      {!st.runs.length && !st.running && <div className="rounded-md border border-[#30363d] bg-[#161b22] px-4 py-8 text-center text-sm text-slate-400">No results yet.</div>}
      {st.runs.map((r) => (
        <ReportCard key={r.id} run={r} open={open === r.id} onToggle={() => setOpen(open === r.id ? null : r.id)} />
      ))}
      <details className="mt-3 text-xs text-slate-400">
        <summary className="cursor-pointer">The questions and the right answers</summary>
        <ol className="mt-1 list-decimal space-y-1 pl-5">
          {st.questions.map((q) => (
            <li key={q.id} className="break-words">
              <span className="text-slate-300">{q.ask}</span> Right: {q.right}.
            </li>
          ))}
        </ol>
      </details>
    </div>
  );
}

export function HiveTest({ active }: { active: boolean }) {
  const [st, setSt] = useState<HiveTestState | null>(null);
  const load = useCallback(async () => {
    try {
      setSt(await api<HiveTestState>('/api/test-hivemind'));
    } catch {
      /* keep what we have */
    }
  }, []);
  useEffect(() => {
    if (!active) return;
    void load();
    const t = setInterval(() => void load(), st?.running ? 2000 : 30_000);
    return () => clearInterval(t);
  }, [active, load, st?.running]);
  const send: Send = (path, method, body) =>
    void api<HiveTestState>(`/api/test-hivemind${path}`, { method, ...(body && { body }) })
      .then(setSt)
      .catch(() => {
        /* toast shown */
      });
  if (!st) return <Loading className="mx-auto max-w-6xl text-sm text-slate-500" />;
  return <HiveTestView st={st} send={send} />;
}
