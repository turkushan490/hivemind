import { useEffect, useState } from 'react';
import { api } from '../api';
import { bytesText } from '../components/DownloadActions';
import { toast } from '../notify';

interface Left {
  id: string;
  name: string;
  sizeBytes: number;
  at: string;
  why: string;
  canAdd: boolean;
  canRetry: boolean;
}

/** Files on the disk that no colibri model in the list uses. Nothing here is deleted by itself. `turn`: read them again. */
export function ColibriLeft({ turn, onChanged }: { turn: string; onChanged: () => void }) {
  const [left, setLeft] = useState<Left[]>([]);
  const [busy, setBusy] = useState(false);
  const load = () => api<Left[]>('/api/colibri/left', { quiet: true }).then(setLeft, () => {});
  useEffect(() => {
    void load();
  }, [turn]);
  if (!left.length) return null;
  const act = async (f: () => Promise<unknown>, done: string) => {
    setBusy(true);
    try {
      await f();
      toast(done, 'ok');
    } catch {
      // api() already showed the reason
    }
    setBusy(false);
    await load();
    onChanged();
  };
  return (
    <div className="card space-y-2">
      <h3 className="font-semibold">
        Left behind <span className="text-sm font-normal text-slate-400">{bytesText(left.reduce((n, l) => n + l.sizeBytes, 0))}</span>
      </h3>
      <p className="text-xs text-slate-500">Files on the disk that no model in the list uses. HiveMind never deletes them by itself.</p>
      {left.map((l) => (
        <div key={l.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-[#30363d] pt-2 text-sm">
          <span className="min-w-0 flex-1 basis-56">
            <span className="break-all">{l.name}</span>
            <span className="block text-xs text-slate-400">
              {bytesText(l.sizeBytes)} · {new Date(l.at).toLocaleDateString()} · {l.why}
            </span>
          </span>
          <span className="ml-auto flex shrink-0 gap-1">
            {(l.canAdd || l.canRetry) && (
              <button
                type="button"
                className="btn-ghost px-2 py-0.5 text-xs"
                disabled={busy}
                onClick={() => void act(() => api('/api/colibri/left/use', { body: { id: l.id } }), l.canAdd ? `Adding ${l.name}…` : `Going on with ${l.name}…`)}
              >
                {l.canAdd ? 'Add to the list' : 'Retry'}
              </button>
            )}
            <button
              type="button"
              className="btn-ghost px-2 py-0.5 text-xs text-red-400"
              disabled={busy}
              onClick={() =>
                confirm(`Delete ${l.name} from the disk? This frees ${bytesText(l.sizeBytes)}. It cannot be undone.`) &&
                void act(() => api(`/api/colibri/left?id=${encodeURIComponent(l.id)}`, { method: 'DELETE' }), `Deleted ${l.name}`)
              }
            >
              Delete
            </button>
          </span>
        </div>
      ))}
    </div>
  );
}
