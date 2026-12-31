// Model test: tests the local models (coding, tools, chat, memory, long text and more) and shows, in plain words, which
// model is best for what. One line on top, "Best for", one list with a row per model; a click opens everything about
// it. The parts live in ./bench; the calculations in ./bench/calc.ts. Backed by /api/models/bench.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import { BenchHeader, WaitingNote, type Panel } from './bench/BenchHeader';
import { AgentTest } from './bench/AgentTest';
import { HiveTest } from './bench/HiveTest';
import { BestFor } from './bench/BestFor';
import { BestWork } from './bench/BestWork';
import { bestFor, bestWork, filterRows, fitChoices, groupRows, niceName, rowKey, sortRows, withAgents, type Filter } from './bench/calc';
import { ColumnBar, useColumns } from './bench/ColumnBar';
import { sortList, type ListSort } from './bench/columns';
import { Compare, ComparePicker } from './bench/Compare';
import { ExportPanel } from './bench/ExportPanel';
import { ModelDetail } from './bench/ModelDetail';
import { ModelList } from './bench/ModelList';
import { answerNight, NightPanel, type NightAnswer } from './bench/NightPanel';
import { PoorModels } from './bench/PoorModels';
import { PrivacyPanel } from './bench/PrivacyPanel';
import { TestDialog } from './bench/TestDialog';
import { LEVELS, type Difficulty, type Night, type RunBody, type State } from './bench/types';
import { ModelSheets } from './ModelSheets';

/** "Models" scores each model, "Agent" lets the chat agent do 20 small jobs with it, "Test HiveMind" (admins) tests the whole app. */
export function ModelBenchPage({ active, isAdmin = false }: { active: boolean; isAdmin?: boolean }) {
  const [tab, setTab] = useState<'models' | 'agent' | 'hive'>('models');
  return (
    <>
      <div className="mx-auto mb-3 flex max-w-6xl gap-1 border-b border-[#30363d]" role="tablist" aria-label="Which test">
        {([['models', 'Models'], ['agent', 'Agent'], ...(isAdmin ? [['hive', 'Test HiveMind'] as const] : [])] as const).map(([id, label]) => (
          <button key={id} type="button" role="tab" aria-selected={tab === id} onClick={() => setTab(id)} className={`-mb-px border-b-2 px-3 py-1.5 text-sm ${tab === id ? 'border-indigo-400 text-slate-100' : 'border-transparent text-slate-400 hover:text-slate-200'}`}>
            {label}
          </button>
        ))}
      </div>
      <div hidden={tab !== 'models'}>
        <ModelsTest active={active && tab === 'models'} isAdmin={isAdmin} />
      </div>
      {tab === 'agent' && <AgentTest active={active} isAdmin={isAdmin} />}
      {tab === 'hive' && <HiveTest active={active} />}
    </>
  );
}

