import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { bearer, testApp } from './helpers.js';

let app: FastifyInstance;
let db: typeof import('../src/db/index.js').db;

/** What Ollama's /api/chat does for one call: text in pieces of a few letters, then the end, an error or nothing more. */
type Turn = { text?: string; think?: string; tool?: Record<string, unknown>; loop?: string; error?: string; status?: number; hang?: boolean };
type Sent = { messages: { role: string; content: string }[]; think?: boolean; options: Record<string, number> };
let turns: Turn[] = [];
let calls: Sent[] = [];
let most = 262144;
const TOO_LONG = 'the prompt is longer than the context length currently available to the model; shorten the prompt, adjust the context length in settings, or use a model with a longer context length';
const REPEAT = 'prediction aborted, token repeat limit reached';

/** A fake Ollama behind the real adapter, so its own retries are in the test too. */
const ollama = async (url: string, init?: RequestInit) => {
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });
  if (url.endsWith('/api/tags')) return json({ models: [{ name: 'coder', size: 1000 }] });
  if (url.endsWith('/api/show')) return json({ model_info: { 'qwen.context_length': most } });
  if (url.endsWith('/api/ps')) return json({ models: [] });
  if (!url.endsWith('/api/chat')) return json({}, 404);
  calls.push(JSON.parse(String(init?.body)) as Sent);
  const t = turns[calls.length - 1] ?? { text: 'NO MORE TURNS' };
  if (t.status) return json({ error: t.error }, t.status);
  const enc = new TextEncoder();
  const line = (v: unknown) => enc.encode(`${JSON.stringify(v)}\n`);
  let text = t.text ?? '';
  return new Response(
    new ReadableStream({
      async pull(c) {
        if (init?.signal?.aborted) return c.error(new Error('aborted'));
        if (t.think) return c.enqueue(line({ message: { thinking: t.think } }));
        if (!text && t.loop) text = t.loop.repeat(20);
        if (text) {
          c.enqueue(line({ message: { content: text.slice(0, 7) } }));
          text = text.slice(7);
          return;
        }
        if (t.hang) return new Promise<void>((_, no) => init?.signal?.addEventListener('abort', () => no(new Error('aborted'))));
        if (t.tool) c.enqueue(line({ message: { tool_calls: [{ function: { name: 'write', arguments: t.tool } }] } }));
        c.enqueue(line(t.error ? { error: t.error } : { done: true, done_reason: 'stop', prompt_eval_count: 5, eval_count: 9 }));
        c.close();
      },
    }),
  );
};

beforeAll(async () => {
  ({ app, db } = await testApp('r354', [['u1', 'admin']]));
  db.prepare("INSERT INTO providers (id, preset, kind, name, base_url, local) VALUES ('box', 'ollama', 'ollama', 'Box', 'http://box.test', 1)").run();
});
beforeEach(() => {
  turns = [];
  calls = [];
  most = 262144;
  db.exec('DELETE FROM error_log');
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => ollama(String(url), init)));
});
afterEach(() => vi.unstubAllGlobals());
afterAll(() => app?.close());

const TOOLS = [{ type: 'function', function: { name: 'write', parameters: { type: 'object' } } }];
const post = (stream: boolean, more: Record<string, unknown> = {}) =>
  app.inject({ method: 'POST', url: '/v1/chat/completions', headers: bearer(), payload: { model: 'box/coder', stream, think: false, temperature: 0.2, messages: [{ role: 'user', content: 'write it' }], ...more } });
/** The whole text the program has, streamed or not. */
const textOf = (r: { body: string }, stream: boolean, field = 'content') =>
  stream
    ? r.body.split('\n').filter((l) => l.startsWith('data: {')).map((l) => JSON.parse(l.slice(6)).choices?.[0]?.delta?.[field] ?? '').join('')
    : JSON.parse(r.body).choices[0].message[field];
const problems = () => db.prepare('SELECT level, message FROM error_log ORDER BY id').all() as { level: string; message: string }[];

const START = 'import fw\n\ndef frame():\n    # The frame is a box with a hole.\n';
const LOOP = "    fw.box(0.02, 0.36, 0.02, 'steel', (0, -0.25, 0.5), (0, 0, 0))\n";
const REST = "\n    fw.hole(0.1)\n    return fw.done()\n";

