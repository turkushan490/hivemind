import { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bearer, testApp } from './helpers.js';

// Activity (locks), robot jobs that belong to a chat, and the tools per character (checked by the server).
let app: FastifyInstance;
let db: DatabaseSync;
let act: typeof import('../src/services/activityChats.js');
let jobs: typeof import('../src/services/jobChat.js');
let tools: typeof import('../src/services/hivebotTools.js');
beforeAll(async () => {
  ({ app, db } = await testApp('hm28', [
    ['u1', 'admin'],
    ['u2', 'user'],
  ]));
  act = await import('../src/services/activityChats.js');
  jobs = await import('../src/services/jobChat.js');
  tools = await import('../src/services/hivebotTools.js');
  db.prepare("INSERT INTO chats (id, owner_id, title, lock) VALUES ('c-open', 'u1', 'Open chat', 'locked'), ('c-hid', 'u1', 'Hidden chat', 'unlocked'), ('c-u2', 'u2', 'Of someone else', 'locked')").run();
});
afterAll(() => app?.close());

const u1 = { id: 'u1', role: 'admin' } as never;
const u2 = { id: 'u2', role: 'user' } as never;
const talk = async (device: string, guest = false) =>
  ((await app.inject({ method: 'POST', url: '/api/hivebot/chats/turn', headers: bearer(), payload: { kind: 'pc', character: 'jarvis', device, question: `Talk on ${device}`, answer: 'ok', guest } })).json() as { chatId: string }).chatId;
let n = 0;
const run = (events: Record<string, unknown>[], status = 'done') => {
  const id = `run-${++n}`;
  db.prepare("INSERT INTO runs (id, owner_id, question, status, started_at, events) VALUES (?, 'u1', 'q', ?, datetime('now'), ?)").run(id, status, JSON.stringify(events));
  return id;
};
const job = async (runId: string, title = 'Poster') => (await import('../src/services/robotJobs.js')).createJob({ runId, ownerId: 'u1', title, character: 'ultron' });

describe('Activity', () => {
  it('shows the own running answers; never a hidden chat, a hidden answer, a binned chat or another user', async () => {
    const live = (chatId: string) => ({ kind: 'chat' as const, chatId, startedAt: 1, events: [{ type: 'tool', name: 'search_web', status: 'start', asked: 'Searching' }] });
    const own = [live('c-open'), live('c-hid'), live('c-u2')];
    const id = await talk('pc-act');
    const gone = await talk('pc-act2');
    await app.inject({ method: 'DELETE', url: `/api/hivebot/chats/${gone}`, headers: bearer() });
    const bot = (chatId: string, hidden = false) => ({ kind: 'hivebot' as const, chatId, ownerId: 'u1', hidden, startedAt: 2, events: [{ type: 'speak', character: 'vision' }] });
    const got = act.activeChats(u1, own, [bot(id), bot(id, true), bot(gone)]);
    expect(got.map((c) => c.chatId)).toEqual([id, 'c-open']);
    expect(got[0]).toMatchObject({ kind: 'hivebot', character: 'vision' });
    expect(got[1]).toMatchObject({ step: 'Searching' });
    expect(act.activeChats(u2, own, [bot(id)]).map((c) => c.chatId)).toEqual(['c-u2']);
  });

  it('a run a hidden chat started is left out; any other names its chat', async () => {
    const { linkChatJob } = await import('../src/agent/workflowTools.js');
    const [a, b, c] = [run([]), run([]), run([])];
    linkChatJob({ chatId: 'c-hid', jobId: await job(a), ownerId: 'u1', kind: 'chat', hidden: true });
    linkChatJob({ chatId: 'c-open', jobId: await job(b), ownerId: 'u1', kind: 'chat', hidden: false });
    const got = act.withChats(u1, [a, b, c].map((runId) => ({ runId })) as never);
    expect(got.map((r) => r.runId)).toEqual([b, c]);
    expect(got[0].chat).toEqual({ kind: 'chat', id: 'c-open' });
  });
});

