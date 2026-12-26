import type { GalleryRow, PictureGallery, PictureVote } from '@hivemind/shared';
import { DISLIKE_REASONS } from '@hivemind/shared';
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
      {r.ok === undefined && (r.unsure ? ' not sure' : ' not checked')}
    </span>
  );
}

/**
 * R148: the short line under a picture. The detail check's line ("details: eyes ✕ pink, should be white · teeth ✓ ·
 * tail ✓") shows each part in its own colour: ✕ red, ? amber, ✓ green; any other "why" stays one red line.
 */
export function WhyLine({ why, faint, unsure }: { why: string; faint?: boolean; unsure?: boolean }) {
  const m = why.match(/^details:\s*([\s\S]*)$/);
  if (!m) return <div className={unsure ? 'text-amber-300/90' : faint ? 'text-red-300/80' : 'text-red-300/90'}>{why}</div>;
  const tone = (s: string) => (/^\S+ ✕/.test(s) ? 'text-red-300' : /^\S+ \?/.test(s) ? 'text-amber-300' : /^\S+ ✓/.test(s) ? 'text-emerald-300/90' : 'text-slate-400');
  return (
    <div className={`break-words ${faint ? 'opacity-80' : ''}`} data-testid="detail-line">
      {m[1].split(' · ').map((s, i) => (
        <span key={i} className={tone(s)}>
          {i > 0 && <span className="text-slate-600"> · </span>}
          {s}
        </span>
      ))}
    </div>
  );
}

export type Votes = Map<string, { vote: PictureVote; why?: string }>;
export type OnVote = (path: string, vote: PictureVote | 'none', why?: string) => void;

/**
 * R73: 👍/👎 under a picture — the user decides, not the check. Tapping the chosen one again takes it back. A 👎 offers
 * "what's wrong?" (quick reasons + own words); big enough to tap on a phone.
 */
export function VoteBar({ path, vote, why, onVote, small }: { path: string; vote?: PictureVote; why?: string; onVote?: OnVote; small?: boolean }) {
  const [asking, setAsking] = useState(false);
  const [own, setOwn] = useState('');
  if (!onVote && !vote) return null;
  const btn = (v: PictureVote) =>
    `flex ${small ? 'h-6 min-w-6 px-1 text-xs' : 'h-8 min-w-9 px-2 text-sm'} items-center justify-center rounded-md border transition disabled:opacity-60 ${
      vote === v ? (v === 'up' ? 'border-emerald-500 bg-emerald-500/25' : 'border-red-500 bg-red-500/25') : 'border-[#30363d] bg-[#161b22] hover:border-slate-500'
    }`;
  const tell = (w: string) => {
    if (w.trim()) onVote?.(path, 'down', w.trim());
    setAsking(false);
    setOwn('');
  };
  return (
    <div className="space-y-1" data-testid="vote-bar">
      <div className="flex items-center gap-1.5">
        <button
          className={btn('up')}
          disabled={!onVote}
          aria-pressed={vote === 'up'}
          title={vote === 'up' ? 'You like this one (tap to take it back)' : 'Good — this is what I want (saved as a liked example)'}
          onClick={() => {
            setAsking(false);
            onVote?.(path, vote === 'up' ? 'none' : 'up');
          }}
        >
          👍
        </button>
        <button
          className={btn('down')}
          disabled={!onVote}
          aria-pressed={vote === 'down'}
          title={vote === 'down' ? 'You did not like this one (tap to take it back)' : 'Not what I want (avoided next time)'}
          onClick={() => {
            if (vote === 'down') {
              setAsking(false);
              onVote?.(path, 'none');
            } else {
              onVote?.(path, 'down');
              setAsking(true);
            }
          }}
        >
          👎
        </button>
      </div>
      {vote === 'down' && why && !asking && (
        <button className="block w-full break-words text-left text-[11px] leading-snug text-red-300/90 hover:text-red-200" title="Tap to change what's wrong" onClick={() => onVote && setAsking(true)}>
          👎 {why}
        </button>
      )}
      {asking && onVote && (
        <div className="space-y-1 rounded-md border border-red-900/60 bg-red-950/30 p-1.5" data-testid="vote-why">
          <div className="text-[11px] text-red-200">What's wrong? (optional)</div>
          <div className="flex flex-wrap gap-1">
            {DISLIKE_REASONS.map((r) => (
              <button key={r} className="rounded border border-red-800/70 px-1.5 py-1 text-[11px] text-red-100 hover:bg-red-900/50" onClick={() => tell(r)}>
                {r}
              </button>
            ))}
          </div>
          <form
            className="flex flex-wrap gap-1"
            onSubmit={(e) => {
              e.preventDefault();
              tell(own);
            }}
          >
            <input
              value={own}
              onChange={(e) => setOwn(e.target.value)}
              placeholder="In your own words…"
              maxLength={200}
              className="w-full min-w-0 rounded border border-[#30363d] bg-[#0d1117] px-1.5 py-1 text-base text-slate-200 sm:text-[11px]"
            />
            <button type="submit" className="rounded border border-[#30363d] px-1.5 text-[11px] text-slate-300 hover:bg-[#21262d]">
              OK
            </button>
            <button type="button" className="px-1 text-[11px] text-slate-500 hover:text-slate-300" onClick={() => setAsking(false)} title="Skip">
              ✕
            </button>
          </form>
        </div>
      )}
    </div>
  );
}

