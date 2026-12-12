import type { GalleryRow, PictureGallery } from '@hivemind/shared';
import { useState } from 'react';
import { fileUrl } from '../components/AnswerView';

/** When a picture was made: the time today, else the day and time. */
export function madeAt(at: number | undefined, now = Date.now()): string {
  if (!at) return '';
  const d = new Date(at);
  const today = new Date(now).toDateString() === d.toDateString();
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return today ? time : `${d.toLocaleDateString([], { day: 'numeric', month: 'short' })} ${time}`;
}

function Mark({ r }: { r: GalleryRow }) {
  const tone = r.ok === true ? 'text-emerald-300' : r.ok === false ? 'text-red-300' : 'text-amber-300';
  return (
    <span className={`font-semibold ${tone}`}>
      {r.ok === true ? '✓' : r.ok === false ? '✕' : '?'}
      {r.score !== undefined && ` ${r.score}%`}
      {r.ok === undefined && ' not checked'}
    </span>
  );
}

/**
 * R50: the pictures of a turn (or "list the pictures you made") as ONE card: thumbnail, #, score, ✓/✕, a short why
 * only when wrong, the date; the recipe once at the top when all share it; a wrong picture that was made again is
 * folded under its remake. Two columns on a phone, three or four on a wide screen.
 */
export function GalleryCard({ gallery, onOpenImage }: { gallery: PictureGallery; onOpenImage?: (path: string) => void }) {
  const [open, setOpen] = useState<number | null>(null);
  if (!gallery.rows.length) return null;
  return (
    <div className="space-y-1.5 rounded-lg border border-[#30363d] bg-[#0d1117] p-2" data-testid="gallery-card">
      {gallery.recipe && (
        <div className="break-words text-[11px] text-slate-400" title="Every picture here was made with this">
          🎨 {gallery.recipe}
        </div>
      )}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
        {gallery.rows.map((r) => (
          <div key={r.n} className="overflow-hidden rounded-md border border-[#30363d] bg-black" data-testid="gallery-row">
            <button className="group relative block w-full" onClick={() => onOpenImage?.(r.path)} title={r.name}>
              <img src={fileUrl(r.path)} alt={`#${r.n}`} loading="lazy" className="aspect-[3/4] w-full object-cover transition group-hover:opacity-90" />
              <span className="absolute left-1 top-1 rounded bg-black/70 px-1.5 text-xs font-semibold text-white">#{r.n}</span>
            </button>
            <div className="space-y-0.5 px-1.5 py-1 text-[11px] leading-snug">
              <div className="flex items-center justify-between gap-1">
                <Mark r={r} />
                <span className="text-[10px] text-slate-500">{madeAt(r.at)}</span>
              </div>
              {r.style && <div className="truncate text-slate-400" title={r.style}>{r.style}</div>}
              {r.why && <div className="text-red-300/90">{r.why}</div>}
              {r.replaced.length > 0 && (
                <div>
                  <button className="text-[10px] text-slate-500 hover:text-slate-300" onClick={() => setOpen(open === r.n ? null : r.n)}>
                    {open === r.n ? '▾' : '▸'} remake of #{r.replaced.map((o) => o.n).join(', #')}
                  </button>
                  {open === r.n &&
                    r.replaced.map((o) => (
                      <div key={o.n} className="mt-1 flex gap-1.5 text-[10px]">
                        <button className="shrink-0" onClick={() => onOpenImage?.(o.path)} title={o.name}>
                          <img src={fileUrl(o.path)} alt={`#${o.n}`} loading="lazy" className="h-12 w-9 rounded object-cover opacity-80" />
                        </button>
                        <div className="min-w-0">
                          <span className="text-slate-400">#{o.n} </span>
                          <Mark r={o} />
                          {o.why && <div className="text-red-300/80">{o.why}</div>}
                        </div>
                      </div>
                    ))}
                </div>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
