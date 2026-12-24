import type { CanvasGraph, RunEvent } from '@hivemind/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { bearer, chain, node, testApp } from './helpers.js';

/** H37: background jobs that start jobs, pause, ask and tell. The AI server and ComfyUI are fakes. */

let app: FastifyInstance;
let db: Awaited<ReturnType<typeof testApp>>['db'];
let runs: typeof import('../src/events/runs.js');
let jobs: typeof import('../src/services/robotJobs.js');
let notices: typeof import('../src/services/jobNotices.js');

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => T | Promise<T>, ms = 3000): Promise<NonNullable<T>> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(5)) {
    const v = await fn();
    if (v) return v as NonNullable<T>;
  }
  throw new Error(`Timed out waiting: ${JSON.stringify(jobs.listJobs('u1').slice(0, 2)).slice(0, 1500)} busy ${runs.busyRunCount()}`);
}

/** What each model answers, call after call (the last one repeats); and what it was asked. */
const script: Record<string, string[]> = {};
const asked: { model: string; last: string }[] = [];
/** While set, this model's answer waits. */
let gate: { model: string; open: Promise<void> } | undefined;
const comfy = { busy: false, free: 0, freed: 0 };
let ps: { name: string; model: string; size: number; size_vram: number }[] = [];
const GB = 1024 ** 3;

function fakeServers() {
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const u = String(url);
    const json = (x: unknown) => new Response(JSON.stringify(x), { headers: { 'content-type': 'application/json' } });
    if (u.includes(':8188')) {
      if (u.endsWith('/queue')) return json({ queue_running: comfy.busy ? [1] : [], queue_pending: [] });
      if (u.endsWith('/system_stats')) return json({ devices: [{ vram_free: comfy.free }] });
      if (u.endsWith('/free')) return comfy.freed++, json({});
      return json({});
    }
    if (u.endsWith('/api/tags')) return json({ models: ['boss', 'worker', 'tiny'].map((n) => ({ name: `${n}:latest`, model: `${n}:latest`, size: 4 * GB, details: {} })) });
    if (u.endsWith('/api/ps')) return json({ models: ps });
    if (u.endsWith('/api/show')) return json({ capabilities: ['completion'], model_info: {} });
    if (u.endsWith('/api/generate')) {
      const b = JSON.parse(String(init?.body ?? '{}')) as { model: string; keep_alive?: unknown };
      if (b.keep_alive === 0) ps = ps.filter((m) => m.model.split(':')[0] !== b.model.split(':')[0]);
      return json({ done: true });
    }
    if (u.endsWith('/api/chat')) {
      const b = JSON.parse(String(init?.body ?? '{}')) as { model: string; messages: { content: string }[] };
      b.model = b.model.replace(':latest', '');
      asked.push({ model: b.model, last: b.messages.at(-1)!.content });
      if (gate?.model === b.model) await gate.open;
      const s = script[b.model] ?? [`${b.model} says hi`];
      const text = s.length > 1 ? s.shift()! : s[0];
      return new Response(`${JSON.stringify({ message: { content: text } })}\n${JSON.stringify({ done: true })}\n`);
    }
    return new Response('not found', { status: 404 });
  });
}

const M = (model: string) => ({ providerId: 'ollama', model: `${model}:latest` });
const step = (tool: string, input: unknown = {}) => JSON.stringify({ tool, input });
const answer = (text: string) => JSON.stringify({ answer: text });
const agentGraph = (agentTools: string[], o: Record<string, unknown> = {}): CanvasGraph =>
  chain(node('q', 'input'), node('ag', 'agent', { model: M('boss'), agentTools, ...o }, 'Boss'), node('o', 'output'));
const canvas = (id: string, graph: CanvasGraph, owner = 'u1') =>
  db.prepare('INSERT INTO canvases (id, owner_id, name, graph) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET graph = excluded.graph').run(id, owner, id, JSON.stringify(graph));
