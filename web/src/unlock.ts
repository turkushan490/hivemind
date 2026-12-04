import { useEffect, useRef, useState } from 'react';
import { api } from './api';

/** Unlock mode (hidden memory and hidden workflows): one state for the whole page, shared through a window event. */
export interface UnlockState {
  allowed: boolean;
  unlocked: boolean;
  /** A PIN is set (unlocking asks for it). */
  hasPin?: boolean;
  /** When it locks by itself (ms). */
  until?: number;
  /** "1h" | "12h" | "1d" | "never" (only by hand). */
  lockAfter?: string;
}

let current: UnlockState = { allowed: false, unlocked: false };
const EVENT = 'hm-unlock';

export async function loadUnlock(): Promise<UnlockState> {
  current = await api<UnlockState>('/api/unlock', { quiet: true }).catch(() => current);
  window.dispatchEvent(new Event(EVENT));
  return current;
}

export async function setUnlock(on: boolean, pin?: string): Promise<UnlockState> {
  current = await api<UnlockState>('/api/unlock', { body: { on, pin } });
  window.dispatchEvent(new Event(EVENT));
  return current;
}

/** Sets the PIN (the old one is needed to change it). */
export async function setUnlockPin(pin: string, old?: string): Promise<void> {
  await api('/api/unlock/pin', { body: { pin, old } });
  current = { ...current, hasPin: true };
  window.dispatchEvent(new Event(EVENT));
}

/** When it locks by itself: "1h", "12h", "1d" or "never". */
export async function setLockAfter(after: string): Promise<void> {
  const r = await api<Partial<UnlockState>>('/api/unlock/after', { body: { after } });
  current = { ...current, ...r };
  window.dispatchEvent(new Event(EVENT));
}

/** The state right now (for event handlers). */
export const currentUnlock = () => current;

/**
 * Keeps the unlock state fresh across devices (so a browser or phone can't show a stale lock): refresh when the tab
 * gets focus or becomes visible again, and once a minute. Returns a cleanup. Call it once at app start.
 */
export function startUnlockSync(): () => void {
  const refresh = () => void loadUnlock();
  const onVisible = () => {
    if (document.visibilityState === 'visible') refresh();
  };
  window.addEventListener('focus', refresh);
  document.addEventListener('visibilitychange', onVisible);
  const t = setInterval(refresh, 60_000);
  return () => {
    window.removeEventListener('focus', refresh);
    document.removeEventListener('visibilitychange', onVisible);
    clearInterval(t);
  };
}

/** The current state; re-renders when it changes anywhere on the page. Honours the auto-lock time client-side. */
export function useUnlock(): UnlockState {
  const [s, setS] = useState(current);
  useEffect(() => {
    const on = () => setS(current);
    window.addEventListener(EVENT, on);
    return () => window.removeEventListener(EVENT, on);
  }, []);
  // The auto-lock moment passed: show locked at once (don't wait for a reload), and re-sync with the server.
  useEffect(() => {
    if (!s.unlocked || !s.until) return;
    const ms = s.until - Date.now();
    const t = setTimeout(() => void loadUnlock(), Math.max(0, ms) + 500);
    return () => clearTimeout(t);
  }, [s.unlocked, s.until]);
  return s.unlocked && s.until && Date.now() >= s.until ? { ...s, unlocked: false } : s;
}

/** Unlocked right now, honouring the auto-lock time. */
const effectiveUnlocked = () => current.unlocked && !(current.until && Date.now() >= current.until);

/**
 * Runs fn only when unlock mode really flips (unlocked ↔ locked). The sync above re-sends its event on every focus,
 * every tab switch back and once a minute even when nothing changed: a handler that closes an open editor must use
 * this one, or a click into the window throws the user's unsaved text away.
 */
export function useOnUnlockFlip(fn: (unlocked: boolean) => void) {
  const last = useRef(effectiveUnlocked());
  const latest = useRef(fn);
  latest.current = fn;
  useEffect(() => {
    const on = () => {
      const now = effectiveUnlocked();
      if (now === last.current) return;
      last.current = now;
      latest.current(now);
    };
    window.addEventListener(EVENT, on);
    // The auto-lock moment passes without an event of its own until the next sync: check it as it comes.
    const t = setInterval(on, 5_000);
    return () => {
      window.removeEventListener(EVENT, on);
      clearInterval(t);
    };
  }, []);
}

/** Runs fn on every unlock sync, changed or not (e.g. to fetch the workflow list again). Never use it to close an editor: see useOnUnlockFlip. */
export function useOnUnlockChange(fn: () => void) {
  useEffect(() => {
    window.addEventListener(EVENT, fn);
    return () => window.removeEventListener(EVENT, fn);
  });
}
