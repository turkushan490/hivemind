import type { AnswerRating, RatingWhy } from '@hivemind/shared';
import { useState } from 'react';

export type OnRate = (vote: AnswerRating | 'none', why?: RatingWhy, retry?: boolean) => void;

const WHYS: { why: RatingWhy; label: string }[] = [
  { why: 'refused', label: '🚫 It refused' },
  { why: 'wrong', label: 'Wrong answer' },
  { why: 'ignored', label: 'Not what I asked' },
  { why: 'short', label: 'Too short / lazy' },
  { why: 'broken', label: 'Code or file broken' },
  { why: 'slow', label: 'Too slow' },
  { why: 'other', label: 'Something else' },
];

/**
 * R126: "How did this go?" under an answer. Good and bad go into the model's datasheet; a bad one asks what was wrong
 * and answers again (in Auto with another model). Under an older answer only the rating it got is shown.
 */
export function RateAnswer({ rating, onRate, canRetry }: { rating?: { vote: AnswerRating; why?: RatingWhy }; onRate?: OnRate; canRetry?: boolean }) {
  const [asking, setAsking] = useState(false);
  const btn = 'rounded-full border border-[#30363d] px-2.5 py-1 text-xs text-slate-300 hover:bg-[#21262d] hover:text-white';
  if (rating && !asking)
    return (
      <div className="flex flex-wrap items-center gap-2 pt-1 text-xs text-slate-500" data-testid="rate-answer">
        <span>{rating.vote === 'good' ? '👍 You said: this went well' : `👎 You said: ${(WHYS.find((w) => w.why === rating.why)?.label ?? 'this went wrong').replace(/^🚫 /, '').toLowerCase()}`}</span>
        {onRate && (
          <button className="underline-offset-2 hover:text-slate-200 hover:underline" onClick={() => onRate('none')}>
            Undo
          </button>
        )}
      </div>
    );
  if (!onRate) return null;
  if (!asking)
    return (
      <div className="flex flex-wrap items-center gap-2 pt-1 text-xs text-slate-400" data-testid="rate-answer">
        <span>How did this go?</span>
        <button className={btn} onClick={() => onRate('good')}>
          👍 Good
        </button>
        <button className={btn} onClick={() => setAsking(true)}>
          👎 Bad
        </button>
      </div>
    );
  const pick = (why: RatingWhy, retry: boolean) => {
    setAsking(false);
    onRate('bad', why, retry);
  };
  return (
    <div className="space-y-1.5 rounded-lg border border-[#30363d] bg-[#0d1117] p-2 text-xs text-slate-400" data-testid="rate-answer">
      <div className="flex items-center gap-2">
        <span>{canRetry ? 'What was wrong? I answer it again right away.' : 'What was wrong?'}</span>
        <button className="ml-auto px-1 text-slate-500 hover:text-white" title="Close" aria-label="Close" onClick={() => setAsking(false)}>
          ✕
        </button>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {WHYS.map((w) => (
          <button key={w.why} className={btn} onClick={() => pick(w.why, !!canRetry)}>
            {w.label}
          </button>
        ))}
        {canRetry && (
          <button className="px-1.5 py-1 text-xs text-slate-500 hover:text-slate-200" onClick={() => pick('other', false)}>
            Only note it, don&apos;t try again
          </button>
        )}
      </div>
    </div>
  );
}
