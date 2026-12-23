// R154: a graphics card that dropped out (or runs too hot) is shown clearly in the chat: a notice above the
// conversation (polled about once a minute while the page is visible), the same card inside a turn, and a small
// "On the processor — slow" label next to a running turn's status. The words and rules are in gpuNotice.ts.
import type { GpuCard, GpuHealth, ModelPlace } from '@hivemind/shared';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { api } from '../api';
import { useStored } from '../stored';
import { dismiss, eventKey, noticeCards, noticeText, placeLabel, turnLine, type GpuEv, type GpuNoticeText } from './gpuNotice';

const LOOK = {
  gone: { box: 'border-red-600/70 bg-red-950/70 text-red-100', icon: '⛔', todo: 'text-red-200' },
  hot: { box: 'border-amber-500/70 bg-amber-950/60 text-amber-100', icon: '🌡️', todo: 'text-amber-200' },
} as const;

/** The card itself: icon, bold title, one plain sentence, what to do (and the buttons, when given). */
export function GpuCardBox({ t, live = true, children, testId }: { t: GpuNoticeText; live?: boolean; children?: ReactNode; testId?: string }) {
  const look = LOOK[t.level];
  return (
    <div role={live ? 'alert' : 'note'} data-testid={testId} data-level={t.level} className={`flex min-w-0 items-start gap-2.5 rounded-lg border px-3 py-2 text-sm ${look.box}`}>
      <span aria-hidden className="shrink-0 text-lg leading-6">
        {look.icon}
      </span>
      <div className="min-w-0 flex-1 break-words">
        <div className="font-semibold">{t.title}</div>
        <div>
          {t.text} <span className={`font-medium ${look.todo}`}>{t.todo}</span>
        </div>
        {children}
      </div>
    </div>
  );
}

/** The warning at the start of a turn (stored with the turn; older turns: their R152 line). One short line: the full
 * notice with what to do stands above the conversation, and two big red boxes would fill a phone. */
export function GpuTurnCard({ ev, live }: { ev: GpuEv; live?: boolean }) {
  const look = LOOK[ev.level];
  return (
    <div role={live ? 'alert' : 'note'} data-testid="turn-gpu" data-level={ev.level} className={`flex min-w-0 items-start gap-2 rounded-md border px-2.5 py-1 text-xs ${look.box}`}>
      <span aria-hidden className="shrink-0">
        {look.icon}
      </span>
      <span className="min-w-0 break-words">{turnLine(ev)}</span>
    </div>
  );
}

/**
 * The notice above the conversation: every card that is gone (red) or hot (amber), until it is fine again or dismissed
 * for this event. Nothing at all on a machine without NVIDIA cards.
 */
export function GpuNotice() {
  const [health, setHealth] = useState<GpuHealth | null>(null);
  const [dismissed, setDismissed] = useStored<string[]>('gpuDismissed', []);
  const load = useCallback(() => {
    if (document.visibilityState !== 'visible') return;
    void api<GpuHealth>('/api/gpu-health', { quiet: true }).then(setHealth, () => undefined);
  }, []);
  useEffect(() => {
    load();
    const t = setInterval(load, 60_000);
    document.addEventListener('visibilitychange', load);
    return () => {
      clearInterval(t);
      document.removeEventListener('visibilitychange', load);
    };
  }, [load]);
  const cards = noticeCards(health, dismissed);
  if (!cards.length) return null;
  const forget = (c: GpuCard) =>
    void api('/api/gpu-health/forget', { method: 'POST', body: { id: c.id } }).then(() => api<GpuHealth>('/api/gpu-health', { quiet: true }).then(setHealth), () => undefined);
  return (
    <div className="shrink-0 space-y-1.5 px-3 py-2 sm:px-4" data-testid="gpu-notice">
      {cards.map((c) => (
        <GpuCardBox key={eventKey(c)} t={noticeText({ level: c.state === 'hot' ? 'hot' : 'gone', card: c.name, since: c.since, temp: c.temp }, health?.admin)}>
          <div className="mt-1.5 flex flex-wrap gap-2 text-xs">
            <button className="rounded border border-current/40 px-2 py-0.5 opacity-90 hover:opacity-100" onClick={() => setDismissed((l) => dismiss(l, eventKey(c)))} title="Hide this notice; it comes back when something new happens to a card">
              Dismiss
            </button>
            {health?.admin && c.state === 'gone' && (
              <button className="rounded border border-current/40 px-2 py-0.5 opacity-90 hover:opacity-100" onClick={() => forget(c)} title="You took this card out of the computer: forget it, so it never warns again">
                This card was removed
              </button>
            )}
          </div>
          {c.why && health?.admin && <div className="mt-1 break-all text-[11px] opacity-70">{c.why}</div>}
        </GpuCardBox>
      ))}
    </div>
  );
}

/** Next to a running turn's status: amber "On the processor — slow", or quietly the GPU it runs on. */
export function PlaceTag({ model, status }: { model: string; status?: string }) {
  const [place, setPlace] = useState<ModelPlace | null>(null);
  useEffect(() => {
    let gone = false;
    const look = () => {
      if (document.visibilityState !== 'visible') return;
      void api<ModelPlace>(`/api/gpu-health/place?model=${encodeURIComponent(model)}`, { quiet: true }).then((p) => !gone && setPlace(p), () => undefined);
    };
    // The model is often loaded only after a few seconds; then every 20 s (cheap: Ollama's list of loaded models).
    const first = setTimeout(look, 3_000);
    const t = setInterval(look, 20_000);
    return () => {
      gone = true;
      clearTimeout(first);
      clearInterval(t);
    };
  }, [model]);
  const label = placeLabel(place, status);
  if (!label) return null;
  return label.slow ? (
    <span className="shrink-0 rounded-full border border-amber-500/60 bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-200" data-testid="place-slow" title="This model belongs on a graphics card but runs on the processor now: answers come very slowly">
      ⚠ {label.text}
    </span>
  ) : (
    <span className="shrink-0 text-[11px] text-slate-500" data-testid="place-gpu" title="The graphics card this model runs on">
      {label.text}
    </span>
  );
}
