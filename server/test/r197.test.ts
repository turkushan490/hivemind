// R197: the chat uses workflows by itself. make_workflow is offered without the word "workflow", makes + checks (one
// repair round) + saves + runs in one call with a fake builder, runs over a list with a For each, shows saved ones that
// may fit first, keeps acting blocks asked first, has limits, Stop stops the run, and hidden/locked rules hold.
import type { CanvasGraph } from '@hivemind/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { chain, node, testApp } from './helpers.js';

let app: FastifyInstance;
let db: Awaited<ReturnType<typeof testApp>>['db'];
let wt: typeof import('../src/agent/workflowTools.js');
let jobsMod: typeof import('../src/services/robotJobs.js');

const admin = { id: 'u1', username: 'user_u1', role: 'admin' as const };
const sig = () => new AbortController().signal;
const M = { providerId: 'p', model: 'm' };
const plain = (): CanvasGraph => chain(node('q', 'input'), node('a', 'llm', { model: M }, 'Write page'), node('out', 'output'));
const looped = (max = 999): CanvasGraph => chain(node('q', 'input'), node('each', 'foreach', { maxItems: max }), node('a', 'llm', { model: M }, 'Write page'), node('all', 'collect'), node('out', 'output'));

type Tools = ReturnType<typeof import('../src/agent/workflowTools.js').workflowTools>;
type Result = Awaited<ReturnType<Tools[number]['run']>>;
const run = async (tools: Tools, name: string, args: Record<string, unknown>, signal = sig()): Promise<Result> => {
  const t = tools.find((x) => x.def.function.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  try {
    return await t.run(args, signal);
  } catch (e) {
    return { text: `ERROR ${(e as Error).message}`, failed: true };
  }
};

let started: { row: string; question: string }[] = [];
let designs: { message: string; current?: CanvasGraph }[] = [];
let next: CanvasGraph[] = [];
const design = async (x: { message: string; current?: CanvasGraph }) => {
  designs.push({ message: x.message, ...(x.current && { current: x.current }) });
  const graph = next.shift();
  return { id: 'd', name: 'Page maker', reply: 'Writes one page per item.', ok: true, note: 'validated', ...(graph && { graph }) };
};
let n = 0;
const deps = {
  waitMs: 0,
  startJob: async (x: { user: { id: string }; row: { id: string }; question: string }) => {
    started.push({ row: x.row.id, question: x.question });
    const runId = `run-r197-${++n}`;
    return { jobId: jobsMod.createJob({ runId, ownerId: x.user.id, canvasId: x.row.id, title: x.question.slice(0, 60) }), runId };
  },
};
const tools = (o: Partial<Parameters<typeof import('../src/agent/workflowTools.js').workflowTools>[0]> = {}, d: Record<string, unknown> = {}) =>
  wt.workflowTools({ user: admin, chatId: 'chat-a', kind: 'chat', unlocked: () => false, model: 'p/m', designWorkflow: design as never, chatTitle: 'My site', ...o }, { ...deps, ...d });
const canvas = (id: string) => db.prepare('SELECT name, description, folder, hidden, graph FROM canvases WHERE id = ?').get(id) as { name: string; description: string; folder: string; hidden: number; graph: string };
const idOf = (r: Result) => (r.artifact as { id: string }).id;

beforeAll(async () => {
  ({ app, db } = await testApp('r197'));
  wt = await import('../src/agent/workflowTools.js');
  jobsMod = await import('../src/services/robotJobs.js');
  const put = (id: string, name: string, hidden = 0) =>
    db.prepare("INSERT INTO canvases (id, owner_id, name, description, graph, shared, hidden, updated_at) VALUES (?, 'u1', ?, 'mine', ?, 0, ?, datetime('now'))").run(id, name, JSON.stringify(plain()), hidden);
  put('wf-own', 'Newsletter maker');
  put('wf-hidden', 'Secret gallery', 1);
});
afterAll(() => app.close());
beforeEach(() => {
  wt.clearPending();
  started = [];
  designs = [];
  next = [];
});

describe('the AI decides by itself', () => {
  it('a Chat turn that builds is offered make_workflow without saying "workflow"; a plain answer is not', async () => {
    const { chatPresetTools } = await import('../src/agent/chatAgent.js');
    expect(chatPresetTools('chat', 'Build the five pages of my website: home, about, contact, blog, shop')!('make_workflow')).toBe(true);
    expect(chatPresetTools('chat', 'Make 4 pictures of a red fox')!('make_workflow')).toBe(true);
    expect(chatPresetTools('chat', 'What is the capital of France?')!('make_workflow')).toBe(false);
    // Agent and other presets: every tool, the AI picks.
    expect(chatPresetTools('agent', 'anything')).toBeUndefined();
  });
  it('the description says when it pays off and when not, and the workflow tools stay small', () => {
    const t = tools();
    const make = t.find((x) => x.def.function.name === 'make_workflow')!;
    expect(make.def.function.description).toMatch(/several things/);
    expect(make.def.function.description).toMatch(/Not for one answer, one picture or one small edit/);
    const size = JSON.stringify(t.filter((x) => x.def.function.name !== 'home').map((x) => x.def)).length;
    console.log(`workflow tool definitions: ${size} characters`);
    expect(size).toBeLessThan(5200);
  });
});

describe('make + run in one go', () => {
  it('the live card is sent when the run starts, not when it is over', async () => {
    next = [plain()];
    const seen: { type: string; status?: string; runId?: string }[] = [];
    let atStart = 0;
    await run(tools({ onEvent: (e) => { seen.push(e as never); atStart = started.length; } }), 'make_workflow', { task: 'Write a poem about rain', name: 'Rain poem', new: true });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ type: 'workflow', status: 'running', runId: expect.any(String) });
    expect(atStart).toBe(1);
  });
  it('builds, saves in "From chat" with the chat it came from, runs it and gives the card', async () => {
    next = [plain()];
    const r = await run(tools(), 'make_workflow', { task: 'Write a short poem about the sea', name: 'Sea poem', new: true });
    expect(designs).toHaveLength(1);
    expect(started).toHaveLength(1);
    expect(started[0].question).toBe('Write a short poem about the sea');
    const c = canvas(idOf(r));
    expect(c.name).toBe('Sea poem');
    expect(c.folder).toBe('From chat');
    expect(c.description).toContain('Made in the chat "My site" (chat chat-a)');
    expect(c.hidden).toBe(0);
    expect(r.event).toMatchObject({ type: 'workflow', canvasId: idOf(r), runId: expect.stringMatching(/^run-r197-/) });
    expect(r.text).toMatch(/Saved workflow "Sea poem"/);
  });
  it('a bad first design gets one repair round with the problems; still bad = nothing saved', async () => {
    const bad = () => chain(node('q', 'input'), node('w', 'runWorkflow', { canvas: 'x' }), node('out', 'output'));
    next = [bad(), plain()];
    const r = await run(tools(), 'make_workflow', { task: 'Make a page', new: true });
    expect(designs).toHaveLength(2);
    expect(designs[1].message).toMatch(/Fix these problems.*may not start other workflows/);
    expect(designs[1].current).toBeDefined();
    expect(r.artifact).toBeDefined();
    expect(started).toHaveLength(1);
    next = [bad(), bad()];
    designs = [];
    const before = (db.prepare('SELECT COUNT(*) AS n FROM canvases').get() as { n: number }).n;
    const r2 = await run(tools(), 'make_workflow', { task: 'Make a page', new: true });
    expect(designs).toHaveLength(2);
    expect(r2.failed).toBe(true);
    expect(r2.text).toMatch(/Nothing was saved/);
    expect((db.prepare('SELECT COUNT(*) AS n FROM canvases').get() as { n: number }).n).toBe(before);
  });
  it('a list of items runs over the list (one per line, For each asked for, its items capped)', async () => {
    next = [looped()];
    const items = ['index.html', 'about.html', 'contact.html', 'blog.html', 'shop.html'];
    const r = await run(tools(), 'make_workflow', { task: 'Write one HTML page', items, new: true });
    expect(designs[0].message).toMatch(/For each block/);
    expect(started[0].question).toBe(items.join('\n'));
    const g = JSON.parse(canvas(idOf(r)).graph) as CanvasGraph;
    expect(g.nodes.find((x) => x.type === 'foreach')!.config.maxItems).toBe(wt.CHAT_WF_LIMITS.maxItems);
  });
  it('first shows saved workflows that may fit (never changes them), then makes a new one when asked', async () => {
    next = [plain()];
    const r = await run(tools(), 'make_workflow', { task: 'Write the newsletter for this week' });
    expect(r.text).toMatch(/may fit:\n- Newsletter maker \(id wf-own\)/);
    expect(started).toEqual([]);
    expect(designs).toEqual([]);
    expect(canvas('wf-own').graph).toBe(JSON.stringify(plain()));
    // One made in this chat is offered again next time.
    const made = await run(tools(), 'make_workflow', { task: 'Write the newsletter for this week', name: 'Weekly letter', new: true });
    expect(made.artifact).toBeDefined();
    const again = await run(tools(), 'make_workflow', { task: 'something else entirely' });
    expect(again.text).toContain('Weekly letter');
  });
});

