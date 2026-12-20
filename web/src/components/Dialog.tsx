import { useEffect, type ReactNode } from 'react';

/** A pop-up in the middle of the screen. Escape and ✕ close it; a click next to it does not (a half-filled form would be lost). */
export function Dialog({ title, onClose, children, wide }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  useEffect(() => {
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-3">
      <div role="dialog" aria-modal="true" aria-label={title} className={`card hm-pop flex max-h-[92vh] w-full flex-col ${wide ? 'max-w-2xl' : 'max-w-md'}`}>
        <div className="flex items-center gap-2 pb-3">
          <h3 className="text-lg font-semibold">{title}</h3>
          <button type="button" className="btn-ghost ml-auto px-2 py-0.5" aria-label="Close" onClick={onClose}>
            ✕
          </button>
        </div>
        <div className="min-h-0 space-y-4 overflow-y-auto pr-1">{children}</div>
      </div>
    </div>
  );
}
