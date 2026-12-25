import { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ChatModelSettings, HiveBotEvent } from '@hivemind/shared';
import type { ChatAgentDeps } from '../src/agent/chatAgent.js';
import type { ChatRequest, StreamChunk } from '../src/providers/types.js';
import { bearer, testApp } from './helpers.js';

// R187 (second round): the stored queue, the spoken choice, votes in HiveBot chats, the robot body limit.
let app: FastifyInstance;
let db: DatabaseSync;
let turn: typeof import('../src/services/hivebotTurn.js');
let store: typeof import('../src/services/hivebotChatStore.js');
let SETTINGS: ChatModelSettings;

beforeAll(async () => {
  ({ app, db } = await testApp('r187b', [['u1', 'admin']]));
  turn = await import('../src/services/hivebotTurn.js');
  store = await import('../src/services/hivebotChatStore.js');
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
  turn?.setHiveBotDeps();
  return app?.close();
});

/** Fake models, by what they are asked. `gate` holds the agent's answer until released. */
const fake = { map: '{"button":"unclear","sure":false,"kind":"answer"}', confirm: '{"confirm":"unclear"}', asked: [] as string[], gate: undefined as Promise<void> | undefined };
beforeEach(() => {
  fake.map = '{"button":"unclear","sure":false,"kind":"answer"}';
  fake.confirm = '{"confirm":"unclear"}';
  fake.asked = [];
  fake.gate = undefined;
  const stream: ChatAgentDeps['stream'] = async function* (_o, _model, req: ChatRequest) {
    const sys = String(req.messages[0]?.content ?? '');
    const user = String(req.messages[req.messages.length - 1]?.content ?? '');
    let text: string;
    if (sys.startsWith('You plan ONE turn')) text = '{"level":"normal","action":"answer","why":"test"}';
    else if (sys.startsWith('You map what a person said')) (fake.asked.push('map'), (text = fake.map));
    else if (sys.startsWith('Someone was asked out loud to confirm')) (fake.asked.push('confirm'), (text = fake.confirm));
    else if (sys.includes('You are speaking out loud: plain words only.')) text = user.includes('tap on a screen') ? 'That one needs a tap on your screen.' : user.includes('confirm it with a yes') ? 'You want me to delete the old site, right?' : 'On it.';
    else {
      if (fake.gate) await fake.gate;
      text = `AGENT got: ${user.slice(0, 80)}`;
    }
    yield { type: 'token', text } as StreamChunk;
    yield { type: 'done', inputTokens: 1, outputTokens: 1, genMs: 10 } as StreamChunk;
  };
  turn.setHiveBotDeps(() => ({ settings: () => SETTINGS, stream, tools: () => [] }), async () => true);
});

let n = 0;
/** A new unlocked (or guest) chat whose last answer offers these buttons. */
function chatWithButtons(buttons: string[], guest = false) {
  const { chat } = store.chatForMessage('u1', { device: `dev-${++n}`, kind: 'pc', guest, firstText: 'Hi' });
  store.addUserMessage('u1', chat.id, 'Clean up my sites', undefined);
  const row = store.startAnswer(chat.id, 'jarvis', undefined);
  store.finishAnswer('u1', row, { text: 'Which one?', events: [{ type: 'ask', question: 'Which one?', buttons }], meta: { buttons }, status: 'done' });
  return chat;
}
async function say(chat: ReturnType<typeof chatWithButtons>, text: string, o: { spoken?: boolean; locked?: boolean; robotId?: string } = {}) {
  const ev: HiveBotEvent[] = [];
  await turn.hivebotMessage({ caller: { ownerId: 'u1', locked: !!o.locked, ...(o.robotId && { robotId: o.robotId }) }, chat, isNew: false, text, mode: 'auto', spoken: o.spoken ?? true, send: (e) => ev.push(e) });
  return ev;
}
const users = (chatId: string) => store.storedMessages(chatId).filter((m) => m.role === 'user').map((m) => m.text);
const lastAnswer = (chatId: string) => store.storedMessages(chatId).filter((m) => m.role === 'assistant').pop()!;

