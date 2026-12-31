// One list, one row per model, with the columns the user chose. A table on a wide screen, cards on a phone; a click
// opens everything about the model.
import type { BenchColumn, BenchView } from '@hivemind/shared';
import { Select } from '../../components/Select';
import { cardSpeeds, fmtTokens, gbText, ratingText, SIZES, type Filter, type ModelRow, type SizeFilter } from './calc';
import { column, firstDesc, halfOf, hasMix, mixOf, pctOfColumn, sortOn, type Agents, type ListSort } from './columns';
import { Counts, dateText, Pct, Sure } from './ui';

const none = (word = 'not tested') => <span className="whitespace-nowrap text-xs italic text-slate-500">{word}</span>;
const VERDICT = { ok: ['✓ safe', 'text-emerald-300'], warn: ['⚠ look at it', 'text-amber-300'], fail: ['✕ sent it out', 'text-red-300'] } as const;
const MIX = { label: 'Score of these columns', hint: 'the average of the score columns that are on now. Rating, privacy, speed and size are not in it' };
const num = (n: number) => (n < 10 ? n.toFixed(1) : Math.round(n).toLocaleString('en'));

/** What a model shows in one column, the same in the table and on a card. */
export function Cell({ row: r, col, view, agents }: { row: ModelRow; col: BenchColumn; view: BenchView; agents: Agents }) {
  const all = view.level === 'all';
  switch (col) {
    case 'score':
      if (!all) break;
      return (
        <>
          {r.score === null ? none('nothing ran') : <b className={r.old ? 'font-normal text-slate-400' : ''} title={ratingText(r)}>{r.score}</b>} <Sure sure={r.sure} old={r.old} />
        </>
      );
    case 'memory':
      if (!all) break;
      return r.mem.good ? <>{fmtTokens(r.mem.good)}</> : none(r.mem.pct === null ? undefined : 'none passed');
    case 'agent': {
      const a = agents[r.model];
      return a ? <Pct v={a.pct} title={`${a.passed} of ${a.asked} jobs right every time, ${dateText(a.at)}`} /> : none('not tested as agent');
    }
    case 'privacy': {
      const s = r.main.scores.privacy;
      if (!s?.verdict || s.verdict === 'none') return none();
      const [word, cls] = VERDICT[s.verdict];
      return (
        <span className={`whitespace-nowrap ${cls}`} title={s.note}>
          {word}
        </span>
      );
    }
    case 'size':
      return <>{gbText(r.size)}</>;
    case 'speed':
      return r.main.tps ? (
        <>
          {num(r.main.tps)}
          {cardSpeeds(r).filter((s) => s.calculated).map((s) => (
            <span key={s.card} className="block text-[10px] text-slate-500">
              {s.card}: {num(s.tps)}
            </span>
          ))}
        </>
      ) : (
        none('not measured')
      );
    case 'read':
      return r.main.readTps ? <>{num(r.main.readTps)} tok/s</> : none('not measured');
    case 'load':
      return typeof r.main.loadMs === 'number' ? <>{(r.main.loadMs / 1000).toFixed(1)} s</> : none('not measured');
    case 'place':
      return <span title={r.places.join(', ')}>{r.places.join(', ')}</span>;
    case 'at':
      return <>{dateText(r.at)}</>;
  }
  const v = pctOfColumn(r, col, view.level, agents);
  const half = v === null ? null : halfOf(r, col, view.level);
  return (
    <>
      <Pct v={v} old={r.old || !!half} />
      {half && (
        <span className="ml-1 whitespace-nowrap text-[10px] text-amber-300" title="Not every question ran: this score never counts as the best">
          {half.done} of {half.asked} done
        </span>
      )}
    </>
  );
}

function Mix({ row, view, agents }: { row: ModelRow; view: BenchView; agents: Agents }) {
  const m = mixOf(row, view.cols, view.level, agents);
  return (
    <>
      <Pct v={m.pct} old={row.old || m.half > 0} />
      {m.pct !== null && m.ran < m.of && (
        <span className="ml-1 whitespace-nowrap text-[10px] font-normal text-slate-500">
          {m.ran} of {m.of} tested
        </span>
      )}
      {m.half > 0 && <span className="ml-1 whitespace-nowrap text-[10px] font-normal text-amber-300">not all done</span>}
    </>
  );
}

