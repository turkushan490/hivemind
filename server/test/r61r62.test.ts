import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Chat, ChatAttachment, ChatEvent, ChatModelSettings } from '@hivemind/shared';
import type { ChatRequest } from '../src/providers/types.js';
import { chatAgentTurn, pictureOnlyAsk, type AgentTool, type ChatAgentDeps } from '../src/agent/chatAgent.js';
import { DEFAULT_CHAT_MODEL_SETTINGS } from '../src/agent/chatModelSettings.js';
import { chatIdleSeconds } from '../src/api/chats.js';
import { beginWork, resetWorkTracker, workEnded, type WorkKind } from '../src/services/workTracker.js';
import { testApp } from './helpers.js';

const SETTINGS: ChatModelSettings = {
  ...DEFAULT_CHAT_MODEL_SETTINGS,
  locked: { easy: 'p/easy', normal: 'p/normal', hard: 'p/hard' },
  unlocked: { easy: 'p/uneasy', normal: 'p/unnormal', hard: 'p/unhard' },
  pictureReader: { locked: 'p/eye', unlocked: 'p/eye' },
  pictureChecker: { locked: 'p/eye', unlocked: 'p/eye' },
  planner: { locked: 'p/plan', unlocked: 'p/unplan' },
};
const AUTO: ChatAttachment = { kind: 'mode', id: 'auto', name: 'Auto' };
const PROJECT: ChatAttachment = { kind: 'project', id: 'p1', name: 'Nidoking' };
function chat(): Chat {
  const now = new Date().toISOString();
  return { id: 'c1', title: 'Test', lock: 'locked', preset: 'agent', attachments: [], artifacts: [], createdAt: now, updatedAt: now };
}

describe('R61: a picture ask is a picture turn', () => {
  it('sees a picture-only ask, also "for the project", but not code work', () => {
    expect(pictureOnlyAsk('Make 4 pictures of Nidoking')).toBe(true);
    expect(pictureOnlyAsk('make 4 pictures of nidoking in the reviv cloarpainting style')).toBe(true);
    expect(pictureOnlyAsk('Make 4 pictures of Nidoking for the project')).toBe(true);
    expect(pictureOnlyAsk('make a website with 4 pictures of Nidoking')).toBe(false);
    expect(pictureOnlyAsk('fix the game and make 2 pictures for the menu')).toBe(false);
    expect(pictureOnlyAsk('what is a LoRA?')).toBe(false);
  });

  it('"Make 4 pictures of Nidoking" with a project attached and earlier file work: normal (not deep/coding) and the pictures are really made', async () => {
    const reqs: { modelId: string; req: ChatRequest }[] = [];
    let step = 0;
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req) {
      reqs.push({ modelId, req });
      const sys = String(req.messages[0]?.content ?? '');
      if (sys.startsWith('You plan ONE turn')) {
        // The planner calls it hard work: the project is attached.
        yield { type: 'token', text: '{"level":"hard","action":"answer","intents":["pictures"],"why":"project work"}' };
      } else if (modelId === 'p/eye') yield { type: 'token', text: '{"ok":true,"problems":[],"seen":"one Nidoking"}' };
      else if (req.tools?.length && step++ === 0)
        yield { type: 'tool_call', index: 0, id: 'c0', name: 'make_pictures', arguments: '{"prompts":["nidoking 1","nidoking 2","nidoking 3","nidoking 4"]}' };
      else if (!req.tools?.length) yield { type: 'token', text: [1, 2, 3, 4].map((n) => '```prompt\nnidoking, cartoon style, pose ' + n + '\n```').join('\n') };
      else yield { type: 'token', text: 'Made 4 pictures of Nidoking.' };
      yield { type: 'done', outputTokens: 5 };
    };
    const made: string[] = [];
    const makeImages: ChatAgentDeps['makeImages'] = async (o) => {
      o.prompts.forEach((pr, i) => {
        made.push(pr);
        o.onImage({ path: `chats/c1/picture-${i + 1}.png`, name: `picture-${i + 1}.png`, prompt: pr });
      });
    };
    const mk: AgentTool = { def: { type: 'function', function: { name: 'make_pictures', parameters: { type: 'object', properties: {} } } }, label: () => 'Making pictures', run: async () => ({ text: 'started' }) };
    const read: AgentTool = { def: { type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: {} } } }, label: () => 'Reading', run: async () => ({ text: 'x' }) };
    const history = [
      { id: 'u0', role: 'user' as const, text: 'make a Nidoking site', createdAt: new Date().toISOString() },
      { id: 'a0', role: 'assistant' as const, text: 'Done.', createdAt: new Date().toISOString(), meta: { model: 'p/hard', level: 'hard' as const }, events: [{ type: 'tool', name: 'write_file', status: 'done' }] as ChatEvent[] },
    ];
    const evs: ChatEvent[] = [];
    for await (const ev of chatAgentTurn(
      { ownerId: 'u1', chat: chat(), history, message: { id: 'm1', role: 'user', text: 'Make 4 pictures of Nidoking, 512x512 cartoon style', createdAt: new Date().toISOString() }, attachments: [AUTO, PROJECT], signal: new AbortController().signal },
      { settings: () => SETTINGS, stream, tools: () => [mk, read], makeImages, freeGpu: async () => true, pictures: (_o, p) => p.map(() => ({ data: Buffer.from('png'), ext: 'png' })) },
    ))
      evs.push(ev);
    const model = evs.find((e) => e.type === 'model') as Extract<ChatEvent, { type: 'model' }>;
    expect(model.level).toBe('normal');
    expect(model.model).toBe('p/normal');
    expect(model.reason).not.toMatch(/coding task/);
    expect(made.length).toBeGreaterThanOrEqual(4);
  });
});

