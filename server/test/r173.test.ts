import { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bearer, testApp } from './helpers.js';

// R173: HiveBot chats — every HiveBot talk is a chat the owner can read and continue, strictly apart from the own chats.
let app: FastifyInstance;
let db: DatabaseSync;
beforeAll(async () => {
  ({ app, db } = await testApp('r173', [
    ['u1', 'admin'],
    ['u2', 'user'],
  ]));
});
afterAll(() => app?.close());

const as = (token: string) => ({ authorization: `Bearer ${token}` });
const post = (url: string, payload: Record<string, unknown>, headers: Record<string, string> = bearer()) => app.inject({ method: 'POST', url, headers, payload });
const get = (url: string, headers: Record<string, string> = bearer()) => app.inject({ method: 'GET', url, headers });
const turn = (p: Record<string, unknown>, headers?: Record<string, string>) => post('/api/hivebot/chats/turn', { kind: 'pc', character: 'jarvis', ...p }, headers);
const age = (chatId: string, minutes: number) => db.prepare('UPDATE hivebot_chats SET updated_at = ? WHERE id = ?').run(Date.now() - minutes * 60_000, chatId);

describe('turns: one device, one current chat', () => {
  it('a first turn makes a chat, the next one joins it, the same turnId is saved once', async () => {
    const a = (await turn({ device: 'pc-1', question: 'What is the plan for the garden?', answer: 'Plant tulips.', turnId: 't-1' })).json();
    expect(a).toMatchObject({ isNew: true, title: 'What is the plan for the garden?' });
    const b = (await turn({ device: 'pc-1', question: 'And when?', answer: 'In autumn.', turnId: 't-2' })).json();
    expect(b).toMatchObject({ chatId: a.chatId, isNew: false });
    const again = (await turn({ device: 'pc-1', question: 'And when?', answer: 'In autumn.', turnId: 't-2' })).json();
    expect(again.chatId).toBe(a.chatId);
    const got = (await get(`/api/hivebot/chats/${a.chatId}`)).json();
    expect(got.messages.map((m: { text: string }) => m.text)).toEqual(['What is the plan for the garden?', 'Plant tulips.', 'And when?', 'In autumn.']);
    expect(got.messages[1]).toMatchObject({ role: 'assistant', character: 'jarvis' });
    expect(got.chat).toMatchObject({ kind: 'pc', device: 'pc-1', character: 'jarvis', guest: false });
    expect((await get(`/api/hivebot/chats/${a.chatId}?last=1`)).json().messages).toHaveLength(1);
  });

  it('after 30 quiet minutes, after "new", and for a guest a new chat starts; a guest turn never lands in an owner chat', async () => {
    const a = (await turn({ device: 'pc-2', question: 'first talk', answer: 'ok' })).json();
    age(a.chatId, 31);
    const b = (await turn({ device: 'pc-2', question: 'later talk', answer: 'ok' })).json();
    expect(b.isNew).toBe(true);
    expect((await post('/api/hivebot/chats/new', { device: 'pc-2' })).json()).toMatchObject({ ok: true });
    const c = (await turn({ device: 'pc-2', question: 'after new', answer: 'ok' })).json();
    expect(c.isNew).toBe(true);
    const g = (await turn({ device: 'pc-2', question: 'a guest asks', answer: 'ok', guest: true })).json();
    expect(g.chatId).not.toBe(c.chatId);
    // Even with the owner chat's id, a guest turn goes into a guest chat.
    const g2 = (await turn({ device: 'pc-2', question: 'guest again', answer: 'ok', guest: true, chatId: c.chatId })).json();
    expect(g2.chatId).not.toBe(c.chatId);
    expect((await get(`/api/hivebot/chats/${c.chatId}`)).json().messages).toHaveLength(2);
    expect((await get(`/api/hivebot/chats/${g2.chatId}`)).json().chat.guest).toBe(true);
  });

  it('the pause that starts a new chat is a setting', async () => {
    const { rulesFor } = await import('../src/services/hivebotRules.js');
    expect(rulesFor('u1').settings.newChatMinutes).toBe(30);
  });

  it("another owner's chatId is a 404; a skipped sentence (no answer) is not saved", async () => {
    const a = (await turn({ device: 'pc-3', question: 'mine', answer: 'yes' })).json();
    expect((await turn({ device: 'x', question: 'q', answer: 'a', chatId: a.chatId }, bearer('u2'))).statusCode).toBe(404);
    expect((await get(`/api/hivebot/chats/${a.chatId}`, bearer('u2'))).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: `/api/hivebot/chats/${a.chatId}`, headers: bearer('u2') })).statusCode).toBe(404);
    expect((await turn({ device: 'pc-3', question: 'thanks for watching', answer: '' })).statusCode).toBe(400);
  });
});

