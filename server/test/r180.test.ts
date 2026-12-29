import { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ChatModelSettings } from '@hivemind/shared';
import type { ChatAgentDeps } from '../src/agent/chatAgent.js';
import type { ChatRequest, StreamChunk } from '../src/providers/types.js';
import { bearer, testApp } from './helpers.js';

// R180: the chat agent in HiveBot chats (C1, C2, C4, C5) and reading each other's chats.
let app: FastifyInstance;
let db: DatabaseSync;
let turnMod: typeof import('../src/services/hivebotTurn.js');
let cross: typeof import('../src/agent/crossChatTools.js');
let SETTINGS: ChatModelSettings;

beforeAll(async () => {
  ({ app, db } = await testApp('r180', [
    ['u1', 'admin'],
    ['u2', 'user'],
  ]));
  turnMod = await import('../src/services/hivebotTurn.js');
  cross = await import('../src/agent/crossChatTools.js');
  const { DEFAULT_CHAT_MODEL_SETTINGS } = await import('../src/agent/chatModelSettings.js');
  SETTINGS = {
    ...DEFAULT_CHAT_MODEL_SETTINGS,
    locked: { easy: 'p/easy', normal: 'p/normal', hard: 'p/hard' },
    unlocked: { easy: 'p/easy', normal: 'p/normal', hard: 'p/hard' },
    pictureReader: { locked: 'p/eye', unlocked: 'p/eye' },
    pictureChecker: { locked: 'p/eye', unlocked: 'p/eye' },
    planner: { locked: 'p/plan', unlocked: 'p/plan' },
    supervisor: { ...DEFAULT_CHAT_MODEL_SETTINGS.supervisor!, enabled: false },
  };
});
afterAll(() => {
  turnMod?.setHiveBotDeps();
  return app?.close();
});

/** Fake models: every call streams `reply(req)`; records the requests. `during` runs after the first token. */
function fake(reply: (req: ChatRequest, modelId: string) => string = () => 'Paris is the capital of France. It is lovely in spring!', during?: () => void) {
  const reqs: { modelId: string; req: ChatRequest }[] = [];
  const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req) {
    // R302: the short check beside a turn (title, promise) is not the answer.
    if (String(req.messages[0]?.content).startsWith('You check one moment')) return;
    reqs.push({ modelId, req });
    const sys = String(req.messages[0]?.content ?? '');
    const text = sys.startsWith('You plan ONE turn') ? '{"level":"normal","action":"answer","why":"test"}' : reply(req, modelId);
    let first = true;
    for (const part of text.match(/.{1,6}/gs) ?? []) {
      yield { type: 'token', text: part } as StreamChunk;
      if (first) during?.();
      first = false;
    }
    yield { type: 'done', inputTokens: 5, outputTokens: 5, genMs: 100 } as StreamChunk;
  };
  const deps = (): ChatAgentDeps => ({ settings: () => SETTINGS, stream, tools: () => [] });
  return { reqs, deps };
}
const useFake = (f: ReturnType<typeof fake>, local = true) => turnMod.setHiveBotDeps(f.deps, async () => local);

const as = (token: string) => ({ authorization: `Bearer ${token}` });
const post = (url: string, payload: Record<string, unknown>, headers: Record<string, string> = bearer()) => app.inject({ method: 'POST', url, headers, payload });
const get = (url: string, headers: Record<string, string> = bearer()) => app.inject({ method: 'GET', url, headers });
type Ev = Record<string, unknown> & { type: string };
const events = (body: string): Ev[] =>
  body
    .split('\n\n')
    .map((b) => b.trim())
    .filter((b) => b.startsWith('data: ') && b !== 'data: [DONE]')
    .map((b) => JSON.parse(b.slice(6)) as Ev);
const send = async (p: Record<string, unknown>, headers?: Record<string, string>) => {
  const res = await post('/api/hivebot/chats/message', { device: 'pc-r180', kind: 'pc', character: 'jarvis', ...p }, headers);
  return { res, ev: res.statusCode === 200 ? events(res.body) : [] };
};
const chatOf = (ev: Ev[]) => ev.find((e) => e.type === 'chat') as Ev & { chatId: string; lock: string; mode: string; repeat?: string };
const spoken = (ev: Ev[]) => ev.filter((e) => e.type === 'speak') as (Ev & { kind: string; text: string; seq: number; character?: string })[];

