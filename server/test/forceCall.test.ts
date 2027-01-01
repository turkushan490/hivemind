import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ollamaAdapter } from '../src/providers/ollama.js';
import { openaiAdapter } from '../src/providers/openai.js';
import { parsePlan, parseVerdict as pictureVerdict, heuristicPlan } from '../src/agent/chatAgent.js';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { sumIgnored, sumLeftOut } from '../src/agent/factCheck.js';
import { countForced, endless, forceCallSchema, forceCounts, readForcedCall, requiredToolStream, schemaToolStream } from '../src/agent/forceCall.js';
import { PICTURE_VERDICT_SCHEMA, PLAN_SCHEMA, SUPERVISOR_SCHEMA } from '../src/agent/schemas.js';
import { parseVerdict, SUPERVISOR_SYSTEM } from '../src/agent/supervisor.js';
import type { ChatRequest, StreamChunk, ToolDef } from '../src/providers/types.js';

const TOOLS: ToolDef[] = [
  { type: 'function', function: { name: 'make_pictures', parameters: { type: 'object', properties: { prompts: { type: 'array', items: { type: 'string' } } }, required: ['prompts'] } } },
  { type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } },
];
const REQ: ChatRequest = { model: 'm', messages: [{ role: 'system', content: 'S' }, { role: 'user', content: 'make a fox' }], tools: TOOLS, toolChoice: 'required', rawTools: new Set() };
const j = (tool: string, args: unknown) => JSON.stringify({ reason: 'it was asked', tool, arguments: args });

/** A fake engine: answers call by call; keeps what it was asked. */
function engine(...answers: (string | StreamChunk[])[]) {
  const asked: ChatRequest[] = [];
  const stream = async function* (req: ChatRequest): AsyncIterable<StreamChunk> {
    asked.push(req);
    const a = answers[asked.length - 1] ?? '';
    if (typeof a !== 'string') return yield* a;
    for (const ch of a.match(/[\s\S]{1,3}/g) ?? []) yield { type: 'token', text: ch };
    yield { type: 'done' };
  };
  return { stream, asked };
}
async function run(e: ReturnType<typeof engine>, way = schemaToolStream, signal = new AbortController().signal) {
  const out: StreamChunk[] = [];
  const counts: string[] = [];
  for await (const c of way(e.stream, REQ, signal, (...w) => counts.push(...w))) out.push(c);
  return { out, counts, calls: out.filter((c) => c.type === 'tool_call') };
}