/**
 * R50: the pictures of a turn (or "list the pictures you made") as ONE card: thumbnail, #, score, ✓/✕, a short why
 * only when wrong, the date; the recipe once at the top when all share it; a wrong picture that was made again is
 * folded under its remake. Two columns on a phone, three or four on a wide screen.
 */
export function GalleryCard({ gallery, onOpenImage, votes, onVote }: { gallery: PictureGallery; onOpenImage?: (path: string) => void; votes?: Votes; onVote?: OnVote }) {
  const [open, setOpen] = useState<number | null>(null);
  // The chat's newest votes (also ones given in a later turn or a moment ago) win over the turn's own events.
  const voteOf = (r: GalleryRow) => (votes ? votes.get(r.path) : r.vote ? { vote: r.vote, why: r.voteWhy } : undefined);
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
          <div key={r.n} className="hm-tile overflow-hidden rounded-md border border-[#30363d] bg-black" data-testid="gallery-row">
            <button className="group relative block w-full" onClick={() => onOpenImage?.(r.path)} title={r.name}>
              {/* R143: the whole picture (object-contain): a wide 1216×832 picture lost its sides in a 3:4 crop, so a face looked cut off. */}
              <img src={fileUrl(r.path)} alt={`#${r.n}`} loading="lazy" className="aspect-square w-full object-contain transition group-hover:opacity-90" />
              <span className="absolute left-1 top-1 rounded bg-black/70 px-1.5 text-xs font-semibold text-white">#{r.n}</span>
            </button>
            <div className="space-y-0.5 px-1.5 py-1 text-[11px] leading-snug">
              <div className="flex items-center justify-between gap-1">
                <Mark r={r} />
                <span className="text-[10px] text-slate-500">{madeAt(r.at)}</span>
              </div>
              {r.style && <div className="truncate text-slate-400" title={r.style}>{r.style}</div>}
              {r.why && <WhyLine why={r.why} unsure={r.unsure} />}
              <VoteBar path={r.path} vote={voteOf(r)?.vote} why={voteOf(r)?.why} onVote={onVote} />
              {r.replaced.length > 0 && (
                <div>
                  <button className="text-[10px] text-slate-500 hover:text-slate-300" onClick={() => setOpen(open === r.n ? null : r.n)}>
                    {open === r.n ? '▾' : '▸'} remake of #{r.replaced.map((o) => o.n).join(', #')}
                  </button>
                  {open === r.n &&
                    r.replaced.map((o) => (
                      <div key={o.n} className="mt-1 flex gap-1.5 text-[10px]">
                        <button className="shrink-0" onClick={() => onOpenImage?.(o.path)} title={o.name}>
                          <img src={fileUrl(o.path)} alt={`#${o.n}`} loading="lazy" className="h-12 w-12 rounded bg-black object-contain opacity-80" />
                        </button>
                        <div className="min-w-0">
                          <span className="text-slate-400">#{o.n} </span>
                          <Mark r={o} />
                          {o.why && <WhyLine why={o.why} faint unsure={o.unsure} />}
                          <VoteBar path={o.path} vote={voteOf(o)?.vote} why={voteOf(o)?.why} onVote={onVote} small />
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