describe('open, list, rename, pin, delete', () => {
  it('an opened chat is the next turn’s chat, however old', async () => {
    const a = (await turn({ device: 'pc-4', question: 'Talk about the boat trip', answer: 'Sure.' })).json();
    age(a.chatId, 60 * 24 * 10);
    await post('/api/hivebot/chats/new', { device: 'pc-5' });
    const opened = (await post('/api/hivebot/chats/open', { device: 'pc-5', chatId: a.chatId })).json();
    expect(opened.chat.id).toBe(a.chatId);
    expect(opened.messages).toHaveLength(2);
    expect((await turn({ device: 'pc-5', question: 'and the weather?', answer: 'Sunny.' })).json()).toMatchObject({ chatId: a.chatId, isNew: false });
  });

  it('open with a query: one clear best is opened, several equal give candidates, none is a 404', async () => {
    await turn({ device: 'q-1', question: 'Recipe for lemon cake', answer: 'Flour, lemons.' });
    await post('/api/hivebot/chats/new', { device: 'q-1' });
    await turn({ device: 'q-1', question: 'Holiday in Norway', answer: 'Fjords.' });
    await post('/api/hivebot/chats/new', { device: 'q-1' });
    await turn({ device: 'q-1', question: 'Holiday in Spain', answer: 'Beaches.' });
    const best = (await post('/api/hivebot/chats/open', { device: 'q-2', query: 'the lemon cake one' })).json();
    expect(best.chat.title).toBe('Recipe for lemon cake');
    const many = (await post('/api/hivebot/chats/open', { device: 'q-2', query: 'holiday' })).json();
    expect(many.candidates.map((c: { title: string }) => c.title).sort()).toEqual(['Holiday in Norway', 'Holiday in Spain']);
    expect(many.candidates[0]).toHaveProperty('updatedAt');
    expect((await post('/api/hivebot/chats/open', { device: 'q-2', query: 'zebra crossing' })).statusCode).toBe(404);
  });

  it('lists with search, character and guest filters; rename, pin and delete', async () => {
    const a = (await turn({ device: 'l-1', question: 'Unusual word quokka', answer: 'A small animal.', character: 'ghost' })).json();
    const all = (await get('/api/hivebot/chats?q=quokka')).json();
    expect(all.chats.map((c: { id: string }) => c.id)).toEqual([a.chatId]);
    expect((await get('/api/hivebot/chats?character=ghost')).json().chats.some((c: { id: string }) => c.id === a.chatId)).toBe(true);
    expect((await get('/api/hivebot/chats?character=jev')).json().chats.some((c: { id: string }) => c.id === a.chatId)).toBe(false);
    const guests = (await get('/api/hivebot/chats?guest=1')).json().chats;
    expect(guests.length).toBeGreaterThan(0);
    expect(guests.every((c: { guest: boolean }) => c.guest)).toBe(true);
    expect((await get('/api/hivebot/chats?guest=0')).json().chats.every((c: { guest: boolean }) => !c.guest)).toBe(true);
    const renamed = (await app.inject({ method: 'PATCH', url: `/api/hivebot/chats/${a.chatId}`, headers: bearer(), payload: { title: 'About quokkas', pinned: true } })).json();
    expect(renamed.chat).toMatchObject({ title: 'About quokkas', titleSet: true, pinned: true });
    expect((await get('/api/hivebot/chats?limit=1')).json().chats[0].id).toBe(a.chatId);
    expect((await app.inject({ method: 'DELETE', url: `/api/hivebot/chats/${a.chatId}`, headers: bearer() })).json()).toMatchObject({ ok: true });
    expect((await get(`/api/hivebot/chats/${a.chatId}`)).statusCode).toBe(404);
    expect((db.prepare('SELECT COUNT(*) AS n FROM hivebot_chat_messages WHERE chat_id = ?').get(a.chatId) as { n: number }).n).toBe(2);
  });

  it('pages with before', async () => {
    const first = (await get('/api/hivebot/chats?limit=2&guest=0')).json();
    expect(first.more).toBe(true);
    const last = first.chats.filter((c: { pinned: boolean }) => !c.pinned).at(-1);
    const next = (await get(`/api/hivebot/chats?limit=2&guest=0&before=${last.updatedAt}`)).json();
    expect(next.chats.every((c: { updatedAt: number }) => c.updatedAt < last.updatedAt)).toBe(true);
  });
});