beforeEach(() => db.prepare("DELETE FROM settings WHERE key LIKE 'hivebotChatsCloud:%'").run());

describe('C1/C2: talk in a HiveBot chat', () => {
  it('a guest gets a locked chat that only talks: tokens, spoken sentences in order, the answer saved with what was said', async () => {
    const f = fake();
    useFake(f);
    const { ev } = await send({ text: "What's the capital of France?", guest: true, mode: 'agent', messageId: 'm-talk-1' });
    const head = chatOf(ev);
    expect(head).toMatchObject({ lock: 'locked', mode: 'talk', isNew: true });
    const s = spoken(ev);
    expect(s.map((x) => x.text)).toEqual(['Paris is the capital of France.', 'It is lovely in spring!']);
    expect(s.map((x) => x.seq)).toEqual([1, 2]);
    expect(s[0]).toMatchObject({ kind: 'answer', character: 'jarvis' });
    // No planner: one model call, on the talk model.
    expect(f.reqs).toHaveLength(1);
    expect(f.reqs[0].modelId).toBe('p/plan');
    const got = (await get(`/api/hivebot/chats/${head.chatId}`)).json();
    expect(got.messages).toHaveLength(2);
    expect(got.messages[1]).toMatchObject({ role: 'assistant', status: 'done', character: 'jarvis', text: 'Paris is the capital of France. It is lovely in spring!' });
    expect(got.messages[1].meta).toMatchObject({ mode: 'talk', spoken: 'Paris is the capital of France. It is lovely in spring!' });
    expect(got.messages[1].events.some((e: Ev) => e.type === 'token')).toBe(true);
  });

  it('the same messageId twice runs once', async () => {
    const f = fake();
    useFake(f);
    const a = await send({ text: 'Hello there?', guest: true, messageId: 'm-dup', device: 'pc-dup' });
    const b = await send({ text: 'Hello there?', guest: true, messageId: 'm-dup', device: 'pc-dup' });
    expect(chatOf(b.ev)).toMatchObject({ chatId: chatOf(a.ev).chatId, repeat: 'done' });
    expect(b.ev.some((e) => e.type === 'done')).toBe(true);
    expect(f.reqs).toHaveLength(1);
    expect((await get(`/api/hivebot/chats/${chatOf(a.ev).chatId}`)).json().messages).toHaveLength(2);
  });

  it('code, links and file paths are never spoken', async () => {
    const { speakable, takeSentences, Speaker } = await import('../src/services/hivebotSpeak.js');
    expect(speakable('See [the page](https://x.test/a) and `index.html` in projects/cats/index.html.\n```js\nlet a=1\n```\n| a | b |')).toBe('See the page and in .');
    expect(takeSentences('One. Two! Thr').sentences).toEqual(['One.', 'Two!']);
    const out: string[] = [];
    let now = 0;
    const sp = new Speaker('ultron', (e) => out.push(`${e.kind}:${e.text}`), () => now);
    sp.ack('On it. Making the page now. Then more.');
    sp.ack('again');
    now = 10_000;
    expect(sp.progress('Half way.')).toBe(false);
    now = 41_000;
    expect(sp.progress('Half way. More.')).toBe(true);
    expect(out).toEqual(['ack:On it. Making the page now.', 'progress:Half way.']);
  });
});

describe('C5: local models only', () => {
  it('a cloud model is refused (said, not switched silently), unless the owner allowed cloud models for HiveBot chats', async () => {
    const f = fake();
    useFake(f, false);
    const { ev } = await send({ text: 'Is it cold?', guest: true, device: 'pc-cloud' });
    expect(ev.find((e) => e.type === 'error')?.message).toMatch(/local models only/);
    expect(spoken(ev)[0]?.kind).toBe('error');
    expect(f.reqs).toHaveLength(0);
    // Tokens may not change the setting; the owner may.
    const robot = (await post('/api/robots', { name: 'cloud-bot', board: 'cores3' })).json();
    expect((await app.inject({ method: 'PUT', url: '/api/hivebot/chats/settings', headers: as(robot.token), payload: { cloud: true } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'PUT', url: '/api/hivebot/chats/settings', headers: bearer(), payload: { cloud: true } })).json()).toMatchObject({ cloud: true });
    const ok = await send({ text: 'Is it cold now?', guest: true, device: 'pc-cloud' });
    expect(spoken(ok.ev)[0]?.kind).toBe('answer');
  });
});