describe('(2) the spoken choice', () => {
  it('a sure match on a plain answer button presses it (the agent gets the button)', async () => {
    const chat = chatWithButtons(['The blue one', 'The red one']);
    fake.map = '{"button":"The red one","sure":true,"kind":"answer"}';
    await say(chat, 'uh the red I think');
    expect(users(chat.id).pop()).toBe('The red one');
    expect(lastAnswer(chat.id).text).toMatch(/^AGENT got/);
  });

  it('an acting button: said aloud first, pressed only after a yes in the next sentence', async () => {
    const chat = chatWithButtons(['Delete the old site', 'Keep it']);
    fake.map = '{"button":"Delete the old site","sure":true,"kind":"acting"}';
    const ev = await say(chat, 'get rid of the old one');
    expect(ev.some((e) => e.type === 'speak' && /delete the old site/i.test((e as { text: string }).text))).toBe(true);
    expect(lastAnswer(chat.id).text).toBe('You want me to delete the old site, right?');
    expect(users(chat.id).pop()).toBe('get rid of the old one');
    fake.confirm = '{"confirm":"yes"}';
    await say(chat, 'yes do it');
    expect(users(chat.id).pop()).toBe('Delete the old site');
    expect(lastAnswer(chat.id).text).toMatch(/^AGENT got/);
  });

  it('no clear yes: not pressed, the sentence goes on as it is; the wait is over after one sentence', async () => {
    const chat = chatWithButtons(['Delete the old site', 'Keep it']);
    fake.map = '{"button":"Delete the old site","sure":true,"kind":"acting"}';
    await say(chat, 'delete it');
    fake.confirm = '{"confirm":"no"}';
    await say(chat, 'hmm wait no');
    expect(users(chat.id).pop()).toBe('hmm wait no');
    expect(lastAnswer(chat.id).text).toMatch(/^AGENT got/);
    expect(fake.asked).toEqual(['map', 'confirm']);
  });

  it('an unsure acting match is not pressed', async () => {
    const chat = chatWithButtons(['Delete the old site', 'Keep it']);
    fake.map = '{"button":"Delete the old site","sure":false,"kind":"acting"}';
    await say(chat, 'maybe the old one');
    expect(users(chat.id).pop()).toBe('maybe the old one');
  });

  it('locks, alarms and garage doors always need a tap: never by voice, also with the exact words or a model that says "answer"', async () => {
    for (const [button, map] of [
      ['Unlock the front door', '{"button":"Unlock the front door","sure":true,"kind":"security"}'],
      ['Open the garage', '{"button":"Open the garage","sure":true,"kind":"answer"}'],
      ['Disarm the alarm', 'unclear'],
    ]) {
      const chat = chatWithButtons([button, 'Leave it']);
      fake.map = map;
      await say(chat, button);
      expect(users(chat.id).pop()).toBe(button);
      const a = lastAnswer(chat.id);
      expect(a.text).toBe('That one needs a tap on your screen.');
      expect(a.text).not.toMatch(/AGENT got/);
    }
  });

  it('an exact acting button by voice still asks for the yes first', async () => {
    const chat = chatWithButtons(['Delete the old site', 'Keep it']);
    fake.map = '{"button":"unclear","sure":false,"kind":"answer"}';
    await say(chat, 'Delete the old site');
    expect(lastAnswer(chat.id).text).toBe('You want me to delete the old site, right?');
  });

  it('guests, locked callers and typed messages never go through the spoken choice', async () => {
    fake.map = '{"button":"The red one","sure":true,"kind":"answer"}';
    const guest = chatWithButtons(['The blue one', 'The red one'], true);
    await say(guest, 'the red one please', { locked: true });
    const typed = chatWithButtons(['The blue one', 'The red one']);
    await say(typed, 'the red one please', { spoken: false });
    const locked = chatWithButtons(['The blue one', 'The red one']);
    await say(locked, 'the red one please', { robotId: 'no-such-robot' });
    expect(fake.asked).toEqual([]);
    expect(users(typed.id).pop()).toBe('the red one please');
  });

  it('unclear: the sentence goes to the agent as it is', async () => {
    const chat = chatWithButtons(['The blue one', 'The red one']);
    await say(chat, 'what is the difference');
    expect(fake.asked).toEqual(['map']);
    expect(users(chat.id).pop()).toBe('what is the difference');
  });
});

describe('(1) messages waiting behind an answer survive a restart', () => {
  it('a waiting message is stored while it waits and gone when it runs', async () => {
    const { chat } = store.chatForMessage('u1', { device: 'q-1', kind: 'pc', guest: false, firstText: 'x' });
    let release = () => {};
    fake.gate = new Promise<void>((r) => (release = r));
    const first = say(chat, 'build the first thing', { spoken: false });
    await new Promise((r) => setTimeout(r, 50));
    const second = say(chat, 'then the second thing', { spoken: false });
    await new Promise((r) => setTimeout(r, 50));
    const rows = db.prepare('SELECT payload FROM hivebot_chat_queue WHERE chat_id = ?').all(chat.id) as { payload: string }[];
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0].payload)).toMatchObject({ text: 'then the second thing', mode: 'auto', locked: false });
    release();
    await Promise.all([first, second]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM hivebot_chat_queue WHERE chat_id = ?').get(chat.id)).toMatchObject({ n: 0 });
    expect(users(chat.id)).toEqual(['build the first thing', 'then the second thing']);
  });

  it('after a restart, what was waiting runs in order (once), and a deleted chat drops its rows', async () => {
    const { chat } = store.chatForMessage('u1', { device: 'q-2', kind: 'pc', guest: false, firstText: 'x' });
    const q = await import('../src/services/hivebotQueue.js');
    q.saveQueued('u1', chat.id, { text: 'one', mode: 'agent', locked: false, messageId: 'm-q1' });
    q.saveQueued('u1', chat.id, { text: 'two', mode: 'agent', locked: false });
    const gone = store.chatForMessage('u1', { device: 'q-3', kind: 'pc', guest: false, firstText: 'x' }).chat;
    q.saveQueued('u1', gone.id, { text: 'never', mode: 'agent', locked: false });
    db.prepare('DELETE FROM hivebot_chats WHERE id = ?').run(gone.id);
    expect(await turn.resumeQueuedHiveBotMessages()).toBe(2);
    expect(users(chat.id)).toEqual(['one', 'two']);
    expect(db.prepare('SELECT COUNT(*) AS n FROM hivebot_chat_queue').get()).toMatchObject({ n: 0 });
    // The same messageId again runs once.
    await turn.hivebotMessage({ caller: { ownerId: 'u1', locked: false }, chat, isNew: false, text: 'one', mode: 'agent', messageId: 'm-q1', send: () => {} });
    expect(users(chat.id)).toEqual(['one', 'two']);
  });
});

