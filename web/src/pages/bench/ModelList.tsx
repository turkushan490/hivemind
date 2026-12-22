// One list, one row per model. A table on a wide screen, cards on a phone; a click opens everything about the model.
import { Select } from '../../components/Select';
import { fmtTokens, gbText, SIZES, type Filter, type ModelRow, type SizeFilter, type SortKey } from './calc';
import { Counts, dateText, Pct, Sure } from './ui';

const COLS: { key: SortKey; label: string; hint: string; right?: boolean }[] = [
  { key: 'name', label: 'Model', hint: 'the full name is shown when you hover or open it' },
  { key: 'size', label: 'Size', hint: 'size of the model file', right: true },
  { key: 'score', label: 'Rating', hint: 'one number from 0 to 100; hard questions count most. Old tests are grey and do not count', right: true },
  { key: 'passed', label: 'Passed / failed / not run', hint: 'questions answered right, wrong, and that did not run (time-out or error: those do not count)' },
  { key: 'code', label: 'Coding', hint: 'writes code that is run against tests', right: true },
  { key: 'tools', label: 'Tools', hint: 'calls the right tool with the right details', right: true },
  { key: 'memory', label: 'Memory', hint: 'the longest text it still read correctly', right: true },
  { key: 'speed', label: 'Speed', hint: 'tokens per second while writing', right: true },
  { key: 'place', label: 'Tested on', hint: 'where it really ran' },
  { key: 'at', label: 'When', hint: 'the newest test', right: true },
];

const mem = (r: ModelRow) => (r.mem.good ? `${fmtTokens(r.mem.good)}` : r.mem.pct === null ? null : 'none passed');

