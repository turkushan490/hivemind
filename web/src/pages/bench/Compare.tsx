// Models (or one model on several GPUs) side by side: per kind of test the score at easy / normal / hard, the best in
// each row starred. "not tested" stays "not tested", never 0. A button tests just these models at the ticked levels.
import { useState } from 'react';
import { benchAtLevel, isNew, levelViews, niceName, placeOf, placeText, rowKey, type ModelRow } from './calc';
import { BENCHES, LEVELS, LEVEL_NAME, type Bench, type Difficulty, type Res, type TestTimes } from './types';
import { Pct, Sure, TimedRun } from './ui';

export function Compare(p: { models: Res[]; levels: Difficulty[]; setLevels: (l: Difficulty[]) => void; running: boolean; times?: TestTimes; onRun: (timed: boolean) => void; onClear: () => void }) {
  const sameModel = new Set(p.models.map((m) => m.model)).size < p.models.length;
  const title = (m: Res) => (sameModel ? `${niceName(m.model)} · ${placeText(placeOf(m))}` : niceName(m.model));
  const lv = p.models.map(levelViews);
  const shown = LEVELS.filter((d) => p.levels.includes(d) || lv.some((x) => x[d]));
  type Row = { key: string; label: string; hint?: string; get: (r: Res, i: number, d: Difficulty) => number | null };
  const rows: Row[] = [
    { key: 'all', label: 'All questions', hint: 'only what ran at that level', get: (_r, i, d) => lv[i][d]?.pct ?? null },
    ...BENCHES.filter((b) => b.key !== 'privacy').map((b) => ({ key: b.key, label: b.label, hint: b.hint, get: (r: Res, _i: number, d: Difficulty) => benchAtLevel(r, b.key as Bench, d) })),
  ];
  // Hide rows nobody was tested on.
  const used = rows.filter((row) => p.models.some((m, i) => shown.some((d) => row.get(m, i, d) !== null)));
  // An old test never wins a star while a new one is there.
  const anyNew = p.models.some(isNew);
  const counts = (m: Res) => !anyNew || isNew(m);
  const best = (row: Row, d: Difficulty) => Math.max(-1, ...p.models.map((m, i) => (counts(m) ? (row.get(m, i, d) ?? -1) : -1)));
  return (
    <div className="mb-3 rounded-md border border-indigo-700/60 bg-[#161b22] p-3 text-sm">
      <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-2">
        <b className="text-base">Compare {p.models.length}</b>
        <span className="ml-auto flex flex-wrap items-center gap-2 text-xs">
          Test at
          {LEVELS.map((d) => (
            <label key={d} className="flex items-center gap-1">
              <input type="checkbox" checked={p.levels.includes(d)} onChange={(e) => p.setLevels(e.target.checked ? LEVELS.filter((x) => x === d || p.levels.includes(x)) : p.levels.filter((x) => x !== d))} />
              {LEVEL_NAME[d]}
            </label>
          ))}
          <TimedRun label="Test these" primary disabled={p.running || !p.levels.length || !p.models.length} times={p.times} onRun={p.onRun} title="Tests only these models, once per ticked level" />
          <button className="btn-ghost py-0.5 text-xs" onClick={p.onClear}>
            Close
          </button>
        </span>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-xs">
          <thead>
            <tr>
              <th />
              {p.models.map((m) => (
                <th key={rowKey(m)} colSpan={shown.length} className="border-l border-[#30363d] px-2 pb-1 text-center text-sm font-semibold text-slate-100" title={m.model}>
                  {title(m)} <Sure old={!isNew(m)} sure={m.sure} />
                  <div className="text-[11px] font-normal text-slate-400">{m.tps ? `${Math.round(m.tps)} tokens/s` : 'speed not measured'}</div>
                </th>
              ))}
            </tr>
            <tr className="text-slate-400">
              <th />
              {p.models.map((m) =>
                shown.map((d, j) => (
                  <th key={`${rowKey(m)}-${d}`} className={`px-2 pb-1 text-center font-medium ${j === 0 ? 'border-l border-[#30363d]' : ''}`}>
                    {LEVEL_NAME[d]}
                  </th>
                )),
              )}
            </tr>
          </thead>
          <tbody>
            {used.map((row) => (
              <tr key={row.key} className={`border-t border-[#21262d] ${row.key === 'all' ? 'bg-indigo-500/10' : ''}`}>
                <td className="whitespace-nowrap px-2 py-1.5 text-slate-300" title={row.hint}>
                  {row.label}
                </td>
                {p.models.map((m, i) =>
                  shown.map((d, j) => {
                    const v = row.get(m, i, d);
                    const top = v !== null && counts(m) && p.models.length > 1 && v > 0 && v === best(row, d);
                    return (
                      <td key={`${rowKey(m)}-${d}`} className={`px-2 py-1.5 text-center ${j === 0 ? 'border-l border-[#30363d]' : ''} ${top ? 'bg-emerald-500/15' : ''}`}>
                        {top && <span title="best in this row">★ </span>}
                        <Pct v={v} old={!isNew(m)} />
                      </td>
                    );
                  }),
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="mt-2 text-xs text-slate-500">★ = best at that level · "not tested" is not 0%: tick the level and press Test these · grey = old test, does not count</p>
    </div>
  );
}

/** Pick up to 6 models to put side by side. */
export function ComparePicker({ rows, onPick, onClose }: { rows: ModelRow[]; onPick: (keys: string[]) => void; onClose: () => void }) {
  const [picked, setPicked] = useState<string[]>([]);
  const [q, setQ] = useState('');
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const list = rows.filter((r) => words.every((w) => r.model.toLowerCase().includes(w)));
  return (
    <div className="mb-3 rounded-md border border-indigo-700/60 bg-[#161b22] p-3 text-sm">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <b>Compare models</b>
        <span className="text-xs text-slate-400">pick 2 to 6</span>
        <span className="ml-auto flex gap-2">
          <button className="btn py-0.5 text-xs" disabled={picked.length < 2} onClick={() => onPick(rows.filter((r) => picked.includes(r.model)).map((r) => rowKey(r.main)))}>
            Compare {picked.length || ''}
          </button>
          <button className="btn-ghost py-0.5 text-xs" onClick={onClose}>
            Close
          </button>
        </span>
      </div>
      <input className="input mb-2 py-1" placeholder="Search a model" aria-label="Search a model" value={q} onChange={(e) => setQ(e.target.value)} />
      <div className="grid max-h-60 gap-0.5 overflow-y-auto sm:grid-cols-2">
        {list.map((r) => (
          <label key={r.model} className="flex min-w-0 items-center gap-2" title={r.model}>
            <input type="checkbox" checked={picked.includes(r.model)} disabled={!picked.includes(r.model) && picked.length >= 6} onChange={(e) => setPicked((x) => (e.target.checked ? [...x, r.model] : x.filter((v) => v !== r.model)))} />
            <span className={`truncate ${r.old ? 'text-slate-400' : 'text-slate-200'}`}>{r.name}</span>
          </label>
        ))}
      </div>
    </div>
  );
}
