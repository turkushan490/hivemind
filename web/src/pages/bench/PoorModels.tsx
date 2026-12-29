// R305: models that never ran properly or score under 40, with a Delete. Asks first, and says where the model is used.
import { useState } from 'react';
import { api } from '../../api';
import { Dialog } from '../../components/Dialog';
import { toast } from '../../notify';
import { gbText, scoreOf, type ModelRow } from './calc';

const POOR = 40;
/** An old-test score does not count, and one held back only because the agent test did not run yet is no reason to delete. */
export const poorModels = (rows: ModelRow[]) =>
  rows
    .map((r) => (r.agent === null ? { ...r, score: scoreOf(r.main) } : r))
    .filter((r) => !r.old && (r.score === null || r.score < POOR))
    .sort((a, b) => (b.size ?? 0) - (a.size ?? 0));

const facts = (r: ModelRow) =>
  [r.size ? gbText(r.size) : 'size not known', r.score === null ? 'never ran properly' : `score ${r.score}`, r.main.tps ? `${r.main.tps < 10 ? r.main.tps.toFixed(1) : Math.round(r.main.tps)} tok/s` : 'speed not measured'].join(' · ');

export function PoorModels({ rows, onGone }: { rows: ModelRow[]; onGone: () => void }) {
  const [ask, setAsk] = useState<{ row: ModelRow; usedIn?: string[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const poor = poorModels(rows);
  if (!poor.length) return null;
  const url = (r: ModelRow) => `/api/models/bench/model?model=${encodeURIComponent(r.model)}`;
  const open = async (row: ModelRow) => {
    setAsk({ row });
    try {
      const { usedIn } = await api<{ usedIn: string[] }>(url(row));
      setAsk((a) => (a?.row === row ? { row, usedIn } : a));
    } catch {
      setAsk(null); // api() already showed the reason
    }
  };
  const del = async (row: ModelRow) => {
    setBusy(true);
    try {
      await api(url(row), { method: 'DELETE' });
      toast(`Deleted ${row.name}`, 'ok');
      setAsk(null);
      onGone();
    } catch {
      // api() already showed the reason
    }
    setBusy(false);
  };
  return (
    <details className="mb-3 rounded-md border border-[#30363d] bg-[#161b22] px-3 py-2 text-sm">
      <summary className="cursor-pointer text-slate-300">
        {poor.length} {poor.length === 1 ? 'model' : 'models'} never ran properly or score{poor.length === 1 ? 's' : ''} under {POOR}
      </summary>
      {poor.map((r) => (
        <div key={r.model} className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-[#30363d] pt-2">
          <span className="min-w-0 flex-1 basis-48">
            <span className="break-all" title={r.model}>
              {r.name}
            </span>
            <span className="block text-xs text-slate-400">{facts(r)}</span>
          </span>
          <button type="button" className="btn-ghost px-2 py-0.5 text-xs text-red-400" onClick={() => void open(r)}>
            Delete
          </button>
        </div>
      ))}
      {ask && (
        <Dialog title="Delete this model?" onClose={() => setAsk(null)}>
          <p className="text-sm">
            <b className="break-all">{ask.row.name}</b>
            <span className="block text-slate-400">{facts(ask.row)}</span>
          </p>
          {!ask.usedIn ? (
            <p className="text-sm text-slate-400">Looking where it is used…</p>
          ) : ask.usedIn.length ? (
            <div className="text-sm text-amber-300">
              Used in {ask.usedIn.length} {ask.usedIn.length === 1 ? 'place' : 'places'}, which will need another model:
              <ul className="list-disc pl-5">
                {ask.usedIn.map((u) => (
                  <li key={u} className="break-words">
                    {u}
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <p className="text-sm text-slate-300">Not chosen in any workflow, chat or setting.</p>
          )}
          <div className="flex flex-wrap gap-2">
            <button type="button" className="btn-ghost text-red-400" disabled={busy || !ask.usedIn} onClick={() => void del(ask.row)}>
              {busy ? 'Deleting…' : 'Delete from the disk'}
            </button>
            <button type="button" className="btn" onClick={() => setAsk(null)}>
              Keep it
            </button>
          </div>
        </Dialog>
      )}
    </details>
  );
}
