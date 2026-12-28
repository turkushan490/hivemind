// R294 B: the Tools page: every tool with plain words; one that is off is not offered, not in the box and not callable.
import type { ChatEvent, ChatModelSettings, ChatTurnMessage } from '@hivemind/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AgentTool, ChatAgentDeps } from '../src/agent/chatAgent.js';
import { bearer, testApp } from './helpers.js';

let app: FastifyInstance;
let sw: typeof import('../src/agent/toolSwitch.js');
let store: typeof import('../src/services/chatStore.js');
let agent: typeof import('../src/agent/chatAgent.js');
let base: ChatModelSettings;
let user: Parameters<typeof import('../src/agent/toolSwitch.js').toolList>[0];
beforeAll(async () => {
  let db;
  ({ app, db } = await testApp('r294b', [['s1', 'user'], ['s2', 'user'], ['v1', 'viewer']]));
  [sw, store, agent] = await Promise.all([import('../src/agent/toolSwitch.js'), import('../src/services/chatStore.js'), import('../src/agent/chatAgent.js')]);
  base = (await import('../src/agent/chatModelSettings.js')).DEFAULT_CHAT_MODEL_SETTINGS;
  user = db.prepare("SELECT * FROM users WHERE id = 's1'").get() as never;
}, 60_000);
afterAll(() => app?.close());

type Row = { name: string; about: string; group: string; on: boolean; fixed?: boolean };
const rows = async (who = 's1') => ((await app.inject({ method: 'GET', url: '/api/chat-tools', headers: bearer(who) })).json() as { tools: Row[] }).tools;
const put = (name: string, payload: object, who = 's1') => app.inject({ method: 'PUT', url: `/api/chat-tools/${name}`, headers: bearer(who), payload });
const sig = () => new AbortController().signal;

describe('the list', () => {
  it('has every tool a chat really gets, once, each with a short plain text', async () => {
    const list = await rows();
    const names = list.map((r) => r.name);
    expect(new Set(names).size).toBe(names.length);
    for (const t of sw.everyTool(user)) expect(names).toContain(t.def.function.name);
    for (const r of list) expect(r.about.length, r.name).toBeGreaterThan(8);
    for (const r of list.filter((x) => x.group !== 'More')) expect(r.about.length, r.name).toBeLessThan(90);
  });
  it('switches one off and on, for this user only', async () => {
    expect((await put('weather', { on: false })).statusCode).toBe(200);
    expect((await rows()).find((r) => r.name === 'weather')?.on).toBe(false);
    expect((await rows('s2')).find((r) => r.name === 'weather')?.on).toBe(true);
    expect((await app.inject({ method: 'POST', url: '/api/chat-tools/all-on', headers: bearer('s1') })).statusCode).toBe(200);
    expect((await rows()).every((r) => r.on)).toBe(true);
  });
  it('refuses a tool that is not there, one that is always on, a wrong body and a viewer', async () => {
    expect((await put('nothing', { on: false })).statusCode).toBe(404);
    expect((await put('ask_user', { on: false })).statusCode).toBe(404);
    expect((await put('weather', { on: 'no' })).statusCode).toBe(400);
    expect((await put('weather', { on: false }, 'v1')).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/chat-tools' })).statusCode).toBe(401);
  });
});

describe('off is off', () => {
  const tool = (name: string, later = false): AgentTool & { ran: number } => {
    const t = { ran: 0, ...(later && { later: true, brief: name }), def: { type: 'function' as const, function: { name, description: name, parameters: { type: 'object', properties: {}, required: [] } } }, label: () => name, run: async () => (t.ran++, { text: `${name} ran` }) };
    return t as never;
  };
  it('in a turn: not offered, not in find_tool, and a call by name does nothing', async () => {
    const all = [tool('search_web'), tool('read_file'), tool('weather', true), tool('distance', true)];
    for (const n of ['search_web', 'weather']) sw.setTool(user, n, false);
    const m3 = { easy: 'p/m', normal: 'p/m', hard: 'p/m' };
    const steps = ['distance', 'weather', 'search_web'];
    const offered: string[] = [];
    let box = '';
    let heard = '';
    let n = 0;
    const deps = {
      settings: () => ({ ...base, locked: m3, unlocked: m3, planner: { locked: 'p/plan', unlocked: 'p/plan' }, supervisor: { ...base.supervisor, enabled: false } }) as ChatModelSettings,
      tools: () => all,
      pollMs: 5,
      stream: async function* (_o: string, model: string, req: { messages: unknown[]; json?: unknown; tools?: { function: { name: string; description: string } }[] }) {
        if (model === 'p/plan') yield { type: 'token', text: JSON.stringify({ level: 'normal', action: 'answer', intents: ['search'] }) };
        else if (req.json) yield { type: 'token', text: '{"parts":[],"facts":[]}' };
        else {
          offered.push(...(req.tools ?? []).map((t) => t.function.name));
          box ||= req.tools?.find((t) => t.function.name === 'find_tool')?.function.description ?? '';
          heard = JSON.stringify(req.messages);
          const s = req.tools ? steps[n++] : undefined;
          if (s) yield { type: 'tool_call', index: 0, id: `c${n}`, name: s, arguments: '{}' };
          else yield { type: 'token', text: 'That tool is off, so I cannot look it up.' };
        }
        yield { type: 'done', inputTokens: 10 };
      },
    } as unknown as ChatAgentDeps;
    const chat = store.createChat('s1', { title: 'Off', lock: 'locked' });
    const message = { id: 'u', role: 'user', text: 'What is the weather in Utrecht right now?', createdAt: new Date().toISOString() } as ChatTurnMessage;
    const evs: ChatEvent[] = [];
    for await (const e of agent.chatAgentTurn({ ownerId: 's1', chat, history: [], message, attachments: [], signal: sig() }, sw.withSwitches(deps, 's1'))) evs.push(e);
    expect(offered).toContain('read_file');
    expect(offered).not.toContain('search_web');
    expect(box).toContain('distance');
    expect(box).not.toContain('weather');
    expect(all.map((t) => (t as unknown as { ran: number }).ran)).toEqual([0, 0, 0, 1]);
    expect(heard).toContain('There is no tool \\"weather\\"');
    sw.allToolsOn('s1');
  });
  it('also the ways that need no tool call; and nothing changes when everything is on', () => {
    const deps = { tools: () => [], makeImages: async () => [], mesh3d: {}, designWorkflow: async () => ({}), allowTool: (n: string) => n !== 'home' } as unknown as ChatAgentDeps;
    expect(sw.withSwitches(deps, 's1')).toBe(deps);
    for (const n of ['make_pictures', 'make_3d_from_picture', 'make_workflow']) sw.setTool(user, n, false);
    const d = sw.withSwitches(deps, 's1');
    expect([d.makeImages, d.mesh3d, d.designWorkflow]).toEqual([undefined, undefined, undefined]);
    expect(['make_pictures', 'home', 'weather'].map((n) => d.allowTool!(n))).toEqual([false, false, true]);
    sw.allToolsOn('s1');
  });
});
