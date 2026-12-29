import { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bearer, testApp } from './helpers.js';

// R191: HiveBot chats are the memory (night run → memory with a link to the chat → archive) and search (texts, made
// names, the archive, a short piece around the match).
let app: FastifyInstance;
let db: DatabaseSync;
beforeAll(async () => {
  ({ app, db } = await testApp('r191', [
    ['u1', 'admin'],
    ['u2', 'user'],
  ]));
});
afterAll(() => app?.close());

const post = (url: string, payload: Record<string, unknown>, headers: Record<string, string> = bearer()) => app.inject({ method: 'POST', url, headers, payload });
const get = (url: string, headers: Record<string, string> = bearer()) => app.inject({ method: 'GET', url, headers });
const turn = async (p: Record<string, unknown>, who = 'u1') => (await post('/api/hivebot/chats/turn', { kind: 'pc', character: 'jarvis', ...p }, bearer(who))).json() as { chatId: string };
const startOfToday = () => {
  const d = new Date();
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
};
/** Moves a whole chat (its messages and its last use) to this moment. */
const at = (chatId: string, ms: number) => {
  db.prepare('UPDATE hivebot_chat_messages SET created_at = ? WHERE chat_id = ?').run(ms, chatId);
  db.prepare('UPDATE hivebot_chats SET updated_at = ? WHERE id = ?').run(ms, chatId);
};
const yesterday = () => startOfToday() - 12 * 3600_000;
const chatRow = (id: string) => db.prepare('SELECT archived_at, memory_upto FROM hivebot_chats WHERE id = ?').get(id) as { archived_at: number | null; memory_upto: number };

const MODEL_LINES = [
  'SHARED: The owner wants a small blue mug model for the kitchen',
  'OWN jarvis: The owner asked for a small blue mug',
  'OWN vision: The owner wants it in red',
  'SHARED: The owner flies rockets to the moon every weekend',
  'SHARED: the guest secret plan is hidden',
].join('\n');