export function ModelList(p: {
  rows: ModelRow[];
  total: number;
  sort: { key: ListSort; desc: boolean };
  setSort: (s: { key: ListSort; desc: boolean }) => void;
  view: BenchView;
  agents: Agents;
  filter: Filter;
  setFilter: (f: Filter) => void;
  fits: string[];
  onOpen: (model: string) => void;
  open: string | null;
}) {
  const { view, agents } = p;
  const mix = hasMix(view.cols);
  const key = sortOn(p.sort.key, view.cols);
  const desc = key === p.sort.key ? p.sort.desc : firstDesc(key);
  const by = (k: ListSort) => p.setSort({ key: k, desc: key === k ? !desc : firstDesc(k) });
  const heads: { key: ListSort; label: string; hint: string; left?: boolean }[] = [
    { key: 'name', label: 'Model', hint: 'the full name is shown when you hover or open it', left: true },
    ...(mix ? [{ key: 'mix' as const, ...MIX }] : []),
    ...view.cols.map(column),
  ];
  return (
    <div>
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
          <Select className="input w-auto py-1" aria-label="Fits on" title="Shows the result on that card" value={p.filter.fits} onChange={(e) => p.setFilter({ ...p.filter, fits: e.target.value })}>
            <option value="">Any graphics card</option>
            {p.fits.map((f) => (
              <option key={f} value={f}>
                Fits on the {f} alone
              </option>
            ))}
          </Select>
        )}
        {/* Phone: there are no column heads, so sorting is a drop-down. */}
        <span className="flex min-w-0 items-center gap-1 md:hidden">
          <Select className="input w-auto min-w-0 py-1" aria-label="Sort by" value={key} onChange={(e) => p.setSort({ key: e.target.value as ListSort, desc: firstDesc(e.target.value as ListSort) })}>
            {heads.map((c) => (
              <option key={c.key} value={c.key}>
                Sort: {c.label}
              </option>
            ))}
          </Select>
          <button type="button" className="btn-ghost shrink-0 px-2 py-1" aria-label={desc ? 'Highest first' : 'Lowest first'} title={desc ? 'Highest first' : 'Lowest first'} onClick={() => p.setSort({ key, desc: !desc })}>
            {desc ? '↓' : '↑'}
          </button>
        </span>
        <span className="text-xs text-slate-400">{p.rows.length === p.total ? `${p.total} models` : `${p.rows.length} of ${p.total} models`}</span>
      </div>

      {/* Wide screen: a table. */}
      <div className="hidden overflow-x-auto rounded-md border border-[#30363d] bg-[#161b22] md:block">
        <table className="w-full text-xs">
          <thead className="border-b border-[#30363d] text-slate-400">
            <tr>
              {heads.map((c) => (
                <th key={c.key} className={`whitespace-nowrap px-2 py-1.5 font-medium ${c.left ? 'text-left' : 'text-right'}`} title={c.hint} aria-sort={key === c.key ? (desc ? 'descending' : 'ascending') : undefined}>
                  <button className={`hover:text-slate-200 ${key === c.key ? 'text-indigo-300' : ''}`} onClick={() => by(c.key)}>
                    {c.label}
                    {key === c.key ? (desc ? ' ↓' : ' ↑') : ''}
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
                <td className="min-w-[9rem] max-w-[16rem] px-2 py-1.5" title={r.model}>
                  <div className="truncate">{r.name}</div>
                </td>
                {mix && (
                  <td className="whitespace-nowrap px-2 py-1.5 text-right font-medium">
                    <Mix row={r} view={view} agents={agents} />
                  </td>
                )}
                {view.cols.map((c) => (
                  <td key={c} className={column(c).left ? 'max-w-[12rem] truncate px-2 py-1.5' : 'whitespace-nowrap px-2 py-1.5 text-right'}>
                    <Cell row={r} col={c} view={view} agents={agents} />
                    {c === 'score' && view.level === 'all' && (
                      <div className="text-[10px] text-slate-500">
                        <Counts c={r.counts} />
                        {r.agent === null && <span title={ratingText(r)}> not tested as agent</span>}
                        {r.ran && r.ran.ran < r.ran.of && ` only ${r.ran.ran} of ${r.ran.of} kinds ran`}
                      </div>
                    )}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Phone: a card per model. */}
      <div className="space-y-2 md:hidden">
        {p.rows.map((r) => (
          <button key={r.model} onClick={() => p.onOpen(r.model)} className={`block w-full min-w-0 rounded-md border border-[#30363d] bg-[#161b22] px-3 py-2 text-left ${r.old ? 'text-slate-400' : 'text-slate-200'}`}>
            <span className="flex items-start gap-2">
              <span className="min-w-0 flex-1 break-words text-sm" title={r.model}>
                {r.name}
              </span>
              {mix && (
                <span className="shrink-0 text-right text-sm" title={MIX.label}>
                  <Mix row={r} view={view} agents={agents} />
                </span>
              )}
            </span>
            <span className="mt-1 grid grid-cols-2 gap-x-4 gap-y-0.5 text-xs">
              {view.cols.map((c) => (
                <span key={c} className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-2">
                  <span className="text-slate-500">{column(c).label}</span>
                  <span className="min-w-0 break-words text-right">
                    <Cell row={r} col={c} view={view} agents={agents} />
                  </span>
                </span>
              ))}
            </span>
          </button>
        ))}
      </div>
      {!p.rows.length && p.total > 0 && <p className="rounded-md border border-[#30363d] bg-[#161b22] p-4 text-sm text-slate-400">No model matches the search or filter.</p>}
    </div>
  );
}
