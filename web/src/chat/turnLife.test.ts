// Round 2 (2026-12-11): the run looked stopped when the phone slept (R8), Stop right after Send (R8), one draft for
// every chat (R7), "⏱ -1.5 s" (R15).
import { describe, expect, it } from 'vitest';
import { elapsedSince, loadDraft, saveDraft, shouldReattach, stopTooSoon } from './turnLife';
import { stepTimeText } from './Timing';

describe('turn life', () => {
  it('a dropped line with the user message last re-attaches; a finished or stopped turn does not', () => {
    expect(shouldReattach('dropped', 'user', 0)).toBe(true);
    // R68: done, yet the chat ends with a user message: the server started the next queued message.
    expect(shouldReattach('done', 'user', 0)).toBe(true);
    expect(shouldReattach('done', 'assistant', 0)).toBe(false);
    expect(shouldReattach('none', 'user', 0)).toBe(false);
    expect(shouldReattach('dropped', 'assistant', 0)).toBe(false);
    expect(shouldReattach('dropped', 'user', 40)).toBe(false);
  });
  it('Stop within 1.5 s of Send is the same tap twice', () => {
    expect(stopTooSoon(1000, 2000)).toBe(true);
    expect(stopTooSoon(1000, 3000)).toBe(false);
  });
  it('each chat keeps its own draft', () => {
    const store = new Map<string, string>();
    (globalThis as { localStorage?: unknown }).localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) };
    saveDraft('a', 'half a message');
    expect(loadDraft('b')).toBe('');
    expect(loadDraft('a')).toBe('half a message');
    saveDraft('a', '');
    expect(loadDraft('a')).toBe('');
    // R107: text typed with no chat open is kept too, apart from every chat.
    saveDraft('', 'no chat yet');
    expect(loadDraft('')).toBe('no chat yet');
    expect(loadDraft('a')).toBe('');
  });
  it('a server time ahead of the browser clock never gives a negative timer', () => {
    expect(elapsedSince(10_000, 8_500)).toBe(0);
    expect(stepTimeText(10_000, undefined, 8_500, true)).not.toMatch(/-/);
  });
});
