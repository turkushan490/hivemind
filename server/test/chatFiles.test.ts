import type { Chat, ChatFile, ChatTurnMessage } from '@hivemind/shared';
import { CHAT_FILE_MAX } from '@hivemind/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { turnAttachments } from '../src/agent/chatAgent.js';
import { fileTextForModel, isTextLike, safeFileName } from '../src/services/chatFiles.js';
import { bearer, testApp } from './helpers.js';

/** R59: any file from the PC in a chat (drop, paste, + button, "+ File"). */

let app: FastifyInstance;

const api = (who: string, method: 'GET' | 'POST', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: bearer(who), ...(payload !== undefined && { payload: payload as Record<string, unknown> }) });
const b64 = (s: string | Buffer) => Buffer.from(s).toString('base64');

beforeAll(async () => {
  ({ app } = await testApp('chatfiles', [
    ['fa', 'user'],
    ['fb', 'user'],
  ]));
});
afterAll(() => app?.close());

describe('R59 chat files: upload + turn', () => {
  it('saves a dropped .md in the chat files and sends it with the message', async () => {
    const c = (await api('fa', 'POST', '/api/chats', { preset: 'chat' })).json() as Chat;
    const up = await api('fa', 'POST', `/api/chats/${c.id}/files`, { name: 'about-me.md', data: b64('# About\nI like Docker.') });
    expect(up.statusCode).toBe(200);
    const f = up.json() as ChatFile;
    expect(f).toMatchObject({ name: 'about-me.md', size: 22 });
    expect(f.path).toBe(`chats/${c.id}/files/about-me.md`);

    // The same name again is kept apart, not overwritten.
    const again = (await api('fa', 'POST', `/api/chats/${c.id}/files`, { name: 'about-me.md', data: b64('two') })).json() as ChatFile;
    expect(again.path).not.toBe(f.path);

    // A message with only a file is fine; the file is stored on the message.
    const turn = await api('fa', 'POST', `/api/chats/${c.id}/turn`, { text: '', files: [f] });
    expect(turn.statusCode).toBe(200);
    const after = (await api('fa', 'GET', `/api/chats/${c.id}`)).json() as { messages: ChatTurnMessage[] };
    const user = after.messages.find((m) => m.role === 'user');
    expect(user?.meta?.files).toEqual([f]);
  });

  it('refuses a file of another chat, an empty file and one too big, with a clear message', async () => {
    const c = (await api('fa', 'POST', '/api/chats', { preset: 'chat' })).json() as Chat;
    const other = (await api('fa', 'POST', '/api/chats', { preset: 'chat' })).json() as Chat;
    const f = (await api('fa', 'POST', `/api/chats/${other.id}/files`, { name: 'x.txt', data: b64('x') })).json() as ChatFile;
    const wrong = await api('fa', 'POST', `/api/chats/${c.id}/turn`, { text: 'hi', files: [f] });
    expect(wrong.statusCode).toBe(400);
    expect((wrong.json() as { error: string }).error).toMatch(/does not belong/);
    // A made-up path into this chat's folder that is not there.
    expect((await api('fa', 'POST', `/api/chats/${c.id}/turn`, { text: 'hi', files: [{ path: `chats/${c.id}/files/nope.txt`, name: 'nope', size: 1 }] })).statusCode).toBeGreaterThanOrEqual(400);

    expect((await api('fa', 'POST', `/api/chats/${c.id}/files`, { name: 'e.txt', data: '' })).statusCode).toBe(400);
    const big = await api('fa', 'POST', `/api/chats/${c.id}/files`, { name: 'big.bin', data: Buffer.alloc(CHAT_FILE_MAX + 1).toString('base64') });
    expect(big.statusCode).toBe(400);
    expect((big.json() as { error: string }).error).toMatch(/at most 25\.0 MB/);
  });

  it("keeps chats private: another user can't upload to someone else's chat", async () => {
    const c = (await api('fa', 'POST', '/api/chats', { preset: 'chat' })).json() as Chat;
    expect((await api('fb', 'POST', `/api/chats/${c.id}/files`, { name: 'a.txt', data: b64('a') })).statusCode).toBe(404);
  });
});

describe('R59 chat files: what the model reads', () => {
  it('cleans file names', () => {
    expect(safeFileName('../../etc/passwd')).toBe('passwd');
    expect(safeFileName('C:\\Users\\me\\notes.md')).toBe('notes.md');
    expect(safeFileName('.hidden')).toBe('hidden');
    expect(safeFileName('a<b>:c?.txt')).toBe('abc.txt');
    expect(safeFileName('')).toBe('file');
  });

  it('tells text from binary', () => {
    expect(isTextLike('a.md', Buffer.from('# hi'))).toBe(true);
    expect(isTextLike('a.weird', Buffer.from('plain words'))).toBe(true);
    expect(isTextLike('a.zip', Buffer.from('PK'))).toBe(false);
    expect(isTextLike('a.weird', Buffer.from([0x50, 0x00, 0x01, 0x02]))).toBe(false);
  });

  it('gives the text, cut at a sensible size and saying so', () => {
    const short = fileTextForModel('n.md', 'chats/c/files/n.md', Buffer.from('hello'));
    expect(short).toContain('chats/c/files/n.md');
    expect(short).toContain('hello');
    expect(short).not.toContain('cut off');
    const long = fileTextForModel('n.txt', 'chats/c/files/n.txt', Buffer.from('x'.repeat(500)), 100);
    expect(long).toContain('only the first 100 of 500 characters');
    expect(long).toContain('…(cut off)');
    expect(long.match(/x+/g)!.some((r) => r.length === 100)).toBe(true);
    const bin = fileTextForModel('a.pdf', 'chats/c/files/a.pdf', Buffer.from('%PDF-1.7'));
    expect(bin).toMatch(/\.pdf file, not plain text/);
  });

  it("adds this message's files to the turn's attachments (once)", () => {
    const msg = { id: 'm', role: 'user', text: '', createdAt: '', meta: { files: [{ path: 'chats/c/files/a.md', name: 'a.md', size: 3 }] } } as ChatTurnMessage;
    const out = turnAttachments([{ kind: 'skill', id: 's', name: 's' }], msg);
    expect(out).toEqual([
      { kind: 'skill', id: 's', name: 's' },
      { kind: 'file', id: 'chats/c/files/a.md', name: 'a.md' },
    ]);
    expect(turnAttachments([{ kind: 'file', id: 'chats/c/files/a.md', name: 'a.md' }], msg)).toHaveLength(1);
  });
});
