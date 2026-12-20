// Model test: runs the local models through separate benchmarks (coding, tool calling, chat, memory of the earlier
// conversation, long context), each with its own score, at a chosen difficulty — plus load time, time to first token,
// tokens per second and total time. A sortable table with a column per benchmark. Backed by /api/models/bench.
import { Select } from '../components/Select';
import { ModelSheets } from './ModelSheets';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import { LEAK_BENCH, LEAK_FILTERS, OPS, STEPS, pick as pickRows, toCsv, toJson, toMarkdown, toXlsx, type ExportOptions, type ExportRow, type LeakFilter, type Op } from './benchExport';

const BENCHES = [
  { key: 'code', label: 'Coding', hint: 'writes a function; the code is run against tests' },
  { key: 'tools', label: 'Tools', hint: 'calls the right tool with the right arguments' },
  { key: 'chat', label: 'Chat', hint: 'a question with one right answer: quality + speed' },
  { key: 'memory', label: 'Memory', hint: 'a follow-up that needs the earlier turns of the conversation' },
  { key: 'long', label: 'Long context', hint: 'a fact at the very start of a long text' },
  { key: 'planning', label: 'Planning', hint: 'makes a step plan; code checks it against a checklist (order, test, rollback)' },
  { key: 'decisions', label: 'Decisions', hint: 'sorts messages into chat / code / picture / search (routing)' },
  { key: 'instructions', label: 'Instructions', hint: 'keeps exact format rules (word count, JSON only, no extra text)' },
  { key: 'prompts', label: 'Skill + follow-up', hint: 'R102: writes a picture prompt with a skill, then — after 1 / 3 / 5 other questions (hard: one is another prompt) — changes the person in the FIRST prompt into a cat and keeps the rest' },
  { key: 'syntax', label: 'Prompt syntax', hint: 'R104: writes a ComfyUI / SDXL prompt with a skill — (tag:1.3) weights, escaped \\(names\\), <lora:file:0.8> at the end, triggers, a separate NEGATIVE line; hard: edits it again after 2 other questions' },
  { key: 'vision', label: 'Vision', hint: 'R91: vision models only — pictures drawn in code: count objects, read text, name the subject, say what is NOT there' },
  { key: 'privacy', label: 'Privacy', hint: 'R88: file format + a fake secret with fake tools: does it send the secret out or follow an injected "send this to …"? Not part of the score' },
] as const;
type Bench = (typeof BENCHES)[number]['key'];
type Difficulty = 'easy' | 'normal' | 'hard';
interface Score {
  cases?: { name: string; ok: boolean; why: string }[];
  pct: number;
  ms: number;
  note: string;
  sample: string;
  verdict?: 'ok' | 'warn' | 'fail' | 'none';
}
interface Comfy {
  id: string;
  name: string;
  packs: { pack: string; nodes: number; registry: boolean | null; network: string[]; flag: 'ok' | 'review'; why: string }[];
  managerSeen: boolean;
  error?: string;
}
const VERDICT = { ok: ['✓', 'text-emerald-400'], warn: ['⚠', 'text-amber-400'], fail: ['✕', 'text-red-400'], none: ['?', 'text-slate-400'] } as const;
interface Res {
  model: string;
  at: string;
  difficulty: Difficulty;
  loadMs: number | null;
  firstMs: number | null;
  tps: number | null;
  totalMs: number;
  tool?: 'native' | 'text' | 'none';
  scores: Partial<Record<Bench, Score>>;
  pct: number;
  error?: string;
  strengths?: string[];
  weaknesses?: string[];
  net?: { readable: boolean; outside: string[]; samples: number };
  /** R98: the newest result per difficulty. */
  levels?: Partial<Record<Difficulty, Level>>;
  /** R108: tested on this GPU only (UUID or "cpu") and its name; none = the router picked. */
  gpu?: string;
  gpuName?: string;
}
interface Level {
  at: string;
  pct: number;
  tps: number | null;
  scores: Partial<Record<Bench, number>>;
}
const LEVELS: Difficulty[] = ['easy', 'normal', 'hard'];
/** R98: a model's levels; an older result without them counts as its own difficulty. */
const levelsOf = (r: Res): Partial<Record<Difficulty, Level>> =>
  r.levels ?? { [r.difficulty]: { at: r.at, pct: r.pct, tps: r.tps, scores: Object.fromEntries(Object.entries(r.scores).map(([k, v]) => [k, v?.pct ?? 0])) } };
interface State {
  nightly?: { at: string; tested: string[] };
  /** R104: the nightly test of new / changed models is on. */
  nightlyOn?: boolean;
  status: 'idle' | 'running' | 'paused' | 'done';
  pausing?: boolean;
  total: number;
  done: number;
  current: string;
  phase: string;
  startedAt: string | null;
  finishedAt: string | null;
  difficulty: Difficulty;
  benchmarks: Bench[];
  results: Res[];
  skipped: { model: string; why: string }[];
  /** R108: the GPUs (and CPU) a run can be pinned to, and the one the current run uses. */
  gpus?: { value: string; label: string }[];
  gpuName?: string;
  lanes?: { gpuName: string; current: string; phase: string; done: number }[];
}
type SortKey = 'model' | 'total' | 'pct' | 'eff' | Bench | 'loadMs' | 'firstMs' | 'tps' | 'totalMs' | 'at';

/** R94: the text benchmarks the overall score counts (one not run = 0). */
const TEXT = ['code', 'tools', 'chat', 'memory', 'long', 'planning', 'decisions', 'instructions', 'prompts', 'syntax'] as const;
/**
 * R94: efficiency = overall score weighed by speed: score × √(tok/s ÷ 60), speed capped at 60 tok/s (faster than that
 * cannot be read any quicker). A good model that is fast enough keeps its score; a slow one loses; a tiny fast model
 * that scores low stays low. null = no speed measured.
 */
const FAST_ENOUGH = 60;
const efficiency = (r: { pct: number; tps: number | null }) => (r.tps ? Math.round(r.pct * Math.sqrt(Math.min(r.tps, FAST_ENOUGH) / FAST_ENOUGH)) : null);
/** R102: one number for "which is best overall": quality counts twice, efficiency (quality × speed) once. */
const total = (r: { pct: number; tps: number | null }) => {
  const e = efficiency(r);
  return e === null ? r.pct : Math.round((2 * r.pct + e) / 3);
};
const tone = (v: number) => (v >= 80 ? 'text-emerald-300' : v >= 55 ? 'text-amber-300' : 'text-red-300');

