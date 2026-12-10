import type { FastifyInstance } from 'fastify';
import { beforeAll, describe, expect, it } from 'vitest';
import { bearer, testApp } from './helpers.js';
import type { AgentTool } from '../src/agent/chatAgent.js';

let app: FastifyInstance;
let mem: typeof import('../src/services/chatMemory.js');
let agent: typeof import('../src/agent/chatAgent.js');
let deps: typeof import('../src/agent/chatAgentDeps.js');

beforeAll(async () => {
  ({ app } = await testApp('chatmem'));
  mem = await import('../src/services/chatMemory.js');
  agent = await import('../src/agent/chatAgent.js');
  deps = await import('../src/agent/chatAgentDeps.js');
});

const sig = new AbortController().signal;
const tool = (list: AgentTool[], name: string) => list.find((t) => t.def.function.name === name)!;

describe('chat memory', () => {
  it('one fact per file + an index; a locked chat sees only locked facts, an unlocked chat both', () => {
    mem.saveFact('m1', 'locked', { name: 'User name', description: 'what to call them', body: 'Call them Sam.' });
    mem.saveFact('m1', 'unlocked', { name: 'Picture taste', body: 'Likes dark fantasy pictures.' });
    expect(mem.memoryIndex('m1', 'locked')).toBe('- user-name.md: User name — what to call them');
    expect(mem.memoryIndex('m1', 'unlocked').split('\n')).toEqual(['- picture-taste.md (unlocked): Picture taste', '- user-name.md (locked): User name — what to call them']);
    expect(mem.readFact('m1', 'locked', 'user-name.md')!.body).toBe('Call them Sam.');
    expect(() => mem.readFact('m1', 'locked', '../x.md')).toThrow(/Bad memory file/);
  });

  it('the agent reads, saves and forgets in its own spaces only', async () => {
    const cm = deps.defaultChatDeps().chatMemory!;
    const locked = agent.memoryTools(cm, 'm2', 'locked');
    const unlocked = agent.memoryTools(cm, 'm2', 'unlocked');
    expect((await tool(unlocked, 'memory_save').run({ name: 'Secret', fact: 'unlocked only' }, sig)).text).toMatch(/secret\.md/);
    expect((await tool(locked, 'memory_read').run({ file: 'secret.md' }, sig)).text).toBe('There is no such memory.');
    expect((await tool(unlocked, 'memory_read').run({ file: 'secret.md' }, sig)).text).toMatch(/unlocked only/);
    await tool(locked, 'memory_save').run({ name: 'Make a picture', description: 'meaning', fact: '"make a picture" = ComfyUI' }, sig);
    expect((await tool(unlocked, 'memory_read').run({ file: 'make-a-picture.md' }, sig)).text).toMatch(/ComfyUI/);
    expect((await tool(locked, 'memory_forget').run({ file: 'secret.md' }, sig)).text).toBe('There is no such memory.');
    expect(mem.listFacts('m2', 'unlocked')).toHaveLength(1);
  });

  it('the nightly tidy merges the same fact into the newest one', async () => {
    mem.saveFact('m3', 'locked', { name: 'Name', body: 'Sam\nLives in Utrecht' });
    await new Promise((r) => setTimeout(r, 20));
    mem.saveFact('m3', 'locked', { name: 'User name', body: 'Sam' });
    mem.saveFact('m3', 'locked', { name: 'name', file: 'name-2.md', body: 'Sam' });
    expect(mem.tidySpace('m3', 'locked')).toBeGreaterThanOrEqual(1);
    const left = mem.listFacts('m3', 'locked');
    expect(left.some((f) => /Utrecht/.test(f.body))).toBe(true);
    expect(left.filter((f) => /^Sam$/m.test(f.body)).length).toBe(1);
  });

  it('the page API: locked facts for you; the unlocked ones only in unlock mode', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/chat-memory', headers: bearer(), payload: { space: 'locked', name: 'Food', body: 'Likes pizza' } });
    expect(res.statusCode, res.body).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/chat-memory?space=locked', headers: bearer() })).json().facts[0].name).toBe('Food');
    expect((await app.inject({ method: 'GET', url: '/api/chat-memory?space=unlocked', headers: bearer() })).statusCode).toBe(403);
    expect((await app.inject({ method: 'DELETE', url: '/api/chat-memory/locked/food.md', headers: bearer() })).json()).toEqual({ ok: true });
  });

  it('the chat sees its memory index at the start of every turn', async () => {
    const reqs: string[] = [];
    const d = {
      settings: () => ({ locked: { easy: 'p/e', normal: 'p/n', hard: 'p/h' }, unlocked: { easy: 'p/e', normal: 'p/n', hard: 'p/h' }, planner: { locked: 'p/plan', unlocked: 'p/plan' } }) as never,
      chatMemory: deps.defaultChatDeps().chatMemory,
      stream: async function* (_o: string, id: string, req: { messages: { content: unknown }[] }) {
        if (id !== 'p/plan') reqs.push(String(req.messages[0].content));
        yield { type: 'token' as const, text: id === 'p/plan' ? '{"level":"normal","action":"answer"}' : 'hi Sam' };
        yield { type: 'done' as const };
      },
    };
    const now = new Date().toISOString();
    for await (const _ of agent.chatAgentTurn({ ownerId: 'm1', chat: { id: 'c', title: 't', lock: 'locked', preset: 'agent', attachments: [], artifacts: [], createdAt: now, updatedAt: now }, history: [], message: { id: 'x', role: 'user', text: 'hello', createdAt: now }, attachments: [], signal: sig }, d as never)) void _;
    expect(reqs[0]).toMatch(/CHAT MEMORY[\s\S]*user-name\.md: User name/);
    expect(reqs[0]).not.toMatch(/picture-taste/);
  });
});
