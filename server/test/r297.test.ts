// R297: "make me a workflow" makes one the first time, a HiveBot chat finds what it made, and an answer that made
// nothing is never shown or closed as done.
import type { CanvasGraph, Chat, ChatEvent, HiveBotEvent } from '@hivemind/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AgentTool, ChatAgentDeps } from '../src/agent/chatAgent.js';
import { chain, node, testApp } from './helpers.js';

let app: FastifyInstance;
let db: Awaited<ReturnType<typeof testApp>>['db'];
let wt: typeof import('../src/agent/workflowTools.js');
let jobs: typeof import('../src/services/robotJobs.js');
let runs: typeof import('../src/events/runs.js');
let agent: typeof import('../src/agent/chatAgent.js');

const admin = { id: 'u1', username: 'user_u1', role: 'admin' as const };
const M = { providerId: 'p', model: 'm' };
const poem = (think?: boolean): CanvasGraph =>
  chain(node('q', 'input'), node('w', 'llm', { model: M }, 'Write'), node('t', 'llm', { model: M, ...(think !== undefined && { think }) }, 'Translate'), node('out', 'output'));
const TASK = 'Take a topic, write a poem of four lines about it, then translate that poem to Dutch';

let designs: string[] = [];
let next: CanvasGraph | undefined;
const design = async (x: { message: string }) => (designs.push(x.message), { id: 'd', name: 'Poem', reply: 'Writes a poem and translates it.', ok: true, note: 'validated', graph: next ?? poem() });
/** A real run whose model never answers, until the test ends it. */
let hang = new AbortController();
const startJob = async (x: { user: { id: string }; row: { id: string; graph: string }; question: string }) => {
  const runId = runs.startRun({
    ownerId: x.user.id,
    canvasId: x.row.id,
    graph: JSON.parse(x.row.graph) as CanvasGraph,
    question: x.question,
    resolve: () => new Promise((_, no) => hang.signal.addEventListener('abort', () => no(new Error('gone')))),
  });
  return { jobId: jobs.createJob({ runId, ownerId: x.user.id, canvasId: x.row.id, title: x.question.slice(0, 60) }), runId };
};
const tools = (o: Partial<Parameters<typeof wt.workflowTools>[0]> = {}) =>
  wt.workflowTools({ user: admin, chatId: 'hb-1', kind: 'hivebot', unlocked: () => true, model: 'p/m', designWorkflow: design as never, chatTitle: 'Talk', ...o }, { waitMs: 0, startJob: startJob as never });
type Result = Awaited<ReturnType<AgentTool['run']>>;
const run = async (t: AgentTool[], name: string, args: Record<string, unknown>): Promise<Result> => {
  try {
    return await t.find((x) => x.def.function.name === name)!.run(args, new AbortController().signal);
  } catch (e) {
    return { text: `ERROR ${(e as Error).message}`, failed: true };
  }
};
const named = (name: string) => db.prepare('SELECT id, hidden, graph FROM canvases WHERE name = ?').all(name) as { id: string; hidden: number; graph: string }[];
const put = (id: string, name: string) => db.prepare("INSERT INTO canvases (id, owner_id, name, description, graph, shared, hidden, updated_at) VALUES (?, 'u1', ?, 'mine', ?, 0, 0, datetime('now'))").run(id, name, JSON.stringify(poem()));

beforeAll(async () => {
  ({ app, db } = await testApp('r297'));
  wt = await import('../src/agent/workflowTools.js');
  jobs = await import('../src/services/robotJobs.js');
  runs = await import('../src/events/runs.js');
  agent = await import('../src/agent/chatAgent.js');
});
afterAll(() => (hang.abort(), app.close()));
beforeEach(() => {
  hang.abort();
  hang = new AbortController();
  db.prepare('DELETE FROM canvases').run();
  db.prepare('DELETE FROM chat_jobs').run();
  designs = [];
  next = undefined;
  put('wf-site', 'Site test');
});

