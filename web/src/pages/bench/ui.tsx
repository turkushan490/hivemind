// Small pieces the Model test page uses everywhere. A score is never shown by colour alone: it gets a mark and words.
import { whenText } from './calc';
import type { Res, TestTimes } from './types';

export const dateText = (iso: string | undefined) => (iso ? new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) : '—');

const mark = (p: number) => (p >= 80 ? ['✓', 'text-emerald-300', 'good'] : p >= 50 ? ['~', 'text-amber-300', 'so-so'] : ['✗', 'text-red-300', 'weak']);

/** A percentage, or "not tested" (clearly not the same as 0%). Old results are grey. */
export function Pct({ v, old, big, title }: { v: number | null | undefined; old?: boolean; big?: boolean; title?: string }) {
  if (v === null || v === undefined || Number.isNaN(v)) return <span className="text-xs italic text-slate-500" title={title ?? 'not tested'}>not tested</span>;
  const [m, cls, word] = mark(v);
  return (
    <span className={`whitespace-nowrap ${big ? 'text-lg font-semibold' : ''} ${old ? 'text-slate-400' : cls}`} title={title ?? `${v}% — ${word}${old ? ' (old test, does not count)' : ''}`}>
      <span aria-hidden="true" className="mr-0.5 text-[0.8em]">
        {m}
      </span>
      {v}%
    </span>
  );
}

const SURE: Record<NonNullable<Res['sure']>, [string, string]> = {
  high: ['sure', 'border-emerald-700 text-emerald-300'],
  medium: ['fairly sure', 'border-amber-700 text-amber-300'],
  low: ['not sure', 'border-red-800 text-red-300'],
};
/** How sure the rating is, or "old test". */
export function Sure({ sure, old }: { sure?: Res['sure']; old?: boolean }) {
  if (old) return <span className="whitespace-nowrap rounded border border-slate-600 px-1 text-[10px] text-slate-400" title="Made by the old test: one short question per kind. It is shown, but it does not count.">old test</span>;
  if (!sure) return null;
  const [word, cls] = SURE[sure];
  return <span className={`whitespace-nowrap rounded border px-1 text-[10px] ${cls}`}>{word}</span>;
}

/** Passed / failed / not run as three small numbers with words on hover. */
export function Counts({ c }: { c: { passed: number; failed: number; notRun: number } }) {
  return (
    <span className="whitespace-nowrap text-xs" title={`${c.passed} passed, ${c.failed} failed, ${c.notRun} not run`}>
      <span className="text-emerald-300">✓{c.passed}</span> <span className="text-red-300">✗{c.failed}</span> <span className="text-slate-400">–{c.notRun}</span>
    </span>
  );
}

/** A test button that keeps to the test times: outside them it says when it starts, and "Run now anyway" skips them. */
export function TimedRun(p: { label: string; title?: string; disabled?: boolean; primary?: boolean; times?: TestTimes; onRun: (timed: boolean) => void }) {
  const waits = p.times && !p.times.open;
  return (
    <span className="flex flex-wrap items-center gap-2">
      <button className={`${p.primary ? 'btn' : 'btn-ghost'} whitespace-nowrap py-0.5 text-xs`} disabled={p.disabled} onClick={() => p.onRun(true)} title={p.title}>
        {p.label}
      </button>
      {waits && (
        <>
          <span className="text-xs text-amber-300" title={`Starts ${whenText(p.times!.nextOpen, p.times!.from)}`}>
            waits until {p.times!.from}
          </span>
          <button className="btn-ghost whitespace-nowrap py-0.5 text-xs" disabled={p.disabled} onClick={() => p.onRun(false)}>
            Run now anyway
          </button>
        </>
      )}
    </span>
  );
}
