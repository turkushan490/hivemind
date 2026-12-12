/** How a turn stream ended: the server said [DONE], nothing was running (204), or the line dropped (sleep, network). */
export type TurnEnd = 'done' | 'none' | 'dropped';

/**
 * Re-attach to the live answer? Only when the line dropped (not a Stop, not a finished turn) and the chat still ends
 * with the user's message — the answer goes on on the server (2026-12-11: a phone going to sleep made the run look
 * stopped, and the next message really stopped it).
 */
export const shouldReattach = (end: TurnEnd, lastRole: string | undefined, tries: number, max = 40) =>
  // R68: a finished answer followed by a user message = the server sent the next queued message: follow that one too.
  (end === 'dropped' || end === 'done') && lastRole === 'user' && tries < max;

/** Stop right after Send is a double tap on the same spot (Send turns into Stop): ignored for this long. */
export const STOP_GRACE_MS = 1500;
export const stopTooSoon = (sentAt: number, now = Date.now()) => now - sentAt < STOP_GRACE_MS;

/** The unsent composer text, kept per chat (it was one draft shared by every chat). */
const key = (chatId: string) => `hm.chatDraft.${chatId}`;
export function loadDraft(chatId: string): string {
  try {
    return (chatId && localStorage.getItem(key(chatId))) || '';
  } catch {
    return '';
  }
}
export function saveDraft(chatId: string, text: string): void {
  try {
    if (!chatId) return;
    if (text) localStorage.setItem(key(chatId), text);
    else localStorage.removeItem(key(chatId));
  } catch {
    /* storage full or off */
  }
}

/** Seconds since a server time, never negative (the browser clock may run behind the server's: "⏱ -1.5 s"). */
export const elapsedSince = (serverAt: number, now = Date.now(), skewMs = 0) => Math.max(0, now + skewMs - serverAt);