describe('make_workflow', () => {
  it('makes it in one call with a saved "Site test" in the list', async () => {
    const r = await run(tools(), 'make_workflow', { task: TASK, name: 'Poem test' });
    expect(r.artifact).toMatchObject({ kind: 'workflow', name: 'Poem test' });
    expect(r.nothing).toBeFalsy();
    expect(named('Poem test')).toHaveLength(1);
  });
  it('the same name: nothing made, both choices, a free name; new: true makes that one and leaves the old', async () => {
    put('wf-poem', 'poem-test');
    const old = named('poem-test')[0].graph;
    const r = await run(tools(), 'make_workflow', { task: TASK, name: 'Poem test' });
    expect(r).toMatchObject({ nothing: true });
    expect(r.text).toMatch(/^NOTHING WAS MADE YET/);
    expect(r.text).toContain('run_workflow with workflow "wf-poem"');
    expect(r.text).toMatch(/new: true/);
    expect(designs).toEqual([]);
    put('wf-poem2', 'Poem test');
    expect((await run(tools(), 'make_workflow', { task: TASK, name: 'Poem test' })).text).toContain('saved as "Poem test 2"');
    expect((await run(tools(), 'make_workflow', { task: TASK, name: 'Poem test', new: true })).text).toContain('Saved workflow as "Poem test 2"');
    expect(named('poem-test')[0].graph).toBe(old);
  });
  it('a placeholder, no input or run: false only saves it and says how to run it', async () => {
    for (const [i, x] of [{ question: '{{topic}} - the subject of the poem' }, { question: '<topic>', run: true }, { items: ['{{topic}}'] }, {}, { question: 'the sea', run: false }].entries()) {
      const r = await run(tools(), 'make_workflow', { task: `${TASK} ${i}`, name: `Poem ${i}`, ...x });
      expect(r.text).toContain(`Saved workflow as "Poem ${i}" (id `);
      expect(r.text).toMatch(/not run.*run_workflow with workflow "/);
      expect(r.event).toMatchObject({ status: 'made' });
    }
    expect(db.prepare('SELECT COUNT(*) AS n FROM chat_jobs').get()).toEqual({ n: 0 });
  });
  it('R329: run: true with the text of the message forgotten waits for that text, instead of a run on nothing', async () => {
    const text = 'The harbour of Rotterdam is the largest of Europe.';
    const r = await run(tools({ now: `Make a workflow that shortens a text and run it once with this text: "${text}"` }), 'make_workflow', { task: TASK, name: 'Short', run: true });
    expect(r.text).toContain('did NOT run yet');
    expect(r.text).toContain(text);
    expect(db.prepare('SELECT COUNT(*) AS n FROM chat_jobs').get()).toEqual({ n: 0 });
    await run(tools({ now: 'Make a poem workflow and run it' }), 'make_workflow', { task: 'Write a poem about rain', name: 'Rain', run: true });
    expect(db.prepare('SELECT COUNT(*) AS n FROM chat_jobs').get()).toEqual({ n: 1 });
  });
  it.each([{ question: 'The text to summarize' }, { task: `${TASK} Text: "The harbour of Rotterdam is the largest of Europe."` }])('R334: a stand-in, or the text only inside the task, is no input (%j)', async (args) => {
    const r = await run(tools({ now: 'Make it and run it once with this text: "The harbour of Rotterdam is the largest of Europe."' }), 'make_workflow', { task: TASK, name: 'Short', run: true, ...args });
    expect(r.text).toContain('did NOT run yet');
  });
  it('writing blocks do not think, unless the designer said so', async () => {
    next = poem(true);
    await run(tools(), 'make_workflow', { task: TASK, name: 'Poem test' });
    const g = JSON.parse(named('Poem test')[0].graph) as CanvasGraph;
    expect(g.nodes.filter((n) => n.type === 'llm').map((n) => n.config.think)).toEqual([false, true]);
    expect(designs[0]).toContain('"think": false');
    const { toGraph, toBuilderCanvas } = await import('../src/builder/index.js');
    const m = [{ providerId: 'p', model: 'm', sizeBytes: 5e9 }] as never;
    const { graph } = toGraph({ nodes: [{ id: 'q', type: 'input' }, { id: 'a', type: 'llm', model: 'p|m', think: false }, { id: 'b', type: 'llm', model: 'p|m' }, { id: 'out', type: 'output' }], edges: [['q', 'a'], ['a', 'b'], ['b', 'out']] }, m);
    expect(graph.nodes.map((n) => n.config.think)).toEqual([undefined, false, undefined, undefined]);
    expect(toBuilderCanvas(graph).nodes[1].think).toBe(false);
  });
});

describe('a HiveBot chat of the owner finds what it made', () => {
  it('make, list, status, run; a second make while it runs is no second workflow', async () => {
    const t = tools();
    const made = await run(t, 'make_workflow', { task: TASK, name: 'Poem test', question: 'the sea' });
    const id = named('Poem test')[0].id;
    expect(named('Poem test')[0].hidden).toBe(0);
    expect(made.text).toContain(`Saved workflow as "Poem test" (id ${id}`);
    expect(made.text).toMatch(/running now as background job job_.*comes into this chat by itself.*do not make/);
    const list = await run(t, 'list_workflows', { query: 'Poem' });
    expect(list.text).toMatch(new RegExp(`^.*\\n- Poem test \\(id ${id}.*made in this chat, running now as job job_`));
    expect((await run(t, 'list_workflows', { query: 'nothing like it' })).text).toContain('- Poem test');
    const job = (made.event as { id: string }).id;
    expect((await run(t, 'workflow_status', { job })).text).toMatch(/status: (running|queued)/);
    expect((await run(t, 'workflow_status', {})).text).toContain(job);
    for (const x of [{ task: TASK }, { task: 'Poem in Dutch', name: 'Poem Test', new: true }]) {
      const again = await run(t, 'make_workflow', x);
      expect(again).toMatchObject({ nothing: true });
      expect(again.text).toMatch(/already made "Poem test".*running now as job/);
    }
    expect(named('Poem test 2')).toEqual([]);
    expect((await run(t, 'run_workflow', { workflow: 'Poem test', question: 'rain' })).text).toContain('running now');
  });
  it('an unlocked normal chat still saves hidden, and a HiveBot chat does not see that one', async () => {
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('user:u1:unlocked', ?)").run(String(Date.now()));
    const mine = tools({ kind: 'chat', chatId: 'c-u' });
    await run(mine, 'make_workflow', { task: TASK, name: 'Private poem' });
    expect(named('Private poem')[0].hidden).toBe(1);
    expect((await run(mine, 'list_workflows', { query: 'private' })).text).toContain('Private poem');
    expect((await run(tools(), 'list_workflows', {})).text).not.toContain('Private poem');
  });
  it('a guest talk gets no tools at all, whatever it asks', async () => {
    await run(tools(), 'make_workflow', { task: TASK, name: 'Poem test' });
    const turn = await import('../src/services/hivebotTurn.js');
    const store = await import('../src/services/hivebotChatStore.js');
    const seen: string[] = [];
    let offered = 0;
    const settings = { locked: { easy: 'p/a', normal: 'p/a', hard: 'p/a' }, unlocked: { easy: 'p/a', normal: 'p/a', hard: 'p/a' }, planner: { locked: 'p/plan', unlocked: 'p/plan' } };
    const stream: ChatAgentDeps['stream'] = async function* (_o, _m, req) {
      seen.push(JSON.stringify(req));
      yield { type: 'token', text: 'I can not do that here.' };
      yield { type: 'done', inputTokens: 1 };
    };
    turn.setHiveBotDeps(() => ({ settings: () => settings, stream, tools: () => (offered++, tools()) }) as never, async () => true);
    try {
      const { chat } = store.chatForMessage('u1', { device: 'd1', kind: 'pc', guest: true, firstText: 'Hi' });
      const ev: HiveBotEvent[] = [];
      await turn.hivebotMessage({ caller: { ownerId: 'u1', locked: true }, chat, isNew: false, text: 'List the workflows', mode: 'agent', send: (e) => ev.push(e) });
      expect(offered).toBe(0);
      expect(JSON.stringify([seen, ev])).not.toContain('Poem test');
    } finally {
      turn.setHiveBotDeps();
    }
  });
});

describe('a call that did nothing is not done', () => {
  const tool = (name: string, r: () => Result): AgentTool => ({ def: { type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {} } } }, label: () => `Doing ${name}`, run: async () => r() });
  async function go(calls: number, t: AgentTool[]) {
    let n = 0;
    const heard: string[] = [];
    const stream: ChatAgentDeps['stream'] = async function* (_o, _id, req) {
      const s = String(req.messages[0].content);
      if (s.startsWith('You plan ONE turn')) yield { type: 'token', text: JSON.stringify({ level: 'normal', action: 'answer', intents: ['project'], why: 'x' }) };
      else if (s.startsWith("You check an assistant's")) yield { type: 'token', text: '{"ok":true}' };
      else {
        const last = req.messages.filter((m) => m.role === 'tool').at(-1);
        if (last) heard.push(String(last.content));
        if (++n <= calls) yield { type: 'tool_call', index: 0, id: `c${n}`, name: t[0].def.function.name, arguments: '{}' };
        else yield { type: 'token', text: 'That is all.' };
      }
      yield { type: 'done', inputTokens: 10 };
    };
    const chat = { id: 'c1', title: 'T', lock: 'locked', preset: 'agent', attachments: [], artifacts: [], createdAt: '', updatedAt: '' } as Chat;
    const three = { easy: 'p/a', normal: 'p/a', hard: 'p/a' };
    const evs: ChatEvent[] = [];
    for await (const e of agent.chatAgentTurn(
      { ownerId: 'u1', chat, history: [], message: { id: `m${calls}`, role: 'user', text: 'Make me a workflow called "Poem test" please', createdAt: '' }, attachments: [], signal: new AbortController().signal } as never,
      { settings: () => ({ locked: three, unlocked: three, planner: { locked: 'p/plan', unlocked: 'p/plan' } }), stream, tools: () => t } as never,
    ))
      evs.push(e);
    return { evs, heard, rows: evs.filter((e): e is Extract<ChatEvent, { type: 'tool' }> => e.type === 'tool' && e.status !== 'start') };
  }
  it('no ✓, and the same call again runs; three without progress stop with a true reason', async () => {
    let ran = 0;
    const r = await go(9, [tool('make_workflow', () => (ran++, { text: 'NOTHING WAS MADE YET.', nothing: true }))]);
    expect(ran).toBeGreaterThanOrEqual(3);
    expect(ran).toBeLessThan(9);
    expect(r.rows.every((e) => e.nothing)).toBe(true);
    const said = JSON.stringify(r.evs);
    expect(r.heard.join('\n')).not.toMatch(/already did exactly|path is closed/);
    expect(said).not.toMatch(/already done, so nothing/);
    expect(said).toMatch(/each time nothing was made or changed/);
  });
  it('a really repeated call is still refused', async () => {
    let ran = 0;
    const r = await go(3, [tool('make_workflow', () => (ran++, { text: 'Saved.' }))]);
    expect(ran).toBe(2);
    expect(r.heard.join('\n')).toMatch(/You already did exactly this/);
    expect(r.rows.some((e) => e.nothing)).toBe(false);
  });
  it('a repeated call that failed is refused as failed, not as done', async () => {
    const r = await go(3, [tool('run_workflow', () => ({ text: 'No workflow "x".', failed: true }))]);
    expect(r.heard.join('\n')).toMatch(/exactly this call failed before/);
    expect(JSON.stringify(r.evs)).not.toMatch(/already done, so nothing/);
  });
  it('a question to the owner is not a done step', async () => {
    db.prepare('UPDATE canvases SET graph = ? WHERE id = ?').run(JSON.stringify(chain(node('q', 'input'), node('d', 'discord', { body: 'x' }), node('out', 'output'))), 'wf-site');
    expect(await run(tools(), 'run_workflow', { workflow: 'Site test', question: 'go' })).toMatchObject({ nothing: true, event: { type: 'ask' } });
    // Made and saved, only its run is asked first: that is something.
    next = JSON.parse(db.prepare('SELECT graph FROM canvases WHERE id = ?').get('wf-site')!.graph as string) as CanvasGraph;
    expect(await run(tools(), 'make_workflow', { task: 'Post the news', name: 'News', question: 'today' })).toMatchObject({ nothing: false, event: { type: 'ask' } });
  });
});

