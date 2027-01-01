import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { ExternMessage } from '../src/services/externChats.js';

let x: typeof import('../src/services/externChats.js');
let db: typeof import('../src/db/index.js').db;
beforeAll(async () => {
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'hm-extern-'));
  ({ db } = await import('../src/db/index.js'));
  x = await import('../src/services/externChats.js');
  for (const id of ['o1', 'o2', 'o3']) db.prepare("INSERT INTO users (id, username, pw_hash, role) VALUES (?, ?, 'x', 'user')").run(id, id);
});

const u = (text: string): ExternMessage => ({ role: 'user', text });
const a = (text: string, tools?: ExternMessage['tools']): ExternMessage => ({ role: 'assistant', text, ...(tools && { tools }) });
const start = (session: string, messages: ExternMessage[], owner = 'o1') => x.startExtern(owner, { client: 'Game', session, messages, model: 'p/m' });
const end = (id: number, text: string, more = {}) => x.endExtern(id, { text, ms: 5, status: 'done', ...more });
const texts = (id: string, owner = 'o1') => x.getExtern(owner, id)!.messages.map((m) => `${m.role}:${m.text}`);

describe('names and sessions', () => {
  it('names the program', () => {
    expect(x.clientName(undefined, 'claude-cli/2.1 (external)')).toBe('Claude Code');
    expect(x.clientName(undefined, 'Python-urllib/3.12')).toBe('Script');
    expect(x.clientName(undefined, 'curl/8.1')).toBe('Script');
    expect(x.clientName(undefined, 'opencode/1.0 x/2')).toBe('opencode');
    expect(x.clientName(' My\u0007 game ', 'curl/8')).toBe('My game');
    expect(x.clientName('n'.repeat(60), undefined)).toHaveLength(40);
    expect(x.clientName(' ', '')).toBe('Unknown program');
  });
  it('takes the session given, else one from the first question', () => {
    expect(x.sessionOf(` ${'s'.repeat(120)}`, [])).toBe('s'.repeat(100));
    const s = x.sessionOf(undefined, [{ role: 'system', text: 'a' }, u('hi')]);
    expect(s).toMatch(/^[0-9a-f]{24}$/);
    expect(x.sessionOf('', [u('hi'), a('yes'), u('more')])).toBe(s);
  });
});

describe('R335: restart, archive and memory', () => {
  it('goes on with an answer a restart cut off, only for the same question', () => {
    const one = start('cut', [u('write it')]);
    x.endExtern(one.answerId, { text: 'line 1\nline 2\nhalf a li', ms: 5, status: 'restarted' });
    end(one.answerId, 'late'); // the aborted call ends after the save
    const two = start('cut', [u('write it')]);
    expect(two.resume).toBe('line 1\nline 2');
    x.endExtern(two.answerId, { text: 'line 1\nline 2', ms: 5, status: 'stopped' });
    expect(start('cut', [u('write it')]).resume).toBeUndefined(); // stopped by the caller
  });

  it('archives after a day, remembers it, and comes back when asked again', async () => {
    const m = await import('../src/services/externMemory.js');
    const old = start('arch', [u('Write a Godot inventory script for Bounce Heroes')]);
    end(old.answerId, 'extends Node\nvar slots = 12 # inventory script');
    const fresh = start('arch2', [u('something of today')]);
    end(fresh.answerId, 'ok');
    db.prepare('UPDATE extern_chats SET updated_at = ? WHERE id = ?').run(Date.now() - 4 * 86400_000, old.chatId);
    const before = (db.prepare('SELECT COUNT(*) AS n FROM chats').get() as { n: number }).n;
    expect(await m.externMemoryRun(async () => ({ busy: () => false }))).toBe(1);
    expect((db.prepare('SELECT COUNT(*) AS n FROM chats').get() as { n: number }).n).toBe(before); // not in the chat list
    const ids = (archived: boolean) => x.listExtern('o1', undefined, archived).map((c) => c.id);
    expect(ids(true)).toEqual([old.chatId]);
    expect(ids(false)).toContain(fresh.chatId);
    expect(ids(false)).not.toContain(old.chatId);
    expect(x.getExtern('o1', old.chatId)!.messages).toHaveLength(2); // still whole
    expect(await m.externRecall('o1', 'change the Godot inventory script')).toContain('slots = 12');
    expect(await m.externRecall('o2', 'change the Godot inventory script')).toBeUndefined();
    start('arch', [u('Write a Godot inventory script for Bounce Heroes')]);
    expect(ids(false)).toContain(old.chatId);
  });
});