function ModelsTest({ active, isAdmin }: { active: boolean; isAdmin: boolean }) {
  const [st, setState] = useState<State | null>(null);
  // The answers of start, pause and stop leave out what does not change by them: that stays as it was.
  const setSt = useCallback((s: State) => setState((x) => ({ ...(x && { agent: x.agent, gpus: x.gpus, window: x.window, nightlyOn: x.nightlyOn, nightlyBig: x.nightlyBig }), ...s })), []);
  const [night, setNight] = useState<Night | null>(null);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState<{ only?: string[]; gpu?: string } | null>(null);
  const [panel, setPanel] = useState<Panel | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [cmp, setCmp] = useState<string[]>([]);
  const [cmpLevels, setCmpLevels] = useState<Difficulty[]>([...LEVELS]);
  const [sort, setSort] = useState<{ key: ListSort; desc: boolean }>({ key: 'score', desc: true });
  const { view, setView, sets, setSets } = useColumns(active);
  const [filter, setFilter] = useState<Filter>({ q: '', size: 'any', fits: '' });

  const load = useCallback(async () => {
    try {
      setSt(await api<State>('/api/models/bench'));
    } catch {
      /* keep what we have */
    }
  }, [setSt]);
  useEffect(() => {
    if (active) void load();
  }, [active, load]);
  // Last night and tonight: read again when a test starts or stops, or its times change.
  useEffect(() => {
    if (!active) return;
    let on = true;
    void api<Night>('/api/models/bench/night').then((n) => on && setNight(n)).catch(() => {});
    return () => {
      on = false;
    };
  }, [active, st?.status, st?.done, st?.window?.from, st?.window?.to]);
  // While a test runs, ask every 3 s so the line on top and the list keep up.
  useEffect(() => {
    if (!active || (st?.status !== 'running' && !st?.pausing)) return;
    const t = setInterval(() => void load(), 3000);
    return () => clearInterval(t);
  }, [active, st?.status, st?.pausing, load]);

  // A test that waits for its times: look now and then, so the page sees it start.
  useEffect(() => {
    if (!active || st?.status !== 'paused' || st.pausedBy !== 'window') return;
    const t = setInterval(() => void load(), 30_000);
    return () => clearInterval(t);
  }, [active, st?.status, st?.pausedBy, load]);

  const saveTimes = async (from: string, to: string) => {
    try {
      setSt(await api<State>('/api/models/bench/window', { method: 'PUT', body: { from, to } }));
      return true;
    } catch {
      return false; /* toast shown */
    }
  };
  const run = async ({ times, ...body }: RunBody) => {
    setBusy(true);
    try {
      if (times && !(await saveTimes(times.from, times.to))) return;
      setSt(await api<State>('/api/models/bench/run', { method: 'POST', body }));
      setTesting(null);
    } catch {
      /* toast shown */
    } finally {
      setBusy(false);
    }
  };
  const post = async (what: 'pause' | 'continue' | 'stop' | 'missing' | 'cards', body?: { now: boolean }) => {
    try {
      setSt(await api<State>(`/api/models/bench/${what}`, { method: 'POST', ...(body && { body }) }));
      if (what === 'cards') void load();
    } catch {
      /* toast shown */
    }
  };
  const nightly = (body: { on: boolean } | { big: boolean }) =>
    void api<{ nightlyOn: boolean; nightlyBig: boolean }>('/api/models/bench/nightly', { method: 'PUT', body })
      .then((r) => setState((x) => (x ? { ...x, ...r } : x)))
      .catch(() => {});

  const answer = (model: string, a: NightAnswer) => void answerNight(model, a).then(setNight).catch(() => {});

  const all = useMemo(() => groupRows(st?.results ?? []), [st?.results]);
  const agents = useMemo(() => st?.agent ?? {}, [st?.agent]);
  const rows = useMemo(() => sortList(withAgents(filterRows(all, filter), agents), sort, view, agents), [all, filter, sort, view, agents]);
  const byName = useMemo(() => sortRows(all, 'name', false), [all]);
  const best = useMemo(() => bestFor(all), [all]);
  const fits = useMemo(() => fitChoices(all), [all]);
  const openRow = withAgents(all, agents).find((r) => r.model === open);

  // The detail is a page of its own on a phone: the Back button closes it.
  const show = useCallback((model: string) => {
    setOpen((was) => {
      if (!was) history.pushState({ ...(history.state ?? {}), benchDetail: true }, '');
      return model;
    });
  }, []);
  const close = useCallback(() => {
    if (history.state?.benchDetail) history.back();
    else setOpen(null);
  }, []);
  useEffect(() => {
    const back = () => setOpen(null);
    window.addEventListener('popstate', back);
    return () => window.removeEventListener('popstate', back);
  }, []);
  // Leaving the tab closes the detail.
  useEffect(() => {
    if (!active && open) close();
  }, [active, open, close]);

  const compare = (keys: string[]) => {
    setCmp(keys.slice(0, 6));
    setPanel(null);
    if (open) close();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };
  const cmpResults = cmp.map((k) => st?.results.find((r) => rowKey(r) === k)).filter((r): r is NonNullable<typeof r> => !!r);
  const running = st?.status === 'running';

  return (
    <div className="mx-auto max-w-6xl">
      <BenchHeader
        st={st}
        active={active}
        rows={all}
        night={night}
        busy={busy}
        onTest={() => setTesting({})}
        onMissing={() => void post('missing')}
        onCards={() => void post('cards')}
        onPause={() => void post('pause')}
        onContinue={() => void post('continue')}
        onStop={() => void post('stop')}
        onPanel={setPanel}
        onNightly={(on) => nightly({ on })}
        onNightlyBig={(big) => nightly({ big })}
        onTimes={(f, t) => void saveTimes(f, t)}
      />
      {night && <NightPanel n={night} isAdmin={isAdmin} busy={busy || running} onAnswer={answer} onTest={(only) => setTesting({ only })} />}
      {st?.status === 'paused' && st.pausedBy === 'window' && (
        <WaitingNote st={st} busy={busy} onNow={() => void post('continue', { now: true })} />
      )}
      {st?.status === 'paused' && st.pausedBy !== 'window' && (
        <div className="mb-3 rounded-md border border-amber-700/60 bg-[#161b22] px-3 py-2 text-sm text-amber-200">
          ⏸ Paused after {st.done} of {st.total} models. Continue goes on with the models left (also after an update); Stop forgets it.
        </div>
      )}

      {panel === 'export' && st && <ExportPanel results={st.results} picked={cmp} onClose={() => setPanel(null)} />}
      {panel === 'privacy' && <PrivacyPanel busy={busy || running} times={st?.window} onTestAll={(timed) => void run({ timed, benchmarks: ['privacy'], difficulty: 'normal' })} onClose={() => setPanel(null)} />}
      {panel === 'compare' && <ComparePicker rows={byName} onPick={compare} onClose={() => setPanel(null)} />}
      {panel === 'sheets' && <ModelSheets active={active} startOpen />}
      {cmpResults.length > 0 && (
        <Compare
          models={cmpResults}
          levels={cmpLevels}
          setLevels={setCmpLevels}
          running={busy || running}
          times={st?.window}
          onRun={(timed) => void run({ timed, models: [...new Set(cmpResults.map((r) => r.model))], difficulties: cmpLevels })}
          onClear={() => setCmp([])}
        />
      )}

      {all.length > 0 && <BestWork bestAt={(l) => bestWork(all, l, st?.real, st?.agent)} onOpen={show} />}
      {all.length > 0 && <BestFor best={best} onOpen={show} />}

      {!all.length && st && !running && (
        <div className="rounded-md border border-[#30363d] bg-[#161b22] px-4 py-8 text-center text-sm text-slate-400">
          No results yet. Press <b className="text-slate-200">Test models</b>. It takes a while; you can leave this page, the results are saved.
        </div>
      )}
      {isAdmin && <PoorModels rows={withAgents(all, agents)} onGone={() => void load()} />}
      {all.length > 0 && <ColumnBar view={view} setView={setView} sets={sets} setSets={setSets} />}
      {all.length > 0 && <ModelList view={view} agents={agents} rows={rows} total={all.length} sort={sort} setSort={setSort} filter={filter} setFilter={setFilter} fits={fits} onOpen={show} open={open} />}

      {!!st?.skipped?.length && (
        <div className="mb-3 text-xs text-slate-500">
          Left out:{' '}
          {st.skipped.map((s) => (
            <span key={s.model} className="mr-3">
              {s.model} — {s.why}
            </span>
          ))}
        </div>
      )}

      {openRow && <ModelDetail newer={night?.newer.find((x) => x.model === openRow.model)?.why} night={night && isAdmin ? { on: !night.off.includes(openRow.model), set: (on) => answer(openRow.model, on ? 'on' : 'off') } : undefined} row={openRow} rows={byName} busy={busy || running} onClose={close} onTestAgain={(model, gpu) => {
            close();
            setTesting({ only: [model], gpu });
          }} onCompare={compare} />}
      {testing && (
        <TestDialog
          models={byName.map((r) => ({ model: r.model, name: niceName(r.model) }))}
          gpus={st?.gpus ?? []}
          only={testing.only}
          gpu={testing.gpu}
          busy={busy}
          times={st?.window}
          onRun={(b) => void run(b)}
          onClose={() => setTesting(null)}
        />
      )}
    </div>
  );
}