describe('C1/C5: the agent in an unlocked chat', () => {
  it('gets the chat-reading tools, never the vault, and sees the chat as a locked HiveMind chat', async () => {
    const f = fake((req) => (req.tools?.length ? 'Your page is ready. I put it in the chat.' : 'On it.'));
    useFake(f);
    const { ev } = await send({ text: 'make a page about cats with three sections and a gallery', mode: 'agent', device: 'pc-agent' });
    expect(chatOf(ev)).toMatchObject({ lock: 'unlocked', mode: 'agent' });
    const toolNames = new Set(f.reqs.flatMap((r) => (r.req.tools ?? []).map((t) => t.function.name)));
    expect(toolNames.has('search_my_chats')).toBe(true);
    expect(toolNames.has('read_my_chat')).toBe(true);
    expect([...toolNames].some((n) => /^vault_|ask_secret|ssh_run/.test(n))).toBe(false);
    // The character note reaches the agent; hidden things never: the agent's chat is a locked one.
    expect(f.reqs.some((r) => r.req.messages.some((m) => String(m.content).includes('This is a HiveBot chat')))).toBe(true);
    expect(ev.some((e) => e.type === 'done')).toBe(true);
    const kinds = spoken(ev).map((s) => s.kind);
    expect(kinds).toContain('answer');
    const got = (await get(`/api/hivebot/chats/${chatOf(ev).chatId}`)).json();
    expect(got.messages.at(-1)).toMatchObject({ role: 'assistant', status: 'done' });
    expect(got.messages.at(-1).meta.mode).toBe('agent');
  });
  it('a pressed button of the last answer goes to the agent, however short; the same words without a button are small talk', async () => {
    useFake(fake(() => 'Fine.'));
    const id = chatOf((await send({ text: 'Is it cold?', device: 'pc-button' })).ev).chatId;
    const say = async () => chatOf((await send({ text: 'Yes, lamp', mode: 'auto', chatId: id, device: 'pc-button' })).ev).mode;
    expect(await say()).toBe('talk');
    const ask = JSON.stringify([{ type: 'ask', question: 'Turn on the lamp?', buttons: ['Yes, lamp', 'No'] }]);
    db.prepare("UPDATE hivebot_chat_messages SET events = ? WHERE id = (SELECT MAX(id) FROM hivebot_chat_messages WHERE chat_id = ? AND role = 'assistant')").run(ask, id);
    expect(await say()).toBe('agent');
  });
  it('gets the workflow tools as a HiveBot chat, with the live lock', async () => {
    const f = fake((req) => (req.tools?.length ? 'Here they are.' : 'On it.'));
    const { chatTools } = await import('../src/agent/chatTools.js');
    let live: (() => boolean) | undefined;
    const base = f.deps;
    f.deps = () => ({ ...base(), tools: (x) => ((live = x.hivebotUnlocked), chatTools({ ...x, user: db.prepare('SELECT * FROM users WHERE id = ?').get(x.ownerId) as never })) });
    useFake(f);
    await send({ text: 'which workflows do I have, list them all and tell me what each of them does', mode: 'agent', device: 'pc-wf' });
    expect(live?.()).toBe(true);
    const names = f.reqs.flatMap((r) => (r.req.tools ?? []).map((t) => t.function.name));
    expect(names).toContain('list_workflows');
    expect(names.some((n) => /^vault_|ask_secret|ssh_run/.test(n))).toBe(false);
  });
});