describe('robot tokens and locked robots', () => {
  let token = '';
  let robotId = '';
  let ownerChat = '';
  it('a robot may save, start, open, list and read, but not rename or delete', async () => {
    const res = (await post('/api/robots', { name: 'desk-bot', board: 'cores3' })).json();
    token = res.token;
    robotId = res.robot.id;
    await post('/api/robot/heartbeat', { locked: false }, as(token));
    const t = (await turn({ device: 'ignored-kind', kind: 'pc', question: 'Robot talk about stars', answer: 'Many.' }, as(token))).json();
    ownerChat = t.chatId;
    expect((await get(`/api/hivebot/chats/${ownerChat}`, as(token))).json().chat.kind).toBe('robot');
    expect((await post('/api/hivebot/chats/new', {}, as(token))).statusCode).toBe(200);
    expect((await post('/api/hivebot/chats/open', { chatId: ownerChat }, as(token))).statusCode).toBe(200);
    expect((await get('/api/hivebot/chats', as(token))).statusCode).toBe(200);
    expect((await app.inject({ method: 'PATCH', url: `/api/hivebot/chats/${ownerChat}`, headers: as(token), payload: { title: 'x' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'DELETE', url: `/api/hivebot/chats/${ownerChat}`, headers: as(token) })).statusCode).toBe(403);
    // A limited token without the robot part reaches none of it.
    const limited = (await post('/api/tokens', { name: 'game', canvases: ['dnd-*'] })).json().token;
    expect((await get('/api/hivebot/chats', as(limited))).statusCode).toBe(403);
  });

  it('locked (in the call, or by the last heartbeat): no owner chats; its turns are guest talks', async () => {
    expect((await get('/api/hivebot/chats?locked=true')).statusCode).toBe(403);
    expect((await post('/api/hivebot/chats/open', { device: 'd', chatId: ownerChat, locked: true })).statusCode).toBe(403);
    await post('/api/robot/heartbeat', { locked: true }, as(token));
    expect((await get('/api/hivebot/chats', as(token))).statusCode).toBe(403);
    expect((await get(`/api/hivebot/chats/${ownerChat}`, as(token))).statusCode).toBe(403);
    expect((await post('/api/hivebot/chats/open', { chatId: ownerChat }, as(token))).statusCode).toBe(403);
    const g = (await turn({ question: 'Who are you?', answer: 'Vision.' }, as(token))).json();
    expect((await get(`/api/hivebot/chats/${g.chatId}`, as(token))).json().chat.guest).toBe(true);
    const list = (await get('/api/hivebot/chats?guest=1', as(token))).json();
    expect(list.chats.every((c: { guest: boolean }) => c.guest)).toBe(true);
    // A query search while locked only finds guest chats.
    expect((await post('/api/hivebot/chats/open', { query: 'stars' }, as(token))).statusCode).toBe(404);
    await post('/api/robot/heartbeat', { locked: false }, as(token));
    expect((await get('/api/hivebot/chats', as(token))).statusCode).toBe(200);
  });

  it('a robot that did not just say "unlocked" counts as locked; asking for less lock does not help; no title leaks', async () => {
    const all = () => Promise.all([get('/api/hivebot/chats', as(token)), get(`/api/hivebot/chats/${ownerChat}?locked=false`, as(token)), post('/api/hivebot/chats/open', { chatId: ownerChat, locked: false }, as(token)), get('/api/hivebot/chats?guest=0&q=stars', as(token))]);
    await post('/api/robot/heartbeat', {}, as(token)); // says nothing about it
    for (const r of await all()) {
      expect(r.statusCode).toBe(403);
      expect(r.body).not.toContain('stars');
    }
    await post('/api/robot/heartbeat', { locked: false }, as(token));
    const own = (await turn({ question: 'Secret stars plan', answer: 'Yes.', turnId: 'leak-1' }, as(token))).json();
    expect(own.title).toContain('Secret');
    db.prepare("UPDATE robots SET last_seen = datetime('now', '-3 minutes') WHERE id = ?").run(robotId); // too long ago
    for (const r of await all()) expect(r.statusCode).toBe(403);
    const g = (await turn({ question: 'hello there', answer: 'Hi.', guest: false }, as(token))).json();
    expect((await get(`/api/hivebot/chats/${g.chatId}`)).json().chat).toMatchObject({ guest: true, lock: 'locked' });
    expect((await turn({ question: 'Secret stars plan', answer: 'Yes.', turnId: 'leak-1' }, as(token))).body).not.toContain('Secret');
    // The lock of a chat is fixed, whoever writes to the table.
    expect(() => db.prepare("UPDATE hivebot_chats SET lock = 'locked' WHERE id = ?").run(ownerChat)).toThrow(/never changes/);
    expect((await get(`/api/hivebot/chats/${ownerChat}`)).json().chat).toMatchObject({ guest: false, lock: 'unlocked' });
    expect((await get('/api/hivebot/chats')).body).not.toContain('"events"');
    await post('/api/robot/heartbeat', { locked: false }, as(token));
  });

  it('a PIN never gets stored: its digits (or the words) become [PIN]; an unlock sentence loses its digits anyway', async () => {
    // A made-up PIN for the test only.
    await post(`/api/robots/${robotId}/pin`, { pin: '908172' });
    const pending = JSON.parse((db.prepare('SELECT pin_change FROM robots WHERE id = ?').get(robotId) as { pin_change: string }).pin_change);
    const t = (await turn({ device: 'pin-1', question: 'Remember 908172 for me', answer: 'You said 9 0 8 1 7 2.' })).json();
    // The robot takes the PIN over: HiveMind keeps only its salt and hash, and still knows it.
    await post('/api/robot/heartbeat', { pinId: pending.id }, as(token));
    const robot = db.prepare('SELECT pin_change, pin_check FROM robots WHERE id = ?').get(robotId) as { pin_change: string | null; pin_check: string };
    expect(robot.pin_change).toBeNull();
    expect(JSON.parse(robot.pin_check)).toEqual({ salt: pending.salt, hash: pending.hash });
    await turn({ device: 'pin-1', question: 'it is nine oh eight one seven two, right?', answer: 'Unlock with 4455 next time.' });
    const texts = (await get(`/api/hivebot/chats/${t.chatId}`)).json().messages.map((m: { text: string }) => m.text);
    expect(texts).toEqual(['Remember [PIN] for me', 'You said [PIN].', 'it is [PIN], right?', 'Unlock with [PIN] next time.']);
    const stored = JSON.stringify(db.prepare('SELECT text FROM hivebot_chat_messages').all());
    expect(stored).not.toContain('908172');
    expect(stored).not.toContain('4455');
    // Other numbers stay.
    const n = (await turn({ device: 'pin-2', question: 'What is 1234 plus one?', answer: '1235.' })).json();
    expect((await get(`/api/hivebot/chats/${n.chatId}`)).json().messages.map((m: { text: string }) => m.text)).toEqual(['What is 1234 plus one?', '1235.']);
  });
});

describe('/v1 with a session records into the HiveBot chats and gives the conversation back', () => {
  it('records each answer once, gives the chat as history, and saves nothing for noise', async () => {
    db.prepare("INSERT INTO canvases (id, owner_id, name, graph) VALUES ('hb173', 'u1', 'HiveBot173', ?)").run(
      JSON.stringify({
        nodes: [
          { id: 'q', type: 'input', position: { x: 0, y: 0 }, config: {} },
          { id: 't', type: 'template', position: { x: 1, y: 0 }, config: { prompt: '[{{history}}] {{question}}' } },
          { id: 'o', type: 'output', position: { x: 2, y: 0 }, config: {} },
        ],
        edges: [
          { id: 'e1', source: 'q', target: 't' },
          { id: 'e2', source: 't', target: 'o' },
        ],
      }),
    );
    const ask = (content: string, vars: Record<string, string> = {}) =>
      app.inject({ method: 'POST', url: '/v1/chat/completions', headers: bearer(), payload: { model: 'hb173', messages: [{ role: 'user', content }], hivemind_vars: { session: 'tab-173', character: 'auto', ...vars } } });
    expect((await ask('thank you')).json().hivemind.skip).toBe('noise');
    const one = (await ask('Ghost, name a colour')).json().choices[0].message.content as string;
    expect(one).toContain('name a colour');
    const two = (await ask('and another one?')).json().choices[0].message.content as string;
    // The first question and answer come back as history.
    expect(two).toContain('name a colour');
    const list = (await get('/api/hivebot/chats?q=colour')).json().chats;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ kind: 'browser', device: 'tab-173', character: 'ghost', messages: 4 });
    expect(JSON.stringify((await get(`/api/hivebot/chats/${list[0].id}`)).json())).not.toContain('thank you');
    // "New chat" for the tab: no history any more.
    await post('/api/hivebot/chats/new', { device: 'tab-173' });
    const three = (await ask('Ghost, fresh start')).json().choices[0].message.content as string;
    expect(three).not.toContain('colour');
    // A locked tab talks as a guest: its own chat, not the owner's.
    await ask('Ghost, guest question', { locked: 'true' });
    const g = (await get('/api/hivebot/chats?guest=1&q=guest%20question')).json().chats;
    expect(g).toHaveLength(1);
    expect(g[0].device).toBe('tab-173');
  });
});

