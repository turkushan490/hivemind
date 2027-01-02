// R355: a red problem turns green once the outside program got its answer after all.
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Problem } from '@hivemind/shared';
import { bearer, testApp } from './helpers.js';

let app: FastifyInstance;
let db: typeof import('../src/db/index.js').db;
let errors: typeof import('../src/errors.js');
let jobs: typeof import('../src/services/outsideJobs.js');

/** What the fake Ollama does for one call; `wait` holds the answer back. */
type Turn = { text?: string; tool?: boolean; fail?: boolean; cut?: boolean; length?: boolean; wait?: Promise<void> };
let turns: Turn[] = [];
let asked = 0;
const FAIL: Turn = { fail: true };
const GOOD: Turn = { text: 'the answer' };

const ollama = async (url: string, init?: RequestInit) => {
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });
  if (url.endsWith('/api/tags')) return json({ models: [{ name: 'coder', size: 1000 }] });
  if (url.endsWith('/api/show')) return json({ model_info: { 'qwen.context_length': 32768 } });
  if (url.endsWith('/api/ps')) return json({ models: [] });
  if (!url.endsWith('/api/chat')) return json({}, 404);
  const t = turns[asked++] ?? GOOD;
  if (t.wait) await Promise.race([t.wait, new Promise((_, no) => init?.signal?.addEventListener('abort', () => no(new Error('aborted'))))]);
  if (t.fail) return json({ error: 'the model broke' }, 400);
  const lines = [
    ...(t.text ? [{ message: { content: t.text } }] : []),
    ...(t.tool ? [{ message: { tool_calls: [{ function: { name: 'write', arguments: {} } }] } }] : []),
    ...(t.cut ? [] : [{ done: true, done_reason: t.length ? 'length' : 'stop', eval_count: 3 }]),
  ];
  return new Response(lines.map((l) => `${JSON.stringify(l)}\n`).join(''));
};

beforeAll(async () => {
  ({ app, db } = await testApp('r355', [['u1', 'admin']]));
  [errors, jobs] = await Promise.all([import('../src/errors.js'), import('../src/services/outsideJobs.js')]);
  db.prepare("INSERT INTO providers (id, preset, kind, name, base_url, local) VALUES ('box', 'ollama', 'ollama', 'Box', 'http://box.test', 0)").run();
  db.prepare("UPDATE api_tokens SET may = 'picture,model3d'").run();
  jobs.startOutsideJobs();
});
beforeEach(() => {
  turns = [];
  asked = 0;
  db.exec('DELETE FROM error_log; DELETE FROM extern_chats; DELETE FROM outside_jobs');
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => ollama(String(url), init)));
});
afterEach(() => vi.unstubAllGlobals());
afterAll(() => app?.close());

type Msg = { role: string; content: unknown };
const user = (content: unknown): Msg => ({ role: 'user', content });
const post = (session: string | undefined, messages: Msg[] = [user('write it')], more: Record<string, unknown> = {}) =>
  app.inject({ method: 'POST', url: '/v1/chat/completions', headers: { ...bearer(), ...(session && { 'x-hivemind-session': session }) }, payload: { model: 'box/coder', think: false, messages, ...more } });
const list = async (q = '') => (await app.inject({ method: 'GET', url: `/api/problems${q}`, headers: bearer() })).json() as Problem[];
const badge = async () => (await app.inject({ method: 'GET', url: '/api/problems/unseen', headers: bearer() })).json().unseen as number;
/** One letter per problem, oldest first: R(ed) or G(reen). */
const colours = async () => (await list()).filter((p) => p.level === 'problem').map((p) => (p.solvedAt ? 'G' : 'R')).reverse().join('');

describe('calls with a session', () => {
  it.each([false, true])('failed, then good in the same chat: solved, out of the badge (stream: %s)', async (stream) => {
    turns = [FAIL, FAIL, GOOD];
    await post('a', undefined, { stream });
    await post('a', undefined, { stream });
    expect([await colours(), await badge()]).toEqual(['RR', 2]);
    const text = (await list())[0].message;
    await post('a', [user('only the first half')], { stream });
    expect([await colours(), await badge()]).toEqual(['GG', 0]);
    expect((await list())[0].message).toBe(text);
  });
  it('a tool call is an answer too', async () => {
    turns = [FAIL, { tool: true }];
    await post('a');
    await post('a');
    expect(await colours()).toBe('G');
  });
  it('another chat of the same program went well: stays red', async () => {
    turns = [FAIL, GOOD];
    await post('a');
    await post('b');
    expect([await colours(), await badge()]).toEqual(['R', 1]);
  });
  it('a good call that started before the failure: stays red', async () => {
    let go = () => {};
    turns = [{ ...GOOD, wait: new Promise<void>((ok) => (go = ok)) }, FAIL];
    const early = post('a').then((r) => r);
    await vi.waitFor(() => expect(asked).toBe(1));
    const failing = post('a').then((r) => r);
    await vi.waitFor(async () => expect(await colours()).toBe('R'));
    go();
    expect((await early).statusCode).toBe(200);
    await failing;
    expect(await colours()).toBe('R');
  });
  it.each([
    ['empty', {}],
    ['only white space', { text: ' \n' }],
    ['cut off by the connection', { text: 'half', cut: true }],
    ['cut off at the token limit', { text: 'half', length: true }],
  ] as [string, Turn][])('%s: stays red', async (_, turn) => {
    turns = [FAIL, turn, turn, turn];
    await post('a');
    await post('a');
    expect((await colours())[0]).toBe('R');
  });
  it('a program that hangs up: stays red', async () => {
    turns = [FAIL, { ...GOOD, wait: new Promise(() => {}) }];
    await post('a');
    await app.listen({ port: 0, host: '127.0.0.1' });
    vi.unstubAllGlobals();
    const real = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => (String(url).startsWith('http://box.test') ? ollama(String(url), init) : real(url, init))));
    const gone = new AbortController();
    const { port } = app.server.address() as { port: number };
    const call = real(`http://127.0.0.1:${port}/v1/chat/completions`, { method: 'POST', signal: gone.signal, headers: { ...bearer(), 'x-hivemind-session': 'a', 'content-type': 'application/json' }, body: JSON.stringify({ model: 'box/coder', messages: [user('write it')] }) }).catch(() => {});
    await vi.waitFor(() => expect(asked).toBe(2));
    gone.abort();
    await call;
    await vi.waitFor(() => expect(db.prepare("SELECT COUNT(*) AS n FROM extern_messages WHERE status = 'stopped'").get()).toEqual({ n: 1 }));
    expect(await colours()).toBe('R');
  });
});

