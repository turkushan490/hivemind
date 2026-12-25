// R181 (C3): workflow tools in chats — hidden workflows never exist for a HiveBot chat or a locked chat, asked first
// before acting / changing, backup and undo, HiveBot's own workflows can't be changed, jobs a chat started, home only
// unlocked, and /api/chat-jobs closed for limited tokens.
import type { CanvasGraph } from '@hivemind/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { bearer, node, testApp } from './helpers.js';

let app: FastifyInstance;
let db: Awaited<ReturnType<typeof testApp>>['db'];
let wt: typeof import('../src/agent/workflowTools.js');
let jobsMod: typeof import('../src/services/robotJobs.js');

const admin = { id: 'u1', username: 'user_u1', role: 'admin' as const };
const sig = new AbortController().signal;
const g = (...types: string[]): CanvasGraph => ({ nodes: [node('in', 'input'), ...types.map((t, i) => node(`n${i}`, t as never)), node('out', 'output')], edges: [] });
const put = (id: string, name: string, graph: CanvasGraph, o: { hidden?: boolean; owner?: string; shared?: boolean; description?: string } = {}) =>
  db
    .prepare("INSERT INTO canvases (id, owner_id, name, description, graph, shared, hidden, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))")
    .run(id, o.owner ?? 'u1', name, o.description ?? null, JSON.stringify(graph), o.shared ? 1 : 0, o.hidden ? 1 : 0);

