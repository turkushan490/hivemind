import type { Problem } from '@hivemind/shared';
import { useEffect, useState } from 'react';
import { api } from '../api';
import { toast } from '../notify';
import { useStored } from '../stored';
import { NightQuestionsHere } from './bench/NightPanel';
import { groupRows, isNotice, rowIds, type LevelFilter, type ProblemRow } from './problemGroups';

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

const when = (at: string) => new Date(at.replace(' ', 'T') + 'Z').toLocaleString();
const LEVELS: { v: LevelFilter; label: string }[] = [
  { v: 'all', label: 'All' },
  { v: 'problem', label: 'Problems' },
  { v: 'solved', label: 'Solved' },
  { v: 'notice', label: 'Notices' },
];
/** R219: red for a problem, a calmer orange for a notice, green for a solved one (R355); the word too, not only the colour. */
const LevelChip = ({ p }: { p: Problem }) =>
  isNotice(p) ? <span className="rounded border border-amber-700/60 px-1.5 text-xs text-amber-300">Notice</span> : p.solvedAt ? <span className="rounded border border-emerald-700 px-1.5 text-xs text-emerald-300">Solved</span> : <span className="rounded border border-red-700/70 px-1.5 text-xs text-red-300">Problem</span>;
const cardCls = (p: Problem, quiet: boolean) => (isNotice(p) ? 'border-amber-900/40 bg-amber-950/10' : p.solvedAt ? 'border-emerald-800 bg-emerald-950/20' : p.seen || quiet ? 'border-red-900/50' : 'border-red-800 bg-red-950/20');

