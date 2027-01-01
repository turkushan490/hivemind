import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ExternChat, ExternRow } from '../src/services/externChats.js';
import { bearer, testApp } from './helpers.js';

let app: FastifyInstance;
let db: typeof import('../src/db/index.js').db;
const realFetch = globalThis.fetch;
const KEY = '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmU\n-----END OPENSSH PRIVATE KEY-----';
const token = (id = 1) => ({ choices: [{ delta: { content: `part ${id} ` } }] });

/** The model: sends these pieces; with `hold` it waits after them until released (or the caller hangs up). */
function cloud(pieces: unknown[], o: { hold?: Promise<void>; fail?: boolean } = {}) {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (String(url).endsWith('/models')) return new Response(JSON.stringify({ data: [{ id: 'm', context_length: 32000 }] }), { headers: { 'content-type': 'application/json' } });
    if (o.fail) return new Response('{"error":{"message":"no credit"}}', { status: 400, headers: { 'content-type': 'application/json' } });
    const enc = new TextEncoder();
    const body = new ReadableStream({
      async start(c) {
        init?.signal?.addEventListener('abort', () => { try { c.error(new Error('aborted')); } catch { /* closed */ } });
        for (const p of pieces) c.enqueue(enc.encode(`data: ${JSON.stringify(p)}\n\n`));
        await o.hold;
        try { c.enqueue(enc.encode('data: [DONE]\n\n')); c.close(); } catch { /* hung up */ }
      },
    });
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
  }));
}
const ask = (q: string, headers: Record<string, string> = {}, more = {}) =>
  app.inject({ method: 'POST', url: '/v1/chat/completions', headers: { ...bearer(), ...headers }, payload: { model: 'cloud/m', messages: [{ role: 'user', content: q }], ...more } });
const as = (who: string) => ({ cookies: { hm_session: who } });
const list = async (q = '', who = 'u1') => (await app.inject({ method: 'GET', url: `/api/extern?q=${encodeURIComponent(q)}`, ...as(who) })).json().chats as ExternChat[];
const read = async (id: string) => (await app.inject({ method: 'GET', url: `/api/extern/${id}`, ...as('u1') })).json() as { chat: ExternChat; messages: (ExternRow & { state?: string })[] };
const until = async (ok: () => Promise<boolean>) => { for (let i = 0; i < 200 && !(await ok()); i++) await new Promise((r) => setTimeout(r, 10)); };

beforeAll(async () => {
  ({ app, db } = await testApp('externapi', [['u1', 'admin'], ['u2', 'user']]));
  const { sha256 } = await import('../src/crypto.js');
  db.prepare("INSERT INTO providers (id, preset, kind, name, base_url, local) VALUES ('cloud', 'custom', 'openai', 'Cloud', 'http://cloud.test/v1', 0)").run();
  for (const u of ['u1', 'u2']) db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)').run(sha256(u), u, Date.now() + 600_000);
  for (const [id, scope] of [['robot', { canvases: [], memory: [], models: true, robot: 'r1' }], ['hb', { canvases: [], memory: [], models: true, hivebotChats: true }]] as const)
    db.prepare("INSERT INTO api_tokens (id, user_id, name, token_hash, prefix, scope) VALUES (?, 'u1', ?, ?, 'hm_', ?)").run(id, id, sha256(`hm_${id}`), JSON.stringify(scope));
});
afterAll(() => app?.close());
afterEach(() => vi.unstubAllGlobals());

