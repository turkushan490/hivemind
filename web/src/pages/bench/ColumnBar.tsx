// R303: the bar above the list: which columns, in which order, at which level; ready sets and own sets. What a user
// chose is kept on the server, for the PC and the phone apart.
import type { BenchColumn, BenchColumnLevel, BenchColumnPrefs, BenchSet, BenchView } from '@hivemind/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../api';
import { useIsPhone } from '../../phone';
import { column, COLUMNS, DEFAULT_VIEW, move, READY_SETS, sameCols, toggle } from './columns';

const PREFS = '/api/models/bench/columns';

/** The view of this kind of device and the own sets. A change shows at once and is saved a moment later. */
export function useColumns(active: boolean) {
  const device = useIsPhone() ? 'phone' : 'pc';
  const [prefs, setPrefs] = useState<BenchColumnPrefs>({ sets: [] });
  const loaded = useRef(false);
  /** Changed here since the page opened: an answer that comes in late does not undo it. */
  const mine = useRef<Partial<BenchColumnPrefs>>({});
  const waiting = useRef<Partial<BenchColumnPrefs>>({});
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const flush = useCallback(() => {
    clearTimeout(timer.current);
    const body = waiting.current;
    waiting.current = {};
    if (Object.keys(body).length) void api(PREFS, { method: 'PUT', body }).catch(() => {}); // toast shown
  }, []);
  useEffect(() => {
    if (!active || loaded.current) return;
    loaded.current = true;
    api<BenchColumnPrefs>(PREFS, { quiet: true })
      .then((p) => setPrefs({ ...p, ...mine.current }))
      .catch(() => {
        loaded.current = false;
      });
  }, [active]);
  useEffect(() => flush, [flush]);
  const change = (c: Partial<BenchColumnPrefs>) => {
    setPrefs((p) => ({ ...p, ...c }));
    mine.current = { ...mine.current, ...c };
    waiting.current = { ...waiting.current, ...c };
    clearTimeout(timer.current);
    timer.current = setTimeout(flush, 500);
  };
  return {
    view: prefs[device] ?? DEFAULT_VIEW[device],
    sets: prefs.sets,
    setView: (v: BenchView) => change({ [device]: v }),
    setSets: (sets: BenchSet[]) => change({ sets }),
  };
}

const LEVEL_CHOICES: [BenchColumnLevel, string][] = [['all', 'All'], ['easy', 'Easy'], ['normal', 'Normal'], ['hard', 'Hard']];
const chip = (on: boolean) => `shrink-0 whitespace-nowrap rounded-full border px-2.5 py-1 text-xs md:py-0.5 ${on ? 'border-indigo-500 bg-indigo-500/15 text-indigo-200' : 'border-[#30363d] text-slate-400 hover:border-slate-500 hover:text-slate-200'}`;
const line = 'flex min-w-0 items-center gap-1.5 overflow-x-auto pb-1 md:flex-wrap md:overflow-visible md:pb-0';

