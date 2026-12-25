import { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bearer, testApp } from './helpers.js';

// The owner's decision: a chat stays until he removes it himself. Deleting puts it in the bin; only he empties it.
let app: FastifyInstance;
let db: DatabaseSync;
beforeAll(async () => {
  ({ app, db } = await testApp('chatbin', [
    ['u1', 'admin'],
    ['u2', 'user'],
  ]));
});
afterAll(() => app?.close());

const call = (method: 'GET' | 'POST' | 'DELETE' | 'PATCH', url: string, payload?: Record<string, unknown>, headers: Record<string, string> = bearer()) => app.inject({ method, url, headers, ...(payload && { payload }) });
const turn = async (question: string, p: Record<string, unknown> = {}) =>
  ((await call('POST', '/api/hivebot/chats/turn', { kind: 'pc', device: 'pc-bin', character: 'jarvis', question, answer: 'ok', ...p })).json() as { chatId: string }).chatId;
const count = (id: string) => (db.prepare('SELECT COUNT(*) AS n FROM hivebot_chat_messages WHERE chat_id = ?').get(id) as { n: number }).n;
const inList = async (q = '') => ((await call('GET', `/api/hivebot/chats?archived=all${q}`)).json() as { chats: { id: string }[] }).chats.map((c) => c.id);
const bin = async () => (await call('GET', '/api/hivebot/bin')).json() as { chats: { id: string }[]; log: { chatId: string; what: string; byWhat: string }[] };

describe('the bin for HiveBot chats', () => {
  it('a delete moves the chat to the bin with its messages; it is out of the list, search, reading and agent tools; put back it is whole', async () => {
    const id = await turn('Zanzibar boat plan');
    expect((await call('DELETE', `/api/hivebot/chats/${id}`)).json()).toEqual({ ok: true, bin: true });
    expect(count(id)).toBe(2);
    expect(await inList()).not.toContain(id);
    expect(await inList('&q=zanzibar')).toEqual([]);
    expect((await call('GET', `/api/hivebot/chats/${id}`)).statusCode).toBe(404);
    const { searchHiveBotChats, readHiveBotChat } = await import('../src/agent/crossChatTools.js');
    expect(searchHiveBotChats({ ownerId: 'u1' }, 'zanzibar')).toEqual([]);
    expect(readHiveBotChat({ ownerId: 'u1' }, id)).toBeUndefined();
    // The next talk on that device is a new chat, never the binned one.
    expect(await turn('Something new')).not.toBe(id);
    expect((await bin()).chats.map((c) => c.id)).toContain(id);
    expect((await call('POST', `/api/hivebot/bin/${id}/restore`)).statusCode).toBe(200);
    expect(await inList('&q=zanzibar')).toEqual([id]);
    expect(count(id)).toBe(2);
  });

  it('nothing leaves the bin or the archive by itself, however old; the night run leaves binned chats alone', async () => {
    const binned = await turn('Very old binned talk', { device: 'pc-old1' });
    const old = await turn('Very old archived talk', { device: 'pc-old2' });
    await call('DELETE', `/api/hivebot/chats/${binned}`);
    const long = Date.now() - 4000 * 86_400_000;
    db.prepare('UPDATE hivebot_chats SET updated_at = ?, created_at = ? WHERE id IN (?, ?)').run(long, long, binned, old);
    db.prepare('UPDATE hivebot_chats SET deleted_at = ? WHERE id = ?').run(long, binned);
    const { runHiveBotNight } = await import('../src/services/hivebotNight.js');
    const prompts: string[] = [];
    await runHiveBotNight('u1', { ask: async (p) => (prompts.push(p), 'NONE'), busy: () => false, working: () => false });
    expect(count(binned)).toBe(2);
    expect(count(old)).toBe(2);
    expect((await bin()).chats.map((c) => c.id)).toContain(binned);
    expect(await inList()).toContain(old);
    expect(prompts.join()).not.toContain('binned');
  });

  it('only the owner on the page deletes for good, only from the bin; every step is in the log without title or text', async () => {
    const id = await turn('Quicksilver secret', { device: 'pc-x' });
    expect((await call('DELETE', `/api/hivebot/bin/${id}`)).statusCode).toBe(404); // not in the bin yet
    const token = (await call('POST', '/api/tokens', { name: 'app', hivebotChats: true })).json().token as string;
    await call('DELETE', `/api/hivebot/chats/${id}`);
    for (const [m, u] of [['GET', '/api/hivebot/bin'], ['DELETE', '/api/hivebot/bin'], ['DELETE', `/api/hivebot/bin/${id}`], ['POST', `/api/hivebot/bin/${id}/restore`]] as const)
      expect((await call(m, u, undefined, { authorization: `Bearer ${token}` })).statusCode).toBe(403);
    expect((await call('DELETE', `/api/hivebot/bin/${id}`, undefined, bearer('u2'))).statusCode).toBe(404);
    expect(count(id)).toBe(2);
    expect((await call('DELETE', `/api/hivebot/bin/${id}`)).statusCode).toBe(200);
    expect(count(id)).toBe(0);
    const { log } = await bin();
    expect(log.filter((l) => l.chatId === id).map((l) => `${l.what} ${l.byWhat}`)).toEqual(['deleted the page', 'bin the page']);
    expect(JSON.stringify(log)).not.toContain('Quicksilver');
  });

  it('"Empty bin" takes only what is in the bin', async () => {
    const keep = await turn('Keep me', { device: 'pc-k' });
    const res = (await call('DELETE', '/api/hivebot/bin')).json() as { deleted: number };
    expect(res.deleted).toBeGreaterThan(0);
    expect((await bin()).chats).toEqual([]);
    expect(count(keep)).toBe(2);
  });
});

describe('own chats', () => {
  it('a first delete only puts the chat in the bin; a second one, from the bin, deletes it for good; both are logged', async () => {
    const id = (await call('POST', '/api/chats', {})).json().id as string;
    expect((await call('DELETE', `/api/chats/${id}`)).json()).toMatchObject({ ok: true, bin: true });
    expect(db.prepare('SELECT deleted_at FROM chats WHERE id = ?').get(id)).toMatchObject({ deleted_at: expect.any(String) });
    expect((await call('DELETE', `/api/chats/${id}`)).statusCode).toBe(200);
    expect(db.prepare('SELECT 1 FROM chats WHERE id = ?').get(id)).toBeUndefined();
    expect((await bin()).log.filter((l) => l.chatId === id).map((l) => l.what)).toEqual(['deleted', 'bin']);
  });
  it('a line about an unlocked chat shows only while unlocked', async () => {
    const { binLog, logBin } = await import('../src/services/chatBin.js');
    logBin('u1', 'chat', 'hidden-1', 'bin', 'the page', true);
    expect(binLog('u1', false).some((l) => l.chatId === 'hidden-1')).toBe(false);
    expect(binLog('u1', true).some((l) => l.chatId === 'hidden-1')).toBe(true);
  });
});