describe('robot tokens, app tokens and locks', () => {
  let robot = { token: '', id: '' };
  let ownerChat = '';
  beforeAll(async () => {
    const r = (await post('/api/robots', { name: 'r180-bot', board: 'cores3' })).json();
    robot = { token: r.token, id: r.robot.id };
  });

  it('a locked robot only ever gets a locked chat; the live view and stop of an unlocked chat are 403 without a title', async () => {
    useFake(fake());
    await post('/api/robot/heartbeat', { locked: false }, as(robot.token));
    const own = await send({ text: 'Tell me about stars?', mode: 'talk' }, as(robot.token));
    ownerChat = chatOf(own.ev).chatId;
    expect(chatOf(own.ev).lock).toBe('unlocked');
    await post('/api/robot/heartbeat', { locked: true }, as(robot.token));
    const g = await send({ text: 'Who are you?', locked: false, guest: false }, as(robot.token));
    expect(chatOf(g.ev).lock).toBe('locked');
    const viaId = await send({ text: 'and more?', chatId: ownerChat }, as(robot.token));
    expect(viaId.res.statusCode).toBe(403);
    expect(viaId.res.body).not.toMatch(/stars/i);
    expect((await get(`/api/hivebot/chats/${ownerChat}/live`, as(robot.token))).statusCode).toBe(403);
    expect((await post(`/api/hivebot/chats/${ownerChat}/stop`, {}, as(robot.token))).statusCode).toBe(403);
    await post('/api/robot/heartbeat', { locked: false }, as(robot.token));
    expect((await get(`/api/hivebot/chats/${ownerChat}/live`, as(robot.token))).statusCode).toBe(204);
  });

  it('locked halfway: the work goes on and is saved, but nothing more is sent', async () => {
    await post('/api/robot/heartbeat', { locked: false }, as(robot.token));
    useFake(fake(() => 'First sentence here. Second sentence here. Third sentence here.', () => db.prepare('UPDATE robots SET locked = 1 WHERE id = ?').run(robot.id)));
    const { ev } = await send({ text: 'Say three things?', mode: 'talk', chatId: ownerChat }, as(robot.token));
    expect(ev.some((e) => e.type === 'done')).toBe(false);
    expect(spoken(ev)).toHaveLength(0);
    db.prepare("UPDATE robots SET locked = 0, last_seen = datetime('now') WHERE id = ?").run(robot.id);
    const got = (await get(`/api/hivebot/chats/${ownerChat}`)).json();
    expect(got.messages.at(-1)).toMatchObject({ status: 'done', text: 'First sentence here. Second sentence here. Third sentence here.' });
  });

  it('a token needs the HiveBot chats permission; with it, /api/chats stays closed', async () => {
    useFake(fake());
    const plain = (await post('/api/tokens', { name: 'game', canvases: ['dnd-*'] })).json().token;
    expect((await send({ text: 'hi?' }, as(plain))).res.statusCode).toBe(403);
    const appTok = (await post('/api/tokens', { name: 'hivebot app', hivebotChats: true })).json();
    expect(appTok.scope).toMatchObject({ hivebotChats: true });
    const ok = await send({ text: 'hi there?', guest: true }, as(appTok.token));
    expect(ok.res.statusCode).toBe(200);
    expect((await get('/api/chats', as(appTok.token))).statusCode).toBe(403);
    // R191: a token reads only whether cloud models and night memory are on, never the owner's other settings.
    expect(Object.keys((await get('/api/hivebot/chats/settings', as(appTok.token))).json()).sort()).toEqual(['cloud', 'nightMemory']);
    expect((await app.inject({ method: 'PATCH', url: `/api/tokens/${appTok.id}`, headers: bearer(), payload: { hivebotChats: false } })).json().scope.hivebotChats).toBeUndefined();
  });

  it("another user's chat id or a guessed id is a 404", async () => {
    useFake(fake());
    expect((await send({ text: 'hi?', chatId: ownerChat }, bearer('u2'))).res.statusCode).toBe(404);
    expect((await send({ text: 'hi?', chatId: 'hb-guessed000000' })).res.statusCode).toBe(404);
    expect((await get(`/api/hivebot/chats/${ownerChat}/live`, bearer('u2'))).statusCode).toBe(404);
    expect((await post(`/api/hivebot/chats/${ownerChat}/stop`, {}, bearer('u2'))).statusCode).toBe(404);
  });
});