describe('the night run: memory from the chats, then the archive', () => {
  const ids: Record<string, string> = {};
  const prompts: string[] = [];
  const ask = async (prompt: string) => {
    // R302: the title of the day is asked for apart.
    if (prompt.startsWith('Below is a talk. Reply with one line')) return '';
    prompts.push(prompt);
    return MODEL_LINES;
  };

  beforeAll(async () => {
    // R298: the archive is a choice now, no longer the default.
    (await import('../src/services/hivebotNight.js')).setHiveBotNight('u1', { mode: 'archive' });
    const { saveFact } = await import('../src/services/chatMemory.js');
    const mem = await import('../src/services/memoryFiles.js');
    // Existing memories that must stay exactly as they are.
    saveFact('u1', 'locked', { name: 'Preferences', body: '- 2026-01-01: likes tea', file: 'preferences.md' });
    mem.write('u1', 'characters/jarvis/notes.md', 'Old note about the garden.\n');

    ids.mug = (await turn({ device: 'pc-a', question: 'I want a small blue mug model for the kitchen', answer: 'Here is the small blue mug model.' })).chatId;
    const ans = db.prepare("SELECT id FROM hivebot_chat_messages WHERE chat_id = ? AND role = 'assistant'").get(ids.mug) as { id: number };
    db.prepare('UPDATE hivebot_chat_messages SET events = ? WHERE id = ?').run(
      JSON.stringify([{ type: 'tool', name: 'make_3d_model', status: 'error', detail: 'rocket engine log' }, { type: 'model3d', model: { name: 'mug', files: [{ format: 'glb', path: 'chat/mug-v1.glb', bytes: 10 }] } }]),
      ans.id,
    );
    at(ids.mug, yesterday());
    ids.guest = (await turn({ device: 'pc-b', question: 'the guest secret plan is hidden', answer: 'ok', guest: true })).chatId;
    at(ids.guest, yesterday());
    ids.pinned = (await turn({ device: 'pc-c', question: 'Pinned talk about blue paint', answer: 'ok' })).chatId;
    db.prepare('UPDATE hivebot_chats SET pinned = 1 WHERE id = ?').run(ids.pinned);
    at(ids.pinned, yesterday());
    ids.busy = (await turn({ device: 'pc-d', question: 'Work still running on the blue lamp', answer: 'ok' })).chatId;
    at(ids.busy, yesterday());
    ids.old = (await turn({ device: 'pc-e', question: 'An old talk about tulips', answer: 'ok' })).chatId;
    at(ids.old, Date.now() - 20 * 86_400_000);
    ids.today = (await turn({ device: 'pc-f', question: 'A talk after midnight about the blue mug', answer: 'ok' })).chatId;
  });

  it('writes grounded facts with a link to the chat; never from a guest talk, a log, or made up', async () => {
    const night = await import('../src/services/hivebotNight.js');
    const log = await night.runHiveBotNight('u1', { ask, busy: () => false, working: (id) => id === ids.busy });
    expect(log.stopped).toBeUndefined();
    expect(log.facts).toBeGreaterThanOrEqual(2);
    const all = prompts.join('\n');
    // The guest talk never reaches the model, nor a tool log; what was made is named.
    expect(all).not.toContain('guest secret');
    expect(all).not.toContain('rocket engine log');
    expect(all).toContain('mug-v1.glb');
    expect(all).not.toContain('after midnight');
    const { listFacts, readFact } = await import('../src/services/chatMemory.js');
    const shared = listFacts('u1', 'locked').find((f) => f.file.startsWith('hivebot-chats-'));
    expect(shared?.body).toContain(`The owner wants a small blue mug model for the kitchen (chat ${ids.mug})`);
    expect(shared?.body).not.toContain('rockets');
    expect(shared?.body).not.toContain('guest secret');
    expect(readFact('u1', 'locked', 'preferences.md')?.body).toBe('- 2026-01-01: likes tea');
    const mem = await import('../src/services/memoryFiles.js');
    const own = mem.read('u1', ['characters/jarvis/from-chats.md'])[0].content ?? '';
    expect(own).toContain(`The owner asked for a small blue mug (chat ${ids.mug})`);
    // Vision said nothing in that chat: no own memory for it.
    expect(mem.read('u1', ['characters/vision/from-chats.md'])[0].content).toBeUndefined();
    expect(mem.read('u1', ['characters/jarvis/notes.md'])[0].content).toBe('Old note about the garden.\n');
    // Another owner gets nothing.
    expect(listFacts('u2', 'locked').some((f) => f.file.startsWith('hivebot-chats-'))).toBe(false);
  });

  it('archives the day chats and the old one; pinned, still working and used after midnight stay', () => {
    expect(chatRow(ids.mug).archived_at).toBeTruthy();
    expect(chatRow(ids.guest).archived_at).toBeTruthy();
    expect(chatRow(ids.old).archived_at).toBeTruthy();
    expect(chatRow(ids.pinned).archived_at).toBeNull();
    expect(chatRow(ids.busy).archived_at).toBeNull();
    expect(chatRow(ids.today).archived_at).toBeNull();
    // The archive is not deleted: every message is still there.
    expect(db.prepare('SELECT COUNT(*) AS n FROM hivebot_chat_messages WHERE chat_id = ?').get(ids.mug)).toEqual({ n: 2 });
  });

  it('runs once per chat: a second run reads nothing again', async () => {
    const night = await import('../src/services/hivebotNight.js');
    const before = prompts.length;
    const log = await night.runHiveBotNight('u1', { ask, busy: () => false, working: () => false });
    expect(prompts.length).toBe(before);
    expect(log.facts).toBe(0);
  });

  it('the list leaves the archive out; search finds it with a piece of text, also by a made file name', async () => {
    const list = (await get('/api/hivebot/chats')).json().chats.map((c: { id: string }) => c.id);
    expect(list).not.toContain(ids.mug);
    expect(list).toContain(ids.today);
    const archive = (await get('/api/hivebot/chats?archived=1')).json().chats;
    expect(archive.map((c: { id: string }) => c.id)).toContain(ids.mug);
    expect(archive.every((c: { archived?: boolean }) => c.archived)).toBe(true);
    const hits = (await get('/api/hivebot/chats?q=kitchen&archived=all')).json().chats;
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ id: ids.mug, archived: true, found: 'text' });
    expect(hits[0].snippet).toContain('kitchen');
    const made = (await get('/api/hivebot/chats?q=mug-v1&archived=all')).json().chats;
    expect(made[0]).toMatchObject({ id: ids.mug, found: 'made', snippet: 'Made: mug-v1.glb' });
    // A word only in a tool log is no hit.
    expect((await get('/api/hivebot/chats?q=rocket&archived=all')).json().chats).toHaveLength(0);
    // Without the archive: not found.
    expect((await get('/api/hivebot/chats?q=kitchen')).json().chats).toHaveLength(0);
    // Locked: only guest chats, also in the archive.
    expect((await get('/api/hivebot/chats?q=kitchen&archived=all&locked=1')).statusCode).toBe(403);
    expect((await get('/api/hivebot/chats?q=secret&archived=all&locked=1&guest=1')).json().chats.map((c: { id: string }) => c.id)).toEqual([ids.guest]);
  });

  it('open with a query finds an archived chat and puts it back; talking in one does too', async () => {
    const opened = (await post('/api/hivebot/chats/open', { device: 'pc-x', query: 'kitchen mug' })).json();
    expect(opened.chat).toMatchObject({ id: ids.mug });
    expect(opened.chat.archived).toBeUndefined();
    expect(chatRow(ids.mug).archived_at).toBeNull();
    await turn({ device: 'pc-y', chatId: ids.old, question: 'More about tulips', answer: 'ok' });
    expect(chatRow(ids.old).archived_at).toBeNull();
  });

  it('archive by hand and back with PATCH; pinning puts a chat back', async () => {
    const patch = (payload: Record<string, unknown>, who = 'u1') => app.inject({ method: 'PATCH', url: `/api/hivebot/chats/${ids.today}`, headers: bearer(who), payload });
    expect((await patch({ archived: true })).json().chat.archived).toBe(true);
    expect((await patch({ pinned: true })).json().chat.archived).toBeUndefined();
    expect((await patch({ archived: true }, 'u2')).statusCode).toBe(404);
  });
});

