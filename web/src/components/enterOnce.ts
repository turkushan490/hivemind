import { useLayoutEffect, type RefObject } from 'react';

/**
 * R198: a chat message slides in once, when it arrives — never again on a re-render, on scroll-back or when a chat
 * is opened (then a whole batch mounts at once and none of it moves).
 * - Messages that mount in the same commit are one batch; more than `BATCH_MAX` = a chat being loaded: no motion.
 * - A message that takes the place of one of the same kind (the live answer → the saved answer, a "tmp-" user message →
 *   the stored one) does not move again: a mount within `SWAP_MS` of an unmount of the same kind is a swap.
 * Only adds a class (CSS decides what it looks like, and only under the New look with motion on).
 */
export const BATCH_MAX = 2;
export const SWAP_MS = 1500;
export const ENTER_CLASS = 'hm-enter';

type Kind = 'user' | 'turn';
const goneAt: Partial<Record<Kind, number>> = {};
let batch: { el: HTMLElement; kind: Kind }[] = [];
let flushQueued = false;

/** Decides which of a batch move (exported for tests). */
export function pickEntering(items: { kind: Kind }[], now: number, gone: Partial<Record<Kind, number>>): boolean[] {
  if (items.length > BATCH_MAX) return items.map(() => false);
  return items.map((it) => !(gone[it.kind] !== undefined && now - gone[it.kind]! < SWAP_MS));
}

function flush() {
  flushQueued = false;
  const items = batch;
  batch = [];
  const now = Date.now();
  pickEntering(items, now, goneAt).forEach((go, i) => {
    if (!go) return;
    const el = items[i].el;
    el.classList.add(ENTER_CLASS);
    // The class goes once the motion is over, so nothing replays it (a re-attached node, a style change).
    el.addEventListener('animationend', () => el.classList.remove(ENTER_CLASS), { once: true });
    setTimeout(() => el.classList.remove(ENTER_CLASS), 1200);
  });
}

/** `target`: the element that moves (else the ref's own). */
export function useEnterOnce(ref: RefObject<HTMLElement | null>, kind: Kind, target?: (el: HTMLElement) => HTMLElement) {
  useLayoutEffect(() => {
    const own = ref.current;
    if (!own) return;
    const el = target ? target(own) : own;
    if (!batch.some((b) => b.el === el)) batch.push({ el, kind });
    if (!flushQueued) {
      flushQueued = true;
      // Runs after this commit's layout effects and before the browser paints.
      queueMicrotask(flush);
    }
    return () => {
      // Only a real unmount counts (React's dev double-mount keeps the node on the page).
      queueMicrotask(() => {
        if (!own.isConnected) goneAt[kind] = Date.now();
      });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}

/** The chat bubble around a turn (ChatPage marks it `hm-bubble`), else the turn itself. */
export const bubbleOf = (el: HTMLElement): HTMLElement => (el.closest('.hm-bubble') as HTMLElement | null) ?? el;