export function ColumnBar({ view, setView, sets, setSets }: { view: BenchView; setView: (v: BenchView) => void; sets: BenchSet[]; setSets: (s: BenchSet[]) => void }) {
  const [ordering, setOrdering] = useState(false);
  const [naming, setNaming] = useState<string | null>(null);
  const [drag, setDrag] = useState<BenchColumn | null>(null);
  const cols = (c: BenchColumn[]) => setView({ ...view, cols: c });
  const off = COLUMNS.filter((c) => !view.cols.includes(c.key));
  const save = () => {
    const name = naming?.trim().slice(0, 40);
    if (!name || !view.cols.length) return;
    setSets([...sets.filter((s) => s.name !== name), { name, cols: view.cols }]);
    setNaming(null);
  };
  return (
    <div className="mb-2 min-w-0 space-y-1.5 rounded-md border border-[#30363d] bg-[#161b22] px-2 py-2" data-testid="column-bar">
      <div className={line} role="group" aria-label="Sets of columns">
        <span className="shrink-0 text-xs text-slate-500">Sets</span>
        {READY_SETS.map((s) => (
          <button key={s.name} type="button" className={chip(sameCols(s.cols, view.cols))} aria-pressed={sameCols(s.cols, view.cols)} onClick={() => cols(s.cols)}>
            {s.name}
          </button>
        ))}
        {sets.map((s) => (
          <span key={`own-${s.name}`} className={`${chip(sameCols(s.cols, view.cols))} inline-flex items-center gap-1 max-md:py-0`}>
            <button type="button" aria-pressed={sameCols(s.cols, view.cols)} onClick={() => cols(s.cols)}>
              {s.name}
            </button>
            <button type="button" className="px-0.5 text-slate-500 hover:text-red-300" aria-label={`Remove the set ${s.name}`} title="Remove this set" onClick={() => setSets(sets.filter((x) => x !== s))}>
              ✕
            </button>
          </span>
        ))}
        {naming === null ? (
          <button type="button" className="btn-ghost shrink-0 whitespace-nowrap py-0.5 text-xs" disabled={!view.cols.length} onClick={() => setNaming('')}>
            Save as set
          </button>
        ) : (
          <form className="flex shrink-0 items-center gap-1" onSubmit={(e) => (e.preventDefault(), save())}>
            <input className="input w-36 py-0.5 text-xs" autoFocus maxLength={40} placeholder="Name of the set" aria-label="Name of the set" value={naming} onChange={(e) => setNaming(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && setNaming(null)} />
            <button className="btn py-0.5 text-xs" disabled={!naming.trim()}>
              Save
            </button>
            <button type="button" className="btn-ghost py-0.5 text-xs" onClick={() => setNaming(null)}>
              Cancel
            </button>
          </form>
        )}
      </div>
      <div className={line} role="group" aria-label="Columns">
        <span className="shrink-0 text-xs text-slate-500">Columns</span>
        {view.cols.map((k, i) => {
          const c = column(k);
          return (
            <span
              key={k}
              className={`${chip(true)} inline-flex items-center gap-1 max-md:py-0 ${drag === k ? 'opacity-50' : ''}`}
              draggable
              onDragStart={(e) => {
                e.dataTransfer.setData('text/plain', k);
                e.dataTransfer.effectAllowed = 'move';
                setDrag(k);
              }}
              onDragEnd={() => setDrag(null)}
              onDragOver={(e) => drag && e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                if (drag) cols(move(view.cols, drag, k));
                setDrag(null);
              }}
            >
              {ordering && (
                <button type="button" className="px-1 disabled:opacity-30" disabled={i === 0} aria-label={`${c.label} to the left`} onClick={() => cols(move(view.cols, k, -1))}>
                  ◂
                </button>
              )}
              <button type="button" aria-pressed title={`${c.hint}. Click to hide, drag to move`} onClick={() => cols(toggle(view.cols, k))}>
                {c.label}
              </button>
              {ordering && (
                <button type="button" className="px-1 disabled:opacity-30" disabled={i === view.cols.length - 1} aria-label={`${c.label} to the right`} onClick={() => cols(move(view.cols, k, 1))}>
                  ▸
                </button>
              )}
            </span>
          );
        })}
        {view.cols.length > 1 && (
          <button type="button" className="btn-ghost shrink-0 whitespace-nowrap py-0.5 text-xs" aria-pressed={ordering} onClick={() => setOrdering(!ordering)}>
            {ordering ? 'Done' : 'Change order'}
          </button>
        )}
        {off.map((c) => (
          <button key={c.key} type="button" className={chip(false)} aria-pressed={false} title={c.hint} onClick={() => cols(toggle(view.cols, c.key))}>
            + {c.label}
          </button>
        ))}
      </div>
      <div className={line} role="group" aria-label="Level of the questions">
        <span className="shrink-0 text-xs text-slate-500">Level</span>
        {LEVEL_CHOICES.map(([v, label]) => (
          <button key={v} type="button" className={chip(view.level === v)} aria-pressed={view.level === v} onClick={() => setView({ ...view, level: v })}>
            {label}
          </button>
        ))}
        {view.level !== 'all' && <span className="shrink-0 whitespace-nowrap text-xs text-slate-500">the scores are of the {view.level} questions only</span>}
      </div>
    </div>
  );
}
