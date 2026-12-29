import { useState } from 'react';
import { Dialog } from './Dialog';

export const bytesText = (b: number) => (b >= 1e9 ? `${(b / 1e9).toFixed(b >= 1e10 ? 0 : 1)} GB` : b >= 1e6 ? `${Math.round(b / 1e6)} MB` : `${Math.max(b ? 1 : 0, Math.round(b / 1e3))} KB`);

/** What a download can do, the same everywhere: Stop asks to keep or delete; one that failed or was stopped has Retry and Delete. */
export function DownloadActions(p: {
  what: string;
  running: boolean;
  /** What is on the disk of it. Missing: not known (an Ollama on another computer). */
  bytes?: number;
  /** Said with it when the files are not ours to delete. */
  note?: string;
  disabled?: boolean;
  onStop?: () => unknown;
  onRetry?: () => unknown;
  onDelete: () => unknown;
}) {
  const [asking, setAsking] = useState(false);
  const size = p.bytes ? ` ${bytesText(p.bytes)}` : '';
  const small = 'btn-ghost shrink-0 px-2 py-0.5 text-xs';
  const then = (f?: () => unknown) => () => {
    setAsking(false);
    void f?.();
  };
  return (
    <span className="ml-auto flex shrink-0 gap-1">
      {p.running ? (
        p.onStop && (
          <button type="button" className={small} disabled={p.disabled} onClick={() => setAsking(true)}>
            Stop
          </button>
        )
      ) : (
        <>
          {p.onRetry && (
            <button type="button" className={small} disabled={p.disabled} title="Goes on with what is already there" onClick={then(p.onRetry)}>
              Retry
            </button>
          )}
          <button
            type="button"
            className={`${small} text-red-400`}
            disabled={p.disabled}
            onClick={() => confirm(`Delete what is left of ${p.what}?${size && ` This frees${size}.`}${p.note ? ` ${p.note}` : ''}`) && void p.onDelete()}
          >
            Delete{size}
          </button>
        </>
      )}
      {asking && (
        <Dialog title="Stop this download?" onClose={() => setAsking(false)}>
          <p className="break-words text-sm text-slate-300">
            {p.what}
            {size && <span className="text-slate-400"> ·{size} is here</span>}
          </p>
          {p.note && <p className="text-xs text-slate-400">{p.note}</p>}
          <div className="flex flex-wrap gap-2">
            <button type="button" className="btn" onClick={then(p.onStop)}>
              Stop, keep it for later
            </button>
            <button type="button" className="btn-ghost text-red-400" onClick={then(p.onDelete)}>
              Stop and delete
            </button>
          </div>
        </Dialog>
      )}
    </span>
  );
}
