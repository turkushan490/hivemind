import { useEffect, useState } from 'react';

/**
 * R198: how the app looks and moves, chosen per browser (Settings → Look and motion).
 * "new" adds depth, light and motion; "classic" is the look from before, unchanged. Motion: full / calm / off.
 * The choice is put on <html data-look data-motion> before the first paint (a tiny script in index.html does the same
 * thing as applyLook, so a reload never flashes the other look).
 */
export type Look = 'new' | 'classic';
export type Motion = 'full' | 'calm' | 'off';

export const LOOKS: { id: Look; label: string; hint: string }[] = [
  { id: 'new', label: 'New', hint: 'Depth, soft light and small animations' },
  { id: 'classic', label: 'Classic', hint: 'The flat look from before' },
];
export const MOTIONS: { id: Motion; label: string; hint: string }[] = [
  { id: 'full', label: 'Full', hint: 'All animations' },
  { id: 'calm', label: 'Calm', hint: 'Short fades only, nothing that keeps moving in the background' },
  { id: 'off', label: 'Off', hint: 'No animations' },
];

const LOOK_KEY = 'hm.look';
const MOTION_KEY = 'hm.motion';
const EVENT = 'hm:look';

function stored(key: string): string | undefined {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? undefined : (JSON.parse(raw) as string);
  } catch {
    return undefined;
  }
}

/** The system asks for less motion (then Motion starts at Off until the user picks something else). */
export function prefersLessMotion(): boolean {
  try {
    return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

export function lookOf(v: unknown): Look {
  return v === 'classic' ? 'classic' : 'new';
}
export function motionOf(v: unknown, lessMotion: boolean): Motion {
  return v === 'full' || v === 'calm' || v === 'off' ? v : lessMotion ? 'off' : 'full';
}

export function readLook(): Look {
  return lookOf(stored(LOOK_KEY));
}
export function readMotion(): Motion {
  return motionOf(stored(MOTION_KEY), prefersLessMotion());
}

/** Puts the current choice on <html>. */
export function applyLook(root: HTMLElement = document.documentElement): void {
  root.dataset.look = readLook();
  root.dataset.motion = readMotion();
}

function save(key: string, value: string) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {}
  applyLook();
  window.dispatchEvent(new Event(EVENT));
}
export const setLook = (l: Look) => save(LOOK_KEY, l);
export const setMotion = (m: Motion) => save(MOTION_KEY, m);

/** True when animations may run (Motion is not Off). */
export function motionOn(): boolean {
  return typeof document !== 'undefined' && document.documentElement.dataset.motion !== 'off';
}

/** The current look and motion; follows changes from other tabs and the system's motion setting. */
export function useLook(): { look: Look; motion: Motion } {
  const [v, setV] = useState(() => ({ look: readLook(), motion: readMotion() }));
  useEffect(() => {
    const sync = () => {
      applyLook();
      setV((o) => {
        const n = { look: readLook(), motion: readMotion() };
        return o.look === n.look && o.motion === n.motion ? o : n;
      });
    };
    window.addEventListener(EVENT, sync);
    window.addEventListener('storage', sync);
    const mq = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : undefined;
    mq?.addEventListener?.('change', sync);
    return () => {
      window.removeEventListener(EVENT, sync);
      window.removeEventListener('storage', sync);
      mq?.removeEventListener?.('change', sync);
    };
  }, []);
  return v;
}