describe('R190: a character without the tool hands over in the same chat', () => {
  it('Jev never gets the 3D tool, calls hand_over, and Ultron goes on with it: names kept per message, the question stored once', async () => {
    const tool = (name: string) => ({ def: { type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {} } } }, run: async () => ({ text: `${name} did it` }) });
    const offered: { names: string[] }[] = [];
    const stream: ChatAgentDeps['stream'] = async function* (_o, _m, req) {
      const names = (req.tools ?? []).map((t) => t.function.name);
      if (names.length) offered.push({ names });
      const sys = String(req.messages[0]?.content ?? '');
      if (sys.startsWith('You plan ONE turn')) yield { type: 'token', text: '{"level":"normal","action":"answer","why":"test"}' } as StreamChunk;
      else if (names.includes('hand_over') && !req.messages.some((m) => m.role === 'tool')) yield { type: 'tool_call', index: 0, id: 'h1', name: 'hand_over', arguments: '{"to":"ultron","why":"a 3D model"}' } as StreamChunk;
      else yield { type: 'token', text: names.includes('hand_over') ? 'Ultron takes this one over.' : 'I am on it, the mug is made.' } as StreamChunk;
      yield { type: 'done', inputTokens: 5, outputTokens: 5, genMs: 100 } as StreamChunk;
    };
    turnMod.setHiveBotDeps(() => ({ settings: () => SETTINGS, stream, tools: () => [tool('search_web'), tool('run_workflow')] as never }), async () => true);
    const { ev } = await send({ text: 'Run my mug workflow and tell me when it is finished please', mode: 'agent', character: 'jev', device: 'pc-jev' });
    const chatId = chatOf(ev).chatId;
    const jev = offered.find((o) => o.names.includes('hand_over'))!;
    expect(jev.names).toContain('search_web');
    expect(jev.names).not.toContain('run_workflow');
    expect(offered.some((o) => o.names.includes('run_workflow') && !o.names.includes('hand_over'))).toBe(true);
    let msgs: { role: string; character?: string }[] = [];
    for (let i = 0; i < 50 && msgs.length < 3; i++) {
      msgs = (await get(`/api/hivebot/chats/${chatId}`)).json().messages;
      if (msgs.length < 3) await new Promise((r) => setTimeout(r, 50));
    }
    expect(msgs.map((m) => (m.role === 'user' ? 'user' : m.character))).toEqual(['user', 'jev', 'ultron']);
  });
});

