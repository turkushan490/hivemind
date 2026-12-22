// Export the test results as Markdown, Excel, CSV or JSON (moved here from the page, works as before).
import { useMemo, useState } from 'react';
import { Select } from '../../components/Select';
import { LEAK_BENCH, LEAK_FILTERS, OPS, STEPS, pick as pickRows, toCsv, toJson, toMarkdown, toXlsx, type ExportOptions, type LeakFilter, type Op } from '../benchExport';
import { exportRows, rowKey } from './calc';
import { BENCHES, LEVELS, type Difficulty, type Res } from './types';

type Format = 'md' | 'xlsx' | 'csv' | 'json';
const FORMATS: { f: Format; label: string; hint: string }[] = [
  { f: 'md', label: 'Markdown', hint: 'neat tables per level, strengths/weaknesses and failed checks — for notes, GitHub, Obsidian' },
  { f: 'xlsx', label: 'Excel', hint: 'one sheet with every model and level: yellow drop-downs (column · lower/higher than · %) colour the matching rows, ▼ filters on the header, green/amber/red scores; plus Failed checks and Tests explained sheets' },
  { f: 'csv', label: 'CSV', hint: 'plain table for any spreadsheet' },
  { f: 'json', label: 'JSON', hint: 'everything, for scripts' },
];

export function ExportPanel({ results, picked, onClose }: { results: Res[]; picked: string[]; onClose: () => void }) {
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
  const rows = useMemo(() => exportRows(only && picked.length ? results.filter((r) => picked.includes(rowKey(r)) || picked.includes(r.model)) : results), [results, only, picked]);
  const benches = BENCHES.filter((b) => b.key !== 'privacy').map((b) => ({ key: b.key as string, label: b.label, hint: b.hint }));
  const o: ExportOptions = { benches, levels: LEVELS.filter((l) => levels.includes(l)), filter: { column, op, value }, leak, sort, details, failed };
  const count = pickRows(rows, format === 'xlsx' ? { ...o, filter: undefined } : o).length;
  const columns = [['total', 'Total'], ['score', 'Score'], ['efficiency', 'Efficiency'], ...benches.map((b) => [b.key, b.label])];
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
    <div className="mb-3 space-y-3 rounded-md border border-indigo-700/60 bg-[#161b22] p-3 text-sm">
      <div className="flex items-center gap-2">
        <b>Export the results</b>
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
          <Select className="input w-auto py-0.5 text-sm" value={sort} onChange={(e) => setSort(e.target.value)}>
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
        <Select className="input w-auto py-0.5 text-sm" value={column} onChange={(e) => setColumn(e.target.value)}>
          {columns.map(([k, l]) => (
            <option key={k} value={k}>
              {l}
            </option>
          ))}
        </Select>
        <select className="input w-auto py-0.5 text-sm" value={op} onChange={(e) => setOp(e.target.value as Op)}>
          {OPS.map((x) => (
            <option key={x.op} value={x.op}>
              {x.label}
            </option>
          ))}
        </select>
        <select className="input w-auto py-0.5 text-sm" value={value} disabled={op === 'any'} onChange={(e) => setValue(Number(e.target.value))}>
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
