import { useEffect, useState } from 'react';
import { api } from '../api';
import { bytesText } from './DownloadActions';

interface Line {
  kind: string;
  label: string;
  bytes: number;
  left?: number;
  elsewhere?: boolean;
}
interface Storage {
  lines: Line[];
  total: number;
  free: number;
  size: number;
}

/** What takes the disk space, one line per kind; the lines add up to the total. Admins only. */
export function StorageCard({ active }: { active: boolean }) {
  const [st, setSt] = useState<Storage | null>(null);
  const [busy, setBusy] = useState(false);
  const load = async (fresh = false) => {
    setBusy(true);
    setSt(await api<Storage>(`/api/storage${fresh ? '?fresh=1' : ''}`, { quiet: true }).catch(() => null));
    setBusy(false);
  };
  useEffect(() => {
    if (active) void load();
  }, [active]);
  if (!st) return busy ? <div className="card text-sm text-slate-400">Measuring the disk…</div> : null;
  const clear = async (l: Line) => {
    if (!confirm(`Delete the half downloads and loose parts in the Ollama folder that no model uses? This frees ${bytesText(l.left!)}.`)) return;
    await api('/api/storage/ollama-left', { method: 'DELETE' }).catch(() => {}); // api() already showed the reason
    await load(true);
  };
  return (
    <div className="card space-y-2" data-testid="storage">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="font-semibold">Storage</h2>
        <span className="text-sm text-slate-400">
          {bytesText(st.total)} in use by HiveMind · {bytesText(st.free)} of {bytesText(st.size)} free
        </span>
        <button className="btn-ghost ml-auto px-2 py-0.5 text-xs" disabled={busy} onClick={() => void load(true)}>
          {busy ? '…' : 'Measure again'}
        </button>
      </div>
      {st.lines.map((l) => (
        <div key={l.kind + l.label} className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-[#30363d] pt-1.5 text-sm">
          <span className="min-w-0 flex-1 break-words">
            {l.label}
            {l.elsewhere && <span className="block text-xs text-slate-500">as that server says; its folder is not here, so not in the total</span>}
            {!!l.left && (
              <span className="block text-xs text-amber-300">
                {bytesText(l.left)} of it is left behind{l.kind === 'colibri' && ': see Settings → Colibri'}
                {l.kind === 'ollama' && (
                  <button className="btn-ghost ml-2 px-2 py-0.5 text-xs text-red-400" disabled={busy} onClick={() => void clear(l)}>
                    Delete
                  </button>
                )}
              </span>
            )}
          </span>
          <span className="shrink-0 text-right text-slate-300">{bytesText(l.bytes)}</span>
        </div>
      ))}
    </div>
  );
}
