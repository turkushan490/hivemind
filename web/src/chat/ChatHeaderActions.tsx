// Chat header buttons next to the lock: Export (zip / Markdown), Move to trash, and the side-panel toggle.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { exportChat, type ChatExportKind } from './chatApi';
import { MapView } from '../map/Map3D';

const ICON = { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' } as const;

export const DownloadIcon = () => (
  <svg {...ICON} aria-hidden>
    <path d="M12 3v12" />
    <path d="m7 10 5 5 5-5" />
    <path d="M5 21h14" />
  </svg>
);

export const TrashIcon = () => (
  <svg {...ICON} aria-hidden>
    <path d="M3 6h18" />
    <path d="M8 6V4h8v2" />
    <path d="M19 6l-1 14H6L5 6" />
    <path d="M10 11v6M14 11v6" />
  </svg>
);

/** A window with a sidebar on the right; the filled bar shows whether the panel is open. */
export const PanelRightIcon = ({ open }: { open: boolean }) => (
  <svg {...ICON} aria-hidden>
    <rect x="3" y="4" width="18" height="16" rx="2" />
    <path d="M15 4v16" />
    {open && <rect x="15" y="4" width="6" height="16" rx="1" fill="currentColor" stroke="none" opacity="0.45" />}
  </svg>
);

const OPTIONS: { kind: ChatExportKind; label: string; hint: string }[] = [
  { kind: 'zip', label: 'Zip with all files', hint: 'chat.md plus every picture, attachment and artifact' },
  { kind: 'md', label: 'Markdown only', hint: 'The conversation as one .md file' },
];

/** Export button with its small menu: "Zip with all files" / "Markdown only". */
export function ExportMenu({ chatId, labels }: { chatId: string; labels?: boolean }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<ChatExportKind | null>(null);
  const [error, setError] = useState('');
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const run = async (kind: ChatExportKind) => {
    setBusy(kind);
    setError('');
    try {
      await exportChat(chatId, kind);
      setOpen(false);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="relative" ref={box}>
      <button
        className="btn-ghost flex items-center gap-1.5 px-2 py-1 text-xs"
        title="Download this chat"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <DownloadIcon />
        <span className={labels ? '' : 'hidden sm:inline'}>Export</span>
      </button>
      {open && (
        <div role="menu" className="absolute right-0 top-full z-40 mt-1 w-64 rounded-lg border border-[#30363d] bg-[#161b22] p-1 shadow-xl">
          {OPTIONS.map((o) => (
            <button
              key={o.kind}
              role="menuitem"
              disabled={!!busy}
              onClick={() => run(o.kind)}
              className="block w-full rounded-md px-2 py-1.5 text-left text-sm text-slate-200 hover:bg-[#21262d] disabled:opacity-60"
            >
              {busy === o.kind ? 'Preparing…' : o.label}
              <span className="block text-xs text-slate-500">{o.hint}</span>
            </button>
          ))}
          {error && <div className="px-2 py-1 text-xs text-red-300">{error}</div>}
        </div>
      )}
    </div>
  );
}

/** Moves the chat to the trash (it can be put back from the Trash tab). */
export function TrashButton({ onTrash, labels }: { onTrash: () => void; labels?: boolean }) {
  return (
    <button className="btn-ghost flex items-center gap-1.5 px-2 py-1 text-xs hover:text-red-300" title="Move to trash (you can put it back from the Trash tab)" aria-label="Move to trash" onClick={onTrash}>
      <TrashIcon />
      <span className={labels ? '' : 'hidden sm:inline'}>Move to trash</span>
    </button>
  );
}

/** Shows / hides the side panel on the right. */
export function PanelToggle({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  const label = open ? 'Hide the side panel' : 'Show the side panel';
  return (
    <button className={`btn-ghost px-2 py-1 ${open ? 'text-slate-100' : 'text-slate-400'}`} title={label} aria-label={label} aria-pressed={open} onClick={onToggle}>
      <PanelRightIcon open={open} />
    </button>
  );
}

/** Opens the map of this chat: its models, tools, files and pictures, and why it switched models. */
export function MapButton({ chatId, labels }: { chatId: string; labels?: boolean }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [open]);
  return (
    <>
      <button className="btn-ghost flex items-center gap-1.5 px-2 py-1 text-xs" title="The map of this chat: models, tools, files and why it switched" onClick={() => setOpen(true)}>
        <span aria-hidden>◆</span>
        <span className={labels ? '' : 'hidden sm:inline'}>Map</span>
      </button>
      {open && (
        <div className="fixed inset-0 z-50 bg-black/70 p-3 backdrop-blur-sm" onClick={() => setOpen(false)}>
          <div className="h-full w-full overflow-hidden rounded-xl border border-sky-900/60 shadow-2xl" onClick={(e) => e.stopPropagation()}>
            <MapView chatId={chatId} onClose={() => setOpen(false)} />
          </div>
        </div>
      )}
    </>
  );
}

/**
 * P8 (phone): the chat header keeps Lock and the side panel; Map, Export, Share and Trash go in a "⋯" menu with their
 * names (six icon-only buttons in a row could not be told apart).
 */
export function PhoneMoreMenu({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent | TouchEvent) => !box.current?.contains(e.target as Node) && !(e.target as Element)?.closest?.('.fixed.inset-0') && setOpen(false);
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [open]);
  return (
    <div ref={box} className="relative">
      <button className="btn-ghost px-3 text-base" aria-label="More chat actions" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        ⋯
      </button>
      {open && (
        <div role="menu" className="hm-phone-more fixed inset-x-2 top-24 z-40 flex flex-col gap-1 rounded-xl border border-[#30363d] bg-[#161b22] p-2 shadow-2xl">
          {children}
        </div>
      )}
    </div>
  );
}
