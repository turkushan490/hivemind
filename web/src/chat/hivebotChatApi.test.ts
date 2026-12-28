// R181: the "My chats" | "HiveBot" choice is remembered per browser (and never breaks without storage), and a HiveBot
// turn's answer text comes from its events.
import type { ChatEvent } from '@hivemind/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { answerSoFar, loadHiveBotChat, loadListMode, saveHiveBotChat, saveListMode, stillOpen } from './hivebotChatApi';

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
  it('R298: the open HiveBot chat is remembered; a new chat clears it', () => {
    const store = new Map<string, string>();
    g.localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) };
    expect(loadHiveBotChat()).toBeUndefined();
    saveHiveBotChat('hb-1');
    expect(loadHiveBotChat()).toBe('hb-1');
    saveHiveBotChat(undefined);
    expect(loadHiveBotChat()).toBeUndefined();
  });
  it('R298: gone, locked or archived does not open again; no connection keeps it', async () => {
    const was = globalThis.fetch;
    const says = async (status: number, body: unknown) => {
      globalThis.fetch = (async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })) as typeof fetch;
      return stillOpen('hb-1');
    };
    try {
      expect(await says(200, { chat: { id: 'hb-1' } })).toBe(true);
      expect(await says(200, { chat: { id: 'hb-1', archived: true } })).toBe(false);
      expect(await says(404, { error: 'No such chat' })).toBe(false);
      expect(await says(502, { error: 'down' })).toBe(true);
      globalThis.fetch = (async () => Promise.reject(new Error('offline'))) as typeof fetch;
      expect(await stillOpen('hb-1')).toBe(true);
    } finally {
      globalThis.fetch = was;
    }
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