const post = (url: string, payload: Record<string, unknown> = {}, who = 'u1') => app.inject({ method: 'POST', url, headers: bearer(who), payload });
const get = async (url: string, who = 'u1') => (await app.inject({ method: 'GET', url, headers: bearer(who) })).json();
async function startJob(id: string, graph: CanvasGraph, o: Record<string, unknown> = {}): Promise<string> {
  canvas(id, graph);
  const r = await post('/v1/chat/completions', { model: id, messages: [{ role: 'user', content: 'go' }], hivemind_vars: { background: true, character: 'ultron', job: id, ...o } });
  expect(r.statusCode, r.body).toBe(202);
  return r.json().jobId;
}
const view = (jobId: string) => get(`/api/robot/jobs/${jobId}`);
const status = (jobId: string, ...s: string[]) => until(async () => { const j = await view(jobId); return s.includes(j.status) ? j : undefined; });
const runOf = (jobId: string) => jobs.getJob('u1', jobId)!.run_id;
const runRow = (id: string) => db.prepare('SELECT status, checkpoint, events FROM runs WHERE id = ?').get(id) as { status: string; checkpoint: string | null; events: string | null };
/** A model whose answer waits until the returned function is called. */
function hang(model: string): () => void {
  let open!: () => void;
  gate = { model, open: new Promise<void>((r) => (open = r)) };
  return () => ((gate = undefined), open());
}

beforeAll(async () => {
  ({ app, db } = await testApp('h37', [
    ['u1', 'admin'],
    ['u2', 'admin'],
  ]));
  runs = await import('../src/events/runs.js');
  jobs = await import('../src/services/robotJobs.js');
  notices = await import('../src/services/jobNotices.js');
  const add = db.prepare('INSERT OR REPLACE INTO providers (id, preset, kind, name, base_url, local) VALUES (?, ?, ?, ?, ?, 1)');
  add.run('ollama', 'ollama', 'ollama', 'Ollama', 'http://gpu.test:11434');
  add.run('comfy', 'comfyui', 'comfyui', 'ComfyUI', 'http://gpu.test:8188');
});
beforeEach(() => {
  for (const k of Object.keys(script)) delete script[k];
  asked.length = 0;
  Object.assign(comfy, { busy: false, free: 24 * GB, freed: 0 });
  ps = [];
  fakeServers();
});
afterEach(async () => {
  for (const r of runs.activeRuns({ id: 'u1', role: 'admin' })) runs.cancelRun(r.runId, { id: 'u1', role: 'admin' });
  await until(() => runs.activeRuns({ id: 'u1', role: 'admin' }).length === 0);
  gate = undefined;
  Object.assign(runs.runTiming, { gpuWaitMs: 30_000, gpuMaxMs: 2 * 3600_000, askMs: 24 * 3600_000 });
  vi.unstubAllGlobals();
});
afterAll(() => app?.close());