describe('limits and confirmations', () => {
  it('at most 3 makes per answer, at most 30 items, too many blocks found', async () => {
    const t = tools({ chatId: 'chat-limits' });
    for (let i = 0; i < 3; i++) {
      next = [plain()];
      expect((await run(t, 'make_workflow', { task: `job ${i}`, name: `Job ${i}`, new: true })).artifact).toBeDefined();
    }
    expect((await run(t, 'make_workflow', { task: 'one more', new: true })).text).toMatch(/at most 3 workflows per answer/);
    expect((await run(tools(), 'make_workflow', { task: 'x', items: Array.from({ length: 31 }, (_, i) => `p${i}`), new: true })).text).toMatch(/at most 30 per run/);
    const big: CanvasGraph = chain(node('q', 'input'), ...Array.from({ length: 30 }, (_, i) => node(`t${i}`, 'template', { prompt: 'x' })), node('out', 'output'));
    expect(await wt.chatGraphProblems(big)).toEqual([expect.stringMatching(/32 blocks; at most 25/)]);
  });
  it('a made workflow that acts outside HiveMind is saved but asked first before it runs', async () => {
    next = [chain(node('q', 'input'), node('a', 'llm', { model: M }), node('d', 'discord', { body: '{{input}}' }), node('out', 'output'))];
    const r = await run(tools(), 'make_workflow', { task: 'Post the news to Discord', name: 'News poster', new: true });
    expect(started).toEqual([]);
    expect(r.event).toMatchObject({ type: 'ask' });
    expect(r.text).toMatch(/Then call run_workflow with workflow "/);
  });
});

describe('Stop and hidden rules', () => {
  it('Stop in the chat while it still runs here stops the job', async () => {
    // A real run whose model only gives up once the chat is stopped.
    next = [plain()];
    const ac = new AbortController();
    const { startRun } = await import('../src/events/runs.js');
    const startJob = async (x: { user: { id: string }; row: { id: string; graph: string }; question: string }) => {
      const runId = startRun({
        ownerId: x.user.id,
        canvasId: x.row.id,
        graph: JSON.parse(x.row.graph) as CanvasGraph,
        question: x.question,
        resolve: () => (ac.signal.aborted ? Promise.reject(new Error('gone')) : new Promise((_, no) => ac.signal.addEventListener('abort', () => setTimeout(() => no(new Error('gone')), 900)))),
      });
      return { jobId: jobsMod.createJob({ runId, ownerId: x.user.id, canvasId: x.row.id, title: 'Long job' }), runId };
    };
    setTimeout(() => ac.abort(), 400);
    const r = await run(tools({}, { waitMs: 30_000, startJob }), 'make_workflow', { task: 'A long job', name: 'Long job', new: true }, ac.signal);
    expect(r.text).toMatch(/Stopped "Long job"/);
    const job = jobsMod.getJob('u1', (r.event as { id: string }).id)!;
    for (let i = 0; i < 40 && !['cancelled', 'failed'].includes(jobsMod.jobView(job).status); i++) await new Promise((res) => setTimeout(res, 50));
    expect(['cancelled', 'failed']).toContain(jobsMod.jobView(job).status);
  });
  it('made in an unlocked chat = hidden; a HiveBot chat is never shown hidden workflows as "may fit"', async () => {
    next = [plain()];
    const r = await run(tools({ unlocked: () => true }), 'make_workflow', { task: 'Private notes', name: 'Private notes', new: true });
    expect(canvas(idOf(r)).hidden).toBe(1);
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('user:u1:unlocked', ?)").run(String(Date.now()));
    const hb = await run(tools({ kind: 'hivebot', unlocked: () => true, chatId: 'hb-1' }), 'make_workflow', { task: 'Make a secret gallery of private notes' });
    expect(hb.text).not.toContain('Secret gallery');
    expect(hb.text).not.toContain('Private notes');
  });
});
