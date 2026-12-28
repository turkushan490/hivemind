// R199: the reference pictures the AI found, numbered, with a tick for the right ones. "Use these" tells the AI.
import { useState } from 'react';
import { fileUrl } from '../components/AnswerView';

export const useText = (nums: readonly number[]) => `Use reference picture${nums.length === 1 ? '' : 's'} ${[...nums].sort((a, b) => a - b).join(', ')}.`;

/** R295: the website a picture came from; only a real web address becomes a link. */
export function siteOf(from: string | undefined): { host: string; url: string } | undefined {
  try {
    const u = new URL(from ?? '');
    return u.protocol === 'http:' || u.protocol === 'https:' ? { host: u.hostname.replace(/^www\./, ''), url: u.href } : undefined;
  } catch {
    return undefined;
  }
}

export function ReferencesCard({ set, onSay, onOpen }: { set: { subject: string; paths: string[]; from?: string[] }; onSay?: (text: string) => void; onOpen?: (path: string) => void }) {
  const [picked, setPicked] = useState<number[]>([]);
  const toggle = (n: number) => setPicked((l) => (l.includes(n) ? l.filter((x) => x !== n) : [...l, n]));
  return (
    <div className="card mt-2 !p-3" data-testid="references-card">
      <div className="mb-2 text-sm text-slate-200">
        Reference pictures of {set.subject}
        {onSay && <span className="text-slate-400"> · tap the ones that are right</span>}
      </div>
      <div className="grid grid-cols-[repeat(auto-fill,minmax(7.5rem,1fr))] gap-2">
        {set.paths.map((path, i) => {
          const n = i + 1;
          const on = picked.includes(n);
          const site = siteOf(set.from?.[i]);
          return (
            <div key={path} className="min-w-0">
            <div className={`relative overflow-hidden rounded-md border ${on ? 'border-emerald-400 ring-2 ring-emerald-400/60' : 'border-[#30363d]'}`}>
              <button type="button" className="block w-full" aria-pressed={on} aria-label={`Reference ${n}${on ? ', picked' : ''}`} onClick={() => (onSay ? toggle(n) : onOpen?.(path))}>
                <img src={fileUrl(path)} alt={`Reference ${n} of ${set.subject}`} loading="lazy" className="aspect-square w-full bg-[#0d1117] object-contain" />
              </button>
              <span className="pointer-events-none absolute left-1 top-1 rounded bg-black/70 px-1.5 text-xs text-white">{on ? `✓ ${n}` : n}</span>
              {onSay && onOpen && (
                <button type="button" className="absolute bottom-0 right-0 rounded-tl bg-black/70 px-2 py-1 text-xs text-white" aria-label={`Open reference ${n} large`} onClick={() => onOpen(path)}>
                  ⤢
                </button>
              )}
            </div>
              {site && (
                <a href={site.url} target="_blank" rel="noreferrer noopener" className="block truncate py-1 text-xs text-slate-400 hover:text-indigo-200 hover:underline" title={`Where picture ${n} came from: ${site.url}`}>
                  {site.host}
                </a>
              )}
            </div>
          );
        })}
      </div>
      {onSay && (
        <div className="mt-2 flex flex-wrap gap-2">
          <button type="button" className="btn" disabled={!picked.length} onClick={() => onSay(useText(picked))}>
            {picked.length ? `Use ${picked.length === 1 ? 'this one' : `these ${picked.length}`}` : 'Use these'}
          </button>
          <button type="button" className="btn-ghost" onClick={() => onSay(`None of these reference pictures of ${set.subject} are right. Look for other ones.`)}>
            None are right
          </button>
        </div>
      )}
    </div>
  );
}
