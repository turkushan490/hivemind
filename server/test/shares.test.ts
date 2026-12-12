import type { Chat } from '@hivemind/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { bearer, testApp } from './helpers.js';

/** Shared chat links: owner routes, the token-scoped guest routes, cut-off and the prompt rate limit. */

let app: FastifyInstance;

type Share = { id: string; token: string; chatId: string; chatTitle: string; kind: 'read' | 'prompt'; active: boolean; lastUsedAt: string | null };

const api = (who: string, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: bearer(who), ...(payload !== undefined && { payload: payload as Record<string, unknown> }) });
/** A guest: no cookie, no token. */
const guest = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown) =>
  app.inject({ method, url, ...(payload !== undefined && { payload: payload as Record<string, unknown> }) });

const newChat = async (who = 'a', lock: 'locked' | 'unlocked' = 'locked') => (await api(who, 'POST', '/api/chats', { preset: 'chat', lock, title: 'Shared one' })).json() as Chat;
const share = async (chatId: string, kind: 'read' | 'prompt', who = 'a') => (await api(who, 'POST', `/api/chats/${chatId}/shares`, { kind })).json() as Share;

beforeAll(async () => {
  ({ app } = await testApp('shares', [
    ['a', 'user'],
    ['b', 'user'],
  ]));
});
afterAll(() => app?.close());
beforeEach(async () => (await import('../src/services/chatShares.js')).resetShareLimits());