describe('jobs of an agent (H37.1, H37.3)', () => {
  const small = (model = 'worker') => chain(node('q', 'input'), node('w', 'llm', { model: M(model) }, 'Worker'), node('o', 'output'));

  it('a workflow started by an agent is a child job; the agent waits for its answer on the same GPU', async () => {
    canvas('h37-small', small());
    script.boss = [step('runWorkflow', { canvas: 'h37-small', question: 'count', title: 'Small one' }), step('jobs', { op: 'list' }), 'WAIT', answer('all done')];
    // The third reply needs the job id from the list.
    const seen = asked;
    const wait = until(() => seen.find((a) => a.model === 'boss' && /Result of jobs/.test(a.last)));
    const release = hangAfterList();
    const id = await startJob('h37-parent', agentGraph(['runWorkflow', 'jobs']));
    const list = await wait;
    const child = /job_[A-Za-z0-9]+/.exec(list.last)![0];
    script.boss[0] = step('jobs', { op: 'wait', id: child });
    release();
    const done = await status(id, 'done', 'failed');
    expect(done).toMatchObject({ status: 'done', answer: 'all done', children: [child] });
    expect(await view(child)).toMatchObject({ parentId: id, status: 'done', title: 'Small one', character: 'ultron', answer: 'worker says hi' });
    expect(asked.filter((a) => a.model === 'boss').at(-1)!.last).toContain('worker says hi');
  });
  /** Holds the agent's third call until the test has put the job id in it. */
  function hangAfterList() {
    let open!: () => void;
    const p = new Promise<void>((r) => (open = r));
    const real = globalThis.fetch;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/api/chat') && /Result of jobs/.test(String(init?.body))) {
        const b = JSON.parse(String(init!.body)) as { model: string; messages: { content: string }[] };
        if (/^Result of jobs/.test(b.messages.at(-1)!.content) && script.boss[0] === 'WAIT') {
          asked.push({ model: 'boss', last: b.messages.at(-1)!.content });
          await p;
        }
      }
      return real(url, init);
    });
    return open;
  }

  it('the agent sees and steers only what it started: not its own job, not another one', async () => {
    const release = hang('worker');
    const other = await startJob('h37-other', small());
    script.boss = [step('jobs', { op: 'cancel', id: other }), step('jobs', { op: 'status', id: other }), step('jobs', { op: 'list' }), answer('ok')];
    // The worker's block holds the GPU, so the agent's calls wait for it: let the first one through.
    release();
    await status(other, 'done');
    const id = await startJob('h37-nosy', agentGraph(['jobs']));
    await status(id, 'done');
    const got = asked.filter((a) => a.model === 'boss').map((a) => a.last);
    expect(got[1]).toMatch(/Could not cancel/);
    expect(got[2]).toMatch(/You started no job/);
    expect(got[3]).toMatch(/You have not started any jobs/);
  });

  it('an agent can look at its own job, but not pause or cancel it, nor the job above it', async () => {
    const above = await startJob('h37-above', chain(node('q', 'input'), node('p', 'pause'), node('o', 'output')));
    script.boss = [answer('not yet')];
    const release = hang('boss');
    const id = await startJob('h37-self', agentGraph(['jobs']));
    db.prepare('UPDATE robot_jobs SET parent_id = ? WHERE id = ?').run(above, id);
    script.boss = [step('jobs', { op: 'status', id }), ...['pause', 'cancel'].flatMap((op) => [step('jobs', { op, id }), step('jobs', { op, id: above })]), answer('ok')];
    release();
    await status(id, 'done');
    const got = asked.filter((a) => a.model === 'boss').map((a) => a.last);
    expect(got[1]).toContain(`${id} "h37-self": running`);
    for (const g of got.slice(2)) expect(g).toMatch(/Could not (pause|cancel)/);
    expect((await view(above)).status).toBe('running');
  });

  it("a robot's own token may pause, answer and mark seen", async () => {
    const { token } = (await post('/api/robots', { name: 'desk', board: 'cores3' })).json();
    const robot = { authorization: `Bearer ${token}` };
    const as = (url: string, payload = {}) => app.inject({ method: 'POST', url, headers: robot, payload });
    const id = await startJob('h37-robot', chain(node('q', 'input'), node('p', 'pause'), node('o', 'output')));
    const q = await until(async () => (await view(id)).question);
    const list = (await app.inject({ method: 'GET', url: '/api/robot/jobs', headers: robot })).json();
    expect(list.find((j: { jobId: string }) => j.jobId === id)).toMatchObject({ question: { id: q.id }, notices: [{ id: q.id }] });
    expect((await as(`/api/robot/notices/${q.id}/seen`)).statusCode).toBe(200);
    expect((await as(`/api/robot/jobs/${id}/pause`)).statusCode).toBe(200);
    expect((await as(`/api/robot/jobs/${id}/resume`)).statusCode).toBe(200);
    expect((await as(`/api/robot/jobs/${id}/answer`, { answer: 'yes' })).statusCode).toBe(200);
    await status(id, 'done');
  });

  it('cancelling a job cancels what it started, unless told not to; pausing goes to the children too', async () => {
    const p = await startJob('h37-p', chain(node('q', 'input'), node('p', 'pause'), node('o', 'output')));
    const c = await startJob('h37-c', chain(node('q', 'input'), node('p', 'pause'), node('o', 'output')));
    db.prepare('UPDATE robot_jobs SET parent_id = ? WHERE id = ?').run(p, c);
    expect((await post(`/api/robot/jobs/${p}/pause`, { children: false })).json().paused).toEqual([p]);
    expect((await post(`/api/robot/jobs/${p}/pause`)).json().paused).toEqual([p, c]);
    expect((await post(`/api/robot/jobs/${p}/resume`)).json().resumed).toEqual([p, c]);
    expect((await post(`/api/robot/jobs/${p}/cancel`)).json().cancelled).toEqual([p, c]);
    await status(c, 'cancelled');
    expect((await status(p, 'cancelled')).status).toBe('cancelled');
  });

  it('a workflow that starts itself stops after five levels', async () => {
    canvas('h37-loop', chain(node('q', 'input'), node('r', 'runWorkflow', { canvas: 'h37-loop' }), node('o', 'output')));
    const id = await startJob('h37-loop', JSON.parse((db.prepare("SELECT graph FROM canvases WHERE id = 'h37-loop'").get() as { graph: string }).graph));
    await until(() => jobs.descendantsOf('u1', id).length === 4 && jobs.descendantsOf('u1', id).every((j) => ['done', 'failed'].includes(jobs.jobView(j).status)));
    expect(jobs.jobView(jobs.descendantsOf('u1', id).at(-1)!)).toMatchObject({ status: 'failed', error: expect.stringMatching(/at most 5 deep/) });
  });
});