type Tools = ReturnType<typeof import('../src/agent/workflowTools.js').workflowTools>;
const tool = (tools: Tools, name: string) => {
  const t = tools.find((x) => x.def.function.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
};
const run = async (tools: Tools, name: string, args: Record<string, unknown>) => {
  try {
    return await tool(tools, name).run(args, sig);
  } catch (e) {
    return { text: `ERROR ${(e as Error).message}`, failed: true };
  }
};

let started: { row: string; question: string; vars: Record<string, string> }[] = [];
let n = 0;
const deps = {
  waitMs: 0,
  startJob: async (x: { user: { id: string }; row: { id: string }; question: string; vars: Record<string, string> }) => {
    started.push({ row: x.row.id, question: x.question, vars: x.vars });
    const runId = `run-${++n}`;
    const jobId = jobsMod.createJob({ runId, ownerId: x.user.id, canvasId: x.row.id, title: x.question });
    return { jobId, runId };
  },
};
const tools = (o: Partial<Parameters<typeof import('../src/agent/workflowTools.js').workflowTools>[0]> = {}, d: Record<string, unknown> = {}) =>
  wt.workflowTools({ user: admin, chatId: 'c1', kind: 'chat', unlocked: () => false, ...o }, { ...deps, ...d });

beforeAll(async () => {
  ({ app, db } = await testApp('r181', [
    ['u1', 'admin'],
    ['u2', 'user'],
  ]));
  wt = await import('../src/agent/workflowTools.js');
  jobsMod = await import('../src/services/robotJobs.js');
  put('wf-cats', 'Cat page', g('llm'), { description: 'Makes a page about cats' });
  put('wf-secret', 'Secret diary', g('llm'), { hidden: true, description: 'private' });
  put('wf-post', 'Post to Discord', g('llm', 'discord'));
  put('hivebot-talk-ultron', 'HiveBot talk Ultron', g('llm'));
  put('hivebot-ws-ultron-x', 'Ultron workspace thing', g('llm'));
  put('wf-other', 'Other user flow', g('llm'), { owner: 'u2' });
  put('wf-vars', 'Weather', { nodes: [node('in', 'input'), node('a', 'llm', { prompt: 'Weather in {{vars.city}} on {{ vars.day }}' }), node('out', 'output')], edges: [] });
});
afterAll(() => app.close());
beforeEach(() => {
  wt.clearPending();
  started = [];
});

describe('what a chat may see', () => {
  it('a HiveBot chat never sees hidden workflows, even unlocked and with unlock mode on', async () => {
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('user:u1:unlocked', ?)").run(String(Date.now()));
    const t = tools({ kind: 'hivebot', unlocked: () => true });
    const list = await run(t, 'list_workflows', {});
    expect(list.text).toContain('Cat page');
    expect(list.text).not.toContain('Secret');
    expect(list.text).not.toContain('wf-secret');
    // A hidden one answers exactly like a name that does not exist (only the typed name comes back).
    for (const name of ['wf-secret', 'Secret diary', 'secret']) {
      const r = await run(t, 'run_workflow', { workflow: name, question: 'x' });
      const none = await run(t, 'run_workflow', { workflow: name.replace(/secret/i, 'nothing'), question: 'x' });
      expect(r.text.replace(name, '#')).toBe(none.text.replace(name.replace(/secret/i, 'nothing'), '#'));
      expect((await run(t, 'change_workflow', { workflow: name })).text).not.toContain('diary');
    }
    expect(started).toEqual([]);
  });
  it('a locked normal chat does not see hidden ones; an unlocked chat does only while unlock mode is on', async () => {
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('user:u1:unlocked', ?)").run(String(Date.now()));
    expect((await run(tools(), 'list_workflows', {})).text).not.toContain('Secret');
    expect((await run(tools({ unlocked: () => true }), 'list_workflows', {})).text).toContain('Secret diary');
    // Unlock mode off: an unlocked chat no longer sees it either.
    db.prepare("UPDATE settings SET value = '0' WHERE key = 'user:u1:unlocked'").run();
    expect((await run(tools({ unlocked: () => true }), 'list_workflows', {})).text).not.toContain('Secret');
  });
  it("other users' workflows are not there; the values a workflow reads are listed", async () => {
    const r = await run(tools(), 'list_workflows', {});
    expect(r.text).not.toContain('Other user flow');
    expect((await run(tools(), 'list_workflows', { query: 'weather' })).text).toMatch(/values: city, day/);
  });
  it('a limited token sees only its canvases', async () => {
    const t = wt.workflowTools({ user: { ...admin, scope: { canvases: ['wf-cats'], memory: [] } } as never, chatId: 'c1', kind: 'hivebot', unlocked: () => true }, deps);
    const r = await run(t, 'list_workflows', {});
    expect(r.text).toContain('Cat page');
    expect(r.text).not.toContain('Discord');
  });
});

describe('running', () => {
  it('runs a plain workflow at once with the values, and the chat remembers the job', async () => {
    const t = tools();
    const r = await run(t, 'run_workflow', { workflow: 'Weather', question: 'go', values: { city: 'Paris', 'bad key!': 'x' } });
    expect(started).toEqual([{ row: 'wf-vars', question: 'go', vars: { city: 'Paris' } }]);
    expect(r.text).toMatch(/job_/);
    expect(wt.chatJobIds('u1', 'c1', 'chat', false).length).toBe(1);
    expect(wt.chatJobIds('u1', 'c1', 'hivebot', false).length).toBe(0);
  });
  it('asks first before a workflow that posts, and runs only after the exact button', async () => {
    const r1 = await run(tools(), 'run_workflow', { workflow: 'Post to Discord', question: 'hi' });
    expect(started).toEqual([]);
    expect((r1 as { event?: { type: string; buttons: string[] } }).event).toMatchObject({ type: 'ask', buttons: ['Run Post to Discord', "Don't run it"] });
    // Another message is no yes.
    await run(tools({ now: 'yes please' }), 'run_workflow', { workflow: 'Post to Discord', question: 'hi' });
    expect(started).toEqual([]);
    await run(tools({ now: 'Run Post to Discord' }), 'run_workflow', { workflow: 'Post to Discord', question: 'hi' });
    expect(started.length).toBe(1);
    // Used up: the next run asks again.
    await run(tools({ now: 'Run Post to Discord' }), 'run_workflow', { workflow: 'Post to Discord', question: 'hi' });
    expect(started.length).toBe(1);
  });
  it('a button pressed in another chat is no yes here', async () => {
    await run(tools({ chatId: 'cA' }), 'run_workflow', { workflow: 'Post to Discord', question: 'hi' });
    await run(tools({ chatId: 'cB', now: 'Run Post to Discord' }), 'run_workflow', { workflow: 'Post to Discord', question: 'hi' });
    expect(started).toEqual([]);
  });
});

describe('jobs', () => {
  it('status and control only reach the own jobs; a job of a hidden workflow does not exist for HiveBot', async () => {
    const own = jobsMod.createJob({ runId: 'r-own', ownerId: 'u1', canvasId: 'wf-cats', title: 't' });
    const hid = jobsMod.createJob({ runId: 'r-hid', ownerId: 'u1', canvasId: 'wf-secret', title: 'secret title' });
    const other = jobsMod.createJob({ runId: 'r-oth', ownerId: 'u2', canvasId: 'wf-other', title: 'other' });
    const hb = tools({ kind: 'hivebot', unlocked: () => true });
    expect((await run(hb, 'workflow_status', { job: own })).text).toContain(own);
    const h = await run(hb, 'workflow_status', { job: hid });
    expect(h.text).not.toContain('secret');
    expect(h.failed).toBe(true);
    expect((await run(hb, 'control_workflow', { job: hid, action: 'stop' })).failed).toBe(true);
    expect((await run(hb, 'control_workflow', { job: other, action: 'stop' })).failed).toBe(true);
    expect((await run(hb, 'workflow_status', { job: 'job_guess' })).failed).toBe(true);
  });
  it('a job started by an unlocked chat is not shown in a locked one', async () => {
    await run(tools({ chatId: 'cu', unlocked: () => true }), 'run_workflow', { workflow: 'Cat page', question: 'private thing' });
    const jobId = wt.chatJobIds('u1', 'cu', 'chat', true)[0];
    expect(wt.chatJobIds('u1', 'cu', 'chat', false)).toEqual([]);
    expect((await run(tools({ chatId: 'cu' }), 'workflow_status', { job: jobId })).failed).toBe(true);
  });
});

describe('changing', () => {
  const design = async (x: { current?: CanvasGraph }) => ({ id: 'd', name: 'n', reply: 'ok', ok: true, note: '', graph: { nodes: [...(x.current?.nodes ?? []), node('extra', 'llm', {}, 'Extra step')], edges: [] } });
  it('shows the difference, asks first, keeps a backup, and undo puts it back', async () => {
    const t = () => tools({ model: 'm', designWorkflow: design as never });
    const before = (db.prepare('SELECT graph FROM canvases WHERE id = ?').get('wf-cats') as { graph: string }).graph;
    const ask = await run(t(), 'change_workflow', { workflow: 'Cat page', change: 'add a step' });
    expect((ask as { event?: { question: string } }).event?.question).toContain('+ new block Extra step');
    expect((db.prepare('SELECT graph FROM canvases WHERE id = ?').get('wf-cats') as { graph: string }).graph).toBe(before);
    await run(tools({ model: 'm', designWorkflow: design as never, now: 'Save the change to Cat page' }), 'change_workflow', { workflow: 'Cat page' });
    const after = (db.prepare('SELECT graph FROM canvases WHERE id = ?').get('wf-cats') as { graph: string }).graph;
    expect(after).toContain('Extra step');
    expect(db.prepare('SELECT COUNT(*) AS n FROM canvas_backups WHERE canvas_id = ?').get('wf-cats')).toMatchObject({ n: 1 });
    await run(t(), 'change_workflow', { workflow: 'Cat page', action: 'undo' });
    await run(tools({ model: 'm', designWorkflow: design as never, now: 'Undo Cat page' }), 'change_workflow', { workflow: 'Cat page', action: 'undo' });
    expect((db.prepare('SELECT graph FROM canvases WHERE id = ?').get('wf-cats') as { graph: string }).graph).toBe(before);
  });
  it("HiveBot's own workflows and shared ones can't be changed; its workspaces can", async () => {
    const t = tools({ model: 'm', designWorkflow: design as never });
    expect((await run(t, 'change_workflow', { workflow: 'hivebot-talk-ultron', change: 'x' })).text).toMatch(/HiveBot's own/);
    expect((await run(t, 'change_workflow', { workflow: 'hivebot-ws-ultron-x', change: 'x' })).text).toContain('Change the workflow');
    put('wf-shared', 'Shared by two', g('llm'), { owner: 'u2', shared: true });
    expect((await run(t, 'change_workflow', { workflow: 'wf-shared', change: 'x' })).text).toMatch(/someone else/);
  });
});

describe('home', () => {
  it('only in an unlocked chat, checked again at every call; locks are asked first', async () => {
    expect(tools().some((x) => x.def.function.name === 'home')).toBe(false);
    let unlocked = true;
    const calls: string[] = [];
    const homeCall = async (x: { path: string }) => (calls.push(x.path), x.path === '/api/states' ? [{ entity_id: 'light.kitchen', state: 'off', attributes: { friendly_name: 'Kitchen' } }] : {});
    const t = tools({ kind: 'hivebot', unlocked: () => unlocked }, { homeCall });
    expect((await run(t, 'home', { action: 'list', query: 'kitchen' })).text).toContain('light.kitchen');
    await run(t, 'home', { action: 'call', service: 'lock.unlock', entity_id: 'lock.front' });
    expect(calls).not.toContain('/api/services/lock/unlock');
    unlocked = false;
    expect((await run(t, 'home', { action: 'call', service: 'light.turn_on', entity_id: 'light.kitchen' })).failed).toBe(true);
    expect(calls).not.toContain('/api/services/light/turn_on');
  });
  it('not for a user who is not an admin, nor for a token', () => {
    expect(wt.workflowTools({ user: { id: 'u2', username: 'b', role: 'user' } as never, chatId: 'c', kind: 'chat', unlocked: () => true }, deps).some((x) => x.def.function.name === 'home')).toBe(false);
    expect(wt.workflowTools({ user: { ...admin, tokenId: 't' } as never, chatId: 'c', kind: 'chat', unlocked: () => true }, deps).some((x) => x.def.function.name === 'home')).toBe(false);
  });
});

describe('/api/chat-jobs', () => {
  it("lists only the owner's jobs of that chat and refuses limited tokens", async () => {
    await run(tools({ chatId: 'c-api' }), 'run_workflow', { workflow: 'Cat page', question: 'q' });
    const r = await app.inject({ method: 'GET', url: '/api/chat-jobs/chat/c-api', headers: bearer('u1') });
    expect(r.statusCode).toBe(200);
    expect((r.json() as { jobs: unknown[] }).jobs.length).toBe(1);
    const r2 = await app.inject({ method: 'GET', url: '/api/chat-jobs/chat/c-api', headers: bearer('u2') });
    expect((r2.json() as { jobs: unknown[] }).jobs.length).toBe(0);
    db.prepare("UPDATE api_tokens SET scope = ? WHERE id = 't-u1'").run(JSON.stringify({ canvases: ['*'], memory: [] }));
    const r3 = await app.inject({ method: 'GET', url: '/api/chat-jobs/chat/c-api', headers: bearer('u1') });
    expect(r3.statusCode).toBe(403);
    db.prepare("UPDATE api_tokens SET scope = NULL WHERE id = 't-u1'").run();
    expect((await app.inject({ method: 'GET', url: '/api/chat-jobs/x/c-api', headers: bearer('u1') })).statusCode).toBe(400);
  });
});

describe('graphDiff', () => {
  it('names new, removed and changed blocks', () => {
    const a = g('llm');
    const b: CanvasGraph = { nodes: [a.nodes[0], { ...a.nodes[1], config: { prompt: 'new' } }, node('z', 'search')], edges: [{ id: 'e', source: 'in', target: 'z' }] };
    const d = wt.graphDiff(a, b).join('\n');
    expect(d).toMatch(/\+ new block search/);
    expect(d).toMatch(/- removed block output/);
    expect(d).toMatch(/prompt changed/);
    expect(d).toMatch(/connections: 1 new/);
  });
});

describe('what acts outside is asked first, also when it is hidden inside something', () => {
  const g = (...nodes: { id: string; type: string; config?: unknown }[]) => ({ nodes, edges: [] }) as unknown as Parameters<typeof wt.actingBlocks>[0];
  it('a workflow that runs another one: looked up, loops end, unknown ones count as acting', () => {
    const all: Record<string, ReturnType<typeof g>> = {
      quiet: g({ id: 'a', type: 'llm' }),
      loud: g({ id: 'a', type: 'discord' }),
      deep: g({ id: 'a', type: 'callWorkflow', config: { canvas: 'loud' } }),
      loop: g({ id: 'a', type: 'callWorkflow', config: { canvas: 'loop' } }),
    };
    const other = (id: string) => (all[id] ? { id, graph: all[id] } : undefined);
    const of = (canvas: string) => wt.actingBlocks(g({ id: 'x', type: 'runWorkflow', config: { canvas } }), other).length;
    expect([of('quiet'), of('loud'), of('deep'), of('loop'), of('{{vars.which}}'), of('gone'), of('')]).toEqual([0, 1, 1, 0, 1, 1, 1]);
  });
  it('the yes is for the question the owner saw; a device hidden in data is refused; no device = asked', async () => {
    const calls: unknown[] = [];
    const t = (now?: string) => tools({ chatId: 'cSafe', unlocked: () => true, ...(now && { now }) }, { homeCall: async (c: unknown) => (calls.push(c), []) });
    expect(await run(t(), 'home', { action: 'call', service: 'homeassistant.turn_on', data: { entity_id: 'lock.front' } })).toMatchObject({ failed: true, text: expect.stringMatching(/entity_id/) });
    expect(((await run(t(), 'home', { action: 'call', service: 'homeassistant.restart' })) as { event?: unknown }).event).toMatchObject({ type: 'ask' });
    expect(((await run(t(), 'home', { action: 'call', service: 'script.turn_on', entity_id: 'script.open_door' })) as { event?: unknown }).event).toMatchObject({ type: 'ask' });
    expect(calls).toHaveLength(0);
    await run(t(), 'home', { action: 'call', service: 'light.turn_on', entity_id: 'light.desk' });
    expect(calls).toHaveLength(1);
    // Unlocking with other data than the owner saw: the data he saw is used.
    await run(t(), 'home', { action: 'call', service: 'cover.set_cover_position', entity_id: 'cover.garage', data: { position: 5 } });
    await run(t('Yes, cover.set_cover_position cover.garage'), 'home', { action: 'call', service: 'cover.set_cover_position', entity_id: 'cover.garage', data: { position: 100 } });
    expect(calls[1]).toMatchObject({ body: { position: 5, entity_id: 'cover.garage' } });
  });
});
