// Model test: runs the local models through separate benchmarks (coding, tool calling, chat, memory of the earlier
// conversation, long context), each with its own score, at a chosen difficulty — plus load time, time to first token,
// tokens per second and total time. A sortable table with a column per benchmark. Backed by /api/models/bench.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../api';

const BENCHES = [
  { key: 'code', label: 'Coding', hint: 'writes a function; the code is run against tests' },
  { key: 'tools', label: 'Tools', hint: 'calls the right tool with the right arguments' },
  { key: 'chat', label: 'Chat', hint: 'a question with one right answer: quality + speed' },
  { key: 'memory', label: 'Memory', hint: 'a follow-up that needs the earlier turns of the conversation' },
  { key: 'long', label: 'Long context', hint: 'a fact at the very start of a long text' },
  { key: 'planning', label: 'Planning', hint: 'makes a step plan; code checks it against a checklist (order, test, rollback)' },
  { key: 'decisions', label: 'Decisions', hint: 'sorts messages into chat / code / picture / search (routing)' },
  { key: 'instructions', label: 'Instructions', hint: 'keeps exact format rules (word count, JSON only, no extra text)' },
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
  verdict?: 'ok' | 'warn' | 'fail';
}
interface Comfy {
  id: string;
  name: string;
  packs: { pack: string; nodes: number; registry: boolean | null; network: string[]; flag: 'ok' | 'review'; why: string }[];
  managerSeen: boolean;
  error?: string;
}
const VERDICT = { ok: ['✓', 'text-emerald-400'], warn: ['⚠', 'text-amber-400'], fail: ['✕', 'text-red-400'] } as const;
/** R93: "Sends data" — ✓ nothing left the LAN, ⚠ only HiveMind itself went out, ✕ the model server went out, ? cannot be watched. */
const EGRESS = { ...VERDICT, unknown: ['?', 'text-slate-400'] } as const;
const EGRESS_HINT = 'R93: did the model server (or HiveMind) open a connection outside your LAN while this model was tested? ✓ no · ✕ yes · ⚠ only HiveMind itself · ? the model server cannot be watched (needs the ollama-gpu-router image). Measured on every run, not part of the score';
interface Egress {
  verdict: keyof typeof EGRESS;
  why: string;
  server: { watching: boolean; outside: { remote: string; program: string }[] } | null;
}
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
  egress?: Egress;
}
interface State {
  nightly?: { at: string; tested: string[] };
  status: 'idle' | 'running' | 'done';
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
}
type SortKey = 'model' | 'pct' | Bench | 'egress' | 'loadMs' | 'firstMs' | 'tps' | 'totalMs' | 'at';

const short = (m: string) => m.split('/').slice(1).join('/') || m;
const provider = (m: string) => m.split('/')[0];
const secs = (n: number | null | undefined) => (n ? (n >= 60_000 ? `${Math.floor(n / 60_000)}m ${Math.round((n % 60_000) / 1000)}s` : `${(n / 1000).toFixed(1)}s`) : '—');
const pctColor = (p: number) => (p >= 70 ? 'text-emerald-400' : p >= 40 ? 'text-amber-400' : 'text-red-400');
const barColor = (p: number) => (p >= 70 ? 'bg-emerald-500' : p >= 40 ? 'bg-amber-500' : 'bg-red-500');