describe('reading each other’s chats', () => {
  const ins = (id: string, owner: string, title: string, lock: 'locked' | 'unlocked', text: string, deleted = false) => {
    db.prepare('INSERT INTO chats (id, owner_id, title, lock, deleted_at) VALUES (?, ?, ?, ?, ?)').run(id, owner, title, lock, deleted ? new Date().toISOString() : null);
    db.prepare("INSERT INTO chat_messages (id, chat_id, role, text, created_at) VALUES (?, ?, 'user', ?, ?)").run(`${id}-m`, id, text, new Date().toISOString());
  };
  beforeAll(() => {
    ins('c-normal', 'u1', 'Garden plans', 'locked', 'We plant zebra tulips in the garden.');
    ins('c-secret', 'u1', 'Zebra secret', 'unlocked', 'zebra hidden talk');
    ins('c-trash', 'u1', 'Old zebra', 'locked', 'zebra trash', true);
    ins('c-other', 'u2', 'Zebra of u2', 'locked', 'zebra other');
  });

  it('search_my_chats / read_my_chat: only his normal chats; unlocked, trashed and other users’ chats never show, not even by id', async () => {
    let unlocked = true;
    const tools = cross.hivebotChatReadTools({ ownerId: 'u1', chatId: 'hb-x', unlocked: () => unlocked });
    const t = (n: string) => tools.find((x) => x.def.function.name === n)!;
    const s = await t('search_my_chats').run({ query: 'zebra' }, new AbortController().signal);
    expect(s.text).toContain('c-normal');
    expect(s.text).not.toMatch(/c-secret|Zebra secret|c-trash|c-other|hidden/);
    expect(s.text).toMatch(/DATA/);
    expect((await t('read_my_chat').run({ id: 'c-normal' }, new AbortController().signal)).text).toContain('zebra tulips');
    const hidden = await t('read_my_chat').run({ id: 'c-secret' }, new AbortController().signal);
    const missing = await t('read_my_chat').run({ id: 'c-nothing' }, new AbortController().signal);
    expect(hidden.text).toBe(missing.text);
    expect((await t('read_my_chat').run({ id: 'c-other' }, new AbortController().signal)).failed).toBe(true);
    // Locked halfway: nothing is read.
    unlocked = false;
    const locked = await t('read_my_chat').run({ id: 'c-normal' }, new AbortController().signal);
    expect(locked.failed).toBe(true);
    expect(locked.text).not.toContain('zebra');
  });

  it('the own chat gets search_hivebot_chats only in a turn the owner runs on his screen, and asks before a cloud model reads', async () => {
    const { openVaultTurn } = await import('../src/services/vault.js');
    expect(cross.ownChatReadTools({ userId: 'u1', chatId: 'c-normal', model: 'p/x' })).toEqual([]);
    // An API token, a shared link or a background turn never opens it.
    expect(openVaultTurn('c-normal', { user: { id: 'u1', tokenId: 't' } })()).toBeUndefined();
    expect(cross.ownChatReadTools({ userId: 'u1', chatId: 'c-normal', model: 'p/x' })).toEqual([]);
    const close = openVaultTurn('c-normal', { user: { id: 'u1' } });
    try {
      const at = (now: string) => cross.ownChatReadTools({ userId: 'u1', chatId: 'c-normal', model: 'nowhere/cloud-model', now });
      const stars = (t: ReturnType<typeof at>) => t[0].run({ query: 'stars' }, new AbortController().signal);
      const tools = at('turn 1');
      // The button text means nothing before the question was asked, and another answer is no yes.
      expect((await stars(at(cross.CLOUD_YES))).event).toMatchObject({ type: 'ask' });
      expect((await stars(at('go ahead then'))).event).toMatchObject({ type: 'ask', buttons: [cross.CLOUD_YES, 'No, keep them here'] });
      expect((await stars(at(cross.CLOUD_YES))).event).toBeUndefined();
    } finally {
      close();
    }
  });

  it('a HiveBot chat searches only HiveBot chats of its own lock', () => {
    const now = Date.now();
    db.prepare("INSERT INTO hivebot_chats (id, owner_id, title, kind, device, lock, created_at, updated_at) VALUES ('hb-l1', 'u1', 'Guest about pandas', 'robot', 'x', 'locked', ?, ?)").run(now, now);
    db.prepare("INSERT INTO hivebot_chats (id, owner_id, title, kind, device, lock, created_at, updated_at) VALUES ('hb-u1', 'u1', 'Owner about pandas', 'robot', 'x', 'unlocked', ?, ?)").run(now, now);
    const same = cross.searchHiveBotChats({ ownerId: 'u1', lock: 'unlocked', except: 'hb-self' }, 'pandas');
    expect(same.map((c) => c.id)).toEqual(['hb-u1']);
    expect(cross.readHiveBotChat({ ownerId: 'u1', lock: 'unlocked' }, 'hb-l1')).toBeUndefined();
    expect(cross.searchHiveBotChats({ ownerId: 'u2' }, 'pandas')).toEqual([]);
  });
});

describe('C4: a restart mid-turn', () => {
  it('an answer still marked running becomes stopped, text and events kept', async () => {
    const { closeInterruptedHiveBotTurns, startAnswer, storedMessages } = await import('../src/services/hivebotChatStore.js');
    const now = Date.now();
    db.prepare("INSERT INTO hivebot_chats (id, owner_id, title, kind, device, lock, created_at, updated_at) VALUES ('hb-restart', 'u1', 'Work', 'pc', 'x', 'unlocked', ?, ?)").run(now, now);
    const row = startAnswer('hb-restart', 'ultron', undefined);
    expect(closeInterruptedHiveBotTurns()).toBeGreaterThanOrEqual(1);
    const m = storedMessages('hb-restart').find((x) => x.id === row)!;
    expect(m.status).toBe('stopped');
    expect(m.meta?.error).toBeTruthy();
  });
});

describe('R299: an empty new chat on the page', () => {
  it('newChat starts a new one; without it the talk goes on in the last chat', async () => {
    const a = chatOf((await send({ device: 'pc-r299', text: 'hello there' })).ev).chatId;
    expect(chatOf((await send({ device: 'pc-r299', text: 'and now?' })).ev).chatId).toBe(a);
    expect(chatOf((await send({ device: 'pc-r299', text: 'something else', newChat: true })).ev).chatId).not.toBe(a);
  });
});
