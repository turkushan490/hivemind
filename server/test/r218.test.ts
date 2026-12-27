import type { Chat, ChatAttachment, ChatEvent, ChatModelSettings, ChatTurnMessage } from '@hivemind/shared';
import { CHAT_WORKS } from '@hivemind/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AgentTool, ChatAgentDeps } from '../src/agent/chatAgent.js';
import { bearer, testApp } from './helpers.js';

/** R218: every chat is an agent; the old presets are "/" ways of working on top of it. */

let app: FastifyInstance;
let db: Awaited<ReturnType<typeof testApp>>['db'];
let agent: typeof import('../src/agent/chatAgent.js');
let SETTINGS: ChatModelSettings;

const api = (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: bearer('w1'), ...(payload !== undefined && { payload: payload as Record<string, unknown> }) });

beforeAll(async () => {
  ({ app, db } = await testApp('r218', [['w1', 'user']]));
  agent = await import('../src/agent/chatAgent.js');
  const { DEFAULT_CHAT_MODEL_SETTINGS } = await import('../src/agent/chatModelSettings.js');
  SETTINGS = {
    ...DEFAULT_CHAT_MODEL_SETTINGS,
    locked: { easy: 'p/easy', normal: 'p/normal', hard: 'p/hard' },
    unlocked: { easy: 'p/easy', normal: 'p/normal', hard: 'p/hard' },
    planner: { locked: 'p/plan', unlocked: 'p/plan' },
    supervisor: { ...DEFAULT_CHAT_MODEL_SETTINGS.supervisor!, enabled: false },
  };
});
afterAll(() => app?.close());

const now = new Date().toISOString();
const msg = (text: string): ChatTurnMessage => ({ id: `m-${Math.random()}`, role: 'user', text, createdAt: now });
const tools = (): AgentTool[] =>
  ['create_project', 'list_projects', 'make_workflow'].map((name) => ({ def: { type: 'function', function: { name, parameters: { type: 'object', properties: {} } } }, label: () => name, run: async () => ({ text: 'ok' }) }));

/** One turn; returns the system prompt and tool names the answering model got. */
async function turn(chat: Chat, text: string, plan = '{"level":"normal","action":"answer","intents":["project"]}') {
  const seen: { system: string; tools: string[] }[] = [];
  const stream: ChatAgentDeps['stream'] = async function* (_o, _m, req) {
    const sys = String(req.messages[0]?.content ?? '');
    if (sys.startsWith('You plan ONE turn')) yield { type: 'token', text: plan };
    else if (sys.startsWith("You check an assistant's answer")) yield { type: 'token', text: '{"ok":true,"problems":[]}' };
    else {
      seen.push({ system: sys, tools: (req.tools ?? []).map((t) => t.function.name) });
      yield { type: 'token', text: 'Done.' };
    }
    yield { type: 'done' };
  };
  const out: ChatEvent[] = [];
  for await (const ev of agent.chatAgentTurn({ ownerId: 'w1', chat, history: [], message: msg(text), attachments: chat.attachments, signal: new AbortController().signal }, { settings: () => SETTINGS, stream, tools })) out.push(ev);
  return seen[0];
}

describe('new chat = agent', () => {
  it('POST /api/chats without a preset, with an old one or a made-up one makes an agent chat', async () => {
    for (const body of [{}, { preset: 'chat' }, { preset: 'prompt' }, { preset: 'builder' }, { preset: 'bogus' }]) {
      const c = (await api('POST', '/api/chats', body)).json() as Chat;
      expect(c.preset, JSON.stringify(body)).toBe('agent');
      expect((db.prepare('SELECT preset FROM chats WHERE id = ?').get(c.id) as { preset: string }).preset).toBe('agent');
    }
  });
});

describe('an existing chat with an old preset runs as the agent', () => {
  it('is read as agent; the row itself is not rewritten', async () => {
    const c = (await api('POST', '/api/chats', {})).json() as Chat;
    db.prepare("UPDATE chats SET preset = 'chat' WHERE id = ?").run(c.id);
    const back = ((await api('GET', `/api/chats/${c.id}`)).json() as { chat: Chat }).chat;
    expect(back.preset).toBe('agent');
    expect(((await api('GET', '/api/chats')).json() as { chats: Chat[] }).chats.find((x) => x.id === c.id)?.preset).toBe('agent');
    expect((db.prepare('SELECT preset FROM chats WHERE id = ?').get(c.id) as { preset: string }).preset).toBe('chat');
  });

  it("an old 'chat' preset chat gets every tool and the agent note (no 'Chat mode' limit)", async () => {
    const old: Chat = { id: 'old-chat', title: 'T', lock: 'locked', preset: 'chat', attachments: [], artifacts: [], createdAt: now, updatedAt: now };
    // Under the old 'Chat' preset this message (no project words) hid create_project.
    const r = await turn(old, 'go ahead with it');
    expect(r.tools).toContain('create_project');
    expect(r.system).toContain('Mode: Agent.');
    expect(r.system).not.toContain('Mode: Chat.');
    expect(r.system).not.toContain('Only use tools the user has attached');
  });
});

describe('ways of working', () => {
  it('each one reaches the system prompt, on top of the agent', async () => {
    expect(CHAT_WORKS.map((w) => w.id)).toEqual(['prompt', 'picturePrompt', 'skillMaker', 'builder']);
    for (const w of CHAT_WORKS) {
      const chat: Chat = { id: `w-${w.id}`, title: 'T', lock: 'locked', preset: 'agent', attachments: [{ kind: 'work', id: w.id, name: w.label }], artifacts: [], createdAt: now, updatedAt: now };
      const r = await turn(chat, 'hello', '{"level":"normal","action":"answer","intents":["answer"]}');
      expect(r.system, w.id).toContain(`Way of working: ${w.label}. ${w.note}`);
      expect(r.system).toContain('Mode: Agent.');
    }
    const plain: Chat = { id: 'w-none', title: 'T', lock: 'locked', preset: 'agent', attachments: [], artifacts: [], createdAt: now, updatedAt: now };
    expect((await turn(plain, 'hello', '{"level":"normal","action":"answer","intents":["answer"]}')).system).not.toContain('Way of working:');
  });

  it('the server refuses an unknown one, keeps one at a time, and goes together with a mode and Plan', async () => {
    const c = (await api('POST', '/api/chats', {})).json() as Chat;
    const patch = (attachments: ChatAttachment[]) => api('PATCH', `/api/chats/${c.id}`, { attachments });
    const bad = await patch([{ kind: 'work', id: 'poem', name: 'Poem' }]);
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toMatch(/Not a way of working: poem/);
    expect((await patch([{ kind: 'behavior', id: 'nope', name: 'x' }])).statusCode).toBe(400);
    const ok = await patch([
      { kind: 'work', id: 'prompt', name: 'Prompt' },
      { kind: 'mode', id: 'deep', name: 'Deep thinking' },
      { kind: 'behavior', id: 'plan', name: 'Plan first' },
      { kind: 'work', id: 'builder', name: 'Builder' },
    ]);
    expect(ok.statusCode).toBe(200);
    expect((ok.json() as Chat).attachments).toEqual([
      { kind: 'mode', id: 'deep', name: 'Deep thinking' },
      { kind: 'behavior', id: 'plan', name: 'Plan first' },
      { kind: 'work', id: 'builder', name: 'Builder' },
    ]);
  });
});