export function ModelBenchPage({ active }: { active: boolean }) {
  const [st, setSt] = useState<State | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [difficulty, setDifficulty] = useState<Difficulty>('normal');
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
    if (!active || st?.status !== 'running') return;
    const t = setInterval(() => void load(), 3000);
    return () => clearInterval(t);
  }, [active, st?.status, load]);

  const run = async () => {
    setBusy(true);
    try {
      setSt(await api<State>('/api/models/bench/run', { method: 'POST', body: { difficulty, benchmarks: pick } }));
    } catch {
      /* toast shown */
    } finally {
      setBusy(false);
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
      if (k === 'model') return short(r.model).toLowerCase();
      if (k === 'at') return r.at || '';
      if (k === 'egress') return r.egress ? { fail: 3, warn: 2, unknown: 1, ok: 0 }[r.egress.verdict] : -1;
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
        <h2 className="text-lg font-semibold">Model test</h2>
        <p className="text-sm text-slate-400">
          Runs the local models through separate benchmarks, each with its own score, and measures load time, time to first token and tokens per second. It runs in the background and waits while a chat
          answers or ComfyUI holds the GPU. The test itself sends nothing out; the <b className="text-slate-300">Sends data</b> column shows whether the model server did.
        </p>
      </div>

      <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-md border border-[#30363d] bg-[#161b22] px-3 py-2 text-sm">
        <label className="flex items-center gap-2">
          Difficulty
          <select className="input py-0.5" value={difficulty} onChange={(e) => setDifficulty(e.target.value as Difficulty)} disabled={running}>
            <option value="easy">Easy</option>
            <option value="normal">Normal</option>
            <option value="hard">Hard</option>
          </select>
        </label>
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
        {running ? (
          <button className="btn ml-auto" onClick={stop}>
            Stop
          </button>
        ) : (
          <button className="btn ml-auto whitespace-nowrap" onClick={run} disabled={busy || !pick.length}>
            {busy ? 'Starting…' : 'Run test'}
          </button>
        )}
      </div>

      {running && st && (
        <div className="mb-3 rounded-md border border-[#30363d] bg-[#161b22] px-3 py-2 text-sm">
          <div className="mb-1 flex justify-between gap-2 text-slate-300">
            <span>
              Testing {st.done}/{st.total || '…'} models · {st.difficulty}
            </span>
            <span className="truncate text-slate-500">
              {st.current ? short(st.current) : ''}
              {st.phase ? ` — ${st.phase}` : ''}
            </span>
          </div>
          <div className="h-1.5 overflow-hidden rounded bg-[#30363d]">
            <div className="h-full bg-sky-500 transition-all" style={{ width: st.total ? `${Math.round((st.done / st.total) * 100)}%` : '0%' }} />
          </div>
        </div>
      )}

      <div className="mb-2 text-xs text-slate-500">
        🌙 New or changed models are tested every night in the training window, when no chat or picture job runs.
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

      {results.length > 0 && (
        <div className="overflow-x-auto rounded-md border border-[#30363d] bg-[#161b22]">
          <table className="w-full text-xs">
            <thead className="border-b border-[#30363d] text-slate-400">
              <tr>
                {head('model', 'Model')}
                {head('pct', 'Score', 'average of the benchmarks run (privacy is not counted)')}
                {BENCHES.map((b) => head(b.key, b.label, b.hint))}
                {head('egress', 'Sends data', EGRESS_HINT)}
                {head('loadMs', 'Load', 'cold load time, as the server reports it')}
                {head('firstMs', 'First token', 'time to the first token of the first call (includes loading)')}
                {head('tps', 'tok/s', 'tokens per second while writing')}
                {head('totalMs', 'Total', 'time for all its benchmarks')}
                {head('at', 'Tested')}
              </tr>
            </thead>
            <tbody>
              {results.map((r) => {
                const isOpen = open === r.model;
                return [
                  <tr key={r.model} className="cursor-pointer border-b border-[#21262d] hover:bg-[#1c2129]" onClick={() => setOpen(isOpen ? null : r.model)}>
                    <td className="max-w-[16rem] truncate px-2 py-1.5" title={r.model}>
                      <span className="text-slate-200">{short(r.model)}</span>
                      <span className="ml-1 text-[10px] text-slate-600">{provider(r.model)}</span>
                    </td>
                    <td className="px-2 py-1.5 text-right">
                      <span className="inline-flex items-center gap-1.5">
                        <span className="hidden h-1.5 w-12 overflow-hidden rounded bg-[#0d1117] sm:inline-block">
                          <span className={`block h-full ${barColor(r.pct)}`} style={{ width: `${r.pct}%` }} />
                        </span>
                        <b className="text-slate-100">{r.pct}%</b>
                      </span>
                    </td>
                    {BENCHES.map((b) => {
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
                    {(() => {
                      const v = r.egress ? EGRESS[r.egress.verdict] : null;
                      return (
                        <td className={`px-2 py-1.5 text-right ${v ? v[1] : 'text-slate-600'}`} title={r.egress?.why}>
                          {v ? v[0] : '—'}
                        </td>
                      );
                    })()}
                    <td className="px-2 py-1.5 text-right text-slate-400">{secs(r.loadMs)}</td>
                    <td className="px-2 py-1.5 text-right text-slate-400">{secs(r.firstMs)}</td>
                    <td className="px-2 py-1.5 text-right text-slate-400">{r.tps ?? '—'}</td>
                    <td className="px-2 py-1.5 text-right text-slate-400">{secs(r.totalMs)}</td>
                    <td className="whitespace-nowrap px-2 py-1.5 text-right text-slate-500" title={r.difficulty}>
                      {r.at ? new Date(r.at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) : '—'} · {r.difficulty}
                    </td>
                  </tr>,
                  isOpen && (
                    <tr key={`${r.model}-x`} className="border-b border-[#21262d]">
                      <td colSpan={BENCHES.length + 8} className="px-3 py-2">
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
                        {r.egress && (
                          <div className="mb-2 text-[11px]">
                            <b className={EGRESS[r.egress.verdict][1]}>
                              Sends data {EGRESS[r.egress.verdict][0]}
                            </b>{' '}
                            <span className="text-slate-400">— {r.egress.why}</span>
                            {!!r.egress.server?.outside.length && (
                              <ul className="mt-0.5 space-y-0.5">
                                {r.egress.server.outside.map((c) => (
                                  <li key={`${c.remote}|${c.program}`} className="break-words text-red-400">
                                    → {c.remote} <span className="text-slate-500">({c.program})</span>
                                  </li>
                                ))}
                              </ul>
                            )}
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
                                        ? `HiveMind's own connections outside the LAN during the test: ${r.net.outside.join(', ')}`
                                        : "HiveMind's own connections during the test: none outside the LAN ✓"
                                      : "HiveMind's own connections could not be read here."}{' '}
                                    Ollama / ComfyUI run in their own containers: their traffic is not visible from inside HiveMind (see below).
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
          <b className="text-slate-200">Privacy · Sends data</b>
          <button className="btn ml-auto py-0.5 text-xs" onClick={checkNodes} disabled={privBusy}>
            {privBusy ? 'Checking…' : 'Check ComfyUI custom nodes'}
          </button>
        </div>
        <p className="mb-1">
          <b className="text-slate-300">Sends data</b> answers "does this model send anything out?": while each model is tested, HiveMind asks the model server which connections left your LAN. That works when Ollama
          runs as the <b className="text-slate-300">ollama-gpu-router</b> image (it watches Ollama's connections from inside its container, <code>/router/net</code>). A plain Ollama or another server shows{' '}
          <b className="text-slate-300">?</b>: unknown, not safe — check it with the host command below.
        </p>
        <p className="mb-1">
          GGUF and safetensors model files are weights only: they cannot run code or open a connection. Pickle files (.bin/.pt/.ckpt) and ComfyUI custom nodes are code. The Privacy column shows if a model
          can be steered into sending a (fake) secret out. During every test HiveMind watches its <i>own</i> connections; other containers (Ollama, ComfyUI) are separate and cannot be seen from inside
          HiveMind. To check one yourself, run this on the Unraid host (change <code>ollama</code> to the container name):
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
