import { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ChatModelSettings } from '@hivemind/shared';
import type { ChatAgentDeps } from '../src/agent/chatAgent.js';
import type { ChatRequest, StreamChunk } from '../src/providers/types.js';
import { bearer, testApp } from './helpers.js';

// R187: every HiveBot agent uses the chat agent (all its tools), and its work is seen in a HiveBot chat.
let app: FastifyInstance;
let db: DatabaseSync;
let turnMod: typeof import('../src/services/hivebotTurn.js');
let work: typeof import('../src/services/hivebotAgentWork.js');
let SETTINGS: ChatModelSettings;

beforeAll(async () => {
  ({ app, db } = await testApp('r187', [['u1', 'admin']]));
  turnMod = await import('../src/services/hivebotTurn.js');
  work = await import('../src/services/hivebotAgentWork.js');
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

/** Fake models: the planner plans an answer, every other call says `answer`. */
function useFake(answer = 'The 3D model of the cat is ready.') {
  const reqs: string[] = [];
  const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req: ChatRequest) {
    reqs.push(modelId);
    const sys = String(req.messages[0]?.content ?? '');
    const text = sys.startsWith('You plan ONE turn') ? '{"level":"normal","action":"answer","why":"test"}' : answer;
    yield { type: 'token', text } as StreamChunk;
    yield { type: 'done', inputTokens: 5, outputTokens: 5, genMs: 100 } as StreamChunk;
  };
  turnMod.setHiveBotDeps(() => ({ settings: () => SETTINGS, stream, tools: () => [] }), async () => true);
  return reqs;
}

const base = { ownerId: 'u1', limitedToken: false, hidden: false, task: 'Make a 3D model of a cat', character: 'Ultron' };
const chatsOn = (device: string) => db.prepare('SELECT id, lock FROM hivebot_chats WHERE owner_id = ? AND device = ?').all('u1', device) as { id: string; lock: string }[];
const messagesOf = (chatId: string) => db.prepare('SELECT role, text, status, meta FROM hivebot_chat_messages WHERE chat_id = ? ORDER BY id').all(chatId) as { role: string; text: string; status: string; meta: string | null }[];

describe('R187 point 1: one agent for all of HiveBot', () => {
  it('HiveBot character workflows use the chat agent by default; others only when set', () => {
    expect(work.usesChatTools(undefined, 'hivebot')).toBe(true);
    expect(work.usesChatTools(undefined, 'hivebot-ultron-agent')).toBe(true);
    expect(work.usesChatTools(undefined, 'hivebot-talk-ultron')).toBe(false);
    expect(work.usesChatTools(undefined, 'hivebot-ws-ultron-1')).toBe(false);
    expect(work.usesChatTools(undefined, 'my-flow')).toBe(false);
    expect(work.usesChatTools('chat', 'my-flow')).toBe(true);
    expect(work.usesChatTools('own', 'hivebot')).toBe(false);
  });

  it('an unlocked run: the chat agent does the task in an unlocked HiveBot chat and the block gets its answer', async () => {
    const reqs = useFake();
    const steps: string[] = [];
    const out = await work.agentBlockWork({ ...base, canvasId: 'hivebot', vars: {}, onStep: (n) => steps.push(n) });
    expect(out).toBe('The 3D model of the cat is ready.');
    expect(reqs.length).toBeGreaterThan(0);
    const [chat] = chatsOn('workflow');
    expect(chat.lock).toBe('unlocked');
    const msgs = messagesOf(chat.id);
    expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(msgs[0].text).toBe('Make a 3D model of a cat');
    expect(msgs[1]).toMatchObject({ status: 'done', text: 'The 3D model of the cat is ready.' });
    expect(JSON.parse(msgs[1].meta!).mode).toBe('agent');
    expect(steps[0]).toMatch(/working in the HiveBot chat/);
  });

  it('point 3: work started by the robot lands in the current HiveBot chat of that device (its session)', async () => {
    useFake('Done.');
    db.prepare("INSERT INTO hivebot_sessions (owner_id, id, kind, who, history, locked, last_used) VALUES ('u1', 'robot-desk', 'robot', 'robot r1', '[]', 0, ?)").run(Date.now());
    const first = await work.agentBlockWork({ ...base, canvasId: 'hivebot', vars: { session: 'robot-desk' } });
    const second = await work.agentBlockWork({ ...base, canvasId: 'hivebot', vars: { session: 'robot-desk' }, task: 'And paint it red' });
    expect([first, second]).toEqual(['Done.', 'Done.']);
    const chats = chatsOn('robot-desk');
    expect(chats).toHaveLength(1);
    expect(messagesOf(chats[0].id).filter((m) => m.role === 'user').map((m) => m.text)).toEqual(['Make a 3D model of a cat', 'And paint it red']);
  });

  it('locked talks, hidden workflows, limited tokens and "own" blocks keep their own tools (nothing is written)', async () => {
    useFake();
    db.prepare("INSERT INTO hivebot_sessions (owner_id, id, kind, who, history, locked, last_used) VALUES ('u1', 'guest-tab', 'browser', 'x', '[]', 1, ?)").run(Date.now());
    const steps: string[] = [];
    const cases: { vars: Record<string, string>; hidden?: boolean; limitedToken?: boolean; toolSet?: 'own' }[] = [
      { vars: { session: 'guest-tab' } },
      { vars: { locked: 'true' } },
      { vars: {}, hidden: true },
      { vars: {}, limitedToken: true },
      { vars: {}, toolSet: 'own' as const },
    ];
    for (const c of cases) expect(await work.agentBlockWork({ ...base, canvasId: 'hivebot', ...c, onStep: (n: string) => void steps.push(n) })).toBeUndefined();
    expect(chatsOn('guest-tab')).toHaveLength(0);
    expect(steps.filter((s) => s.startsWith('own tools only'))).toHaveLength(4);
  });

  it('a robot whose heartbeat is not a fresh "unlocked" keeps its own tools', async () => {
    useFake();
    expect(await work.agentBlockWork({ ...base, canvasId: 'hivebot', vars: {}, robotId: 'no-such-robot', limitedToken: true })).toBeUndefined();
  });

  it('the Agent block hands its task to the chat agent and skips its own loop', async () => {
    const { AGENT_NODE } = await import('../src/nodes/agent.js');
    let asked = 0;
    const got = await AGENT_NODE.execute({
      node: { id: 'a', type: 'agent', config: { agentToolSet: 'chat' } },
      question: 'Build a site',
      vars: { character: 'jarvis' },
      inputs: [],
      outgoing: [],
      callModel: async () => {
        asked++;
        return '{"answer": "own loop"}';
      },
      choose: () => {},
      progress: () => {},
      decide: async () => ({}) as never,
      generateImage: async () => [],
      attach: () => {},
      services: { chatAgent: async (o: { toolSet?: string; character?: string; task: string }) => (o.toolSet === 'chat' && o.character === 'jarvis' ? `chat agent did: ${o.task}` : undefined) },
    } as unknown as Parameters<typeof AGENT_NODE.execute>[0]);
    expect(got).toBe('chat agent did: Build a site');
    expect(asked).toBe(0);
  });
});

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const post = (url: string, payload: Record<string, unknown>) => app.inject({ method: 'POST', url, headers: bearer(), payload });
const sse = (body: string) =>
  body
    .split('\n\n')
    .map((b) => b.trim())
    .filter((b) => b.startsWith('data: ') && b !== 'data: [DONE]')
    .map((b) => JSON.parse(b.slice(6)) as Record<string, unknown> & { type: string });

describe('R187 point 2: a HiveBot chat takes pictures and files, like the own chats', () => {
  it('pictures and chat files go along with a message, are stored with it, and reach the agent; the files list works', async () => {
    useFake('Got it.');
    const first = await post('/api/hivebot/chats/message', { device: 'pc-r187', kind: 'pc', character: 'jarvis', text: 'Hello, start a talk', mode: 'agent' });
    const chatId = (sse(first.body).find((e) => e.type === 'chat') as unknown as { chatId: string }).chatId;
    const up = await post(`/api/hivebot/chats/${chatId}/files`, { name: 'notes.txt', data: Buffer.from('cat facts').toString('base64') });
    expect(up.statusCode).toBe(200);
    const file = up.json() as { path: string; name: string };
    expect(file.path.startsWith(`chats/${chatId}/files/`)).toBe(true);
    const res = await post('/api/hivebot/chats/message', { device: 'pc-r187', chatId, character: 'jarvis', text: 'Use these', mode: 'auto', images: [PNG], files: [file] });
    expect(res.statusCode).toBe(200);
    const head = sse(res.body).find((e) => e.type === 'chat') as unknown as { mode: string };
    // auto + something sent along = the agent (the talk model can't see pictures).
    expect(head.mode).toBe('agent');
    const got = (await app.inject({ method: 'GET', url: `/api/hivebot/chats/${chatId}`, headers: bearer() })).json() as { messages: { role: string; text: string; meta?: { images?: string[]; files?: { path: string }[] } }[] };
    const user = got.messages.filter((m) => m.role === 'user').pop()!;
    expect(user.meta?.images?.[0]).toMatch(new RegExp(`^chats/${chatId}/`));
    expect(user.meta?.files?.[0].path).toBe(file.path);
    const list = (await app.inject({ method: 'GET', url: `/api/hivebot/chats/${chatId}/files`, headers: bearer() })).json() as { files: { path: string }[]; count: number };
    expect(list.files.some((f) => f.path === file.path)).toBe(true);
    // A locked caller does not see an unlocked chat's files; a file of another chat is refused.
    expect((await app.inject({ method: 'GET', url: `/api/hivebot/chats/${chatId}/files?locked=true`, headers: bearer() })).statusCode).toBe(403);
    expect((await post('/api/hivebot/chats/message', { device: 'pc-r187', chatId, text: 'x', files: [{ path: 'chats/other/files/a.txt' }] })).statusCode).toBe(400);
    // Deleting puts the chat in the bin with its files; only deleting it for good there removes them.
    expect((await app.inject({ method: 'DELETE', url: `/api/hivebot/chats/${chatId}`, headers: bearer() })).statusCode).toBe(200);
    const { listChatFolder } = await import('../src/services/chatFolder.js');
    expect(listChatFolder(chatId).length).toBeGreaterThan(0);
    expect((await app.inject({ method: 'DELETE', url: `/api/hivebot/bin/${chatId}`, headers: bearer() })).statusCode).toBe(200);
    expect(listChatFolder(chatId)).toHaveLength(0);
  });

  it('a guest talk takes no pictures or files, and links are never fetched', async () => {
    useFake();
    const guest = await post('/api/hivebot/chats/message', { device: 'pc-guest', guest: true, text: 'Look', images: [PNG] });
    expect(guest.statusCode).toBe(403);
    const link = await post('/api/hivebot/chats/message', { device: 'pc-link', text: 'Look at this', images: ['http://127.0.0.1:1/x.png'], mode: 'talk' });
    expect(link.statusCode).toBe(200);
  });
});