describe.each([true, false])('a loop, stream: %s', (stream) => {
  it('goes on behind the text, without the loop or a doubled piece', async () => {
    turns = [{ text: START, loop: LOOP }, { text: REST }];
    const r = await post(stream);
    expect(textOf(r, stream)).toBe((START + LOOP).trimEnd() + REST);
    expect(r.body).not.toContain('over and over');
    expect(calls).toHaveLength(2);
    expect(calls[1].messages.at(-1)).toEqual({ role: 'assistant', content: (START + LOOP).trimEnd() });
    expect(calls[0].options).toEqual({ temperature: 0.2, num_ctx: 32768 });
    expect(calls[1].options).toMatchObject({ temperature: 0.7, presence_penalty: 1.5, repeat_last_n: 1024, num_ctx: 32768 });
    expect(problems()).toEqual([{ level: 'notice', message: expect.stringContaining('tried again by itself') }]);
  });
  it('the same loop again in the second try is not doubled either', async () => {
    turns = [{ text: START, loop: LOOP }, { text: '\n', loop: LOOP }, { text: REST }];
    expect(textOf(await post(stream), stream)).toBe((START + LOOP).trimEnd() + REST);
  });
  it('a word cut in two by the loop is whole again', async () => {
    turns = [{ text: 'box(0.1)\n', loop: 'fox(0.1)\n' }, { text: '(0.1)\nend' }];
    expect(textOf(await post(stream), stream)).toBe('box(0.1)\nfox(0.1)\nend');
  });
  it('fails after three tries, and says so', async () => {
    turns = [1, 2, 3].map(() => ({ text: START, loop: LOOP }));
    const r = await post(stream);
    expect(calls).toHaveLength(3);
    expect(r.body).toContain('over and over');
    expect(r.body).toContain('tried 3 times');
    if (!stream) expect(r.statusCode).toBe(502);
    expect(problems().map((p) => p.level)).toEqual(['problem']);
  });
  it("Ollama's own repeat limit is the same", async () => {
    turns = [{ text: `a = 1\n${'# '.repeat(101)}`, error: REPEAT }, { text: '\nb = 2' }];
    expect(textOf(await post(stream), stream)).toBe('a = 1\n#\nb = 2');
    calls = [];
    turns = [1, 2, 3].map(() => ({ text: '# '.repeat(101), error: REPEAT }));
    expect((await post(stream)).body).toContain('tried 3 times');
  });
  it('a loop while thinking: a new try that answers straight away', async () => {
    turns = [{ think: 'Hmm, wait. ' }, { text: 'done' }];
    const r = await post(stream, { think: true });
    expect(textOf(r, stream)).toBe('done');
    expect(textOf(r, stream, 'reasoning_content').trim()).toBe('Hmm, wait.');
    expect(calls[1].think).toBe(false);
  });
  it('too long: the next size that fits', async () => {
    turns = [{ status: 400, error: TOO_LONG }, { text: 'fits' }];
    expect(textOf(await post(stream), stream)).toBe('fits');
    expect(calls.map((c) => c.options.num_ctx)).toEqual([32768, 65536]);
    expect(problems().map((p) => p.level)).toEqual(['notice']);
  });
  it('too long for the model itself: the caller reads it, a notice here', async () => {
    most = 40960;
    turns = [1, 2].map(() => ({ status: 400, error: TOO_LONG }));
    const r = await post(stream);
    expect(calls.map((c) => c.options.num_ctx)).toEqual([32768, 40960]);
    expect(r.body).toContain('context_length_exceeded');
    if (!stream) expect(r.statusCode).toBe(400);
    expect(problems().map((p) => p.level)).toEqual(['notice']);
  });
});

describe('calls with tools', () => {
  it('not streamed: a clean new try', async () => {
    turns = [{ text: 'I write. ', loop: LOOP }, { text: 'Writing.', tool: { path: 'a' } }];
    const m = JSON.parse((await post(false, { tools: TOOLS })).body).choices[0].message;
    expect(m.content).toBe('Writing.');
    expect(m.tool_calls).toHaveLength(1);
    expect(calls[1].messages).toHaveLength(1);
  });
  it('streamed: text that is out already stays once, and the model goes on behind it', async () => {
    turns = [{ text: 'I write it now: ', loop: LOOP }, { tool: { path: 'a' } }];
    const r = await post(true, { tools: TOOLS });
    expect(textOf(r, true)).toBe(`I write it now: ${LOOP}`.trimEnd());
    expect(r.body).toContain('"tool_calls"');
  });
  it('a tool call that is out already: no new try', async () => {
    turns = [{ tool: { path: 'a' }, error: REPEAT }, { text: 'never' }];
    expect((await post(true, { tools: TOOLS })).body).toContain('over and over');
    expect(calls).toHaveLength(1);
  });
});

it('asks for more room up front only when it is needed', async () => {
  turns = [{ text: 'a' }, { text: 'b' }, { text: 'c' }];
  await post(false, { max_tokens: 32000, messages: [{ role: 'user', content: 'word '.repeat(12_000) }] });
  await post(false, { messages: [{ role: 'user', content: '0.02, 0.36, '.repeat(4_000) }] });
  await post(false, { messages: [{ role: 'user', content: 'word '.repeat(60_000) }] });
  expect(calls.map((c) => c.options.num_ctx)).toEqual([32768, 65536, 131072]);
});

it('honest repeated code comes through whole, in one go', async () => {
  const rows = Array.from({ length: 300 }, (_, i) => `    fw.box(0.02, 0.36, 0.02, 'steel', (0, -0.25, ${i}), (0, 0, 0))\n`).join('');
  const map = `level = [\n${`  [${'0, '.repeat(40)}],\n`.repeat(50)}]\n`;
  const same = '    step()\n'.repeat(60);
  const text = `${rows}${map}${same}print("klaar 😀😁😀😁")\n\n`;
  turns = [{ text }];
  expect(textOf(await post(true), true)).toBe(text);
  expect(calls).toHaveLength(1);
  expect(problems()).toEqual([]);
});

it('a program that hangs up starts no new try', async () => {
  turns = [{ text: START, hang: true }, { text: 'never' }];
  await app.listen({ port: 0, host: '127.0.0.1' });
  vi.unstubAllGlobals();
  const real = globalThis.fetch;
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => (String(url).startsWith('http://box.test') ? ollama(String(url), init) : real(url, init))));
  const gone = new AbortController();
  const at = app.server.address() as { port: number };
  const res = await real(`http://127.0.0.1:${at.port}/v1/chat/completions`, { method: 'POST', signal: gone.signal, headers: { ...bearer(), 'content-type': 'application/json' }, body: JSON.stringify({ model: 'box/coder', stream: true, messages: [{ role: 'user', content: 'x' }] }) });
  await vi.waitFor(() => expect(calls).toHaveLength(1));
  await res.body!.getReader().read();
  gone.abort();
  await new Promise((ok) => setTimeout(ok, 300));
  expect(calls).toHaveLength(1);
  expect(problems()).toEqual([]);
});
