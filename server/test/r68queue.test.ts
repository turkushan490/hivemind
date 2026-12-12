// R68 (v1.0.94): messages typed while a chat answers wait in line on the server, per chat, and go out one by one as
// each answer ends — a chat switch, a reload or a sleeping phone never loses them or stops the running answer.
import type { Chat } from '@hivemind/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bearer, testApp } from './helpers.js';

let app: FastifyInstance;
let queue: typeof import('../src/services/chatQueue.js');
let chats: typeof import('../src/api/chats.js');
let store: typeof import('../src/services/chatStore.js');

beforeAll(async () => {
  ({ app } = await testApp('r68', [['q1', 'user'], ['q2', 'user']]));
  queue = await import('../src/services/chatQueue.js');
  chats = await import('../src/api/chats.js');
  store = await import('../src/services/chatStore.js');
});
afterAll(() => app?.close());

const api = (who: string, method: 'GET' | 'POST' | 'DELETE', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: bearer(who), ...(payload !== undefined && { payload: payload as Record<string, unknown> }) });
const until = async (ok: () => boolean) => {
  for (let i = 0; i < 300 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
};

describe('R68: the server-side queue per chat', () => {
  it('keeps waiting messages per chat (not per page), removes one, and caps the line', () => {
    const a = store.createChat('q1', { title: 'a' });
    const b = store.createChat('q1', { title: 'b' });
    const m1 = queue.addToQueue(a.id, { text: 'first' });
    queue.addToQueue(a.id, { text: 'second' });
    queue.addToQueue(b.id, { text: 'other chat' });
    expect(queue.listQueue(a.id).map((m) => m.text)).toEqual(['first', 'second']);
    expect(queue.listQueue(b.id).map((m) => m.text)).toEqual(['other chat']);
    expect(queue.removeFromQueue(a.id, m1.id)).toBe(true);
    expect(queue.shiftQueue(a.id)?.text).toBe('second');
    expect(queue.listQueue(a.id)).toEqual([]);
    for (let i = 0; i < queue.QUEUE_MAX - 1; i++) queue.addToQueue(b.id, { text: `m${i}` });
    expect(() => queue.addToQueue(b.id, { text: 'one too many' })).toThrow(/At most/);
    queue.clearQueue(b.id);
  });

  it('sends the waiting messages one after another as each answer ends, in order, never as a stop', async () => {
    const c = (await api('q1', 'POST', '/api/chats', { preset: 'chat' })).json() as Chat;
    queue.addToQueue(c.id, { text: 'one' });
    queue.addToQueue(c.id, { text: 'two' });
    await chats.drainQueue({ id: 'q1', username: 'user_q1', role: 'user' } as never, c.id);
    await until(() => store.listMessages('q1', c.id).filter((m) => m.role === 'assistant').length >= 2 && !queue.listQueue(c.id).length);
    const msgs = store.listMessages('q1', c.id);
    expect(msgs.filter((m) => m.role === 'user').map((m) => m.text)).toEqual(['one', 'two']);
    expect(msgs.some((m) => m.meta?.stoppedBy === 'new-message' || m.meta?.userStopped)).toBe(false);
  });

  it('GET/POST/DELETE …/queue over the API; an idle chat sends a queued message at once; others get 404', async () => {
    const c = (await api('q1', 'POST', '/api/chats', { preset: 'chat' })).json() as Chat;
    expect((await api('q1', 'GET', `/api/chats/${c.id}/queue`)).json()).toMatchObject({ queue: [] });
    expect((await api('q2', 'GET', `/api/chats/${c.id}/queue`)).statusCode).toBe(404);
    expect((await api('q1', 'POST', `/api/chats/${c.id}/queue`, { text: '  ' })).statusCode).toBe(400);
    const r = await api('q1', 'POST', `/api/chats/${c.id}/queue`, { text: 'hello later' });
    expect(r.statusCode).toBe(200);
    await until(() => store.listMessages('q1', c.id).some((m) => m.role === 'assistant'));
    expect(store.listMessages('q1', c.id).filter((m) => m.role === 'user').map((m) => m.text)).toEqual(['hello later']);
    const w = queue.addToQueue(c.id, { text: 'never mind' });
    expect(((await api('q1', 'DELETE', `/api/chats/${c.id}/queue/${w.id}`)).json() as { queue: unknown[] }).queue).toEqual([]);
  });
});