export function ModelList(p: {
  rows: ModelRow[];
  total: number;
  sort: { key: SortKey; desc: boolean };
  setSort: (s: { key: SortKey; desc: boolean }) => void;
  filter: Filter;
  setFilter: (f: Filter) => void;
  fits: string[];
  onOpen: (model: string) => void;
  open: string | null;
}) {
  const by = (key: SortKey) => p.setSort({ key, desc: p.sort.key === key ? !p.sort.desc : key !== 'name' && key !== 'place' });
  return (
    <div className="mb-3">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <input className="input w-full py-1 sm:w-56" placeholder="Search a model" aria-label="Search a model" value={p.filter.q} onChange={(e) => p.setFilter({ ...p.filter, q: e.target.value })} />
        <Select className="input w-auto py-1" aria-label="Size" value={p.filter.size} onChange={(e) => p.setFilter({ ...p.filter, size: e.target.value as SizeFilter })}>
          {SIZES.map((s) => (
            <option key={s.v} value={s.v}>
              {s.label}
            </option>
          ))}
        </Select>
        {p.fits.length > 0 && (
          <Select className="input w-auto py-1" aria-label="Fits on" value={p.filter.fits} onChange={(e) => p.setFilter({ ...p.filter, fits: e.target.value })}>
            <option value="">Any graphics card</option>
            {p.fits.map((f) => (
              <option key={f} value={f}>
                Fits on the {f} alone
              </option>
            ))}
          </Select>
        )}
        {/* Phone: the columns are not visible, so sorting is a drop-down. */}
        <Select className="input w-auto py-1 md:hidden" aria-label="Sort by" value={`${p.sort.key}:${p.sort.desc ? 'd' : 'a'}`} onChange={(e) => p.setSort({ key: e.target.value.split(':')[0] as SortKey, desc: e.target.value.endsWith(':d') })}>
          {COLS.map((c) => (
            <option key={c.key} value={`${c.key}:${c.key === 'name' || c.key === 'place' ? 'a' : 'd'}`}>
              Sort: {c.label}
            </option>
          ))}
        </Select>
        <span className="text-xs text-slate-400">
          {p.rows.length === p.total ? `${p.total} models` : `${p.rows.length} of ${p.total} models`}
        </span>
      </div>

      {/* Wide screen: a table. */}
      <div className="hidden overflow-x-auto rounded-md border border-[#30363d] bg-[#161b22] md:block">
        <table className="w-full text-xs">
          <thead className="border-b border-[#30363d] text-slate-400">
            <tr>
              {COLS.map((c) => (
                <th key={c.key} className={`whitespace-nowrap px-2 py-1.5 font-medium ${c.right ? 'text-right' : 'text-left'}`} title={c.hint} aria-sort={p.sort.key === c.key ? (p.sort.desc ? 'descending' : 'ascending') : undefined}>
                  <button className={`hover:text-slate-200 ${p.sort.key === c.key ? 'text-indigo-300' : ''}`} onClick={() => by(c.key)}>
                    {c.label}
                    {p.sort.key === c.key ? (p.sort.desc ? ' ↓' : ' ↑') : ''}
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {p.rows.map((r) => (
              <tr
                key={r.model}
                tabIndex={0}
                className={`cursor-pointer border-b border-[#21262d] hover:bg-[#1c2129] focus:bg-[#1c2129] focus:outline-none ${p.open === r.model ? 'bg-indigo-500/10' : ''} ${r.old ? 'text-slate-400' : 'text-slate-200'}`}
                onClick={() => p.onOpen(r.model)}
                onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), p.onOpen(r.model))}
              >
                <td className="max-w-[16rem] px-2 py-1.5" title={r.model}>
                  <div className="truncate">{r.name}</div>
                </td>
                <td className="whitespace-nowrap px-2 py-1.5 text-right">{gbText(r.size)}</td>
                <td className="whitespace-nowrap px-2 py-1.5 text-right">
                  {r.score === null ? <span className="italic text-slate-500">nothing ran</span> : <b className={r.old ? 'font-normal text-slate-400' : ''}>{r.score}</b>} <Sure sure={r.sure} old={r.old} />
                  {r.ran && r.ran.ran < r.ran.of && <div className="text-[10px] text-slate-500">only {r.ran.ran} of {r.ran.of} kinds ran</div>}
                </td>
                <td className="px-2 py-1.5">
                  <Counts c={r.counts} />
                </td>
                <td className="px-2 py-1.5 text-right">
                  <Pct v={r.code} old={r.old} />
                </td>
                <td className="px-2 py-1.5 text-right">
                  <Pct v={r.tools} old={r.old} />
                </td>
                <td className="whitespace-nowrap px-2 py-1.5 text-right">{mem(r) ?? <span className="italic text-slate-500">not tested</span>}</td>
                <td className="whitespace-nowrap px-2 py-1.5 text-right">{r.tps ? `${Math.round(r.tps)} tok/s` : '—'}</td>
                <td className="max-w-[12rem] px-2 py-1.5">
                  <div className="truncate" title={r.places.join(', ')}>
                    {r.places.join(', ')}
                  </div>
                </td>
                <td className="whitespace-nowrap px-2 py-1.5 text-right">{dateText(r.at)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Phone: a card per model. */}
      <div className="space-y-2 md:hidden">
        {p.rows.map((r) => (
          <button key={r.model} onClick={() => p.onOpen(r.model)} className={`block w-full min-w-0 rounded-md border border-[#30363d] bg-[#161b22] px-3 py-2 text-left ${r.old ? 'text-slate-400' : 'text-slate-200'}`}>
            <div className="flex items-start gap-2">
              <span className="min-w-0 flex-1 break-words text-sm" title={r.model}>
                {r.name}
              </span>
              <span className="shrink-0 text-right text-sm">
                {r.score === null ? <span className="italic text-slate-500">nothing ran</span> : <b className={r.old ? 'font-normal' : ''}>{r.score}</b>} <Sure sure={r.sure} old={r.old} />
              </span>
            </div>
            <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-slate-400">
              <Counts c={r.counts} />
              <span>
                Coding <Pct v={r.code} old={r.old} />
              </span>
              <span>
                Tools <Pct v={r.tools} old={r.old} />
              </span>
              {mem(r) && <span>Memory {mem(r)}</span>}
            </div>
            <div className="mt-0.5 flex flex-wrap gap-x-3 text-xs text-slate-500">
              <span>{gbText(r.size)}</span>
              {r.tps ? <span>{Math.round(r.tps)} tok/s</span> : null}
              <span className="break-words">{r.places.join(', ')}</span>
              <span>{dateText(r.at)}</span>
            </div>
          </button>
        ))}
      </div>
      {!p.rows.length && p.total > 0 && <p className="rounded-md border border-[#30363d] bg-[#161b22] p-4 text-sm text-slate-400">No model matches the search or filter.</p>}
    </div>
  );
}