describe('(4) votes in a HiveBot chat', () => {
  it('a 👍/👎 on a picture is kept on the answer that made it; another chat\'s picture is refused', async () => {
    const { chat } = store.chatForMessage('u1', { device: 'v-1', kind: 'pc', guest: false, firstText: 'x' });
    store.addUserMessage('u1', chat.id, 'a cat', undefined);
    const row = store.startAnswer(chat.id, 'jarvis', undefined);
    store.finishAnswer('u1', row, { text: 'Here', events: [{ type: 'image', path: `chats/${chat.id}/picture-1.png`, name: 'picture-1.png', prompt: 'a cat' }], status: 'done' });
    const post = (payload: object) => app.inject({ method: 'POST', url: `/api/hivebot/chats/${chat.id}/pictures/vote`, headers: bearer(), payload });
    const r = await post({ path: `chats/${chat.id}/picture-1.png`, vote: 'down', why: 'Wrong style' });
    expect(r.statusCode, r.body).toBe(200);
    expect(lastAnswer(chat.id).events?.find((e) => e.type === 'vote')).toMatchObject({ vote: 'down', why: 'Wrong style' });
    expect((await post({ path: 'chats/other/picture-9.png', vote: 'up' })).statusCode).toBe(404);
  });
});

describe('(3) Try again keeps the pictures and files', () => {
  it('a stored picture path and a chat file go along again with the same message', async () => {
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
    const post = (payload: object) => app.inject({ method: 'POST', url: '/api/hivebot/chats/message', headers: bearer(), payload: { device: 'retry-1', mode: 'agent', ...payload } });
    const first = await post({ text: 'Use this', images: [png] });
    const chatId = (JSON.parse(first.body.split('\n\n')[0].slice(6)) as { chatId: string }).chatId;
    const sent = users(chatId).length && store.storedMessages(chatId).filter((m) => m.role === 'user').pop()!;
    const pics = sent ? (sent.meta?.images ?? []) : [];
    expect(pics).toHaveLength(1);
    const up = (await app.inject({ method: 'POST', url: `/api/hivebot/chats/${chatId}/files`, headers: bearer(), payload: { name: 'a.txt', data: Buffer.from('x').toString('base64') } })).json();
    // What the web's ↻ Try again sends: the same text with the stored picture path and the file.
    expect((await post({ chatId, text: 'Use this', images: pics, files: [up] })).statusCode).toBe(200);
    const again = store.storedMessages(chatId).filter((m) => m.role === 'user').pop()!;
    expect(again.meta?.images).toEqual(pics);
    expect(again.meta?.files?.[0].path).toBe(up.path);
  });
});

describe('(5) a robot keeps the small body unless its chat is unlocked for it', () => {
  it('locked robot: a big message is refused before it is read; unlocked robot: pictures may go along', async () => {
    const made = (await import('../src/services/robots.js')).createRobot('u1', { name: 'Desk' });
    const auth = { authorization: `Bearer ${made.token}` };
    const big = { text: 'look', images: [`data:image/png;base64,${'A'.repeat(100_000)}`] };
    const locked = await app.inject({ method: 'POST', url: '/api/hivebot/chats/message', headers: auth, payload: big });
    expect(locked.statusCode).toBe(413);
    // A fresh "unlocked" heartbeat: the robot's chat is unlocked for it now (the picture itself is not valid: 400, not 413).
    db.prepare("UPDATE robots SET locked = 0, last_seen = datetime('now') WHERE id = ?").run(made.robot.id);
    const open = await app.inject({ method: 'POST', url: '/api/hivebot/chats/message', headers: auth, payload: big });
    expect(open.statusCode).not.toBe(413);
    // Small messages from a locked robot still work.
    db.prepare('UPDATE robots SET locked = 1 WHERE id = ?').run(made.robot.id);
    const small = await app.inject({ method: 'POST', url: '/api/hivebot/chats/message', headers: auth, payload: { text: 'hello there', mode: 'talk' } });
    expect(small.statusCode).toBe(200);
  });
});
