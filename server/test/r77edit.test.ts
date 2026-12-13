// R77 (v1.0.103): edit a message you sent. The edited message and what came after it stay as an earlier version on the
// new message (nothing lost, never in the model's history), facts the code caught from the old answers leave the chat
// memory again (never saved twice from both versions), a waiting message can be changed before it goes out, and an
// edit's stop never reads "Stopped by you".
import type { Chat, ChatTurnMessage } from '@hivemind/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bearer, testApp } from './helpers.js';

let app: FastifyInstance;
let queue: typeof import('../src/services/chatQueue.js');
let chats: typeof import('../src/api/chats.js');
let store: typeof import('../src/services/chatStore.js');
let memory: typeof import('../src/services/chatMemory.js');
let edit: typeof import('../src/services/messageEdit.js');

beforeAll(async () => {
  ({ app } = await testApp('r77', [['e1', 'user'], ['e2', 'user']]));
  queue = await import('../src/services/chatQueue.js');
  chats = await import('../src/api/chats.js');
  store = await import('../src/services/chatStore.js');
  memory = await import('../src/services/chatMemory.js');
  edit = await import('../src/services/messageEdit.js');
});
afterAll(() => app?.close());

const api = (who: string, method: 'GET' | 'POST' | 'PATCH', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: bearer(who), ...(payload !== undefined && { payload: payload as Record<string, unknown> }) });

describe('R77: edit a sent message', () => {
  it('keeps the old message and its answers as an earlier version, answers the new text, and takes back old caught facts', async () => {
    const c = (await api('e1', 'POST', '/api/chats', { preset: 'chat' })).json() as Chat;
    store.appendMessage('e1', c.id, { role: 'user', text: 'hello' });
    store.appendMessage('e1', c.id, { role: 'assistant', text: 'hi!' });
    const typo = store.appendMessage('e1', c.id, { role: 'user', text: 'I like anmie style' });
    memory.saveFact('e1', 'locked', { name: 'Preferences and choices', body: '- 2026-12-13: likes anmie style\n- 2026-12-12: answers in Dutch', file: 'preferences.md' });
    store.appendMessage('e1', c.id, {
      role: 'assistant',
      text: 'noted',
      events: [{ type: 'tool', name: 'Saved to memory: likes anmie style', status: 'done', detail: 'preferences.md' }],
    });
    store.appendMessage('e1', c.id, { role: 'user', text: 'and draw one' });
    store.appendMessage('e1', c.id, { role: 'assistant', text: 'here' });

    const res = await api('e1', 'POST', `/api/chats/${c.id}/messages/${typo.id}/edit`, { text: 'I like anime style' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');

    const msgs = store.listMessages('e1', c.id);
    expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    const edited = msgs[2];
    expect(edited.text).toBe('I like anime style');
    expect(edited.meta?.editedAt).toBeTruthy();
    expect(edited.meta?.versions).toHaveLength(1);
    const v = edited.meta!.versions![0];
    expect(v.text).toBe('I like anmie style');
    expect(v.messages.map((m) => m.text)).toEqual(['noted', 'and draw one', 'here']);
    // The old fact is gone, the other one stays.
    const pref = memory.readFact('e1', 'locked', 'preferences.md')!;
    expect(pref.body).not.toContain('anmie');
    expect(pref.body).toContain('answers in Dutch');

    // A second edit keeps both earlier versions (oldest first).
    const r2 = await api('e1', 'POST', `/api/chats/${c.id}/messages/${edited.id}/edit`, { text: 'I like realistic style' });
    expect(r2.statusCode).toBe(200);
    const again = store.listMessages('e1', c.id)[2];
    expect(again.meta?.versions?.map((x) => x.text)).toEqual(['I like anmie style', 'I like anime style']);
  });

  it('refuses an answer, a ▶ Continue, an unknown message, an empty edit and someone else’s chat', async () => {
    const c = (await api('e1', 'POST', '/api/chats', { preset: 'chat' })).json() as Chat;
    const u = store.appendMessage('e1', c.id, { role: 'user', text: 'x' });
    const a = store.appendMessage('e1', c.id, { role: 'assistant', text: 'y' });
    const cont = store.appendMessage('e1', c.id, { role: 'user', text: '▶ Continue', meta: { continueFrom: a.id } });
    expect((await api('e1', 'POST', `/api/chats/${c.id}/messages/${a.id}/edit`, { text: 'z' })).statusCode).toBe(400);
    expect((await api('e1', 'POST', `/api/chats/${c.id}/messages/${cont.id}/edit`, { text: 'z' })).statusCode).toBe(400);
    expect((await api('e1', 'POST', `/api/chats/${c.id}/messages/nope/edit`, { text: 'z' })).statusCode).toBe(404);
    expect((await api('e1', 'POST', `/api/chats/${c.id}/messages/${u.id}/edit`, { text: '  ' })).statusCode).toBe(400);
    expect((await api('e2', 'POST', `/api/chats/${c.id}/messages/${u.id}/edit`, { text: 'z' })).statusCode).toBe(404);
    expect(store.listMessages('e1', c.id)).toHaveLength(3);
  });

  it('a waiting message can be changed before it goes out; one that went out says so', async () => {
    const c = (await api('e1', 'POST', '/api/chats', { preset: 'chat' })).json() as Chat;
    const w = queue.addToQueue(c.id, { text: 'draw a cta' });
    const r = await api('e1', 'PATCH', `/api/chats/${c.id}/queue/${w.id}`, { text: 'draw a cat' });
    expect(r.statusCode).toBe(200);
    expect(queue.listQueue(c.id).map((m) => m.text)).toEqual(['draw a cat']);
    expect((await api('e1', 'PATCH', `/api/chats/${c.id}/queue/${w.id}`, { text: ' ' })).statusCode).toBe(400);
    expect((await api('e1', 'PATCH', `/api/chats/${c.id}/queue/gone`, { text: 'x' })).statusCode).toBe(404);
    queue.clearQueue(c.id);
  });

  it('an edit’s stop is not "Stopped by you"; caught lines match a shortened chat line too', () => {
    expect(chats.stopReason('edit', { ms: 2000 })).toMatch(/you edited your message/);
    expect(chats.stopReason('edit')).not.toMatch(/Stopped by you/);
    memory.saveFact('e1', 'locked', { name: 'Corrections', body: `- 2026-12-13: ${'a'.repeat(120)}\n- 2026-12-13: keep me`, file: 'corrections.md' });
    const lines = edit.caughtLinesOf([
      { id: 'x', role: 'assistant', text: '', createdAt: '', events: [{ type: 'tool', name: `Saved to memory: ${'a'.repeat(89)}…`, status: 'done', detail: 'corrections.md' }] } as ChatTurnMessage,
    ]);
    expect(memory.forgetCaughtLines('e1', 'locked', lines)).toBe(1);
    expect(memory.readFact('e1', 'locked', 'corrections.md')!.body.trim()).toBe('- 2026-12-13: keep me');
  });
});