describe('a step that only talked is asked again with a schema (Ollama)', () => {
  it('R328: an answer that is not what the calculator gave is seen', () => {
    const q = 'Ik koop 17 dozen met in elke doos 23 pennen, en ik heb er thuis nog 9. Hoeveel pennen heb ik dan?';
    expect(sumIgnored('17 × 23 = 402 pennen, 402 + 9 = 411 pennen', q, '17*12*23+9 = 4701\n')).toContain('411');
    expect(sumIgnored('17 × 23 = 391, met 9 erbij 400 pennen', q, '17*23+9 = 400\n')).toEqual([]);
    expect(sumIgnored('Je hebt 23 pennen per doos', q, '17*23+9 = 400\n')).toEqual([]);
    expect(sumIgnored('Dat zijn er 411', q, '')).toEqual([]);
  });
  it('R330: a number of the question that no sum used, while another took its place, is seen', () => {
    const q = 'Ik koop 17 dozen met in elke doos 23 pennen, en ik had er thuis al 9. Hoeveel pennen heb ik dan?';
    expect(sumLeftOut(q, '17*12 = 204\n(17*12)+9 = 213\n')).toEqual({ left: ['23'], own: ['12'] });
    expect(sumLeftOut(q, '17*23 = 391\n391+9 = 400\n')).toBeUndefined();
    expect(sumLeftOut('I am 40 and buy 3 books of 5 euro', '3*5 = 15\n')).toBeUndefined();
    expect(sumLeftOut(q, '')).toBeUndefined();
    // R332: every number used, and a 12 from nowhere; 60 minutes or 12 in an English question is nobody's mistake.
    expect(sumLeftOut(q, '17*12 = 204\n17*23 = 391\n17*12+17*23+9 = 604\n', true)?.own).toEqual(['12']);
    expect(sumLeftOut('Hoeveel minuten is 3 uur en 9 minuten?', '3*60+9 = 189\n', true)).toBeUndefined();
    expect(sumLeftOut('3 dozen eggs and 9 more', '3*12+9 = 45\n')).toBeUndefined();
  });
  it('R327: an endless reply is cut off and asked again without the schema', async () => {
    const e = engine('{"reason":"' + 'look it up again and again, '.repeat(4000), [{ type: 'token', text: 'ok' }, { type: 'done' }]);
    const r = await run(e);
    expect(r.calls).toHaveLength(0);
    expect(r.counts).toContain('schemaBad');
    expect(e.asked).toHaveLength(2);
    expect(r.out.some((c) => c.type === 'token' && c.text === 'ok')).toBe(true);
    expect(endless('{"tool":"search_web","arguments":{"query":"' + ' '.repeat(2000), 'search_web')).toBe(true);
    // R332: over a real connection the cut itself threw "This operation was aborted" and the whole answer was lost.
    const web = createServer((_, res) => void res.write(`{"reason":"${'look it up again and again, '.repeat(400)}`)).listen(0, '127.0.0.1');
    await once(web, 'listening');
    try {
      let asked = 0;
      const live = async function* (_req: ChatRequest, sig: AbortSignal): AsyncIterable<StreamChunk> {
        if (asked++) return yield* [{ type: 'token', text: 'ok' }, { type: 'done' }] as StreamChunk[];
        const body = (await fetch(`http://127.0.0.1:${(web.address() as AddressInfo).port}`, { signal: sig })).body!;
        for await (const part of body as unknown as AsyncIterable<Uint8Array>) yield { type: 'token', text: Buffer.from(part).toString() };
      };
      const out: StreamChunk[] = [];
      for await (const c of schemaToolStream(live, REQ, new AbortController().signal, () => {})) out.push(c);
      expect(out.some((c) => c.type === 'token' && c.text === 'ok')).toBe(true);
    } finally {
      web.closeAllConnections();
      web.close();
    }
    // A real, long file is no loop.
    expect(endless(Array.from({ length: 900 }, (_, i) => `  <li class="item">Row ${i} costs ${i * 7}</li>\\n`).join(''), 'write_file')).toBe(false);
  });
  it('the answer becomes one real tool call, shown while it is typed', async () => {
    const e = engine(j('make_pictures', { prompts: ['a red fox'] }));
    const { out, calls, counts } = await run(e);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ name: 'make_pictures', arguments: '{"prompts":["a red fox"]}' });
    expect(out.some((c) => c.type === 'tool_typing')).toBe(true);
    expect(out.some((c) => c.type === 'token')).toBe(false);
    expect(counts).toEqual(['talked', 'schema', 'schemaRan']);
    expect(e.asked).toHaveLength(1);
    expect(e.asked[0]).toMatchObject({ think: false, json: forceCallSchema(TOOLS) });
    expect(e.asked[0].tools).toBeUndefined();
    expect(e.asked[0].messages[0].content).toContain('"name":"read_file"');
  });
  it.each([
    ['an unknown tool', j('delete_all', {})],
    ['a missing argument', j('read_file', {})],
    ['a wrong type', j('read_file', { path: { a: 1 } })],
    ['half a call', j('read_file', { path: 'index.html' }).slice(0, -6)],
    ['a call cut off at the token limit', [{ type: 'token', text: j('read_file', { path: 'a' }) }, { type: 'done', stopped: 'length' }] as StreamChunk[]],
    ['a call whose stream broke off', [{ type: 'token', text: j('read_file', { path: 'a' }) }] as StreamChunk[]],
  ])('%s never runs: the step goes on in the ordinary way', async (_n, answer) => {
    const e = engine(answer, 'plain answer');
    const { calls, counts, out } = await run(e);
    expect(calls).toHaveLength(0);
    expect(counts).toEqual(['talked', 'schema', 'schemaBad']);
    expect(e.asked[1].json).toBeUndefined();
    expect(e.asked[1].tools).toEqual(TOOLS);
    expect(e.asked[1].toolChoice).toBeUndefined();
    expect(out.filter((c) => c.type === 'token').map((c) => (c as { text: string }).text).join('')).toBe('plain answer');
  });
  it('the model may say that no tool fits', async () => {
    const { calls, counts } = await run(engine(j('none', {}), 'which fox?'));
    expect(calls).toHaveLength(0);
    expect(counts).toContain('schemaNone');
  });
  it('a stopped turn runs nothing', async () => {
    const ctl = new AbortController();
    const e = engine(j('read_file', { path: 'a' }));
    ctl.abort();
    expect((await run(e, schemaToolStream, ctl.signal)).out).toEqual([]);
  });
  it('schema numbers are fixed the plain way, like any call', () => {
    expect(readForcedCall(j('make_pictures', { prompts: 'a fox' }), TOOLS)).toEqual({ call: { name: 'make_pictures', arguments: '{"prompts":["a fox"]}' } });
  });
  it('tool_choice is counted where the engine knows it', async () => {
    const { counts } = await run(engine([{ type: 'tool_call', index: 0, id: '1', name: 'read_file' }, { type: 'tool_call', index: 0, arguments: '{}' }, { type: 'done' }]), requiredToolStream);
    expect(counts).toEqual(['talked', 'required', 'requiredRan']);
  });
  it('the counts are kept per model', () => {
    countForced('ollama/a', 'talked', 'schema');
    countForced('ollama/a', 'talked');
    expect(forceCounts()['ollama/a']).toMatchObject({ talked: 2, schema: 1, schemaRan: 0 });
  });
});