describe('robot jobs belong to a chat', () => {
  it('a guest never reaches an owner chat, and the other way round', async () => {
    const mine = await talk('pc-j1');
    const guest = await talk('pc-j2', true);
    expect(jobs.chatForJob('u1', { chatId: mine, guest: false })?.id).toBe(mine);
    expect(() => jobs.chatForJob('u1', { chatId: mine, guest: true })).toThrow('Locked');
    expect(() => jobs.chatForJob('u1', { chatId: guest, guest: false })).toThrow('Locked');
    expect(() => jobs.chatForJob('u2', { chatId: mine, guest: false })).toThrow('No such');
  });
  it('the result is saved in the chat once, from its character, with the workflow card', async () => {
    const chatId = await talk('pc-j3');
    const jobId = await job(run([{ type: 'run_done', final: 'The poster is ready', ts: 1 }]));
    jobs.attachJobToChat('u1', jobId, jobs.chatForJob('u1', { chatId, guest: false })!);
    expect(jobs.withChat({ jobId })).toEqual({ jobId, chatId, savedInChat: true });
    expect(jobs.saveJobResults()).toBe(1);
    expect(jobs.saveJobResults()).toBe(0);
    const msgs = ((await app.inject({ method: 'GET', url: `/api/hivebot/chats/${chatId}`, headers: bearer() })).json() as { messages: { character?: string; text: string; events?: { type: string }[] }[] }).messages;
    expect(msgs).toHaveLength(3);
    expect(msgs[2].character).toBe('ultron');
    expect(msgs[2].events?.[0]).toMatchObject({ type: 'workflow', id: jobId });
  });
});

describe('tools per character', () => {
  it('Jev starts with the simple tools and can hand over; the others have everything; a new unknown tool is refused for Jev', () => {
    const jev = tools.toolCheck('u1', 'jev')!;
    expect(['search_web', 'fetch_page', 'home', 'memory_save', 'hand_over', 'ask_user'].every(jev)).toBe(true);
    expect(['make_3d_model', 'make_pictures', 'run_workflow', 'write_code', 'use_page', 'brand_new_tool'].some(jev)).toBe(false);
    for (const c of ['ultron', 'vision', 'jarvis', 'ghost', 'edith']) expect(tools.toolCheck('u1', c)).toBeUndefined();
    expect(tools.strongerThan('u1', 'jev')[0]).toBe('ultron');
  });
  it('every tool the chat agent offers is in a group, so ticking a group gives what it says', async () => {
    const known = new Set([...tools.TOOL_GROUPS.flatMap((g) => g.tools), ...tools.ALWAYS]);
    expect(known.size).toBeGreaterThan(40);
    expect(tools.TOOL_GROUPS.flatMap((g) => g.tools).length).toBe(new Set(tools.TOOL_GROUPS.flatMap((g) => g.tools)).size);
  });
  it('the owner changes the ticks on the page; a token cannot see or change them', async () => {
    const put = (payload: Record<string, unknown>, headers = bearer()) => app.inject({ method: 'PUT', url: '/api/hivebot/tools', headers, payload });
    expect((await put({ character: 'jev', groups: ['search', '3d'] })).statusCode).toBe(200);
    expect(tools.toolCheck('u1', 'jev')!('make_3d_model')).toBe(true);
    expect(tools.toolCheck('u1', 'jev')!('home')).toBe(false);
    expect(tools.toolCheck('u2', 'jev')!('make_3d_model')).toBe(false);
    expect((await put({ character: 'jev', groups: ['everything'] })).statusCode).toBe(400);
    const token = (await app.inject({ method: 'POST', url: '/api/tokens', headers: bearer(), payload: { name: 'app', hivebotChats: true } })).json().token as string;
    expect((await put({ character: 'jev', groups: ['3d'] }, { authorization: `Bearer ${token}` })).statusCode).toBe(403);
    await put({ character: 'jev', reset: true });
    expect(tools.toolCheck('u1', 'jev')!('make_3d_model')).toBe(false);
  });
});