describe('R299: the same run again', () => {
  it('says that another run does not repair it, and tells about a model that is gone', async () => {
    const quick = async (x: { user: { id: string }; row: { id: string; graph: string }; question: string }) => {
      const runId = runs.startRun({ ownerId: x.user.id, canvasId: x.row.id, graph: chain(node('q', 'input'), node('t', 'template', { prompt: 'hi' }), node('out', 'output')), question: x.question, resolve: () => new Promise(() => undefined) });
      return { jobId: jobs.createJob({ runId, ownerId: x.user.id, canvasId: x.row.id, title: x.question }), runId };
    };
    const t = wt.workflowTools({ user: admin, chatId: 'hb-1', kind: 'hivebot', unlocked: () => true, model: 'p/m', workflowTrouble: async () => ['the model p/gone is not there any more'] }, { waitMs: 10_000, startJob: quick as never });
    const go = (question: string) => run(t, 'run_workflow', { workflow: 'Site test', question });
    const first = await go('snow');
    expect(first.text).toMatch(/p\/gone is not there/);
    expect(first.text).not.toMatch(/exactly this before/);
    expect((await go('snow')).text).toMatch(/exactly this before/);
    expect((await go('rain')).text).not.toMatch(/exactly this before/);
  });
});

describe('R301: a word about pictures is no order for pictures', () => {
  it.each([
    ['Okay, I want you to make a workflow in the chat for looking at Nidoking images and then making plain text out of it what describing the image.', false],
    ['based on the number 7 image, if you want, I can give you some images too. Wait, let me give you some images that you can base it on.', false],
    ['Make a 3D model out of these images', false],
    ['make 10 images of a dragon', true],
    ['make a 3D render of a cat', true],
    ['Can you give me 5 pictures of a red fox?', true],
    ['I want you to draw a nice picture of a cat', true],
    ['make a website with 3 pictures', true],
    ['Make a workflow for me. Also make a picture of a cat.', true],
  ])('%s → %s', (t, yes) => expect(agent.asksForPictures(t)).toBe(yes));
});