describe('the small models answer in a fixed shape, reason first', () => {
  const keys = (s: Record<string, unknown>) => Object.keys(s.properties as object);
  it('the reason comes before the decision, in the schema and in the prompt', () => {
    expect(keys(PLAN_SCHEMA)[0]).toBe('why');
    expect(keys(PLAN_SCHEMA).indexOf('why')).toBeLessThan(keys(PLAN_SCHEMA).indexOf('action'));
    expect(keys(SUPERVISOR_SCHEMA)[0]).toBe('why');
    expect(keys(PICTURE_VERDICT_SCHEMA).slice(0, 2)).toEqual(['seen', 'problems']);
    expect(keys(PICTURE_VERDICT_SCHEMA).at(-1)).toBe('ok');
    expect(SUPERVISOR_SYSTEM.indexOf('"why"')).toBeLessThan(SUPERVISOR_SYSTEM.indexOf('"done"'));
  });
  it('they are flat: no object inside an object', () => {
    for (const s of [PLAN_SCHEMA, SUPERVISOR_SCHEMA, PICTURE_VERDICT_SCHEMA]) expect(JSON.stringify(s.properties)).not.toContain('"object"');
  });
  it('what they give is read', () => {
    const text = 'fix the menu scrolling and make the game work';
    const plan = parsePlan(JSON.stringify({ why: 'two bugs', unclear: '', intents: ['code'], level: 'hard', action: 'answer', count: 1, skills: false, tasks: ['menu', 'game'], files: ['index.html, style.css', 'game.js'], steps: [], question: '', buttons: [] }), heuristicPlan(text, false));
    expect(plan).toMatchObject({ level: 'hard', action: 'answer', tasks: ['menu', 'game'], files: [['index.html', 'style.css'], ['game.js']], why: 'two bugs' });
    expect(parseVerdict('{"why":"x","missing":[],"done":true,"next":"","askUser":""}')).toEqual({ done: true, missing: [], next: '' });
    expect(pictureVerdict('{"seen":"a fox","problems":[],"nsfw":false,"same":null,"ok":true}')).toMatchObject({ ok: true, seen: 'a fox' });
  });
});

describe('what the engines get', () => {
  let srv: Server;
  let url = '';
  const bodies: Record<string, unknown>[] = [];
  let refuse: ((b: Record<string, unknown>) => string | undefined) | undefined;
  beforeAll(async () => {
    srv = createServer((q, r) => {
      let s = '';
      q.on('data', (d) => (s += d));
      q.on('end', () => {
        if (q.method === 'GET') return void r.end('{"models":[]}');
        const b = JSON.parse(s) as Record<string, unknown>;
        bodies.push(b);
        const no = refuse?.(b);
        if (no) return void r.writeHead(400).end(JSON.stringify({ error: no }));
        r.end(q.url === '/api/chat' ? '{"message":{"content":"{}"},"done":true}\n' : 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n');
      });
    });
    await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', ok));
    url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  });
  afterAll(() => srv.close());
  const send = async (a: { stream(r: ChatRequest, s: AbortSignal): AsyncIterable<StreamChunk> }, r: Partial<ChatRequest>) => {
    bodies.length = 0;
    for await (const _ of a.stream({ model: 'm', messages: [{ role: 'user', content: 'x' }], ...r }, new AbortController().signal));
  };
  it('Ollama gets the schema in format, or plain json when it cannot use one', async () => {
    const a = ollamaAdapter({ id: 'o', kind: 'ollama', preset: 'ollama', baseUrl: url });
    await send(a, { json: SUPERVISOR_SCHEMA });
    expect(bodies[0].format).toEqual(SUPERVISOR_SCHEMA);
    await send(a, { json: true });
    expect(bodies[0].format).toBe('json');
    refuse = (b) => (typeof b.format === 'object' ? 'invalid JSON schema in format' : undefined);
    await send(a, { json: SUPERVISOR_SCHEMA });
    expect(bodies.map((b) => typeof b.format)).toEqual(['object', 'string']);
    await send(a, { json: SUPERVISOR_SCHEMA });
    expect(bodies.map((b) => b.format)).toEqual(['json']);
    refuse = undefined;
  });
  it('an engine that refuses tool_choice required gets the step without it', async () => {
    const a = openaiAdapter({ id: 'c', kind: 'openai', preset: 'custom', baseUrl: url } as never);
    await send(a, { tools: TOOLS, toolChoice: 'required' });
    expect(bodies.map((b) => b.tool_choice)).toEqual(['required']);
    refuse = (b) => (b.tool_choice ? 'tool_choice is not supported' : undefined);
    await send(a, { tools: TOOLS, toolChoice: 'required' });
    expect(bodies.map((b) => b.tool_choice)).toEqual(['required', undefined]);
    refuse = undefined;
  });
});