describe('R61: a picture tool turn that goes round in circles is sent to make_pictures', () => {
  it('reads the same file again and again → told to call make_pictures, and then makes them (never "stuck" with nothing)', async () => {
    let nudged = false;
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req) {
      const sys = String(req.messages[0]?.content ?? '');
      if (sys.startsWith('You plan ONE turn')) yield { type: 'token', text: '{"level":"hard","action":"answer","why":"project work"}' };
      else if (modelId === 'p/eye') yield { type: 'token', text: '{"ok":true,"problems":[],"seen":"one Nidoking"}' };
      else if (req.tools?.length) {
        nudged ||= req.messages.some((m) => m.role === 'user' && /Call make_pictures NOW/.test(String(m.content)));
        const madeAlready = req.messages.some((m) => m.role === 'tool' && m.toolName === 'make_pictures');
        if (madeAlready) yield { type: 'token', text: 'Made 4 pictures of Nidoking.' };
        else if (nudged) yield { type: 'tool_call', index: 0, id: 'mk', name: 'make_pictures', arguments: '{"prompts":["n1","n2","n3","n4"]}' };
        else yield { type: 'tool_call', index: 0, id: 'rd', name: 'read_file', arguments: '{"path":"index.html"}' };
      } else yield { type: 'token', text: 'ok' };
      yield { type: 'done', outputTokens: 5 };
    };
    let made = 0;
    const makeImages: ChatAgentDeps['makeImages'] = async (o) => {
      o.prompts.forEach((pr, i) => (made++, o.onImage({ path: `chats/c1/picture-${i + 1}.png`, name: `picture-${i + 1}.png`, prompt: pr })));
    };
    const read: AgentTool = { def: { type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: {} } } }, label: () => 'Reading', run: async () => ({ text: 'same' }) };
    const mk: AgentTool = { def: { type: 'function', function: { name: 'make_pictures', parameters: { type: 'object', properties: {} } } }, label: () => 'Making pictures', run: async () => ({ text: 'started' }) };
    const evs: ChatEvent[] = [];
    for await (const ev of chatAgentTurn(
      // "check them" makes it a tool turn (the picture-only path cannot check).
      { ownerId: 'u1', chat: chat(), history: [], message: { id: 'm1', role: 'user', text: 'Make 4 pictures of Nidoking, cartoon style, and check them', createdAt: new Date().toISOString() }, attachments: [AUTO, PROJECT], signal: new AbortController().signal },
      { settings: () => SETTINGS, stream, tools: () => [read, mk], makeImages, freeGpu: async () => true, pictures: (_o, p) => p.map(() => ({ data: Buffer.from('png'), ext: 'png' })) },
    ))
      evs.push(ev);
    expect((evs.find((e) => e.type === 'model') as Extract<ChatEvent, { type: 'model' }>).level).toBe('normal');
    expect(nudged).toBe(true);
    expect(made).toBe(4);
  });
});

describe('R62: idleSeconds resets after every kind of work', () => {
  afterEach(() => vi.useRealTimers());
  it('chat, HiveBot, /v1 and workflow runs: 0 while running, then counts up from 0 again', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 12 * 3600_000);
    resetWorkTracker(Date.now() - 12 * 3600_000);
    expect(chatIdleSeconds()).toBeGreaterThanOrEqual(12 * 3600 - 5);
    for (const kind of ['hivebot', 'v1', 'workflow'] as WorkKind[]) {
      vi.setSystemTime(Date.now() + 3600_000);
      const end = beginWork(kind);
      expect(chatIdleSeconds(), kind).toBe(0);
      vi.setSystemTime(Date.now() + 25 * 60_000);
      end();
      end(); // twice is harmless
      expect(chatIdleSeconds(), kind).toBe(0);
      vi.setSystemTime(Date.now() + 5000);
      expect(chatIdleSeconds(), kind).toBe(5);
    }
    // A chat turn's save marks the end too.
    vi.setSystemTime(Date.now() + 3600_000);
    workEnded();
    vi.setSystemTime(Date.now() + 7000);
    expect(chatIdleSeconds()).toBe(7);
  });
});

let app: FastifyInstance | undefined;
afterAll(() => app?.close());
describe('R62: /api/health says which process answered and when work last ended', () => {
  it('has startedAt, lastWorkEndedAt and the running work per kind', async () => {
    ({ app } = await testApp('r62health'));
    const h = (await app.inject({ method: 'GET', url: '/api/health' })).json();
    expect(Date.parse(h.startedAt)).toBeGreaterThan(0);
    expect(Date.parse(h.busy.lastWorkEndedAt)).toBeGreaterThan(0);
    expect(h.busy.work).toMatchObject({ hivebot: 0, v1: 0, workflow: 0 });
    expect(typeof h.pid).toBe('number');
  });
});
