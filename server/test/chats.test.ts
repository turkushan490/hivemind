import type { Chat, ChatEvent } from '@hivemind/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { bearer, testApp } from './helpers.js';

/** HiveMind Chat: the store (via the API) and the streaming turn endpoint. */

let app: FastifyInstance;
let db: Awaited<ReturnType<typeof testApp>>['db'];

const api = (who: string, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: bearer(who), ...(payload !== undefined && { payload: payload as Record<string, unknown> }) });

beforeAll(async () => {
  ({ app, db } = await testApp('chats', [
    ['a', 'user'],
    ['b', 'user'],
  ]));
});
afterAll(() => app?.close());

/** Reads the SSE body of a turn into its ChatEvents. */
function sseEvents(body: string): ChatEvent[] {
  return body
    .split('\n\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('data:'))
    .map((l) => l.slice(5).trim())
    .filter((d) => d && d !== '[DONE]')
    .map((d) => JSON.parse(d) as ChatEvent);
}

describe('chat store + API', () => {
  it('creates, lists (pinned first), renames, pins, locks and trashes a chat', async () => {
    // R65: an API token can never make or open an unlocked chat (only a screen with unlock mode on).
    expect((await api('a', 'POST', '/api/chats', { preset: 'agent', lock: 'unlocked' })).statusCode).toBe(403);
    const c1 = (await api('a', 'POST', '/api/chats', { preset: 'agent' })).json() as Chat;
    expect(c1).toMatchObject({ preset: 'agent', lock: 'locked', title: 'New chat', attachments: [], artifacts: [] });
    const c2 = (await api('a', 'POST', '/api/chats', { preset: 'chat' })).json() as Chat;
    expect(c2.lock).toBe('locked'); // default
    expect(c2.preset).toBe('agent'); // R218: every chat is an agent

    // Rename + pin + lock via PATCH.
    expect((await api('a', 'PATCH', `/api/chats/${c2.id}`, { lock: 'unlocked' })).statusCode).toBe(403);
    await api('a', 'PATCH', `/api/chats/${c2.id}`, { title: 'Second', pinned: true });
    const list = ((await api('a', 'GET', '/api/chats')).json() as { chats: Chat[] }).chats;
    expect(list.map((c) => c.id)).toEqual([c2.id, c1.id]); // pinned first
    expect(list[0]).toMatchObject({ title: 'Second', pinned: true, lock: 'locked' });

    // R218: an unknown preset makes an agent chat too.
    const c3 = (await api('a', 'POST', '/api/chats', { preset: 'bogus' })).json() as Chat;
    expect(c3.preset).toBe('agent');

    // Trash moves it out of the live list and into the trash.
    await api('a', 'POST', `/api/chats/${c1.id}/trash`);
    expect(((await api('a', 'GET', '/api/chats')).json() as { chats: Chat[] }).chats.map((c) => c.id)).not.toContain(c1.id);
    const trash = ((await api('a', 'GET', '/api/chats?trash=1')).json() as { chats: Chat[] }).chats;
    expect(trash.map((c) => c.id)).toContain(c1.id);
    // Restore brings it back.
    await api('a', 'POST', `/api/chats/${c1.id}/restore`);
    expect(((await api('a', 'GET', '/api/chats')).json() as { chats: Chat[] }).chats.map((c) => c.id)).toContain(c1.id);
  });

  it('keeps chats private per owner', async () => {
    const c = (await api('a', 'POST', '/api/chats', { preset: 'chat' })).json() as Chat;
    expect((await api('b', 'GET', `/api/chats/${c.id}`)).statusCode).toBe(404);
    expect((await api('b', 'PATCH', `/api/chats/${c.id}`, { title: 'hax' })).statusCode).toBe(404);
    expect((await api('b', 'DELETE', `/api/chats/${c.id}`)).statusCode).toBe(404);
    expect((await api('b', 'POST', `/api/chats/${c.id}/turn`, { text: 'hi' })).statusCode).toBe(404);
  });

  it('validates and persists attachments on the chat', async () => {
    const c = (await api('a', 'POST', '/api/chats', { preset: 'chat' })).json() as Chat;
    const good = await api('a', 'PATCH', `/api/chats/${c.id}`, { attachments: [{ kind: 'project', id: 'p1', name: 'Site' }, { kind: 'model', id: 'ollama/x', name: 'X' }] });
    expect((good.json() as Chat).attachments).toHaveLength(2);
    // A bad kind is refused.
    expect((await api('a', 'PATCH', `/api/chats/${c.id}`, { attachments: [{ kind: 'nope', id: 'x', name: 'x' }] })).statusCode).toBe(400);
    // Still the two good ones.
    expect(((await api('a', 'GET', `/api/chats/${c.id}`)).json() as { chat: Chat }).chat.attachments).toHaveLength(2);
  });

  it('runs a turn: stores the user message, streams ChatEvents, and auto-titles the chat', async () => {
    const c = (await api('a', 'POST', '/api/chats', { preset: 'chat' })).json() as Chat;
    const res = await api('a', 'POST', `/api/chats/${c.id}/turn`, { text: 'Hello there, chat agent' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    const events = sseEvents(res.body);
    // The stub agent yields an error event today; that is the contract we build against.
    expect(events.some((e) => e.type === 'error')).toBe(true);

    // The user message is stored and the chat auto-titled from it.
    const after = (await api('a', 'GET', `/api/chats/${c.id}`)).json() as { chat: Chat; messages: { role: string; text: string }[] };
    expect(after.chat.title).toBe('Hello there, chat agent');
    expect(after.messages.filter((m) => m.role === 'user').map((m) => m.text)).toContain('Hello there, chat agent');

    // An empty turn is refused.
    expect((await api('a', 'POST', `/api/chats/${c.id}/turn`, { text: '   ' })).statusCode).toBe(400);
  });

  it('deletes a chat for good and reports its artifacts', async () => {
    const c = (await api('a', 'POST', '/api/chats', { preset: 'chat' })).json() as Chat;
    // Give it an artifact through the store directly (no agent lane yet).
    const { addArtifacts } = await import('../src/services/chatStore.js');
    addArtifacts('a', c.id, [{ kind: 'workflow', id: 'wf1', name: 'My workflow' }]);
    await api('a', 'POST', `/api/chats/${c.id}/trash`); // for good only from the bin
    const del = await api('a', 'DELETE', `/api/chats/${c.id}?artifacts=1`);
    expect(del.statusCode).toBe(200);
    expect((del.json() as { artifacts: { id: string }[] }).artifacts.map((a) => a.id)).toEqual(['wf1']);
    expect((await api('a', 'GET', `/api/chats/${c.id}`)).statusCode).toBe(404);
  });

  it('exports a chat as Markdown and as a zip with its pictures and files (owner only)', async () => {
    const c = (await api('a', 'POST', '/api/chats', { preset: 'chat', title: 'Cat pictures' })).json() as Chat;
    const { appendMessage, addArtifacts, setAttachments } = await import('../src/services/chatStore.js');
    const { writeUnique } = await import('../src/services/files.js');
    const { readZip } = await import('../src/services/zip.js');
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    const sent = writeUnique(`chats/${c.id}/upload-1.png`, png, 'a');
    const made = writeUnique(`chats/${c.id}/cat 1.png`, png, 'a');
    const note = writeUnique(`chats/${c.id}/notes.txt`, 'some notes', 'a');
    appendMessage('a', c.id, { role: 'user', text: 'Make a cat like this', images: [sent] });
    appendMessage('a', c.id, {
      role: 'assistant',
      text: 'Here is your cat.',
      images: [made],
      meta: { model: 'ollama/x', stats: { model: 'ollama/x', outputTokens: 42, seconds: 2.5, tokensPerSecond: 16.8 } },
      events: [{ type: 'ask', question: 'Which colour?', buttons: ['Black', 'White'] }],
    });
    addArtifacts('a', c.id, [
      { kind: 'image', id: made, name: 'cat 1.png', path: made },
      { kind: 'file', id: note, name: 'notes.txt', path: note },
    ]);
    setAttachments('a', c.id, [{ kind: 'file', id: 'gone/missing.txt', name: 'missing.txt' }]);

    const md = await api('a', 'GET', `/api/chats/${c.id}/export.md`);
    expect(md.statusCode).toBe(200);
    expect(md.headers['content-type']).toContain('text/markdown');
    expect(md.headers['content-disposition']).toContain('Cat%20pictures.md');
    expect(md.body).toContain('# Cat pictures');
    expect(md.body).toContain('## You');
    expect(md.body).toContain('Make a cat like this');
    expect(md.body).toContain('_ollama/x · 42 tokens · 2.5 s · 16.8 tok/s_');
    expect(md.body).toContain('![upload-1.png](attachments/upload-1.png)');
    expect(md.body).toContain('![cat 1.png](pictures/cat%201.png)');
    expect(md.body).toContain('1. Black\n2. White');
    expect(md.body).toContain('[notes.txt](artifacts/notes.txt)');
    expect(md.body).toContain('missing.txt _(file no longer there)_');

    const zip = await api('a', 'GET', `/api/chats/${c.id}/export.zip`);
    expect(zip.statusCode).toBe(200);
    expect(zip.headers['content-type']).toBe('application/zip');
    const entries = readZip(zip.rawPayload);
    expect(entries.map((e) => e.name).sort()).toEqual(['artifacts/notes.txt', 'attachments/upload-1.png', 'chat.md', 'pictures/cat 1.png']);
    expect(Buffer.from(entries.find((e) => e.name === 'pictures/cat 1.png')!.data).equals(png)).toBe(true);
    expect(entries.find((e) => e.name === 'chat.md')!.data.toString()).toContain('![cat 1.png](pictures/cat%201.png)');

    // Someone else's chat is not found; an unknown format is a 404 too; no login is a 401.
    expect((await api('b', 'GET', `/api/chats/${c.id}/export.zip`)).statusCode).toBe(404);
    expect((await api('b', 'GET', `/api/chats/${c.id}/export.md`)).statusCode).toBe(404);
    expect((await api('a', 'GET', `/api/chats/${c.id}/export.pdf`)).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: `/api/chats/${c.id}/export.md` })).statusCode).toBe(401);
  });

  it('▶ Continue keeps the stopped answer, stores a "▶ Continue" message pointing at it, and runs a new turn', async () => {
    const c = (await api('a', 'POST', '/api/chats', { preset: 'chat' })).json() as Chat;
    const { appendMessage } = await import('../src/services/chatStore.js');
    appendMessage('a', c.id, { role: 'user', text: 'build the game' });
    const stopped = appendMessage('a', c.id, { role: 'assistant', text: 'Wrote index.html', meta: { error: 'Stopped.' }, events: [{ type: 'tool', name: 'Writing index.html', status: 'done' }] });
    const res = await api('a', 'POST', `/api/chats/${c.id}/continue`, { messageId: stopped.id });
    expect(res.statusCode).toBe(200);
    expect(sseEvents(res.body).some((e) => (e as { type: string }).type === 'user')).toBe(true);
    const after = (await api('a', 'GET', `/api/chats/${c.id}`)).json() as { messages: { id: string; role: string; text: string; meta?: { continueFrom?: string } }[] };
    // The stopped answer is still there (Retry would have deleted it), followed by the Continue message.
    expect(after.messages.slice(0, 3).map((m) => m.text)).toEqual(['build the game', 'Wrote index.html', '▶ Continue']);
    expect(after.messages[2].meta?.continueFrom).toBe(stopped.id);
    // Nothing to continue in a chat without answers.
    const empty = (await api('a', 'POST', '/api/chats', { preset: 'chat' })).json() as Chat;
    expect((await api('a', 'POST', `/api/chats/${empty.id}/continue`, {})).statusCode).toBe(404);
  });

  it('a question cut off by a crash or hard restart gets a stopped answer (with the tools that ran) so it can be continued', async () => {
    const c = (await api('a', 'POST', '/api/chats', { preset: 'chat' })).json() as Chat;
    const { appendMessage } = await import('../src/services/chatStore.js');
    const { closeInterruptedTurns } = await import('../src/api/chats.js');
    const { RESTART_STOP, turnUnfinished } = await import('@hivemind/shared');
    const q = appendMessage('a', c.id, { role: 'user', text: 'make the site' });
    const n = closeInterruptedTurns((key) => (key === `${c.id}:${q.id}` ? { tools: [{ label: 'Writing index.html', link: '/x' }] } : undefined), (id) => id === c.id);
    expect(n).toBe(1);
    const after = (await api('a', 'GET', `/api/chats/${c.id}`)).json() as { messages: { role: string; meta?: { error?: string }; events?: ChatEvent[] }[] };
    const last = after.messages.at(-1)!;
    expect(last.role).toBe('assistant');
    expect(last.meta?.error).toBe(RESTART_STOP);
    expect(last.events?.[0]).toMatchObject({ type: 'tool', name: 'Writing index.html', status: 'done', link: '/x' });
    expect(turnUnfinished(last)).toBe(RESTART_STOP);
    // Run again: nothing left to mark.
    expect(closeInterruptedTurns(undefined, (id) => id === c.id)).toBe(0);
  });

  it('R335: after a restart exactly the answers that were running go on, not a stopped one', async () => {
    const { appendMessage, listMessages } = await import('../src/services/chatStore.js');
    const { continueAfterRestart } = await import('../src/api/chats.js');
    const { setSetting } = await import('../src/db/index.js');
    const { RESTART_STOP } = await import('@hivemind/shared');
    const make = async (error: string) => {
      const c = (await api('a', 'POST', '/api/chats', { preset: 'chat' })).json() as Chat;
      appendMessage('a', c.id, { role: 'user', text: 'build the game' });
      appendMessage('a', c.id, { role: 'assistant', text: 'Half', meta: { error } });
      return c.id;
    };
    const cut = await make(RESTART_STOP);
    const byHand = await make('Stopped.');
    const again = await make(RESTART_STOP);
    const old = await make(RESTART_STOP);
    setSetting('chats.running', JSON.stringify({ [cut]: { ownerId: 'a', tries: 0 }, [byHand]: { ownerId: 'a', tries: 0 }, [again]: { ownerId: 'a', tries: 2 } }));
    expect(await continueAfterRestart()).toBe(1);
    await vi.waitFor(() => expect(listMessages('a', cut).length).toBeGreaterThan(3), { timeout: 5000 });
    expect(listMessages('a', cut)[2].text).toContain('▶ Continue');
    for (const id of [byHand, again, old]) expect(listMessages('a', id)).toHaveLength(2);
    expect(await continueAfterRestart()).toBe(0);
  });

  it('cascades messages when a chat is deleted', async () => {
    const c = (await api('a', 'POST', '/api/chats', { preset: 'chat' })).json() as Chat;
    const { appendMessage } = await import('../src/services/chatStore.js');
    appendMessage('a', c.id, { role: 'user', text: 'one' });
    appendMessage('a', c.id, { role: 'assistant', text: 'two', events: [{ type: 'token', text: 'two' }, { type: 'done', message: { id: 'm', role: 'assistant', text: 'two', createdAt: 'x' } }] });
    expect(((await api('a', 'GET', `/api/chats/${c.id}`)).json() as { messages: unknown[] }).messages).toHaveLength(2);
    await api('a', 'POST', `/api/chats/${c.id}/trash`);
    await api('a', 'DELETE', `/api/chats/${c.id}`);
    const left = db.prepare('SELECT COUNT(*) AS n FROM chat_messages WHERE chat_id = ?').get(c.id) as { n: number };
    expect(left.n).toBe(0);
  });
});