describe('settings and modes', () => {
  it('nightMemory is on by default (the chats stay in the list, R298); the owner sets mode and days; a token sees only cloud and nightMemory', async () => {
    const s = (await get('/api/hivebot/chats/settings', bearer('u2'))).json();
    expect(s).toMatchObject({ nightMemory: true, night: { mode: 'memory', archiveDays: 14 } });
    const put = (payload: Record<string, unknown>) => app.inject({ method: 'PUT', url: '/api/hivebot/chats/settings', headers: bearer('u2'), payload });
    expect((await put({ night: { mode: 'sometimes' } })).statusCode).toBe(400);
    expect((await put({ night: { archiveDays: 0 } })).statusCode).toBe(400);
    expect((await put({ night: { mode: 'off', archiveDays: 30 } })).json()).toMatchObject({ nightMemory: false, night: { mode: 'off', archiveDays: 30 } });
    expect((await put({ cloud: true })).json()).toMatchObject({ cloud: true, nightMemory: false });
    const { sha256 } = await import('../src/crypto.js');
    db.prepare("INSERT INTO api_tokens (id, user_id, name, token_hash, prefix, scope) VALUES ('t-app', 'u2', 'app', ?, 'hm_', ?)").run(sha256('hm_app2'), JSON.stringify({ hivebotChats: true }));
    const app2 = { authorization: 'Bearer hm_app2' };
    const tok = await get('/api/hivebot/chats/settings', app2);
    expect(tok.statusCode).toBe(200);
    expect(tok.json()).toEqual({ cloud: true, nightMemory: false });
    expect((await app.inject({ method: 'PUT', url: '/api/hivebot/chats/settings', headers: app2, payload: { cloud: false } })).statusCode).toBe(403);
    expect((await post('/api/hivebot/chats/night/run', {}, app2)).statusCode).toBe(403);
  });

  it('mode "memory" makes memory but archives nothing; "off" does nothing', async () => {
    const night = await import('../src/services/hivebotNight.js');
    night.setHiveBotNight('u2', { mode: 'memory' });
    const mine = (await turn({ character: 'ultron', device: 'u2-pc', question: 'Remember that I keep bees in the garden', answer: 'Noted.' }, 'u2')).chatId;
    at(mine, yesterday());
    const log = await night.runHiveBotNight('u2', { ask: async () => 'OWN ultron: The owner keeps bees in the garden', busy: () => false, working: () => false });
    expect(log).toMatchObject({ facts: 1, archived: 0 });
    expect(chatRow(mine).archived_at).toBeNull();
    night.setHiveBotNight('u2', { mode: 'off' });
    expect((await night.runHiveBotNight('u2', { ask: async () => '', busy: () => false, working: () => false })).note).toBe('Off in the settings');
  });

  it('stops when something else needs the GPU and goes on later from where it was', async () => {
    const night = await import('../src/services/hivebotNight.js');
    night.setHiveBotNight('u2', { mode: 'archive' });
    const c = (await turn({ character: 'ultron', device: 'u2-pc2', question: 'My bike is a green one', answer: 'Nice.' }, 'u2')).chatId;
    at(c, yesterday());
    const stopped = await night.runHiveBotNight('u2', { ask: async () => 'SHARED: The owner has a green bike', busy: () => true, working: () => false });
    expect(stopped.stopped).toBeTruthy();
    expect(chatRow(c)).toMatchObject({ archived_at: null, memory_upto: 0 });
    const ok = await night.runHiveBotNight('u2', { ask: async () => 'SHARED: The owner has a green bike', busy: () => false, working: () => false });
    expect(ok.facts).toBe(1);
    expect(chatRow(c).archived_at).toBeTruthy();
  });

  it('the tick runs only inside the night window and once a day', async () => {
    const night = await import('../src/services/hivebotNight.js');
    const deps = async () => ({ busy: () => false, working: () => false });
    expect(await night.hiveBotNightTick(deps, false)).toEqual([]);
    const first = await night.hiveBotNightTick(deps, true);
    // u2's run went through today already (lastDay); u1's too: nothing runs twice.
    expect(first).toEqual([]);
  });
});

describe('pieces', () => {
  it('snippetOf and madeNames', async () => {
    const { snippetOf, madeNames } = await import('../src/services/hivebotChats.js');
    expect(snippetOf(`${'a '.repeat(100)}the mug is here${' b'.repeat(100)}`, 'mug', 10)).toMatch(/^….*mug.*…$/);
    expect(snippetOf('nothing', 'mug')).toBeUndefined();
    expect(madeNames(JSON.stringify([{ type: 'image', name: 'cat', path: 'x/cat.png' }, { type: 'tool', name: 'secret_tool' }]), JSON.stringify({ files: [{ name: 'plan.pdf' }] }))).toEqual(['cat', 'cat.png', 'plan.pdf']);
  });
});