describe('/v1 calls kept as chats', () => {
  it('keeps the question and the answer, streamed or not, without keys', async () => {
    cloud([token(1), { choices: [{ delta: { content: KEY } }] }, { choices: [], usage: { prompt_tokens: 5, completion_tokens: 7 } }]);
    expect((await ask('plain question', { 'user-agent': 'claude-cli/2.1 (external)' })).statusCode).toBe(200);
    await ask('streamed question', { 'x-hivemind-client': 'My game', 'x-hivemind-session': 's1' }, { stream: true });
    const plain = (await list('plain'))[0];
    expect(plain).toMatchObject({ client: 'Claude Code', title: 'plain question', busy: false, messages: 2 });
    expect((await list('streamed'))[0]).toMatchObject({ client: 'My game', messages: 2 });
    for (const c of await list()) {
      const answer = (await read(c.id)).messages.at(-1)!;
      expect(answer).toMatchObject({ role: 'assistant', status: 'done', model: 'cloud/m', tokens: 7 });
      expect(answer.text).toContain('part 1');
      expect(answer.text).not.toContain('b3BlbnNz');
    }
  });

  it('R337: a long answer is not cut off while it is being written, a silent one is', async () => {
    const { setSetting } = await import('../src/db/index.js');
    const slow = (n: number, ms: number) =>
      vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
        if (String(url).endsWith('/models')) return Response.json({ data: [{ id: 'm', context_length: 32000 }] });
        const body = new ReadableStream({
          async start(c) {
            init?.signal?.addEventListener('abort', () => { try { c.error(new Error('aborted')); } catch { /* closed */ } });
            try {
              for (let i = 0; i < n; i++) { await new Promise((r) => setTimeout(r, ms)); c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(token(i))}\n\n`)); }
              c.enqueue(new TextEncoder().encode('data: [DONE]\n\n')); c.close();
            } catch { /* stopped */ }
          },
        });
        return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
      }));
    setSetting('run.limits', JSON.stringify({ maxSeconds: 1 }));
    slow(8, 250); // two seconds in all, never one without a word
    const long = await ask('long code');
    expect(long.statusCode).toBe(200);
    expect(long.json().choices[0].message.content).toContain('part 7');
    slow(1, 3000);
    expect((await ask('silent')).body).toContain('nothing came in for 1 seconds');
    setSetting('run.limits', '{}');
  });

  it('keeps a failed call with why', async () => {
    cloud([], { fail: true });
    expect((await ask('fails')).statusCode).toBe(502);
    const m = (await read((await list('fails'))[0].id)).messages.at(-1)!;
    expect(m.status).toBe('failed');
    expect(m.text).toContain('no credit');
  });

  it('shows the text so far while it runs, and is stopped when the program hangs up', async () => {
    cloud([token(1), token(2)], { hold: new Promise(() => {}) });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const stop = new AbortController();
    const call = realFetch(`http://127.0.0.1:${(app.server.address() as AddressInfo).port}/v1/chat/completions`, {
      method: 'POST', signal: stop.signal, headers: { ...bearer(), 'content-type': 'application/json' }, body: JSON.stringify({ model: 'cloud/m', stream: true, messages: [{ role: 'user', content: 'runs long' }] }),
    }).then((r) => r.text()).catch(() => undefined);
    await until(async () => { const c = (await list('runs long'))[0]; return !!c && (await read(c.id)).messages.at(-1)!.text.includes('part 2'); });
    const c = (await list('runs long'))[0];
    expect(c.busy).toBe(true);
    expect((await read(c.id)).messages.at(-1)).toMatchObject({ status: 'running', text: 'part 1 part 2 ', state: 'writing' });
    const last = (await read(c.id)).messages.at(-1)!.id;
    expect((await read(`${c.id}?from=${last}`)).messages.map((m) => m.id)).toEqual([last]);
    expect(db.prepare("SELECT text FROM extern_messages WHERE status = 'running'").get()).toMatchObject({ text: '' });
    const activity = (await app.inject({ method: 'GET', url: '/api/activity', headers: bearer() })).body;
    expect(activity).not.toContain('externId');
    stop.abort();
    await call;
    await until(async () => !(await list('runs long'))[0].busy);
    expect((await read(c.id)).messages.at(-1)).toMatchObject({ status: 'stopped', text: 'part 1 part 2 ' });
  });

  it('does not keep robot, HiveBot and web session calls, nor a token that is switched off', async () => {
    cloud([token(1)]);
    const n = (await list()).length;
    for (const id of ['robot', 'hb']) expect((await ask('not kept', bearer(id))).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/v1/chat/completions', ...as('u1'), payload: { model: 'cloud/m', messages: [{ role: 'user', content: 'not kept' }] } })).statusCode).toBe(200);
    const put = (on: unknown, who = 'u1') => app.inject({ method: 'PUT', url: '/api/tokens/t-u1/keep-chats', ...as(who), payload: { on } });
    expect((await put('no')).statusCode).toBe(400);
    expect((await put(false, 'u2')).statusCode).toBe(404);
    expect((await put(false)).statusCode).toBe(200);
    await ask('not kept');
    expect(await list()).toHaveLength(n);
    const tokens = (await app.inject({ method: 'GET', url: '/api/tokens', ...as('u1') })).json() as { id: string; keepChats: boolean }[];
    expect(tokens.map((t) => [t.id, t.keepChats])).toContainEqual(['t-u1', false]);
    await put(true);
    const made = await app.inject({ method: 'POST', url: '/api/tokens', ...as('u1'), payload: { name: 'quiet', keepChats: false } });
    expect(db.prepare('SELECT keep_chats AS k FROM api_tokens WHERE id = ?').get(made.json().id)).toMatchObject({ k: 0 });
  });

  it('answers also when the chat can not be stored', async () => {
    cloud([token(1)]);
    db.exec('ALTER TABLE extern_messages RENAME TO away');
    try {
      expect((await ask('still answered')).json().choices[0].message.content).toBe('part 1 ');
    } finally {
      db.exec('ALTER TABLE away RENAME TO extern_messages');
    }
  });
});

describe('/api/extern', () => {
  it('is only for its owner, logged in', async () => {
    const id = (await list('plain'))[0].id;
    expect(await list('', 'u2')).toEqual([]);
    expect((await app.inject({ method: 'GET', url: `/api/extern/${id}`, ...as('u2') })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/extern/${id}/continue`, ...as('u2') })).statusCode).toBe(404);
    for (const who of ['u1', 'robot', 'hb'])
      for (const [method, url] of [['GET', '/api/extern'], ['GET', `/api/extern/${id}`], ['POST', `/api/extern/${id}/bin`], ['POST', `/api/extern/${id}/continue`]] as const)
        // 401 from the route for a full token; a limited one is stopped before it (403).
        expect((await app.inject({ method, url, headers: bearer(who), ...(method === 'POST' && { payload: { away: true } }) })).statusCode).toBe(who === 'u1' ? 401 : 403);
    expect((await app.inject({ method: 'GET', url: '/api/extern' })).statusCode).toBe(401);
  });

  it('goes to the bin and back', async () => {
    const id = (await list('plain'))[0].id;
    const bin = (away: unknown) => app.inject({ method: 'POST', url: `/api/extern/${id}/bin`, ...as('u1'), payload: { away } });
    expect((await bin(undefined)).statusCode).toBe(400);
    await bin(true);
    expect(await list('plain')).toEqual([]);
    await bin(false);
    expect(await list('plain')).toHaveLength(1);
  });

  it('goes on in a normal chat, tool work inside the answer', async () => {
    cloud([token(3)]);
    await ask('', { 'x-hivemind-session': 'tools' }, { messages: [
      { role: 'system', content: 'secret rules' }, { role: 'user', content: 'use a tool' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{"p":"x"}' } }] }, { role: 'tool', tool_call_id: 'c1', content: 'file text' },
    ] });
    const r = await app.inject({ method: 'POST', url: `/api/extern/${(await list('use a tool'))[0].id}/continue`, ...as('u1') });
    const { listMessages, getChat } = await import('../src/services/chatStore.js');
    expect(getChat('u1', r.json().id).title).toBe('use a tool');
    const m = listMessages('u1', r.json().id);
    expect(m.map((x) => x.role)).toEqual(['user', 'assistant']);
    expect(m[1].text).toMatch(/Used read:[\s\S]*"p":"x"[\s\S]*file text[\s\S]*part 3/);
  });
});