describe('calls without a session', () => {
  const picture = (bytes: string) => user([{ type: 'text', text: 'what is this' }, { type: 'image_url', image_url: { url: `data:image/png;base64,${Buffer.from(bytes).toString('base64')}` } }]);
  it('the same question again, or the same conversation further on: solved', async () => {
    turns = [FAIL, GOOD, FAIL, GOOD];
    await post(undefined);
    await post(undefined);
    expect(await colours()).toBe('G');
    await post(undefined, [user('two')]);
    await post(undefined, [user('two'), user('go on')]);
    expect(await colours()).toBe('GG');
  });
  it('the same words about another picture, or another later question: stays red', async () => {
    turns = [FAIL, GOOD, FAIL, GOOD];
    await post(undefined, [picture('one')]);
    await post(undefined, [picture('two')]);
    await post(undefined, [user('hi'), user('a')]);
    await post(undefined, [user('hi'), user('b')]);
    expect(await colours()).toBe('RR');
  });
});

it('the filter, clear and archive see a solved one as solved', async () => {
  const solved = errors.logError({ source: 'run', message: 'was red', ref: 'x' })!;
  const notice = errors.logError({ source: 'run', level: 'notice', message: 'saved by itself', ref: 'x' })!;
  errors.solveErrors(['x']);
  const open = errors.logError({ source: 'run', message: 'still red', ref: 'x' })!;
  const ids = async (q: string) => (await list(q)).map((p) => p.id);
  expect(await ids('')).toEqual([open, notice, solved]);
  expect(await ids('?level=problem')).toEqual([open]);
  expect(await ids('?level=solved')).toEqual([solved]);
  expect(await ids('?level=notice')).toEqual([notice]);
  const bulk = (action: string) => app.inject({ method: 'POST', url: '/api/problems/bulk', headers: bearer(), payload: { ids: [solved], action } });
  await bulk('archive');
  expect(await ids('?level=solved&archived=1')).toEqual([solved]);
  await bulk('restore');
  const clear = (level: string) => app.inject({ method: 'DELETE', url: `/api/problems?level=${level}`, headers: bearer() });
  await clear('problem');
  expect(await ids('')).toEqual([notice, solved]);
  await clear('solved');
  expect(await ids('')).toEqual([notice]);
});

describe('jobs', () => {
  const png = (tail: string) => Buffer.from(`\x89PNG${tail}`, 'latin1').toString('base64');
  const job = async (payload: Record<string, unknown>, ok: boolean, client = 'Game') => {
    jobs.makers.picture = jobs.makers.model3d = async () => {
      if (!ok) throw new Error('it broke');
      return [{ name: 'a.png', data: Buffer.from('x') }];
    };
    const { id } = (await app.inject({ method: 'POST', url: '/v1/jobs', headers: { ...bearer(), 'x-hivemind-client': client }, payload })).json();
    await vi.waitFor(() => expect((db.prepare('SELECT status FROM outside_jobs WHERE id = ?').get(id) as { status: string }).status).toBe(ok ? 'done' : 'failed'));
    if (ok) await new Promise((r) => setTimeout(r, 50));
    else await vi.waitFor(() => expect((db.prepare('SELECT COUNT(*) AS n FROM error_log WHERE ref = ?').get(`job:${id}`) as { n: number }).n).toBe(1));
  };
  it('only the same request of the same program solves it', async () => {
    await job({ kind: 'picture', prompt: 'a fox' }, false);
    await job({ kind: 'picture', prompt: 'a cat' }, true);
    await job({ kind: 'picture', prompt: 'a fox' }, true, 'Other');
    expect(await colours()).toBe('R');
    await job({ kind: 'picture', prompt: 'a fox' }, true);
    expect(await colours()).toBe('G');
  });
  it('a 3D model: the picture itself is compared', async () => {
    await job({ kind: 'model3d', image: png('one') }, false);
    await job({ kind: 'model3d', image: png('two') }, true);
    expect(await colours()).toBe('R');
    await job({ kind: 'model3d', image: png('one') }, true);
    expect(await colours()).toBe('G');
  });
});
