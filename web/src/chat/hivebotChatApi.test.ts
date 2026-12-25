// R181: the "My chats" | "HiveBot" choice is remembered per browser (and never breaks without storage), and a HiveBot
// turn's answer text comes from its events.
import type { ChatEvent } from '@hivemind/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { answerSoFar, loadListMode, saveListMode } from './hivebotChatApi';

const g = globalThis as { localStorage?: unknown };
afterEach(() => {
  delete g.localStorage;
});

describe('list mode', () => {
  it('remembers the choice; anything else is "My chats"', () => {
    const store = new Map<string, string>();
    g.localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) };
    expect(loadListMode()).toBe('mine');
    saveListMode('hivebot');
    expect(loadListMode()).toBe('hivebot');
    store.set('hm.chatList', 'weird');
    expect(loadListMode()).toBe('mine');
  });
  it('blocked storage: "My chats", and saving does not throw', () => {
    g.localStorage = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
    };
    expect(loadListMode()).toBe('mine');
    expect(() => saveListMode('hivebot')).not.toThrow();
  });
});

describe('answerSoFar', () => {
  it('adds the tokens and starts again after a redo; other events are not answer text', () => {
    const ev = (e: unknown) => e as ChatEvent;
    expect(answerSoFar([ev({ type: 'token', text: 'Hel' }), ev({ type: 'thinking', text: 'x' }), ev({ type: 'token', text: 'lo' })])).toBe('Hello');
    expect(answerSoFar([ev({ type: 'token', text: 'bad' }), ev({ type: 'redo', note: 'n' }), ev({ type: 'token', text: 'good' })])).toBe('good');
  });
});