describe('separation from the own chats', () => {
  it('HiveBot chats never show up in the own chats, their search, shares or exports; own chats never show up here', async () => {
    const hb = (await turn({ device: 'sep-1', question: 'Secret word xylophonics', answer: 'Noted xylophonics.' })).json();
    const own = (await post('/api/chats', { title: 'Own chat marimbaphone' })).json();
    const ownId = own.id ?? own.chat?.id;
    expect(ownId).toBeTruthy();
    const ownList = (await get('/api/chats')).json().chats as { id: string; title: string }[];
    expect(ownList.some((c) => c.id === hb.chatId || /xylophonics/.test(c.title))).toBe(false);
    expect((await get(`/api/chats/${hb.chatId}`)).statusCode).toBe(404);
    expect((await get(`/api/chats/${hb.chatId}/export.md`)).statusCode).toBe(404);
    expect((await post(`/api/chats/${hb.chatId}/shares`, { kind: 'read' })).statusCode).toBeGreaterThanOrEqual(400);
    const { searchArchive } = await import('../src/services/chatArchive.js');
    expect(searchArchive('u1', 'unlocked', 'xylophonics')).toEqual([]);
    // Nothing of a HiveBot talk is in the own chat tables (chat memory and nightly memory read only those).
    expect(JSON.stringify(db.prepare('SELECT title FROM chats').all())).not.toContain('xylophonics');
    expect(JSON.stringify(db.prepare('SELECT text FROM chat_messages').all())).not.toContain('xylophonics');
    const here = JSON.stringify((await get('/api/hivebot/chats?limit=200')).json());
    expect(here).not.toContain('marimbaphone');
    expect(here).not.toContain(ownId);
    expect((await get(`/api/hivebot/chats/${ownId}`)).statusCode).toBe(404);
  });

  it("Voice Lab's training sources offer HiveBot talks from the new tables; guest talks only while unlocked", async () => {
    const { examplesFor, listSources } = await import('../src/lab/trainSources.js');
    const owner = { id: 'u1', role: 'admin' };
    const src = listSources(owner);
    expect(src.unlocked).toBe(false);
    expect(src.bots.some((b) => b.character === 'jarvis' && b.turns > 0)).toBe(true);
    expect(src.bots.some((b) => b.hidden)).toBe(false);
    const ex = examplesFor(owner, { bots: ['jarvis', 'vision (locked)'] }, []);
    expect(ex.items.some((i) => i.output === 'Plant tulips.')).toBe(true);
    expect(ex.skipped.hidden_locked).toBe(1);
    const { setUnlocked } = await import('../src/services/unlock.js');
    setUnlocked(owner, true);
    try {
      expect(listSources(owner).bots.some((b) => b.hidden && b.character.endsWith(' (locked)'))).toBe(true);
    } finally {
      setUnlocked(owner, false);
    }
  });
});