describe('what a run gave (H37.2)', () => {
  it('a workflow without an answer says which block failed and why', async () => {
    const id = await startJob('h37-broken', chain(node('q', 'input'), node('w', 'llm', { model: { providerId: 'gone', model: 'x' } }, 'Writer'), node('o', 'output')));
    const j = await status(id, 'failed');
    expect(j).toMatchObject({ failedNode: 'w', failedLabel: 'Writer' });
    const text = runs.runOutcome(runOf(id), 'u1', 'Broken');
    expect(text).toMatch(/^Broken gave no answer/);
    expect(text).toMatch(/- "Writer" \(w, llm, x\): /);
  });

  it('a wrong model name is refused when the workflow is saved, with the closest names', async () => {
    const graph = (model: string) => ({ nodes: [{ id: 'q', type: 'input' }, { id: 'w', type: 'llm', label: 'Writer', config: { model: M(model) } }, { id: 'o', type: 'output' }], edges: [{ source: 'q', target: 'w' }, { source: 'w', target: 'o' }] });
    const save = (model: string, op = 'create') => step('workflow', { op, id: 'hivebot-ws-ultron-1', name: 'Cats', graph: graph(model) });
    script.boss = [step('workflow', { op: 'models' }), save('wroker'), save('worker'), step('workflow', { op: 'run', id: 'hivebot-ws-ultron-1', question: 'cats?' }), answer('ok')];
    await status(await startJob('h37-ws', agentGraph(['workflow'])), 'done');
    const got = asked.filter((a) => a.model === 'boss').map((a) => a.last);
    expect(got[1]).toContain('{"providerId": "ollama", "model": "worker:latest"} (local)');
    expect(got[2]).toMatch(/NOT SAVED[\s\S]*has no model "wroker:latest" \(closest: "worker:latest"/);
    expect(got[3]).toContain('Made hivebot-ws-ultron-1');
    expect(got[4]).toMatch(/Cats answered:\nworker says hi/);
  });
});

describe('pausing a job (H37.5)', () => {
  const two = chain(node('q', 'input'), node('a', 'llm', { model: M('worker') }, 'First'), node('b', 'llm', { model: M('tiny') }, 'Second'), node('o', 'output'));

  it('the running block finishes, the next one waits, and it goes on where it was', async () => {
    const release = hang('worker');
    const id = await startJob('h37-two', two);
    await until(() => asked.length === 1);
    expect((await post(`/api/robot/jobs/${id}/pause`)).statusCode).toBe(200);
    expect(await view(id)).toMatchObject({ status: 'paused' });
    // The block that runs is still busy with the GPU: night work waits for it, and not after that.
    expect(runs.busyRunCount()).toBe(1);
    release();
    await until(() => runs.busyRunCount() === 0);
    await sleep(60);
    expect(asked.map((a) => a.model)).toEqual(['worker']);
    expect(await view(id)).toMatchObject({ status: 'paused', progress: { done: 1, total: 2 } });
    expect((await post(`/api/robot/jobs/${id}/resume`)).statusCode).toBe(200);
    expect(await status(id, 'done')).toMatchObject({ answer: 'tiny says hi' });
    expect((await post(`/api/robot/jobs/${id}/resume`)).statusCode).toBe(409);
    expect((await post(`/api/robot/jobs/${id}/pause`)).statusCode).toBe(409);
  });

  it('an agent stops between two steps and lets go of the GPU', async () => {
    script.boss = [step('listProjects'), step('listProjects', { again: 1 }), answer('done')];
    const release = hang('boss');
    const id = await startJob('h37-agent', agentGraph(['listProjects']));
    await until(() => asked.length === 1);
    await post(`/api/robot/jobs/${id}/pause`);
    release();
    await until(() => runs.busyRunCount() === 0);
    expect(asked.length).toBe(1);
    // Another job on the same GPU runs meanwhile.
    await status(await startJob('h37-two', two), 'done');
    await post(`/api/robot/jobs/${id}/resume`);
    expect((await status(id, 'done')).answer).toBe('done');
  });

  it("a workflow that runs inside the job's block is paused with it", async () => {
    canvas('h37-two', two);
    const release = hang('worker');
    const id = await startJob('h37-call', chain(node('q', 'input'), node('c', 'callWorkflow', { canvas: 'h37-two' }), node('o', 'output')));
    await until(() => asked.length === 1);
    await post(`/api/robot/jobs/${id}/pause`);
    release();
    await until(() => runs.busyRunCount() === 0);
    await sleep(60);
    expect(asked.map((a) => a.model)).toEqual(['worker']);
    await post(`/api/robot/jobs/${id}/resume`);
    expect((await status(id, 'done')).answer).toBe('tiny says hi');
  });

  it("time spent paused doesn't count; a limit still ends a job; 0 is no limit", async () => {
    const limited = structuredClone(two);
    limited.nodes[0].config.jobTimeLimitMin = 0.5 / 60;
    const release = hang('worker');
    const id = await startJob('h37-limit', limited);
    await until(() => asked.length === 1);
    await post(`/api/robot/jobs/${id}/pause`);
    release();
    await sleep(800);
    await post(`/api/robot/jobs/${id}/resume`);
    expect((await status(id, 'done', 'failed')).status).toBe('done');

    hang('worker');
    const slow = await startJob('h37-limit', limited);
    expect(await status(slow, 'failed')).toMatchObject({ error: expect.stringMatching(/^Run stopped: it took longer/) });

    const none = structuredClone(two);
    none.nodes[0].config.jobTimeLimitMin = 0;
    gate = undefined;
    expect(jobs.jobLimitOf(none)).toBe(0);
    expect(jobs.jobLimitOf(two)).toBe(60);
    await status(await startJob('h37-nolimit', none), 'done');
  });

  it('nobody else can see, pause, resume, answer or cancel it, also not another admin', async () => {
    const id = await startJob('h37-mine', chain(node('q', 'input'), node('p', 'pause', { title: 'Sure?' }), node('o', 'output')));
    const q = await until(async () => (await view(id)).question);
    for (const what of ['pause', 'resume', 'cancel']) expect((await post(`/api/robot/jobs/${id}/${what}`, {}, 'u2')).statusCode, what).toBe(404);
    expect((await post(`/api/robot/jobs/${id}/answer`, { answer: 'yes', noticeId: q.id }, 'u2')).statusCode).toBe(404);
    expect((await post(`/api/robot/notices/${q.id}/seen`, {}, 'u2')).statusCode).toBe(404);
    expect(await get(`/api/robot/jobs/${id}`, 'u2')).toEqual({ error: 'No such job' });
    expect((await get('/api/robot/notices', 'u2')).notices).toEqual([]);
    expect(notices.answerNotice('u2', q.id, 'yes')).toBe('none');
    expect(runs.holdRun(runOf(id), 'u2')).toBe(false);
    expect((await view(id)).status).toBe('running');
  });
});

describe('questions and notices (H37.9)', () => {
  it('a "say now" of a job is a notice until it is marked seen', async () => {
    script.boss = [step('sayNow', { text: 'Halfway there', urgent: true }), answer('ok')];
    const id = await startJob('h37-say', agentGraph(['sayNow']));
    await status(id, 'done');
    const j = (await get('/api/robot/jobs')).find((x: { jobId: string }) => x.jobId === id);
    expect(j.notices).toMatchObject([{ kind: 'say', text: 'Halfway there', urgent: true, character: 'ultron', seen: false }]);
    await post(`/api/robot/notices/${j.notices[0].id}/seen`);
    expect((await view(id)).notices).toBeUndefined();
    expect((await get('/api/robot/notices?unseen=1')).notices.some((n: { id: string }) => n.id === j.notices[0].id)).toBe(false);
  });

  it('a hidden workflow says nothing out loud, and asks without its words', async () => {
    canvas('h37-hidden', agentGraph(['sayNow', 'pause']));
    db.prepare("UPDATE canvases SET hidden = 1 WHERE id = 'h37-hidden'").run();
    script.boss = [step('sayNow', { text: 'secret line' }), step('pause', { question: 'secret question?' }), answer('ok')];
    const { startRun } = runs;
    const { resolverFor } = await import('../src/api/providers.js');
    const user = { id: 'u1', username: 'user_u1', role: 'admin' as const };
    const runId = startRun({ ownerId: 'u1', user, canvasId: 'h37-hidden', graph: agentGraph(['sayNow', 'pause']), question: 'go', resolve: resolverFor(user) });
    const id = jobs.createJob({ runId, ownerId: 'u1' });
    const q = await until(async () => (await view(id)).question);
    expect(JSON.stringify(notices.noticesOf('u1', { jobId: id }))).not.toContain('secret');
    await post(`/api/robot/jobs/${id}/answer`, { answer: 'yes', noticeId: q.id });
    await status(id, 'done');
  });

  it('a tool that fails three times in a row is told once', async () => {
    script.boss = [1, 2, 3, 4].map((n) => step('readProject', { project: `nope${n}` })).concat(answer('gave up'));
    const id = await startJob('h37-fail', agentGraph(['readProject']));
    const j = await status(id, 'done');
    expect(j.notices).toMatchObject([{ kind: 'failed3', urgent: true, text: expect.stringMatching(/^reading the project nope3 failed three times: /) }]);
  });

  it("an agent's question: a clear yes approves, other text is only an answer", async () => {
    const ask = async (reply: string) => {
      asked.length = 0;
      script.boss = [step('pause', { question: 'Order it?' }), answer('ok')];
      const id = await startJob('h37-ask', agentGraph(['pause']));
      const q = await until(async () => (await view(id)).question);
      expect(q).toMatchObject({ kind: 'question', text: 'ultron asks: Order it?' });
      expect((await view(id)).progress.waiting).toBe('owner');
      expect(runs.busyRunCount()).toBe(0);
      expect((await post(`/api/robot/jobs/${id}/answer`, { answer: reply })).statusCode).toBe(200);
      await status(id, 'done');
      expect((await post(`/api/robot/jobs/${id}/answer`, { answer: reply })).statusCode).toBe(404);
      return asked.at(-1)!.last;
    };
    expect(await ask('yes please')).toContain('The owner said yes: yes please');
    expect(await ask('no, too expensive')).toContain('The owner said no: no, too expensive');
    expect(await ask("yes, but don't pay yet")).toContain('this is not a yes');
    expect(await ask('the blue one')).toContain('this is not a yes');
  });

  it('a Pause block in a job needs a yes or a no; its text goes on unchanged', async () => {
    const id = await startJob('h37-pause', chain(node('q', 'input'), node('t', 'template', { prompt: 'The draft' }), node('p', 'pause', { title: 'Good?' }), node('o', 'output')));
    await until(async () => (await view(id)).question);
    expect((await post(`/api/robot/jobs/${id}/answer`, { answer: 'maybe' })).statusCode).toBe(400);
    expect((await post(`/api/robot/jobs/${id}/answer`, { answer: 'ja' })).statusCode).toBe(200);
    expect((await status(id, 'done')).answer).toBe('The draft');
  });

  it('a question nobody answers becomes a no', async () => {
    runs.runTiming.askMs = 80;
    script.boss = [step('pause', { question: 'Order it?' }), answer('ok')];
    const id = await startJob('h37-ask', agentGraph(['pause']));
    await status(id, 'done');
    expect(asked.at(-1)!.last).toContain('The owner said no: Nobody answered in time');
    expect((await view(id)).question).toBeUndefined();
  });
});

describe('the GPU question (H37.8)', () => {
  const one = chain(node('q', 'input'), node('w', 'llm', { model: M('worker') }, 'Worker'), node('o', 'output'));
  const question = (id: string) => until(async () => (await view(id)).question);

  it('asks before it takes memory from a ComfyUI that is working; "free" frees it', async () => {
    Object.assign(comfy, { busy: true, free: 1 * GB });
    const id = await startJob('h37-gpu', one);
    expect(await question(id)).toMatchObject({ kind: 'gpu', urgent: true });
    expect(asked.length + comfy.freed).toBe(0);
    expect(runs.busyRunCount()).toBe(0);
    await post(`/api/robot/jobs/${id}/answer`, { answer: 'free it' });
    await status(id, 'done');
    expect(comfy.freed).toBe(1);
  });

  it('"wait" goes on by itself when ComfyUI is done; no answer does the same', async () => {
    for (const reply of ['wait', undefined]) {
      runs.runTiming.gpuWaitMs = 40;
      Object.assign(comfy, { busy: true, free: 1 * GB, freed: 0 });
      asked.length = 0;
      const id = await startJob('h37-gpu', one);
      await question(id);
      if (reply) {
        await post(`/api/robot/jobs/${id}/answer`, { answer: reply });
        expect((await view(id)).progress.waiting).toBe('gpu');
      }
      await sleep(150);
      expect(asked.length + comfy.freed).toBe(0);
      comfy.busy = false;
      await status(id, 'done');
      expect((await view(id)).question).toBeUndefined();
    }
  });

  it('does not wait for ever, and a cancel ends the wait', async () => {
    Object.assign(runs.runTiming, { gpuWaitMs: 20, gpuMaxMs: 100 });
    Object.assign(comfy, { busy: true, free: 1 * GB });
    await status(await startJob('h37-gpu', one), 'done');
    Object.assign(runs.runTiming, { gpuWaitMs: 30_000, gpuMaxMs: 3600_000 });
    const id = await startJob('h37-gpu', one);
    await question(id);
    await post(`/api/robot/jobs/${id}/cancel`);
    await status(id, 'cancelled');
  });

  it('does not ask when the model fits, when ComfyUI is idle, or in a chat', async () => {
    Object.assign(comfy, { busy: true, free: 24 * GB });
    expect((await status(await startJob('h37-gpu', one), 'done')).status).toBe('done');
    Object.assign(comfy, { busy: false, free: 1 * GB });
    await status(await startJob('h37-gpu', one), 'done');
    Object.assign(comfy, { busy: true });
    const r = await post('/v1/chat/completions', { model: 'h37-gpu', messages: [{ role: 'user', content: 'hi' }] });
    expect(r.json().choices[0].message.content).toBe('worker says hi');
  });

  it("the agent's unload never stops its own job or another job, and leaves their models", async () => {
    const release = hang('worker');
    const other = await startJob('h37-gpu', one);
    await until(() => asked.length === 1);
    ps = ['boss', 'worker', 'tiny'].map((m) => ({ name: `${m}:latest`, model: `${m}:latest`, size: GB, size_vram: GB }));
    db.prepare('UPDATE providers SET parallel = 1 WHERE id = ?').run('ollama');
    try {
      script.boss = [step('models', { op: 'unload', model: 'all' }), step('models', { op: 'unload', model: 'boss' }), step('models', { op: 'loaded' }), answer('still here')];
      const id = await startJob('h37-unload', agentGraph(['models']));
      expect(await status(id, 'done', 'failed', 'cancelled')).toMatchObject({ status: 'done', answer: 'still here' });
      expect((await view(other)).status).toBe('running');
      const got = asked.filter((a) => a.model === 'boss').map((a) => a.last);
      expect(got[1]).toMatch(/Unloaded: tiny:latest\nNot unloaded: .*did not start/);
      expect(got[2]).toMatch(/Nothing unloaded\nNot unloaded: boss/);
      expect(ps.map((m) => m.model)).toEqual(['boss:latest', 'worker:latest']);
    } finally {
      db.prepare('UPDATE providers SET parallel = 0 WHERE id = ?').run('ollama');
      release();
    }
  });
});

describe('after a restart', () => {
  it('a job that was paused is still paused and can go on; its limit is kept; an old question is closed', async () => {
    const { resumeStoppedRuns } = await import('../src/api/runs.js');
    const g = chain(node('q', 'input', { jobTimeLimitMin: 0 }), node('a', 'llm', { model: M('worker') }), node('b', 'llm', { model: M('tiny') }), node('o', 'output'));
    const release = hang('worker');
    canvas('h37-restart', g);
    const starter = await startJob('h37-starter', chain(node('q', 'input'), node('r', 'runWorkflow', { canvas: 'h37-restart' }), node('o', 'output')));
    await until(() => asked.length === 1);
    const id = jobs.childrenOf('u1', starter)[0].id;
    await post(`/api/robot/jobs/${id}/pause`);
    const run = runOf(id);
    const cp = JSON.parse(runRow(run).checkpoint!);
    expect(runRow(run).status).toBe('paused');
    expect(cp).toMatchObject({ held: true, meta: { timeLimitMin: 0 } });
    release();
    await post(`/api/robot/jobs/${id}/cancel`);
    await until(() => runRow(run).status === 'cancelled');
    // As the next process finds it.
    const copy = 'restarted-run';
    db.prepare("INSERT INTO runs (id, owner_id, canvas_id, question, status, checkpoint) VALUES (?, 'u1', 'h37-restart', 'go', 'paused', ?)").run(copy, JSON.stringify(cp));
    jobs.moveJob(id, copy);
    db.prepare("INSERT INTO job_notices (id, run_id, job_id, owner_id, text, kind) VALUES ('old-q', ?, ?, 'u1', 'Free it?', 'gpu')").run(copy, id);
    runs.closeStaleRuns();
    expect(notices.answerNotice('u1', 'old-q', 'free')).toBe('none');
    asked.length = 0;
    expect(resumeStoppedRuns()).toBe(1);
    await sleep(60);
    expect(asked).toEqual([]);
    expect(await view(id)).toMatchObject({ status: 'paused' });
    expect((await view(id)).question).toBeUndefined();
    await post(`/api/robot/jobs/${id}/resume`);
    expect((await status(id, 'done')).answer).toBe('tiny says hi');
  });

  it('a paused run without a checkpoint is closed, so its job is "failed", not paused for ever', async () => {
    db.prepare("INSERT INTO runs (id, owner_id, question, status) VALUES ('dead-run', 'u1', 'go', 'paused')").run();
    const id = jobs.createJob({ runId: 'dead-run', ownerId: 'u1' });
    runs.closeStaleRuns();
    expect(await view(id)).toMatchObject({ status: 'failed', error: 'Stopped by a restart' });
  });
});

describe('the words', () => {
  it('yes, no, free, wait', () => {
    expect(['yes', 'Ok, go ahead', 'ja', 'no', "don't", 'nee', 'yes but wait', 'blue'].map(notices.yesOrNo)).toEqual(['yes', 'yes', 'yes', 'no', 'no', 'no', undefined, undefined]);
    expect(['free', 'free it', 'yes', "don't free it", 'wait', 'wait until it is free', 'hm'].map(notices.saysFree)).toEqual([true, true, true, false, false, false, false]);
  });

  it('events of an agent step carry what it does (H37.4)', async () => {
    script.boss = [step('listProjects'), answer('ok')];
    const id = await startJob('h37-step', agentGraph(['listProjects'], { maxSteps: 0, maxMinutes: 0 }));
    await status(id, 'done');
    const evs = JSON.parse(runRow(runOf(id)).events!) as RunEvent[];
    expect(evs.find((e) => e.agent)).toMatchObject({ type: 'node_progress', nodeId: 'ag', note: 'step 1: looking at the projects', agent: { step: 1, maxSteps: null, tool: 'listProjects' } });
  });
});