describe('shared chat links', () => {
  it('makes read-only and can-prompt links with long random tokens', async () => {
    const c = await newChat();
    const r = await share(c.id, 'read');
    const p = await share(c.id, 'prompt');
    expect(r).toMatchObject({ chatId: c.id, chatTitle: 'Shared one', kind: 'read', active: true, lastUsedAt: null });
    expect(p.kind).toBe('prompt');
    expect(r.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(r.token).not.toBe(p.token);
    const mine = ((await api('a', 'GET', `/api/shares?chat=${c.id}`)).json() as { shares: Share[] }).shares;
    expect(mine.map((s) => s.id).sort()).toEqual([r.id, p.id].sort());
  });

  it('never shares an unlocked or trashed chat, or someone else’s chat', async () => {
    // R65: an API token cannot make an unlocked chat; one made with unlock mode on is never shared.
    const u = (await import('../src/services/chatStore.js')).createChat('a', { preset: 'chat', lock: 'unlocked', title: 'Shared one' });
    expect((await api('a', 'POST', `/api/chats/${u.id}/shares`, { kind: 'read' })).statusCode).toBe(403);
    const c = await newChat();
    expect((await api('b', 'POST', `/api/chats/${c.id}/shares`, { kind: 'read' })).statusCode).toBe(404);
    await api('a', 'POST', `/api/chats/${c.id}/trash`);
    expect((await api('a', 'POST', `/api/chats/${c.id}/shares`, { kind: 'read' })).statusCode).toBe(400);
  });

  it('shows the guest only the chat, without a login, and notes when it was used', async () => {
    const c = await newChat();
    const { appendMessage } = await import('../src/services/chatStore.js');
    appendMessage('a', c.id, { role: 'user', text: 'hello' });
    appendMessage('a', c.id, { role: 'assistant', text: 'hi there', events: [{ type: 'token', text: 'hi there' }] });
    const s = await share(c.id, 'read');
    const res = await guest('GET', `/api/share/${s.token}`);
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    const body = res.json() as { title: string; kind: string; messages: { role: string; text: string }[] };
    expect(body).toMatchObject({ title: 'Shared one', kind: 'read' });
    expect(Object.keys(body).sort()).toEqual(['busy', 'kind', 'messages', 'title']); // no attachments, lock, preset, owner
    expect(body.messages.map((m) => m.text)).toEqual(['hello', 'hi there']);
    const listed = ((await api('a', 'GET', '/api/shares')).json() as { shares: Share[] }).shares.find((x) => x.id === s.id)!;
    expect(listed.lastUsedAt).toBeTruthy();
    // Unknown or malformed tokens look the same as a stopped link.
    expect((await guest('GET', `/api/share/${'x'.repeat(43)}`)).statusCode).toBe(404);
    expect((await guest('GET', '/api/share/short')).statusCode).toBe(404);
  });

  it('gives a guest no other API: chats, settings, files and the owner routes need a login', async () => {
    const c = await newChat();
    const s = await share(c.id, 'prompt');
    for (const [m, u] of [
      ['GET', '/api/chats'],
      ['GET', `/api/chats/${c.id}`],
      ['PATCH', `/api/chats/${c.id}`],
      ['DELETE', `/api/chats/${c.id}`],
      ['GET', '/api/shares'],
      ['PATCH', `/api/shares/${s.id}`],
      ['DELETE', `/api/shares/${s.id}`],
      ['GET', '/api/files'],
    ] as const)
      expect((await guest(m, u, m === 'GET' || m === 'DELETE' ? undefined : { title: 'x', active: false })).statusCode).toBe(401);
    // The share routes have nothing to change settings with.
    expect((await guest('PATCH', `/api/share/${s.token}`, { title: 'x' })).statusCode).toBe(404);
    expect((await guest('DELETE', `/api/share/${s.token}`)).statusCode).toBe(404);
  });

  it('lets a guest prompt only on a can-prompt link, and streams the answer', async () => {
    const c = await newChat();
    const r = await share(c.id, 'read');
    expect((await guest('POST', `/api/share/${r.token}/turn`, { text: 'hi' })).statusCode).toBe(403);
    const p = await share(c.id, 'prompt');
    const res = await guest('POST', `/api/share/${p.token}/turn`, { text: 'Hello from a guest' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    const msgs = ((await api('a', 'GET', `/api/chats/${c.id}`)).json() as { messages: { role: string; text: string }[] }).messages;
    expect(msgs.filter((m) => m.role === 'user').map((m) => m.text)).toContain('Hello from a guest');
    // Empty, too long, or only pictures the server would have to fetch / read from the owner's files: refused.
    expect((await guest('POST', `/api/share/${p.token}/turn`, { text: ' ' })).statusCode).toBe(400);
    expect((await guest('POST', `/api/share/${p.token}/turn`, { text: 'x'.repeat(20_001) })).statusCode).toBe(400);
    expect((await guest('POST', `/api/share/${p.token}/turn`, { images: ['http://127.0.0.1/x.png', 'secret/owner.png'] })).statusCode).toBe(400);
  });

  it('serves a guest only the pictures the chat shows', async () => {
    const c = await newChat();
    const { writeUnique } = await import('../src/services/files.js');
    const { appendMessage } = await import('../src/services/chatStore.js');
    const shown = writeUnique(`chats/${c.id}/pic.png`, Buffer.from('png'), 'a');
    const other = writeUnique('private/notes.png', Buffer.from('secret'), 'a');
    const hidden = writeUnique(`chats/${c.id}/hidden.png`, Buffer.from('hidden'), 'a', { hidden: true });
    appendMessage('a', c.id, { role: 'user', text: 'look', images: [shown, hidden] });
    const s = await share(c.id, 'read');
    const get = (p: string) => guest('GET', `/api/share/${s.token}/file?inline=1&path=${encodeURIComponent(p)}`);
    const ok = await get(shown);
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['content-type']).toBe('image/png');
    expect(ok.body).toBe('png');
    expect((await get(other)).statusCode).toBe(404);
    expect((await get(hidden)).statusCode).toBe(404);
    expect((await get('../hivemind.db')).statusCode).toBe(404);
  });

  it('turns links off and on, deletes them, and only for their owner', async () => {
    const c = await newChat();
    const s = await share(c.id, 'prompt');
    expect((await api('b', 'PATCH', `/api/shares/${s.id}`, { active: false })).statusCode).toBe(404);
    expect((await api('b', 'DELETE', `/api/shares/${s.id}`)).statusCode).toBe(404);
    expect(((await api('b', 'GET', '/api/shares')).json() as { shares: Share[] }).shares).toEqual([]);

    expect(((await api('a', 'PATCH', `/api/shares/${s.id}`, { active: false })).json() as Share).active).toBe(false);
    expect((await guest('GET', `/api/share/${s.token}`)).statusCode).toBe(404);
    expect((await guest('POST', `/api/share/${s.token}/turn`, { text: 'hi' })).statusCode).toBe(404);
    await api('a', 'PATCH', `/api/shares/${s.id}`, { active: true });
    expect((await guest('GET', `/api/share/${s.token}`)).statusCode).toBe(200);
    expect((await api('a', 'DELETE', `/api/shares/${s.id}`)).statusCode).toBe(200);
    expect((await guest('GET', `/api/share/${s.token}`)).statusCode).toBe(404);
  });

  it('stops all and deletes all of one owner only', async () => {
    const a1 = await share((await newChat()).id, 'read');
    const a2 = await share((await newChat()).id, 'prompt');
    const b1 = await share((await newChat('b')).id, 'read', 'b');
    await api('a', 'POST', '/api/shares/stop-all');
    expect((await guest('GET', `/api/share/${a1.token}`)).statusCode).toBe(404);
    expect((await guest('GET', `/api/share/${a2.token}`)).statusCode).toBe(404);
    expect((await guest('GET', `/api/share/${b1.token}`)).statusCode).toBe(200);
    await api('a', 'DELETE', '/api/shares');
    expect(((await api('a', 'GET', '/api/shares')).json() as { shares: Share[] }).shares).toEqual([]);
    expect(((await api('b', 'GET', '/api/shares')).json() as { shares: Share[] }).shares).toHaveLength(1);
  });

  it('drops the links when a chat is unlocked, trashed or deleted', async () => {
    const c1 = await newChat();
    const s1 = await share(c1.id, 'read');
    // R65: unlocking needs unlock mode (never an API token) and is one-way; an unlocked chat's link is dead.
    expect((await api('a', 'PATCH', `/api/chats/${c1.id}`, { lock: 'unlocked' })).statusCode).toBe(403);
    (await import('../src/services/chatStore.js')).setLock('a', c1.id, 'unlocked');
    expect((await guest('GET', `/api/share/${s1.token}`)).statusCode).toBe(404);

    const c2 = await newChat();
    const s2 = await share(c2.id, 'read');
    await api('a', 'POST', `/api/chats/${c2.id}/trash`);
    expect((await guest('GET', `/api/share/${s2.token}`)).statusCode).toBe(404);

    const c3 = await newChat();
    const s3 = await share(c3.id, 'read');
    await api('a', 'DELETE', `/api/chats/${c3.id}`);
    expect((await guest('GET', `/api/share/${s3.token}`)).statusCode).toBe(404);
    expect(((await api('a', 'GET', '/api/shares')).json() as { shares: Share[] }).shares.map((s) => s.id)).not.toContain(s3.id);
  });

  it('cuts busy guests off when their link is stopped or deleted', async () => {
    const { onCutOff, setShareActive, deleteShare } = await import('../src/services/chatShares.js');
    const c = await newChat();
    const s1 = await share(c.id, 'prompt');
    const s2 = await share(c.id, 'prompt');
    const cut: string[] = [];
    onCutOff(s1.id, () => cut.push('one'));
    const release = onCutOff(s2.id, () => cut.push('two'));
    setShareActive('a', s1.id, false);
    expect(cut).toEqual(['one']);
    release(); // that guest's answer ended by itself: nothing left to cut
    deleteShare('a', s2.id);
    expect(cut).toEqual(['one']);
    onCutOff(s1.id, () => cut.push('again'));
    deleteShare('a', s1.id);
    expect(cut).toEqual(['one', 'again']);
  });

  it('rate-limits guest prompts per guest and per link', async () => {
    const { allowPrompt } = await import('../src/services/chatShares.js');
    const t = 1_000_000;
    for (let i = 0; i < 10; i++) expect(allowPrompt('L', 'ip1', t + i)).toBe(true);
    expect(allowPrompt('L', 'ip1', t + 11)).toBe(false);
    for (let i = 0; i < 20; i++) expect(allowPrompt('L', `ip-${i}`, t + 20 + i)).toBe(true);
    expect(allowPrompt('L', 'ip-new', t + 50)).toBe(false); // 30 for the whole link
    expect(allowPrompt('L', 'ip1', t + 11 * 60_000)).toBe(true); // a new window
  });
});
