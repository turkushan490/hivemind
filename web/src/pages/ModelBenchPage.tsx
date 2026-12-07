// Model test: one button runs every local model through a coding + tool-calling probe and scores it 0-100%, then shows
// a ranked leaderboard with a bar per model and the raw results. Backed by /api/models/bench (see server agent/modelBench).
import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';

type ToolMode = 'native' | 'text' | 'none' | 'timeout' | 'error';
interface Res {
  model: string;
  tool: ToolMode;
  validArgs: boolean;
  hasCode: boolean;
  chars: number;
  firstMs: number;
  maxGapMs: number;
  totalMs: number;
  stalled: boolean;
  timeout: boolean;
  pct: number;
  note: string;
  codeSample: string;
  toolSample: string;
}
interface State {
  status: 'idle' | 'running' | 'done';
  total: number;
  done: number;
  current: string;
  startedAt: string | null;
  finishedAt: string | null;
  results: Res[];
}

const short = (m: string) => m.split('/').slice(1).join('/') || m;
const provider = (m: string) => m.split('/')[0];
const secs = (n: number) => (n ? `${(n / 1000).toFixed(1)}s` : '—');
const barColor = (p: number) => (p >= 70 ? 'bg-emerald-500' : p >= 40 ? 'bg-amber-500' : 'bg-red-500');
const toolColor = (t: ToolMode) => (t === 'native' ? 'text-emerald-400' : t === 'text' ? 'text-amber-400' : 'text-red-400');
const toolLabel = (r: Res) => (r.tool === 'native' ? (r.validArgs ? 'native ✓' : 'native (bad args)') : r.tool);

export function ModelBenchPage({ active }: { active: boolean }) {
  const [st, setSt] = useState<State | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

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

  // While a run is going, poll so progress + the live leaderboard keep updating.
  useEffect(() => {
    if (!active || st?.status !== 'running') return;
    const t = setInterval(() => void load(), 3000);
    return () => clearInterval(t);
  }, [active, st?.status, load]);

  const run = async () => {
    setBusy(true);
    try {
      const s = await api<State>('/api/models/bench/run', { method: 'POST' });
      setSt(s);
    } catch {
      /* ignore */
    } finally {
      setBusy(false);
    }
  };

  const running = st?.status === 'running';
  const results = st?.results ?? [];
  const best = results[0]?.pct ?? 0;

  return (
    <div className="mx-auto max-w-5xl">
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <div>
          <h2 className="text-lg font-semibold">Model test</h2>
          <p className="text-sm text-slate-400">
            Runs every local model through a coding probe and a tool-calling probe, and scores each 0–100% — how much of the
            agent’s job it can actually do. Nothing leaves the server.
          </p>
        </div>
        <button className="btn ml-auto whitespace-nowrap" onClick={run} disabled={busy || running}>
          {running ? 'Running…' : busy ? 'Starting…' : results.length ? 'Run again' : 'Run full benchmark'}
        </button>
      </div>

      {/* progress */}
      {running && st && (
        <div className="mb-3 rounded-md border border-[#30363d] bg-[#161b22] px-3 py-2 text-sm">
          <div className="mb-1 flex justify-between text-slate-300">
            <span>
              Testing {st.done}/{st.total || '…'} models
            </span>
            <span className="truncate pl-2 text-slate-500">{st.current ? short(st.current) : ''}</span>
          </div>
          <div className="h-1.5 overflow-hidden rounded bg-[#30363d]">
            <div className="h-full bg-sky-500 transition-all" style={{ width: st.total ? `${Math.round((st.done / st.total) * 100)}%` : '0%' }} />
          </div>
        </div>
      )}

      {/* legend */}
      <div className="mb-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-500">
        <span><b className="text-emerald-400">native</b> = real tool calls (works in the agent)</span>
        <span><b className="text-amber-400">text</b> = prints the call as text (HiveMind ignores → stalls)</span>
        <span><b className="text-red-400">none</b> = no tool call</span>
        <span>score ≥70 good · 40–69 weak · &lt;40 unusable</span>
      </div>

      {!results.length && !running && (
        <div className="rounded-md border border-[#30363d] bg-[#161b22] px-4 py-8 text-center text-sm text-slate-500">
          No results yet. Press <b className="text-slate-300">Run full benchmark</b> — it takes a while (every model is loaded, probed and scored) and you can leave this page; results are saved.
        </div>
      )}

      {/* leaderboard */}
      {results.length > 0 && (
        <div className="space-y-1">
          {st?.finishedAt && !running && (
            <div className="mb-1 text-xs text-slate-500">
              {results.length} models · finished {new Date(st.finishedAt).toLocaleString()}
            </div>
          )}
          {results.map((r, i) => {
            const isOpen = open === r.model;
            return (
              <div key={r.model} className="rounded-md border border-[#30363d] bg-[#161b22]">
                <button className="flex w-full items-center gap-2 px-2 py-1.5 text-left text-sm" onClick={() => setOpen(isOpen ? null : r.model)}>
                  <span className="w-6 shrink-0 text-right text-slate-500">{i + 1}</span>
                  <span className="w-36 shrink-0 truncate sm:w-56" title={r.model}>
                    <span className="text-slate-200">{short(r.model)}</span>
                    <span className="ml-1 text-[10px] text-slate-600">{provider(r.model)}</span>
                  </span>
                  {/* bar */}
                  <span className="relative hidden h-4 flex-1 overflow-hidden rounded bg-[#0d1117] sm:block">
                    <span className={`absolute inset-y-0 left-0 ${barColor(r.pct)}`} style={{ width: `${r.pct}%` }} />
                  </span>
                  <span className="w-10 shrink-0 text-right font-semibold text-slate-100">{r.pct}%</span>
                  <span className={`w-28 shrink-0 text-right text-xs ${toolColor(r.tool)}`}>{toolLabel(r)}</span>
                  <span className="hidden w-16 shrink-0 text-right text-xs text-slate-400 md:inline">{r.hasCode ? 'code ✓' : 'code ✗'}</span>
                  <span className="hidden w-20 shrink-0 text-right text-xs text-slate-500 md:inline" title="time to first token">{secs(r.firstMs)}</span>
                </button>
                {isOpen && (
                  <div className="border-t border-[#30363d] px-3 py-2 text-xs">
                    <div className="mb-2 flex flex-wrap gap-x-4 gap-y-1 text-slate-400">
                      <span>tool: <b className={toolColor(r.tool)}>{toolLabel(r)}</b></span>
                      <span>code: {r.hasCode ? 'yes' : 'no'} ({r.chars} chars)</span>
                      <span>first token: {secs(r.firstMs)}</span>
                      <span>biggest pause: {secs(r.maxGapMs)}</span>
                      <span>total: {secs(r.totalMs)}</span>
                      {r.note && <span className="text-amber-400">⚠ {r.note}</span>}
                    </div>
                    <div className="mb-1 text-slate-500">tool-call output:</div>
                    <pre className="mb-2 max-h-28 overflow-auto rounded bg-[#0d1117] p-2 text-[11px] whitespace-pre-wrap text-slate-300">{r.toolSample || '(nothing)'}</pre>
                    <div className="mb-1 text-slate-500">coding output (first 600 chars):</div>
                    <pre className="max-h-40 overflow-auto rounded bg-[#0d1117] p-2 text-[11px] whitespace-pre-wrap text-slate-300">{r.codeSample || '(nothing)'}</pre>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
