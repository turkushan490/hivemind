import { useEffect, useRef, useState, type RefObject } from 'react';
import { motionOn } from '../look';

/**
 * R198: small moving parts of the New look. Each one also shows what the Classic look showed before (CSS hides one or
 * the other), so Classic stays exactly as it was.
 */

/** A living "working on it" state: an orb with a turning aura (as on the canvas nodes). Classic: the old "…". */
export function Working({ label }: { label?: string }) {
  return (
    <span className="hm-working text-sm text-slate-500" role="status">
      <span className="hm-old">…</span>
      <span className="hm-orb" aria-hidden />
      <span className="hm-new-only text-slate-400">{label ?? 'Working'}</span>
    </span>
  );
}

/** A loading state: shimmer lines in the New look, the old "Loading…" text in Classic (and for screen readers). */
export function Loading({ text = 'Loading…', lines = 3, className = '' }: { text?: string; lines?: number; className?: string }) {
  return (
    <div className={`hm-loading ${className}`} role="status" aria-live="polite">
      <span className="hm-loading-text">{text}</span>
      <span className="hm-skel-lines" aria-hidden>
        {Array.from({ length: lines }, (_, i) => (
          <span key={i} className="hm-skel" style={{ width: `${92 - ((i * 23) % 40)}%` }} />
        ))}
      </span>
    </div>
  );
}

/** The value between `from` and `to` at time t (0..1), eased out. Exported for tests. */
export function countAt(from: number, to: number, t: number): number {
  const k = Math.min(1, Math.max(0, t));
  const e = 1 - Math.pow(1 - k, 3);
  return from + (to - from) * e;
}

/**
 * A number that counts up to its value when it first shows or changes (New look with motion on; otherwise it is just
 * the number). `format` turns the number into text (the final text is always exactly format(value)).
 */
export function CountUp({ value, format = (n) => Math.round(n).toLocaleString(), ms = 700 }: { value: number; format?: (n: number) => string; ms?: number }) {
  const [shown, setShown] = useState(value);
  const from = useRef(0);
  useEffect(() => {
    const start = from.current;
    from.current = value;
    const animate = motionOn() && document.documentElement.dataset.look === 'new' && document.visibilityState === 'visible' && Number.isFinite(value) && start !== value;
    if (!animate) {
      setShown(value);
      return;
    }
    const t0 = performance.now();
    let raf = 0;
    const step = (t: number) => {
      const k = (t - t0) / ms;
      setShown(k >= 1 ? value : countAt(start, value, k));
      if (k < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [value, ms]);
  // The width never jumps while counting: the final text reserves the room.
  return (
    <span className="hm-count tabular-nums">
      <span aria-hidden className="hm-count-room">
        {format(value)}
      </span>
      <span className="hm-count-shown" aria-hidden={shown !== value}>
        {shown === value ? format(value) : format(shown)}
      </span>
      {shown !== value && <span className="sr-only">{format(value)}</span>}
    </span>
  );
}

/** A round "↓" over the end of a long conversation when you have scrolled up; a click goes to the newest message. */
export function ScrollDown({ scroller, away = 240 }: { scroller: RefObject<HTMLElement | null>; away?: number }) {
  const [show, setShow] = useState(false);
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    let raf = 0;
    const check = () => {
      raf = 0;
      const far = el.scrollHeight - el.scrollTop - el.clientHeight > away;
      setShow((s) => (s === far ? s : far));
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(check);
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    check();
    return () => {
      el.removeEventListener('scroll', onScroll);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [scroller, away]);
  return (
    <div className="hm-scrolldown-dock" aria-hidden={!show}>
      <button
        type="button"
        className={`hm-scrolldown ${show ? 'hm-on' : ''}`}
        tabIndex={show ? 0 : -1}
        aria-label="Go to the newest message"
        title="Go to the newest message"
        onClick={() => {
          const el = scroller.current;
          if (el) el.scrollTo({ top: el.scrollHeight, behavior: motionOn() ? 'smooth' : 'auto' });
        }}
      >
        ↓
      </button>
    </div>
  );
}