describe('storing', () => {
  it('adds only what is new, and a repeat only a new answer', () => {
    const one = start('s1', [{ role: 'system', text: 'sys' }, u('q1')]);
    expect(x.getExtern('o1', one.chatId)!.chat.busy).toBe(true);
    end(one.answerId, 'a1', { tokens: 9, tokensPerSec: 3.5 });
    const again = start('s1', [{ role: 'system', text: 'sys' }, u('q1')]);
    end(again.answerId, 'a1b');
    expect(again.chatId).toBe(one.chatId);
    // The program goes on with the second answer (trimmed), under a system text with another date.
    const next = start('s1', [{ role: 'system', text: 'sys 2' }, u('q1'), a('a1b '), u('q2')]);
    end(next.answerId, 'a2');
    expect(texts(one.chatId)).toEqual(['system:sys', 'user:q1', 'assistant:a1', 'assistant:a1b', 'system:sys 2', 'user:q2', 'assistant:a2']);
    const r = x.getExtern('o1', one.chatId)!;
    expect(r.messages[2]).toMatchObject({ model: 'p/m', tokens: 9, tokensPerSec: 3.5, ms: 5, status: 'done' });
    expect(r.messages[1]).not.toHaveProperty('model');
    expect(r.messages[1].status).toBe('done');
    expect(r.chat).toMatchObject({ messages: 7, busy: false, client: 'Game' });
  });
  it('keeps everything when the program changed its history', () => {
    const one = start('s2', [u('q1')]);
    end(one.answerId, 'a1');
    end(start('s2', [u('q1'), a('other'), u('q2')]).answerId, 'a2');
    expect(texts(one.chatId)).toEqual(['user:q1', 'assistant:a1', 'assistant:other', 'user:q2', 'assistant:a2']);
  });
  it('compares tool calls by name and arguments', () => {
    const one = start('s3', [u('go')]);
    end(one.answerId, '', { tools: [{ name: 'read', arguments: '{"p":1}' }] });
    end(start('s3', [u('go'), a('', [{ name: 'read', arguments: '{ "p": 1 }' }]), { role: 'tool', text: 'ok' }]).answerId, 'x');
    expect(texts(one.chatId)).toEqual(['user:go', 'assistant:', 'tool:ok', 'assistant:x']);
    expect(x.getExtern('o1', one.chatId)!.messages[1].tools).toEqual([{ name: 'read', arguments: '{"p":1}' }]);
    end(start('s3', [u('go'), a('', [{ name: 'write', arguments: '{}' }])]).answerId, 'y');
    expect(texts(one.chatId)).toHaveLength(6);
  });
  it('cuts a very long text, and still knows it the next time', () => {
    const long = 'x'.repeat(200_001);
    const one = start('s4', [u(long)]);
    end(one.answerId, long);
    end(start('s4', [u(long), a(long), u('q')]).answerId, 'a');
    const m = x.getExtern('o1', one.chatId)!.messages;
    expect(m).toHaveLength(4);
    expect(m[0].text).toBe(`${'x'.repeat(200_000)}\n… (cut)`);
  });
  it('makes the title from the first line', () => {
    const title = (t: string, s: string) => x.getExtern('o1', start(s, [u(t)]).chatId)!.chat.title;
    expect(title('  a   b\nc', 't1')).toBe('a b');
    expect(title('y'.repeat(90), 't2')).toBe(`${'y'.repeat(80)}…`);
    expect(title(' ', 't3')).toBe('(no text)');
  });
  it('rolls back as a whole', () => {
    expect(() => start('bad', [u('ok'), { role: 'user', text: 'x', tools: [{ name: 'n', arguments: 1n as unknown as string }] }])).toThrow();
    expect(db.prepare("SELECT 1 FROM extern_chats WHERE session = 'bad'").get()).toBeUndefined();
    start('good', [u('ok')]);
  });
});

describe('reading and the bin', () => {
  it('is the owner only, newest first, and searches titles and texts literally', () => {
    const one = start('l1', [u('Title one')], 'o2');
    end(one.answerId, 'about 100% bees_x');
    const two = start('l2', [u('Second')], 'o2');
    end(two.answerId, 'nothing 1000 beesyx');
    db.prepare('UPDATE extern_chats SET updated_at = updated_at + 60000 WHERE id = ?').run(one.chatId);
    const ids = (q?: string) => x.listExtern('o2', q).map((c) => c.id);
    expect(ids()).toEqual([one.chatId, two.chatId]);
    expect(ids('title ONE')).toEqual([one.chatId]);
    expect(ids('100%')).toEqual([one.chatId]);
    expect(ids('bees_x')).toEqual([one.chatId]);
    expect(ids('\\')).toEqual([]);
    expect(x.getExtern('o1', one.chatId)).toBeUndefined();
    expect(x.binExtern('o1', one.chatId, true)).toBe(false);
  });
  it('a chat in the bin is not used again, and comes back', () => {
    const one = start('b1', [u('q')]);
    expect(x.binExtern('o1', one.chatId, true)).toBe(true);
    expect(x.listExtern('o1').some((c) => c.id === one.chatId)).toBe(false);
    expect(start('b1', [u('q')]).chatId).not.toBe(one.chatId);
    expect(x.binExtern('o1', one.chatId, false)).toBe(true);
    expect(x.listExtern('o1').some((c) => c.id === one.chatId)).toBe(true);
  });
  it('is not busy after 2 hours, and what a restart cut off is stopped', () => {
    const one = start('r1', [u('q')]);
    db.prepare('UPDATE extern_messages SET at = at - 7300000 WHERE id = ?').run(one.answerId);
    expect(x.getExtern('o1', one.chatId)!.chat.busy).toBe(false);
    expect(x.stopLeftExtern()).toBeGreaterThan(0);
    expect(x.getExtern('o1', one.chatId)!.messages.at(-1)!.status).toBe('stopped');
  });
  it('goes with its user', () => {
    const one = start('u1', [u('q')], 'o3');
    db.prepare("DELETE FROM users WHERE id = 'o3'").run();
    expect(db.prepare('SELECT COUNT(*) AS n FROM extern_messages WHERE chat_id = ?').get(one.chatId)).toMatchObject({ n: 0 });
  });
});