export function Problems({ onSeen, active, isAdmin = false }: { onSeen: () => void; active: boolean; isAdmin?: boolean }) {
  const [list, setList] = useState<Problem[]>([]);
  const [archived, setArchived] = useState(false);
  const [hideRestarts, setHideRestarts] = useStored<boolean>('problems.hideRestarts', false);
  // R219: All / Problems / Notices, remembered in this browser.
  const [level, setLevel] = useStored<LevelFilter>('problems.level', 'all');
  // R57: the same pick pattern as the chat list's 🗄 Archive: tick, then act on the ticked ones (or all).
  const [pick, setPick] = useState<Set<number> | null>(null);

  const load = async (view = archived, lv = level) => {
    const q = [view && 'archived=1', lv !== 'all' && `level=${lv}`].filter(Boolean).join('&');
    setList(await api<Problem[]>(`/api/problems${q ? `?${q}` : ''}`));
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
  const rows = groupRows(shown);
  const words = (n: number) => (level === 'notice' ? `${n} notice${n === 1 ? '' : 's'}` : level === 'problem' || level === 'solved' ? `${n} ${level === 'solved' ? 'solved ' : ''}problem${n === 1 ? '' : 's'}` : `${n} ${n === 1 ? 'entry' : 'entries'}`);
  const bulk = async (action: 'archive' | 'restore' | 'delete', all: boolean) => {
    const ids = all ? shown.map((p) => p.id) : [...(pick ?? [])];
    if (!ids.length) return;
    if (action === 'delete' && !confirm(`Delete ${words(ids.length)}? This cannot be undone.`)) return;
    try {
      const r = await api<{ changed: number }>('/api/problems/bulk', { body: { ids, action } });
      toast(`${words(r.changed)} ${action === 'archive' ? 'archived' : action === 'restore' ? 'restored' : 'deleted'}`, 'ok');
      setPick(null);
      await load();
    } catch {}
  };
  const switchView = (v: boolean) => {
    setArchived(v);
    setPick(null);
    void load(v);
  };
  const switchLevel = (lv: LevelFilter) => {
    setLevel(lv);
    setPick(null);
    void load(archived, lv);
  };
  const tick = (ids: number[], on: boolean) =>
    setPick((p) => {
      const n = new Set(p ?? []);
      for (const id of ids) {
        if (on) n.add(id);
        else n.delete(id);
      }
      return n;
    });
  // R219: Clear says what it clears (it follows the filter; archived ones go too).
  const clearText =
    level === 'notice'
      ? 'Delete every notice in the log, archived ones too? Problems stay. This cannot be undone.'
      : level === 'problem'
        ? 'Delete every open (red) problem in the log, archived ones too? Solved ones and notices stay. This cannot be undone.'
        : level === 'solved'
          ? 'Delete every solved problem in the log, archived ones too? Open problems and notices stay. This cannot be undone.'
          : 'Delete every problem (solved ones too) and notice in the log, archived ones too? This cannot be undone.';

  const one = (p: Problem) => (
    <details className={`min-w-0 flex-1 rounded-md border p-2 text-sm ${cardCls(p, archived)}`}>
      <summary className="flex cursor-pointer flex-wrap items-center gap-2">
        <LevelChip p={p} />
        <span className={`rounded px-1.5 text-xs ${isNotice(p) ? 'bg-slate-800 text-slate-300' : (SOURCE[p.source]?.cls ?? '')}`}>{isRestart(p) ? 'restart' : (SOURCE[p.source]?.label ?? p.source)}</span>
        <span className="text-xs text-slate-500">
          #{p.id} · {when(p.at)}
        </span>
        <span className={`w-full break-words ${isNotice(p) ? 'text-slate-300' : 'text-slate-200'}`}>{p.message}</span>
        {p.solvedAt && <span className="w-full text-xs text-emerald-300">Solved: the program asked again and got its answer, {when(p.solvedAt)}</span>}
      </summary>
      {p.runId && <p className="mt-1 text-xs text-slate-500">Run {p.runId}</p>}
      {p.detail && <pre className="mt-2 max-h-72 overflow-auto text-xs whitespace-pre-wrap text-slate-400">{p.detail}</pre>}
    </details>
  );
  const row = (r: ProblemRow) => {
    const ids = rowIds(r);
    const box = pick && (
      <input
        type="checkbox"
        className="mt-2.5 shrink-0"
        aria-label={r.kind === 'one' ? `Select problem ${r.p.id}` : `Select these ${ids.length} notices`}
        checked={ids.every((id) => pick.has(id))}
        onChange={(e) => tick(ids, e.target.checked)}
      />
    );
    if (r.kind === 'one')
      return (
        <div key={r.p.id} className="flex items-start gap-2">
          {box}
          {one(r.p)}
        </div>
      );
    // R219: the same notice in a row = one card with "8×" and the first and last time; it opens to the single ones.
    const p = r.items[0];
    return (
      <div key={r.key} className="flex items-start gap-2" data-testid="problem-group">
        {box}
        <details className={`min-w-0 flex-1 rounded-md border p-2 text-sm ${cardCls(p, archived)}`}>
          <summary className="flex cursor-pointer flex-wrap items-center gap-2">
            <LevelChip p={p} />
            <span className="rounded bg-amber-900/40 px-1.5 text-xs font-semibold text-amber-200">{r.items.length}×</span>
            <span className="rounded bg-slate-800 px-1.5 text-xs text-slate-300">{SOURCE[p.source]?.label ?? p.source}</span>
            <span className="text-xs text-slate-500">
              first {when(r.first)} · last {when(r.last)}
            </span>
            <span className="w-full break-words text-slate-300">{p.message}</span>
          </summary>
          <div className="mt-2 space-y-1">
            {r.items.map((x) => (
              <div key={x.id} className="flex">
                {one(x)}
              </div>
            ))}
          </div>
        </details>
      </div>
    );
  };

  return (
    <div className="card space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="font-semibold">Problems</h2>
        <span className="text-sm text-slate-400">Red: something failed (counts for the badge). Green: it failed, but the program asked again and got its answer. Orange: a notice about normal work. Newest first, kept after restarts.</span>
      </div>
      <NightQuestionsHere active={active} isAdmin={isAdmin} />
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <div className="flex overflow-hidden rounded-md border border-[#30363d] text-xs" role="group" aria-label="Which problems">
          {([false, true] as const).map((v) => (
            <button key={String(v)} className={`px-2 py-1 ${archived === v ? 'bg-[#21262d] text-white' : 'text-slate-400 hover:text-white'}`} aria-pressed={archived === v} onClick={() => switchView(v)}>
              {v ? '🗄 Archived' : 'Problems'}
            </button>
          ))}
        </div>
        <div className="flex overflow-hidden rounded-md border border-[#30363d] text-xs" role="group" aria-label="Problems or notices">
          {LEVELS.map((l) => (
            <button key={l.v} className={`px-2 py-1 ${level === l.v ? 'bg-[#21262d] text-white' : 'text-slate-400 hover:text-white'}`} aria-pressed={level === l.v} onClick={() => switchLevel(l.v)}>
              {l.label}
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
            title={clearText}
            onClick={async () => {
              if (!confirm(clearText)) return;
              const r = await api<{ changed?: number }>(`/api/problems${level === 'all' ? '' : `?level=${level}`}`, { method: 'DELETE' }).catch(() => undefined);
              if (r) toast(`${words(r.changed ?? 0)} cleared`, 'ok');
              void load();
            }}
          >
            {level === 'notice' ? 'Clear notices' : level === 'problem' ? 'Clear problems' : level === 'solved' ? 'Clear solved' : 'Clear all'}
          </button>
        )}
      </div>
      {pick && (
        <div className="space-y-1 rounded-md border border-[#30363d] p-2 text-xs" data-testid="problems-pick">
          <p className="text-slate-400">Tick entries (a grouped card ticks all of its notices), then act on the ticked ones or on every one shown{hideRestarts ? ' (restarts hidden)' : ''}.</p>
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
      {shown.length === 0 &&
        (archived ? (
          <p className="text-sm text-slate-500">Nothing archived.</p>
        ) : level === 'notice' ? (
          <p className="text-sm text-slate-500">No notices.</p>
        ) : level === 'solved' ? (
          <p className="text-sm text-slate-500">No solved problems.</p>
        ) : (
          <p className="text-sm text-emerald-400">No problems. Everything ran fine.</p>
        ))}
      {rows.map(row)}
    </div>
  );
}