describe('the old sessions move in once', () => {
  it('each hivebot_sessions conversation becomes a chat with all its turns (locked = guest)', async () => {
    const { MIGRATIONS } = await import('../src/db/index.js');
    const mig = MIGRATIONS.find((m) => m.includes('CREATE TABLE hivebot_chats'))!;
    const d = new DatabaseSync(':memory:');
    d.exec(`CREATE TABLE robots (id TEXT PRIMARY KEY);
      CREATE TABLE hivebot_sessions (owner_id TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL, who TEXT NOT NULL, character TEXT,
        last_answer_at INTEGER NOT NULL DEFAULT 0, follow_ups INTEGER NOT NULL DEFAULT 0, history TEXT NOT NULL DEFAULT '[]',
        locked INTEGER NOT NULL DEFAULT 0, last_used INTEGER NOT NULL DEFAULT 0, last_question TEXT, PRIMARY KEY (owner_id, id));`);
    const ins = d.prepare('INSERT INTO hivebot_sessions (owner_id, id, kind, who, character, history, locked, last_used) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    const turns = Array.from({ length: 12 }, (_, i) => [{ role: 'user', content: `q${i}` }, { role: 'assistant', content: `a${i}` }]).flat();
    ins.run('u1', 'robot-x', 'robot', 'robot x', 'jev', JSON.stringify(turns), 0, 1_700_000_000_000);
    ins.run('u1', 'tab-g', 'browser', 'u', 'vision', JSON.stringify([{ role: 'user', content: 'guest q' }, { role: 'assistant', content: 'guest a' }]), 1, 1_700_000_100_000);
    ins.run('u2', 'tab-e', 'browser', 'u', null, '[]', 0, 1);
    d.exec(mig);
    const chats = d.prepare('SELECT * FROM hivebot_chats ORDER BY device').all() as Record<string, unknown>[];
    expect(chats).toHaveLength(2);
    expect(chats[0]).toMatchObject({ owner_id: 'u1', device: 'robot-x', kind: 'robot', character: 'jev', lock: 'unlocked', guest: 0, title: 'q0', updated_at: 1_700_000_000_000 });
    expect(chats[1]).toMatchObject({ device: 'tab-g', kind: 'browser', guest: 1, title: 'guest q' });
    const msgs = d.prepare('SELECT role, character, text FROM hivebot_chat_messages WHERE chat_id = ? ORDER BY id').all(chats[0].id as string) as { role: string; character: string | null; text: string }[];
    expect(msgs.map((m) => m.text)).toEqual(turns.map((t) => t.content));
    expect(msgs[1]).toEqual({ role: 'assistant', character: 'jev', text: 'a0' });
    expect(msgs[0].character).toBeNull();
    expect(d.prepare('SELECT device, chat_id FROM hivebot_chat_devices ORDER BY device').all()).toHaveLength(2);
  });
});
