import type { Problem } from '@hivemind/shared';
import { useEffect, useState } from 'react';
import { api } from '../api';
import { toast } from '../notify';
import { useStored } from '../stored';

const SOURCE: Record<Problem['source'], { label: string; cls: string }> = {
  crash: { label: 'server crash', cls: 'bg-red-600 text-white' },
  server: { label: 'server', cls: 'bg-red-900/60 text-red-200' },
  run: { label: 'run', cls: 'bg-amber-900/60 text-amber-200' },
  provider: { label: 'provider', cls: 'bg-violet-900/60 text-violet-200' },
  web: { label: 'web page', cls: 'bg-slate-700 text-slate-200' },
  voice: { label: 'voice', cls: 'bg-sky-900/60 text-sky-200' },
};

/** A "stopped unexpectedly last time" line: a restart (usually a deploy), not a real crash. */
export const isRestart = (p: Problem) => p.source === 'crash' && /stopped unexpectedly/i.test(p.message);

export function Problems({ onSeen, active }: { onSeen: () => void; active: boolean }) {
  const [list, setList] = useState<Problem[]>([]);
  const [archived, setArchived] = useState(false);
  const [hideRestarts, setHideRestarts] = useStored<boolean>('problems.hideRestarts', false);
  // R57: the same pick pattern as the chat list's 🗄 Archive: tick, then act on the ticked ones (or all).
  const [pick, setPick] = useState<Set<number> | null>(null);

  const load = async (view = archived) => {
    setList(await api<Problem[]>(`/api/problems${view ? '?archived=1' : ''}`));
    if (!view) {
      await api('/api/problems/seen', { method: 'POST' });
      onSeen();
    }
  };
  // Reload every time the tab is opened, so new problems show up.
  useEffect(() => {
    if (active) void load();
  }, [active]);

  const shown = hideRestarts ? list.filter((p) => !isRestart(p)) : list;
  const bulk = async (action: 'archive' | 'restore' | 'delete', all: boolean) => {
    const ids = all ? shown.map((p) => p.id) : [...(pick ?? [])];
    if (!ids.length) return;
    if (action === 'delete' && !confirm(`Delete ${ids.length} problem${ids.length === 1 ? '' : 's'}? This cannot be undone.`)) return;
    try {
      const r = await api<{ changed: number }>('/api/problems/bulk', { body: { ids, action } });
      toast(`${r.changed} problem${r.changed === 1 ? '' : 's'} ${action === 'archive' ? 'archived' : action === 'restore' ? 'restored' : 'deleted'}`, 'ok');
      setPick(null);
      await load();
    } catch {}
  };
  const switchView = (v: boolean) => {
    setArchived(v);
    setPick(null);
    void load(v);
  };
  const tick = (id: number, on: boolean) =>
    setPick((p) => {
      const n = new Set(p ?? []);
      if (on) n.add(id);
      else n.delete(id);
      return n;
    });

  return (
    <div className="card space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="font-semibold">Problems</h2>
        <span className="text-sm text-slate-400">Crashes, failed models and errors, newest first. Kept after restarts.</span>
      </div>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <div className="flex overflow-hidden rounded-md border border-[#30363d] text-xs" role="group" aria-label="Which problems">
          {([false, true] as const).map((v) => (
            <button key={String(v)} className={`px-2 py-1 ${archived === v ? 'bg-[#21262d] text-white' : 'text-slate-400 hover:text-white'}`} aria-pressed={archived === v} onClick={() => switchView(v)}>
              {v ? '🗄 Archived' : 'Problems'}
            </button>
          ))}
        </div>
        <label className="flex items-center gap-1 text-xs text-slate-400">
          <input type="checkbox" checked={hideRestarts} onChange={(e) => setHideRestarts(e.target.checked)} />
          Hide restarts
        </label>
        <span className="ml-auto" />
        <button className={`btn-ghost px-2 py-1 text-xs ${pick ? 'bg-[#21262d] text-slate-100' : ''}`} disabled={!shown.length && !pick} onClick={() => setPick((p) => (p ? null : new Set()))}>
          ☑ Select
        </button>
        <button className="btn-ghost px-2 py-1 text-xs" onClick={() => void load()}>
          Refresh
        </button>
        {!archived && (
          <button
            className="btn-ghost px-2 py-1 text-xs text-red-400"
            disabled={list.length === 0}
            onClick={async () => {
              if (!confirm('Clear the problem log?')) return;
              await api('/api/problems', { method: 'DELETE' });
              void load();
            }}
          >
            Clear
          </button>
        )}
      </div>
      {pick && (
        <div className="space-y-1 rounded-md border border-[#30363d] p-2 text-xs" data-testid="problems-pick">
          <p className="text-slate-400">Tick problems, then act on the ticked ones or on every one shown{hideRestarts ? ' (restarts hidden)' : ''}.</p>
          <div className="flex flex-wrap gap-1">
            <button className="btn-ghost px-2 py-1 text-xs" onClick={() => setPick(pick.size === shown.length ? new Set() : new Set(shown.map((p) => p.id)))}>
              {pick.size === shown.length && shown.length ? 'Select none' : 'Select all'}
            </button>
            {archived ? (
              <button className="btn px-2 py-1 text-xs" disabled={!pick.size} onClick={() => void bulk('restore', false)}>
                Restore selected ({pick.size})
              </button>
            ) : (
              <>
                <button className="btn px-2 py-1 text-xs" disabled={!pick.size} onClick={() => void bulk('archive', false)}>
                  Archive selected ({pick.size})
                </button>
                <button className="btn-ghost px-2 py-1 text-xs" disabled={!shown.length} onClick={() => void bulk('archive', true)}>
                  Archive all ({shown.length})
                </button>
              </>
            )}
            <button className="btn-ghost px-2 py-1 text-xs text-red-300" disabled={!pick.size} onClick={() => void bulk('delete', false)}>
              Delete selected
            </button>
            <button className="btn-ghost px-2 py-1 text-xs" onClick={() => setPick(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}
      {shown.length === 0 && (archived ? <p className="text-sm text-slate-500">Nothing archived.</p> : <p className="text-sm text-emerald-400">No problems. Everything ran fine.</p>)}
      {shown.map((p) => (
        <div key={p.id} className="flex items-start gap-2">
          {pick && <input type="checkbox" className="mt-2.5 shrink-0" aria-label={`Select problem ${p.id}`} checked={pick.has(p.id)} onChange={(e) => tick(p.id, e.target.checked)} />}
          <details className={`min-w-0 flex-1 rounded-md border p-2 text-sm ${p.seen || archived ? 'border-[#30363d]' : 'border-red-800 bg-red-950/20'}`}>
            <summary className="flex cursor-pointer flex-wrap items-center gap-2">
              <span className={`rounded px-1.5 text-xs ${SOURCE[p.source]?.cls ?? ''}`}>{isRestart(p) ? 'restart' : (SOURCE[p.source]?.label ?? p.source)}</span>
              <span className="text-xs text-slate-500">#{p.id} · {new Date(p.at.replace(' ', 'T') + 'Z').toLocaleString()}</span>
              <span className="w-full break-words text-slate-200">{p.message}</span>
            </summary>
            {p.runId && <p className="mt-1 text-xs text-slate-500">Run {p.runId}</p>}
            {p.detail && <pre className="mt-2 max-h-72 overflow-auto text-xs whitespace-pre-wrap text-slate-400">{p.detail}</pre>}
          </details>
        </div>
      ))}
    </div>
  );
}