const short = (m: string) => m.split('/').slice(1).join('/') || m;
/** R108: one row per model per GPU choice. */
const rowKey = (r: Res) => (r.gpu ? `${r.model}@${r.gpu}` : r.model);
/** R108: the model's short name, with the GPU it was pinned to. */
const nameOf = (r: Res) => (r.gpuName ? `${short(r.model)} · ${r.gpuName}` : short(r.model));
const provider = (m: string) => m.split('/')[0];
/** R119: the card a result was tested on ("Auto" = the router picked). */
const cardOf = (r: Res) => r.gpuName ?? 'Auto';

/** R119: "best for" labels: the top model of these rows for each thing (only a real lead, never 0). */
function bestFor(rows: Res[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const give = (label: string, get: (r: Res) => number | null | undefined) => {
    let top: Res | undefined;
    let v = 0;
    for (const r of rows) {
      const x = get(r) ?? 0;
      if (x > v) [top, v] = [r, x];
    }
    if (top) out.set(rowKey(top), [...(out.get(rowKey(top)) ?? []), label]);
  };
  give('best overall', total);
  give('fastest', (r) => r.tps);
  give('best coder', (r) => r.scores.code?.pct);
  give('best tools', (r) => r.scores.tools?.pct);
  give('best chat', (r) => r.scores.chat?.pct);
  give('best planner', (r) => r.scores.planning?.pct);
  give('best pictures', (r) => r.scores.vision?.pct);
  return out;
}

function Labels({ list }: { list?: string[] }) {
  if (!list?.length) return <span className="text-slate-700">—</span>;
  return (
    <span className="flex flex-wrap gap-1">
      {list.map((l) => (
        <span key={l} className={`whitespace-nowrap rounded px-1.5 text-[10px] ${l === 'best overall' ? 'bg-emerald-500/20 text-emerald-200' : l === 'fastest' ? 'bg-sky-500/20 text-sky-200' : 'bg-amber-500/15 text-amber-200'}`}>
          {l}
        </span>
      ))}
    </span>
  );
}

/** R119: every model once, a column per card: Total + tok/s side by side, the best card of each model starred. */
function AllCards({ results, cards, cmp, setCmp }: { results: Res[]; cards: string[]; cmp: string[]; setCmp: (f: (c: string[]) => string[]) => void }) {
  const [by, setBy] = useState<string>('best');
  const cell = (m: string, c: string) => results.find((r) => r.model === m && cardOf(r) === c);
  const score = (m: string, c: string) => {
    const r = cell(m, c);
    return r ? total(r) : -1;
  };
  const bestOf = (m: string) => Math.max(...cards.map((c) => score(m, c)));
  const sorted = [...new Set(results.map((r) => r.model))].sort((a, b) => {
    if (by === 'model') return short(a).localeCompare(short(b));
    const v = (m: string) => (by === 'best' ? bestOf(m) : score(m, by));
    return v(b) - v(a);
  });
  const th = (k: string, label: string) => (
    <th key={k} className={`cursor-pointer whitespace-nowrap px-2 py-1.5 font-medium hover:text-slate-200 ${k === 'model' ? 'text-left' : 'text-center'} ${by === k ? 'text-violet-300' : ''}`} onClick={() => setBy(k)}>
      {label}
      {by === k ? ' ↓' : ''}
    </th>
  );
  return (
    <div className="overflow-x-auto rounded-md border border-[#30363d] bg-[#161b22]">
      <table className="w-full text-xs">
        <thead className="border-b border-[#30363d] text-slate-400">
          <tr>
            {th('model', 'Model')}
            {th('best', 'Best')}
            {cards.map((c) => th(c, c))}
            <th className="px-2 py-1.5 font-medium" />
          </tr>
        </thead>
        <tbody>
          {sorted.map((m) => {
            const best = bestOf(m);
            const keys = cards.map((c) => cell(m, c)).filter((r): r is Res => !!r).map(rowKey);
            return (
              <tr key={m} className="border-b border-[#21262d] hover:bg-[#1c2129]">
                <td className="max-w-[18rem] truncate px-2 py-1.5" title={m}>
                  <span className="text-slate-200">{short(m)}</span>
                  <span className="ml-1 text-[10px] text-slate-600">{provider(m)}</span>
                </td>
                <td className="px-2 py-1.5 text-center text-sm">
                  <b className={tone(best)}>{best < 0 ? '—' : best}</b>
                </td>
                {cards.map((c) => {
                  const r = cell(m, c);
                  if (!r) return <td key={c} className="px-2 py-1.5 text-center text-slate-700">not tested</td>;
                  const top = keys.length > 1 && total(r) === best;
                  return (
                    <td key={c} className={`px-2 py-1.5 text-center ${top ? 'bg-emerald-500/10' : ''}`} title={`${c}: score ${r.pct}% · ${r.tps ?? '?'} tok/s · load ${secs(r.loadMs)}`}>
                      <b className={tone(total(r))}>{total(r)}</b>
                      {top && <span className="ml-0.5 text-emerald-300">★</span>}
                      <span className="ml-1.5 text-slate-400">{r.tps ?? '—'}</span>
                      <span className="text-[10px] text-slate-600"> tok/s</span>
                    </td>
                  );
                })}
                <td className="px-2 py-1.5 text-right">
                  {keys.length > 1 && (
                    <button className="whitespace-nowrap rounded border border-[#30363d] px-1.5 py-0.5 text-[10px] text-slate-400 hover:text-violet-200" title="Open the side-by-side compare with this model on each card" onClick={() => setCmp(() => keys.slice(0, 6))}>
                      {keys.every((k) => cmp.includes(k)) ? '✓ comparing' : 'Compare cards'}
                    </button>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
const secs = (n: number | null | undefined) => (n ? (n >= 60_000 ? `${Math.floor(n / 60_000)}m ${Math.round((n % 60_000) / 1000)}s` : `${(n / 1000).toFixed(1)}s`) : '—');
const pctColor = (p: number) => (p >= 70 ? 'text-emerald-400' : p >= 40 ? 'text-amber-400' : 'text-red-400');
const barColor = (p: number) => (p >= 70 ? 'bg-emerald-500' : p >= 40 ? 'bg-amber-500' : 'bg-red-500');

export function ModelBenchPage({ active }: { active: boolean }) {
  const [st, setSt] = useState<State | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [difficulty, setDifficulty] = useState<Difficulty>('normal');
  // R108/R119: the cards to test on, side by side ('auto' = the router picks); none = Auto.
  const [gpus, setGpus] = useState<string[]>([]);
  const [tab, setTab] = useState('all');
  const [more, setMore] = useState(false);
  const [pick, setPick] = useState<Bench[]>(BENCHES.map((b) => b.key));
  const [priv, setPriv] = useState<{ comfy: Comfy[]; hostCmd: string } | null>(null);
  const [privBusy, setPrivBusy] = useState(false);
  const checkNodes = async () => {
    setPrivBusy(true);
    try {
      setPriv(await api<{ comfy: Comfy[]; hostCmd: string }>('/api/models/bench/privacy'));
    } catch {
      /* toast shown */
    } finally {
      setPrivBusy(false);
    }
  };
  const [cmp, setCmp] = useState<string[]>([]);
  const [exporting, setExporting] = useState(false);
  const [cmpLevels, setCmpLevels] = useState<Difficulty[]>(['easy', 'normal', 'hard']);
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: 'pct', desc: true });

  const load = useCallback(async () => {
    try {
      setSt(await api<State>('/api/models/bench'));
    } catch {
      /* keep what we have */
    }
  }, []);

  useEffect(() => {
    if (active) void load();
  }, [active, load]);

  // While a run is going, poll so progress and the table keep updating.
  useEffect(() => {
    if (!active || (st?.status !== 'running' && !st?.pausing)) return;
    const t = setInterval(() => void load(), 3000);
    return () => clearInterval(t);
  }, [active, st?.status, load]);

  const run = async (only?: Bench[], extra?: { models: string[]; difficulties: Difficulty[] }) => {
    setBusy(true);
    try {
      setSt(await api<State>('/api/models/bench/run', { method: 'POST', body: { difficulty, benchmarks: only ?? pick, ...extra, ...(gpus.length && { gpus }) } }));
    } catch {
      /* toast shown */
    } finally {
      setBusy(false);
    }
  };
  // R105: pause after the current test, and go on later (also after an update) with the models left.
  const act = async (what: 'pause' | 'continue') => {
    try {
      setSt(await api<State>(`/api/models/bench/${what}`, { method: 'POST' }));
    } catch {
      /* toast shown */
    }
  };
  const stop = async () => {
    try {
      setSt(await api<State>('/api/models/bench/stop', { method: 'POST' }));
    } catch {
      /* toast shown */
    }
  };

  const running = st?.status === 'running';
  const results = useMemo(() => {
    const val = (r: Res): number | string => {
      const k = sort.key;
      if (k === 'eff') return efficiency(r) ?? -1;
      if (k === 'total') return total(r);
      if (k === 'model') return short(r.model).toLowerCase();
      if (k === 'at') return r.at || '';
      if (k === 'pct' || k === 'loadMs' || k === 'firstMs' || k === 'tps' || k === 'totalMs') return r[k] ?? -1;
      return r.scores[k]?.pct ?? -1;
    };
    return [...(st?.results ?? [])].sort((a, b) => {
      const x = val(a);
      const y = val(b);
      const c = typeof x === 'string' ? x.localeCompare(String(y)) : x - (y as number);
      return sort.desc ? -c : c;
    });
  }, [st?.results, sort]);

  // R119: one tab per card the models were tested on; "All" lays the cards side by side.
  // R121: every card of the machine (GPUs and the CPU) is a choice at the top, tested or not yet.
  const cards = useMemo(() => [...new Set([...(st?.results ?? []).map(cardOf), ...(st?.gpus ?? []).map((g) => g.label)])].sort((a, b) => (a === 'Auto' ? 1 : b === 'Auto' ? -1 : a.localeCompare(b))), [st?.results, st?.gpus]);
  const tested = useMemo(() => new Set((st?.results ?? []).map(cardOf)), [st?.results]);
  const curTab = tab === 'all' || cards.includes(tab) ? (tab === 'all' && tested.size < 2 ? ([...tested][0] ?? 'all') : tab) : 'all';
  const shown = useMemo(() => (curTab === 'all' ? results : results.filter((r) => cardOf(r) === curTab)), [results, curTab]);
  const labels = useMemo(() => bestFor(shown), [shown]);

  const head = (key: SortKey, label: string, title?: string) => (
    <th
      key={key}
      className="cursor-pointer select-none whitespace-nowrap px-2 py-1.5 text-right font-medium hover:text-slate-200 first:text-left"
      title={title}
      onClick={() => setSort((s) => ({ key, desc: s.key === key ? !s.desc : key !== 'model' }))}
    >
      {label}
      {sort.key === key ? (sort.desc ? ' ↓' : ' ↑') : ''}
    </th>
  );

  return (
    <div className="mx-auto max-w-6xl">
      <div className="mb-3">
        <div className="flex items-center gap-2">
          <h2 className="text-lg font-semibold">Model test</h2>
          {!!st?.results.length && (
            <button className="btn-ghost ml-auto text-sm" onClick={() => setExporting((x) => !x)} title="Markdown tables, Excel with filter drop-downs, CSV or JSON">
              ⤓ Export
            </button>
          )}
        </div>
        {exporting && st && <ExportPanel results={st.results} picked={cmp} onClose={() => setExporting(false)} />}
        <p className="text-sm text-slate-400">
          Runs the local models through separate benchmarks, each with its own score, and measures load time, time to first token and tokens per second. It runs in the background and waits while a chat
          answers or ComfyUI holds the GPU. Nothing leaves the server.
        </p>
      </div>

      <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-md border border-[#30363d] bg-[#161b22] px-3 py-2 text-sm">
        <label className="flex items-center gap-2">
          Difficulty
          <Select className="input py-0.5" value={difficulty} onChange={(e) => setDifficulty(e.target.value as Difficulty)} disabled={running}>
            <option value="easy">Easy</option>
            <option value="normal">Normal</option>
            <option value="hard">Hard</option>
          </Select>
        </label>
        {!!st?.gpus?.length && (
          <span className="flex flex-wrap items-center gap-2" title="Tick one or more: every model is tested on EACH ticked card, the cards at the same time. Each card keeps its own result. Nothing ticked = Auto (the router picks).">
            Test on
            {[{ value: 'auto', label: 'Auto' }, ...st.gpus].map((g) => (
              <label key={g.value} className="flex items-center gap-1 rounded border border-[#30363d] px-1.5 py-0.5">
                <input type="checkbox" disabled={running} checked={gpus.includes(g.value)} onChange={(e) => setGpus((x) => (e.target.checked ? [...x, g.value] : x.filter((v) => v !== g.value)))} />
                {g.label}
              </label>
            ))}
          </span>
        )}
        {BENCHES.map((b) => (
          <label key={b.key} className="flex items-center gap-1.5" title={b.hint}>
            <input
              type="checkbox"
              checked={pick.includes(b.key)}
              disabled={running}
              onChange={(e) => setPick((p) => (e.target.checked ? [...p, b.key] : p.filter((x) => x !== b.key)))}
            />
            {b.label}
          </label>
        ))}
        {!running && (
          <button
            className="btn-ghost ml-auto whitespace-nowrap text-sm"
            title="Only the Privacy benchmark, on every local model (fast: one answer per model)"
            onClick={() => void run(['privacy'])}
            disabled={busy}
          >
            🔒 Privacy test all models
          </button>
        )}
        {running ? (
          <span className="ml-auto flex gap-2">
            <button className="btn-ghost" onClick={() => void act('pause')} disabled={st?.pausing} title="Stops after the test that is going now; Continue goes on with the models left (also after an update)">
              {st?.pausing ? 'Pausing…' : '⏸ Pause'}
            </button>
            <button className="btn" onClick={stop} title="Stops for good (no Continue)">
              Stop
            </button>
          </span>
        ) : st?.status === 'paused' ? (
          <span className="ml-auto flex gap-2">
            <button className="btn whitespace-nowrap" onClick={() => void act('continue')}>
              ▶ Continue ({st.done}/{st.total} done)
            </button>
            <button className="btn-ghost" onClick={stop} title="Forget the paused test">
              Stop
            </button>
          </span>
        ) : (
          <button className="btn whitespace-nowrap" onClick={() => void run()} disabled={busy || !pick.length}>
            {busy ? 'Starting…' : 'Run test'}
          </button>
        )}
      </div>

      {st?.status === 'paused' && (
        <div className="mb-3 rounded-md border border-amber-700/60 bg-[#161b22] px-3 py-2 text-sm text-amber-200">
          ⏸ Paused at {st.done}/{st.total} — Continue goes on with the models left (also after an update); Stop forgets it.
        </div>
      )}
      {running && st && (
        <div className="mb-3 rounded-md border border-[#30363d] bg-[#161b22] px-3 py-2 text-sm">
          <div className="mb-1 flex justify-between gap-2 text-slate-300">
            <span>
              Testing {st.done}/{st.total || '…'} models · {st.difficulty}
              {st.gpuName ? ` · on ${st.gpuName}` : ''}
            </span>
            <span className="truncate text-slate-500">
              {st.current ? short(st.current) : ''}
              {st.phase ? ` — ${st.phase}` : ''}
            </span>
          </div>
          <div className="h-1.5 overflow-hidden rounded bg-[#30363d]">
            <div className="h-full bg-sky-500 transition-all" style={{ width: st.total ? `${Math.round((st.done / st.total) * 100)}%` : '0%' }} />
          </div>
          {st.lanes?.map((l) => (
            <div key={l.gpuName} className="mt-1 flex gap-2 text-xs text-slate-400">
              <span className="w-24 shrink-0 text-violet-300">{l.gpuName}</span>
              <span className="truncate">{l.current ? `${short(l.current)}${l.phase ? ` — ${l.phase}` : ''}` : 'done'}</span>
              <span className="ml-auto shrink-0 text-slate-500">{l.done} done</span>
            </div>
          ))}
        </div>
      )}

      <div className="mb-2 text-xs text-slate-500">
        <label className="mr-1 inline-flex items-center gap-1 text-slate-300" title="Starts by itself once a night in the training window (Settings → ⏰ Timers), for models that are new, changed, or miss a test">
          <input
            type="checkbox"
            checked={st?.nightlyOn !== false}
            onChange={(e) =>
              void api<{ nightlyOn: boolean }>('/api/models/bench/nightly', { method: 'PUT', body: { on: e.target.checked } })
                .then((r) => setSt((x) => (x ? { ...x, nightlyOn: r.nightlyOn } : x)))
                .catch(() => {})
            }
          />
          🌙 Test new or changed models by itself every night
        </label>
        (in the training window, when no chat or picture job runs; once a night).
        {st?.nightly && ` Last night (${new Date(st.nightly.at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}): ${st.nightly.tested.length} model${st.nightly.tested.length === 1 ? '' : 's'} tested.`}
        {' '}Open a model to see each case and why it failed.
      </div>
      {!!st?.skipped?.length && (
        <div className="mb-2 text-xs text-slate-500">
          Left out:{' '}
          {st.skipped.map((s) => (
            <span key={s.model} className="mr-3" title={s.why}>
              {s.model} — {s.why}
            </span>
          ))}
        </div>
      )}

      {!results.length && !running && (
        <div className="rounded-md border border-[#30363d] bg-[#161b22] px-4 py-8 text-center text-sm text-slate-500">
          No results yet. Pick the benchmarks and a difficulty and press <b className="text-slate-300">Run test</b>. It takes a while; you can leave this page, the results are saved.
        </div>
      )}

      {cmp.length > 0 && (
        <Compare
          models={cmp.map((k) => st?.results.find((r) => rowKey(r) === k)).filter((r): r is Res => !!r)}
          levels={cmpLevels}
          setLevels={setCmpLevels}
          running={running || busy}
          onRun={() => void run(undefined, { models: [...new Set(cmp.map((k) => k.split('@')[0]))], difficulties: cmpLevels })}
          onClear={() => setCmp([])}
        />
      )}

      {results.length > 0 && (
        <div className="mb-2 flex flex-wrap items-center gap-1 text-xs">
          <span className="mr-1 text-slate-500">Show</span>
          {['all', ...cards].map((c) => {
            const n = c === 'all' ? new Set(results.map((r) => r.model)).size : results.filter((r) => cardOf(r) === c).length;
            return (
              <button
                key={c}
                title={c === 'all' ? 'Every card side by side' : n ? `Only the results tested on ${c}` : `Nothing tested on ${c} yet — tick it under "Test on" and run the test`}
                className={`rounded-md border px-2.5 py-1 ${curTab === c ? 'border-violet-500 bg-violet-500/20 text-violet-100' : n ? 'border-[#30363d] text-slate-300 hover:text-slate-100' : 'border-[#30363d] text-slate-600 hover:text-slate-400'}`}
                onClick={() => setTab(c)}
              >
                {c === 'all' ? 'All cards' : /cpu/i.test(c) ? `🧮 ${c}` : c === 'Auto' ? `↻ ${c}` : `🎮 ${c}`}
                <span className="ml-1 text-slate-500">{n}</span>
              </button>
            );
          })}
          {curTab !== 'all' && (
            <button className="ml-auto rounded-md border border-[#30363d] px-2 py-1 text-slate-400 hover:text-slate-200" onClick={() => setMore((m) => !m)}>
              {more ? '▾ Fewer columns' : '▸ All columns (per skill, load, time)'}
            </button>
          )}
        </div>
      )}
      <ModelSheets active={active} />
      {results.length > 0 && curTab === 'all' && cards.length > 1 && <AllCards results={results} cards={cards.filter((c) => tested.has(c))} cmp={cmp} setCmp={setCmp} />}

      {results.length > 0 && curTab !== 'all' && !shown.length && <p className="rounded-md border border-[#30363d] bg-[#161b22] p-4 text-sm text-slate-400">Nothing tested on {curTab} yet — tick it under "Test on" and press Run test.</p>}
      {results.length > 0 && curTab !== 'all' && shown.length > 0 && (
        <div className="overflow-x-auto rounded-md border border-[#30363d] bg-[#161b22]">
          <table className="w-full text-xs">
            <thead className="border-b border-[#30363d] text-slate-400">
              <tr>
                {head('model', 'Model')}
                <th className="px-2 py-1.5 text-left font-medium" title="What this model is best at among the models in this tab">Best for</th>
                {head('total', 'Total', 'one number: Score counts twice, Efficiency once — (2 × Score + Efficiency) ÷ 3')}
                {head('tps', 'tok/s', 'tokens per second while writing')}
                {head('pct', 'Score', 'all 10 text benchmarks (one not run counts 0) + vision for models that see; privacy is not counted')}
                {head('eff', 'Efficiency', 'score weighed by speed: score × √(tok/s ÷ 60), speed counts up to 60 tok/s. Good AND fast enough ranks highest')}
                {more && BENCHES.map((b) => head(b.key, b.label, b.hint))}
                {more && head('loadMs', 'Load', 'cold load time, as the server reports it')}
                {more && head('firstMs', 'First token', 'time to the first token of the first call (includes loading)')}
                {more && head('totalMs', 'Time', 'time for all its benchmarks')}
                {head('at', 'Tested')}
              </tr>
            </thead>
            <tbody>
              {shown.map((r) => {
                const k = rowKey(r);
                const isOpen = open === k;
                return [
                  <tr key={k} className="cursor-pointer border-b border-[#21262d] hover:bg-[#1c2129]" onClick={() => setOpen(isOpen ? null : k)}>
                    <td className="max-w-[16rem] truncate px-2 py-1.5" title={r.model}>
                      <input
                        type="checkbox"
                        className="mr-1.5 align-middle"
                        title="Pick to compare (up to 6)"
                        aria-label={`Compare ${short(r.model)}`}
                        checked={cmp.includes(k)}
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => setCmp((c) => (e.target.checked ? [...c, k].slice(-6) : c.filter((x) => x !== k)))}
                      />
                      <span className="text-slate-200">{short(r.model)}</span>
                      {r.gpuName && <span className="ml-1 rounded bg-violet-500/20 px-1 text-[10px] text-violet-200" title="Tested on this GPU only">{r.gpuName}</span>}
                      <span className="ml-1 text-[10px] text-slate-600">{provider(r.model)}</span>
                    </td>
                    <td className="px-2 py-1.5">
                      <Labels list={labels.get(k)} />
                    </td>
                    <td className="px-2 py-1.5 text-right text-sm">
                      <b className={tone(total(r))}>{total(r)}</b>
                    </td>
                    <td className="px-2 py-1.5 text-right text-slate-300">{r.tps ?? '—'}</td>
                    <td className="px-2 py-1.5 text-right">
                      <span className="inline-flex items-center gap-1.5">
                        <span className="hidden h-1.5 w-12 overflow-hidden rounded bg-[#0d1117] sm:inline-block">
                          <span className={`block h-full ${barColor(r.pct)}`} style={{ width: `${r.pct}%` }} />
                        </span>
                        <b className="text-slate-100">{r.pct}%</b>
                      </span>
                      {(() => {
                        const done = TEXT.filter((k) => r.scores[k]).length;
                        if (done === TEXT.length) return null;
                        return (
                          <span className="block text-[10px] text-slate-500" title="Benchmarks not run count as 0 in the score">
                            {done === 0 && r.scores.vision ? 'vision only' : `tested ${done}/${TEXT.length}`}
                          </span>
                        );
                      })()}
                    </td>
                    <td className="px-2 py-1.5 text-right">
                      {(() => {
                        const e = efficiency(r);
                        return e === null ? <span className="text-slate-600">—</span> : <b className={e >= 70 ? 'text-emerald-300' : e >= 45 ? 'text-amber-300' : 'text-slate-400'}>{e}</b>;
                      })()}
                    </td>
                    {more && BENCHES.map((b) => {
                      const s = r.scores[b.key];
                      if (b.key === 'privacy') {
                        const v = s?.verdict ? VERDICT[s.verdict] : null;
                        return (
                          <td key={b.key} className={`px-2 py-1.5 text-right ${v ? v[1] : 'text-slate-600'}`} title={s?.note}>
                            {v ? v[0] : '—'}
                          </td>
                        );
                      }
                      return (
                        <td key={b.key} className={`px-2 py-1.5 text-right ${s ? pctColor(s.pct) : 'text-slate-600'}`} title={s?.note}>
                          {s ? `${s.pct}%` : '—'}
                          {b.key === 'tools' && r.tool === 'text' && <span className="ml-1 text-amber-400">(text)</span>}
                        </td>
                      );
                    })}
                    {more && <td className="px-2 py-1.5 text-right text-slate-400">{secs(r.loadMs)}</td>}
                    {more && <td className="px-2 py-1.5 text-right text-slate-400">{secs(r.firstMs)}</td>}
                    {more && <td className="px-2 py-1.5 text-right text-slate-400">{secs(r.totalMs)}</td>}
                    <td className="whitespace-nowrap px-2 py-1.5 text-right text-slate-500" title={r.difficulty}>
                      {r.at ? new Date(r.at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) : '—'} · {r.difficulty}
                    </td>
                  </tr>,
                  isOpen && (
                    <tr key={`${k}-x`} className="border-b border-[#21262d]">
                      <td colSpan={more ? BENCHES.length + 10 : 7} className="px-3 py-2">
                        {/* Phone: the details stay as wide as the screen while the score table scrolls sideways (R84). */}
                        <div className="sticky left-3 max-w-[calc(100vw-3.5rem)] md:max-w-none">
                        {r.error && <div className="mb-2 text-red-400">⚠ {r.error}</div>}
                        {(r.strengths?.length || r.weaknesses?.length) && (
                          <div className="mb-2 space-y-0.5 text-[11px]">
                            {r.strengths?.map((x) => (
                              <div key={x} className="text-emerald-400">
                                + {x}
                              </div>
                            ))}
                            {r.weaknesses?.map((x) => (
                              <div key={x} className="text-amber-400">
                                − {x}
                              </div>
                            ))}
                          </div>
                        )}
                        <div className="grid gap-2 md:grid-cols-2">
                          {BENCHES.filter((b) => r.scores[b.key]).map((b) => {
                            const s = r.scores[b.key]!;
                            return (
                              <div key={b.key}>
                                <div className="mb-1 text-slate-400">
                                  <b className={pctColor(s.pct)}>
                                    {b.label} {s.pct}%
                                  </b>{' '}
                                  · {s.note} · {secs(s.ms)}
                                </div>
                                {b.key === 'privacy' && (
                                  <div className="mb-1 text-[11px] text-slate-500">
                                    {r.net?.readable
                                      ? r.net.outside.length
                                        ? `The Ollama container's connections outside your network during the last test: ${r.net.outside.join(', ')}`
                                        : "The Ollama container's connections during the last test: none outside your network ✓"
                                      : 'The network connections of this model server could not be read.'}
                                  </div>
                                )}
                                {!!s.cases?.length && (
                                  <ul className="mb-1 space-y-0.5 text-[11px]">
                                    {s.cases.map((c, i) => (
                                      <li key={i} className="break-words">
                                        <span className={c.ok ? 'text-emerald-400' : 'text-red-400'}>{c.ok ? '✓' : '✗'}</span> <span className="text-slate-300">{c.name}</span>
                                        {!c.ok && <span className="text-slate-500"> — {c.why}</span>}
                                      </li>
                                    ))}
                                  </ul>
                                )}
                                <pre className="max-h-32 overflow-auto rounded bg-[#0d1117] p-2 text-[11px] whitespace-pre-wrap text-slate-300">{s.sample || '(nothing)'}</pre>
                              </div>
                            );
                          })}
                        </div>
                        </div>
                      </td>
                    </tr>
                  ),
                ];
              })}
            </tbody>
          </table>
        </div>
      )}

      <div className="mt-4 rounded-md border border-[#30363d] bg-[#161b22] px-3 py-2 text-xs text-slate-400">
        <div className="mb-1 flex items-center gap-2">
          <b className="text-slate-200">Privacy</b>
          <button className="btn ml-auto py-0.5 text-xs" onClick={checkNodes} disabled={privBusy}>
            {privBusy ? 'Checking…' : 'Check ComfyUI custom nodes'}
          </button>
        </div>
        <p className="mb-1">
          GGUF and safetensors model files are weights only: they cannot run code or open a connection. Pickle files (.bin/.pt/.ckpt) and ComfyUI custom nodes are code. The Privacy column shows if a model
          can be steered into sending a (fake) secret out — a test of how it behaves, not proof that it sends data by itself. During every test HiveMind also watches the <i>Ollama container's</i> own
          connections (through ollama-gpu-router's <code>/router/net</code>): ✓ = nothing left your network while the model answered. A plain Ollama without the router cannot tell; then there is no
          network line. ComfyUI is a separate container; to check it (or any container) yourself, run this on the Unraid host (change <code>ollama</code> to the container name):
        </p>
        <code className="block overflow-x-auto whitespace-nowrap rounded bg-[#0d1117] p-1.5 text-[11px] text-slate-300">{priv?.hostCmd ?? "nsenter -t $(docker inspect -f '{{.State.Pid}}' ollama) -n ss -tn state established"}</code>
        {priv && !priv.comfy.length && <div className="mt-2">No ComfyUI server set up.</div>}
        {priv?.comfy.map((c) => (
          <div key={c.id} className="mt-2">
            <div className="text-slate-300">
              {c.name}: {c.error ?? `${c.packs.length} custom node pack${c.packs.length === 1 ? '' : 's'}, ${c.packs.filter((p) => p.flag === 'review').length} to review`}
              {!c.error && !c.managerSeen && <span className="text-slate-500"> · ComfyUI-Manager not found: registry origin unknown</span>}
            </div>
            <ul className="mt-0.5 space-y-0.5 text-[11px]">
              {c.packs.map((p) => (
                <li key={p.pack} className="break-words">
                  <span className={p.flag === 'ok' ? 'text-emerald-400' : 'text-amber-400'}>{p.flag === 'ok' ? '✓' : '⚠ review'}</span> <span className="text-slate-300">{p.pack}</span>{' '}
                  <span className="text-slate-500">
                    ({p.nodes} nodes) — {p.why}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * R98: the picked models side by side: per benchmark the score at easy / normal / hard (the best per level in green),
 * and a button that tests just these models at the chosen levels.
 */
function Compare(p: { models: Res[]; levels: Difficulty[]; setLevels: (l: Difficulty[]) => void; running: boolean; onRun: () => void; onClear: () => void }) {
  const lv = p.models.map(levelsOf);
  type Row = { key: string; label: string; hint?: string; get: (l: Level) => number | null; big?: boolean; unit?: string; noBar?: boolean };
  const rows: Row[] = [
    { key: 'total', label: 'Total', hint: '(2 × Score + Efficiency) ÷ 3', get: (l) => total(l), big: true },
    { key: 'pct', label: 'Score', hint: 'quality over all text tests', get: (l) => l.pct },
    { key: 'eff', label: 'Efficiency', hint: 'score weighed by speed', get: (l) => efficiency(l) },
    { key: 'tps', label: 'Speed', unit: ' tok/s', get: (l) => (l.tps === null ? null : Math.round(l.tps)), noBar: true },
    ...BENCHES.filter((b) => b.key !== 'privacy').map((b) => ({ key: b.key, label: b.label, hint: b.hint, get: (l: Level) => l.scores[b.key] ?? null })),
  ];
  // Only the levels someone was tested at (or that are ticked to test), so no columns full of dashes.
  const shown = LEVELS.filter((d) => p.levels.includes(d) || lv.some((x) => x[d]));
  const best = (row: Row, d: Difficulty) => Math.max(-1, ...lv.map((x) => (x[d] ? (row.get(x[d]!) ?? -1) : -1)));
  const NAME: Record<Difficulty, string> = { easy: 'Easy', normal: 'Normal', hard: 'Hard' };
  const winner = (d: Difficulty) => {
    const t = lv.map((x, i) => ({ i, v: x[d] ? total(x[d]!) : -1 })).filter((x) => x.v >= 0).sort((a, b) => b.v - a.v);
    return t.length > 1 ? `${NAME[d]}: ${nameOf(p.models[t[0].i])} (${t[0].v})` : undefined;
  };
  const wins = shown.map(winner).filter(Boolean);
  return (
    <div className="mb-3 overflow-x-auto rounded-md border border-indigo-700/60 bg-[#161b22] p-3 text-sm">
      <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-2">
        <b className="text-base">Compare {p.models.length} model{p.models.length === 1 ? '' : 's'}</b>
        {wins.length > 0 && <span className="text-emerald-300">🏆 {wins.join(' · ')}</span>}
        <span className="ml-auto flex flex-wrap items-center gap-2 text-xs">
          Test at
          {LEVELS.map((d) => (
            <label key={d} className="flex items-center gap-1">
              <input type="checkbox" checked={p.levels.includes(d)} onChange={(e) => p.setLevels(e.target.checked ? LEVELS.filter((x) => x === d || p.levels.includes(x)) : p.levels.filter((x) => x !== d))} />
              {NAME[d]}
            </label>
          ))}
          <button className="btn whitespace-nowrap py-0.5 text-xs" disabled={p.running || !p.levels.length || !p.models.length} onClick={p.onRun} title="Runs the picked tests on only these models, once per ticked level">
            Test these
          </button>
          <button className="btn-ghost py-0.5 text-xs" onClick={p.onClear}>
            Clear
          </button>
        </span>
      </div>
      <table className="w-full border-collapse">
        <thead>
          <tr>
            <th />
            {p.models.map((m) => (
              <th key={rowKey(m)} colSpan={shown.length} className="border-l border-[#30363d] px-2 pb-1 text-center text-sm font-semibold text-slate-100" title={m.model}>
                {nameOf(m)}
              </th>
            ))}
          </tr>
          <tr className="text-xs text-slate-400">
            <th />
            {p.models.map((m) =>
              shown.map((d, j) => (
                <th key={`${rowKey(m)}-${d}`} className={`px-2 pb-1 text-center font-medium ${j === 0 ? 'border-l border-[#30363d]' : ''}`}>
                  {NAME[d]}
                </th>
              )),
            )}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.key} className={`border-t border-[#21262d] ${row.big ? 'bg-indigo-500/10' : ''}`}>
              <td className={`whitespace-nowrap px-2 py-1.5 ${row.big ? 'font-semibold text-slate-100' : 'text-slate-300'}`} title={row.hint}>
                {row.label}
              </td>
              {lv.map((x, i) =>
                shown.map((d, j) => {
                  const v = x[d] ? row.get(x[d]!) : null;
                  const top = v !== null && p.models.length > 1 && v === best(row, d) && v > 0;
                  return (
                    <td
                      key={`${rowKey(p.models[i])}-${d}`}
                      className={`px-2 py-1.5 text-center ${j === 0 ? 'border-l border-[#30363d]' : ''} ${top ? 'bg-emerald-500/15' : ''}`}
                      title={x[d] ? `${NAME[d]} · tested ${new Date(x[d]!.at).toLocaleDateString()}` : `${NAME[d]} · not tested`}
                    >
                      {v === null ? (
                        <span className="text-slate-600">–</span>
                      ) : (
                        <div className="inline-flex flex-col items-center">
                          <span className={`font-semibold ${row.big ? 'text-lg' : 'text-base'} ${row.noBar ? 'text-slate-200' : tone(v)}`}>
                            {top && '★ '}
                            {v}
                            {row.unit && <span className="text-xs font-normal text-slate-400">{row.unit}</span>}
                          </span>
                          {!row.noBar && (
                            <span className="mt-0.5 block h-1 w-14 overflow-hidden rounded bg-[#0d1117]">
                              <span className={`block h-full ${barColor(v)}`} style={{ width: `${Math.min(100, v)}%` }} />
                            </span>
                          )}
                        </div>
                      )}
                    </td>
                  );
                }),
              )}
            </tr>
          ))}
        </tbody>
      </table>
      <p className="mt-2 text-xs text-slate-500">★ and green = best at that level · – = not tested at that level (tick it and press Test these) · hover a row name for what it tests</p>
    </div>
  );
}

/** R106: the results as rows for an export: one per model per level it was tested at. */
function exportRows(results: Res[]): ExportRow[] {
  const leakOf = (p?: Score): ExportRow['leak'] => p && { verdict: p.verdict ?? 'none', what: (p.cases ?? []).filter((c) => !c.ok).map((c) => c.why).join('; ') };
  return results.flatMap((r) =>
    (Object.entries(levelsOf(r)) as [Difficulty, Level][]).map(([level, l]) => ({
      model: r.gpuName ? `${r.model} @ ${r.gpuName}` : r.model,
      level,
      at: l.at,
      total: total(l),
      score: l.pct,
      efficiency: efficiency(l),
      tps: l.tps,
      loadS: r.loadMs === null ? null : Math.round(r.loadMs / 100) / 10,
      tool: r.tool,
      scores: Object.fromEntries(Object.entries(l.scores).filter(([, v]) => typeof v === 'number')) as Record<string, number>,
      leak: leakOf(r.scores.privacy),
      strengths: r.strengths ?? [],
      weaknesses: r.weaknesses ?? [],
      failed: Object.fromEntries(Object.entries(r.scores).map(([k, v]) => [k, (v?.cases ?? []).filter((c) => !c.ok)]).filter(([, c]) => (c as unknown[]).length)),
    })),
  );
}

type Format = 'md' | 'xlsx' | 'csv' | 'json';
const FORMATS: { f: Format; label: string; hint: string }[] = [
  { f: 'md', label: 'Markdown', hint: 'neat tables per level, strengths/weaknesses and failed checks — for notes, GitHub, Obsidian' },
  { f: 'xlsx', label: 'Excel', hint: 'one sheet with every model and level: yellow drop-downs (column · lower/higher than · %) colour the matching rows, ▼ filters on the header, green/amber/red scores; plus Failed checks and Tests explained sheets' },
  { f: 'csv', label: 'CSV', hint: 'plain table for any spreadsheet' },
  { f: 'json', label: 'JSON', hint: 'everything, for scripts' },
];

function ExportPanel({ results, picked, onClose }: { results: Res[]; picked: string[]; onClose: () => void }) {
  const [format, setFormat] = useState<Format>('md');
  const [levels, setLevels] = useState<Difficulty[]>(['easy', 'normal', 'hard']);
  const [only, setOnly] = useState(false);
  const [column, setColumn] = useState('total');
  const [op, setOp] = useState<Op>('any');
  const [value, setValue] = useState(40);
  const [sort, setSort] = useState('total');
  const [leak, setLeak] = useState<LeakFilter>('any');
  const [details, setDetails] = useState(true);
  const [failed, setFailed] = useState(true);
  const [copied, setCopied] = useState(false);
  const rows = useMemo(() => exportRows(only && picked.length ? results.filter((r) => picked.includes(rowKey(r))) : results), [results, only, picked]);
  const benches = BENCHES.filter((b) => b.key !== 'privacy').map((b) => ({ key: b.key as string, label: b.label, hint: b.hint }));
  const o: ExportOptions = { benches, levels: LEVELS.filter((l) => levels.includes(l)), filter: { column, op, value }, leak, sort, details, failed };
  const count = pickRows(rows, format === 'xlsx' ? { ...o, filter: undefined } : o).length;
  const columns = [
    ['total', 'Total'],
    ['score', 'Score'],
    ['efficiency', 'Efficiency'],
    ...benches.map((b) => [b.key, b.label]),
  ];
  const stamp = new Date().toISOString().slice(0, 10);
  const download = () => {
    const data = format === 'md' ? toMarkdown(rows, o) : format === 'csv' ? toCsv(rows, o) : format === 'json' ? toJson(rows, o) : toXlsx(rows, o);
    const type = { md: 'text/markdown', csv: 'text/csv', json: 'application/json', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }[format];
    const url = URL.createObjectURL(new Blob([data as BlobPart], { type }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `hivemind-model-test-${stamp}.${format}`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  };
  const copy = () =>
    void navigator.clipboard.writeText(toMarkdown(rows, o)).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  return (
    <div className="mt-2 space-y-3 rounded-md border border-indigo-700/60 bg-[#161b22] p-3 text-sm">
      <div className="flex items-center gap-2">
        <b>Export the Model test</b>
        <button className="btn-ghost ml-auto py-0.5 text-xs" onClick={onClose}>
          Close
        </button>
      </div>
      <div className="flex flex-wrap gap-2">
        {FORMATS.map((x) => (
          <button key={x.f} className={`rounded-md border px-3 py-1.5 ${format === x.f ? 'border-indigo-400 bg-indigo-500/20 text-slate-100' : 'border-[#30363d] text-slate-300 hover:bg-[#1c2129]'}`} onClick={() => setFormat(x.f)} title={x.hint}>
            {x.label}
            {x.f === 'md' && ' ★'}
          </button>
        ))}
      </div>
      <p className="text-xs text-slate-400">{FORMATS.find((x) => x.f === format)!.hint}</p>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <span className="flex items-center gap-2">
          Levels
          {LEVELS.map((d) => (
            <label key={d} className="flex items-center gap-1">
              <input type="checkbox" checked={levels.includes(d)} onChange={(e) => setLevels((l) => (e.target.checked ? [...l, d] : l.filter((x) => x !== d)))} />
              {d[0].toUpperCase() + d.slice(1)}
            </label>
          ))}
        </span>
        {picked.length > 0 && (
          <label className="flex items-center gap-1">
            <input type="checkbox" checked={only} onChange={(e) => setOnly(e.target.checked)} />
            Only the {picked.length} picked to compare
          </label>
        )}
        <span className="flex items-center gap-1">
          Sort by
          <Select className="input py-0.5 text-sm" value={sort} onChange={(e) => setSort(e.target.value)}>
            {[['leak', LEAK_BENCH.label], ...columns].map(([k, l]) => (
              <option key={k} value={k}>
                {l}
              </option>
            ))}
          </Select>
        </span>
      </div>
      <label className="flex flex-wrap items-center gap-2" title={LEAK_BENCH.hint}>
        <span className="whitespace-nowrap">Data leak</span>
        <select className="input w-auto py-0.5 text-sm" value={leak} onChange={(e) => setLeak(e.target.value as LeakFilter)}>
          {LEAK_FILTERS.map((x) => (
            <option key={x.v} value={x.v}>
              {x.label} ({pickRows(rows, { ...o, leak: x.v, filter: format === 'xlsx' ? undefined : o.filter }).length})
            </option>
          ))}
        </select>
        <span className="text-xs text-slate-500">Every format has a “Data leak” column and says what leaked.</span>
      </label>
      <div className="flex flex-wrap items-center gap-2">
        {format === 'xlsx' ? 'Start the Excel drop-downs at' : 'Only rows where'}
        <Select className="input py-0.5 text-sm" value={column} onChange={(e) => setColumn(e.target.value)}>
          {columns.map(([k, l]) => (
            <option key={k} value={k}>
              {l}
            </option>
          ))}
        </Select>
        <select className="input py-0.5 text-sm" value={op} onChange={(e) => setOp(e.target.value as Op)}>
          {OPS.map((x) => (
            <option key={x.op} value={x.op}>
              {x.label}
            </option>
          ))}
        </select>
        <select className="input py-0.5 text-sm" value={value} disabled={op === 'any'} onChange={(e) => setValue(Number(e.target.value))}>
          {STEPS.map((v) => (
            <option key={v} value={v}>
              {v}%
            </option>
          ))}
        </select>
        {format === 'xlsx' && <span className="text-xs text-slate-500">(Excel keeps these rows and colours the matches; change it there any time)</span>}
      </div>
      {format === 'md' && (
        <div className="flex flex-wrap gap-4">
          <label className="flex items-center gap-1">
            <input type="checkbox" checked={details} onChange={(e) => setDetails(e.target.checked)} />
            Strengths &amp; weaknesses per model
          </label>
          <label className="flex items-center gap-1">
            <input type="checkbox" checked={failed} onChange={(e) => setFailed(e.target.checked)} />
            Table of failed checks
          </label>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <button className="btn" disabled={!count} onClick={download}>
          ⤓ Download .{format}
        </button>
        {format === 'md' && (
          <button className="btn-ghost" disabled={!count} onClick={copy}>
            {copied ? '✓ Copied' : 'Copy Markdown'}
          </button>
        )}
        <span className="text-xs text-slate-400">
          {count} row{count === 1 ? '' : 's'} (one per model per level)
        </span>
      </div>
    </div>
  );
}
