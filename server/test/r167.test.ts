// R167: raw tool mode — an Ollama model writes its tool calls as text, so a file shows while it is typed. All against a
// fake Ollama (its /api/chat stream): chunks cut anywhere, several calls, broken calls, cut-off and stopped streams.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { Chat, ChatAttachment, ChatEvent, ChatModelSettings, LiveEvent } from '@hivemind/shared';
import { chatAgentTurn, type AgentTool } from '../src/agent/chatAgent.js';
import { DEFAULT_CHAT_MODEL_SETTINGS, normalizeChatModelSettings } from '../src/agent/chatModelSettings.js';
import { ArgsDecoder } from '../src/agent/liveView.js';
import { RawToolParser, rawToolMessages, rawToolStream, useRawTools } from '../src/agent/rawTools.js';
import { ollamaAdapter } from '../src/providers/ollama.js';
import type { ChatRequest, StreamChunk, ToolDef } from '../src/providers/types.js';

const def = (name: string): ToolDef => ({ type: 'function', function: { name, description: `${name} it`, parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } } } });
const TOOLS = [def('write_file'), def('read_file')];
const NAMES = new Set(['write_file', 'read_file']);
const block = (name: string, args: unknown) => `\`\`\`tool_call\n${JSON.stringify({ name, arguments: args })}\n\`\`\``;
const tagged = (name: string, args: unknown) => `<tool_call>\n${JSON.stringify({ name, arguments: args })}\n</tool_call>`;

/** Reads a text in pieces: the visible answer, the code as it is shown live per call, and the calls. */
function read(text: string, cuts: number | number[]) {
  const p = new RawToolParser(NAMES);
  const live: string[] = [];
  const files: (string | undefined)[] = [];
  const dec: ArgsDecoder[] = [];
  let shown = '';
  const take = (cs: ReturnType<RawToolParser['push']>) => {
    for (const c of cs)
      if (c.type === 'token') shown += c.text;
      else {
        const got = (dec[c.index] ??= new ArgsDecoder()).push(c.arguments ?? '');
        live[c.index] = (live[c.index] ?? '') + got.text;
        files[c.index] = got.file ?? files[c.index];
      }
  };
  const at = Array.isArray(cuts) ? cuts : Array.from({ length: Math.ceil(text.length / cuts) }, (_, i) => (i + 1) * cuts);
  let from = 0;
  for (const to of [...at, text.length]) {
    if (to > from) take(p.push(text.slice(from, to)));
    from = Math.max(from, to);
  }
  take(p.end());
  return { shown, live, files, calls: p.calls.map((c) => ({ name: c.name, args: JSON.parse(c.arguments) })), broken: p.broken, finished: p.finished };
}

const NASTY = 'a "quoted" \\ back\\\\slash\r\n\ttab Café ✓ 😀 \u0001\n```js\nconst t = "<tool_call>{\\"name\\":\\"x\\"}</tool_call>";\n```\n```tool_call\n{"name":"read_file","arguments":{}}\n```\n<tool_result name="x">\n}}]] {[';

describe('R167 — reading calls out of the text', () => {
  it('cut at every place: the same answer, live code and call, and no call text in the answer', () => {
    const args = { path: 'css/style.css', content: NASTY };
    for (const wrap of [block, tagged]) {
      const text = `I'll write it.\n\n${wrap('write_file', args)}\n`;
      const all = [...Array.from({ length: text.length }, (_, i) => [i]), ...[1, 2, 3, 5, 7]];
      for (const cuts of all) {
        const r = read(text, cuts);
        expect(r.broken).toBeUndefined();
        expect(r.shown.trim()).toBe("I'll write it.");
        expect(r.live).toEqual([NASTY]);
        expect(r.files).toEqual(['css/style.css']);
        expect(r.calls).toEqual([{ name: 'write_file', args }]);
      }
    }
  });
  it('unicode written as \\u escapes, and real line breaks inside a string', () => {
    const esc = '```tool_call\n{"name": "write_file", "arguments": {"path": "a.txt", "content": "Caf\\u00e9 \\ud83d\\ude00\nline 2\tx"}}\n```';
    for (let n = 1; n < 9; n++) {
      const r = read(esc, n);
      expect(r.live.join('')).toBe('Café 😀\nline 2\tx');
      expect(r.calls[0].args.content).toBe('Café 😀\nline 2\tx');
    }
  });
  it('several calls in one answer: own blocks, one block, with words in between', () => {
    const a = { path: 'a.js', content: 'A' };
    const b = { path: 'b.js', content: 'B' };
    const one = `\`\`\`tool_call\n${JSON.stringify({ name: 'write_file', arguments: a })}\n${JSON.stringify({ name: 'write_file', arguments: b })}\n\`\`\``;
    for (const [text, shown] of [[`${block('write_file', a)}\n${block('write_file', b)}`, ''], [one, ''], [`${tagged('write_file', a)}\nNow the next.\n${tagged('write_file', b)}`, 'Now the next.']] as const)
      for (const n of [1, 3, 1000]) {
        const r = read(text, n);
        expect(r.calls.map((c) => c.args)).toEqual([a, b]);
        expect(r.live).toEqual(['A', 'B']);
        expect(r.shown.trim()).toBe(shown);
      }
  });
  it('a ```json block or bare JSON is a call only when it is exactly a call of a real tool', () => {
    const json = JSON.stringify({ name: 'read_file', arguments: { path: 'a' } });
    for (const n of [1, 4, 500]) {
      expect(read(`\`\`\`json\n${json}\n\`\`\``, n)).toMatchObject({ shown: '', calls: [{ name: 'read_file' }] });
      expect(read(json, n)).toMatchObject({ shown: '', calls: [{ name: 'read_file' }] });
      for (const plain of ['```json\n{"name": "Ann", "age": 3}\n```\nok', '{"name": "read_file", "size": 3}', 'if (a < b) { c }\n{ d }', '`<tool_call>` starts a call', '```xml\n<tool_call>\n{"name":"read_file"}\n</tool_call>\n```\ndone `x`', '```js\nlet a = 1;\n```'])
        expect(read(plain, n)).toEqual({ shown: plain, live: [], files: [], calls: [], broken: undefined, finished: false });
    }
  });
  it('a broken call is never a call, and never shown as answer text', () => {
    const bad = [
      '```tool_call\n{"name": "write_file", "arguments": {"path": "a", "content": "<a class="x">"}}\n```', // quotes not escaped
      '```tool_call\n{"name": "write_file", "arguments": {"path": "a", "content": "half', // never finished
      '```tool_call\n{"name": "write_file", "arguments": {"path": "a"}}}\n```', // one brace too many
      '```tool_call\n{"name": "write_file", "path": "a"}\n```', // no arguments
      '```tool_call\nwrite_file path=a\n```',
      '<tool_call>\n<function=write_file>\n<parameter=path>\na\n</parameter>\n</function>\n</tool_call>',
      '<function=write_file>\n<parameter=path>a</parameter></function>',
    ];
    for (const text of bad)
      for (const n of [1, 6, 1000]) {
        const r = read(`Ok.\n${text}`, n);
        expect(r.broken).toBeTruthy();
        expect(r.shown.trim()).toBe('Ok.');
      }
  });
  it('stops reading when the model invents the result of its own call', () => {
    for (const n of [1, 5, 1000]) {
      const r = read(`${block('read_file', { path: 'a' })}\n<tool_result name="read_file">\nmade up`, n);
      expect(r).toMatchObject({ finished: true, shown: '' });
      expect(r.calls).toHaveLength(1);
    }
  });
});

describe('R167 — the conversation in the same format', () => {
  it('earlier calls and results are written as text and read back as the same calls', () => {
    const args = { path: 'a.js', content: NASTY };
    const out = rawToolMessages(
      [
        { role: 'user', content: 'make it' },
        { role: 'assistant', content: 'Sure.', toolCalls: [{ id: '1', name: 'write_file', arguments: JSON.stringify(args) }, { id: '2', name: 'read_file', arguments: '{}' }] },
        { role: 'tool', content: 'written', toolCallId: '1', toolName: 'write_file' },
        { role: 'tool', content: 'text', toolCallId: '2', toolName: 'read_file' },
      ],
      TOOLS,
    );
    expect(out.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(out[0].content).toContain('"name":"write_file"');
    expect(out[0].content.endsWith('make it')).toBe(true);
    expect(read(out[1].content, 3)).toMatchObject({ calls: [{ name: 'write_file', args }, { name: 'read_file', args: {} }] });
    expect(out[2].content).toContain('<tool_result name="write_file">\nwritten\n</tool_result>\n<tool_result name="read_file">\ntext\n</tool_result>');
    // R171: the last results say what was asked, so a small model goes on with that
    expect(out[2].content).toContain('not a message from the user. The last message was: "make it"');
    expect(JSON.stringify(out)).not.toMatch(/toolCalls|toolCallId/);
  });
});

// ---- a fake Ollama ----
type Line = Record<string, unknown>;
type Reply = { lines: Line[]; hang?: boolean };
let server: Server | undefined;
afterEach(() => {
  server?.closeAllConnections();
  server?.close();
  server = undefined;
});
async function fakeOllama(reply: (body: Record<string, any>, n: number) => Reply) {
  const bodies: Record<string, any>[] = [];
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      if (req.url !== '/api/chat') return void res.end(JSON.stringify({ models: [] }));
      const body = JSON.parse(raw);
      bodies.push(body);
      const r = reply(body, bodies.length);
      for (const l of r.lines) res.write(`${JSON.stringify(l)}\n`);
      if (!r.hang) res.end();
    });
  });
  await new Promise<void>((ok) => server!.listen(0, '127.0.0.1', ok));
  const adapter = ollamaAdapter({ id: 'o', kind: 'ollama', preset: 'ollama', baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` } as never);
  const stream = (_o: string, model: string, req: ChatRequest, signal: AbortSignal) => {
    const r = { ...req, model };
    const plain = (x: ChatRequest, g: AbortSignal) => adapter.stream(x, g);
    return useRawTools(r) ? rawToolStream(plain, r, signal) : plain(r, signal);
  };
  return { bodies, stream };
}
const DONE = { done: true, done_reason: 'stop', prompt_eval_count: 10, eval_count: 5 };
const say = (text: string, size = 4): Line[] => (text.match(new RegExp(`[\\s\\S]{1,${size}}`, 'g')) ?? []).map((content) => ({ message: { content } }));
const native = (name: string, args: unknown): Line => ({ message: { tool_calls: [{ function: { name, arguments: args } }] } });
const ask = (off = new Set<string>()): ChatRequest => ({ model: 'm', messages: [{ role: 'user', content: 'go' }], tools: TOOLS, rawTools: off });
async function collect(it: AsyncIterable<StreamChunk>, each?: (c: StreamChunk) => void) {
  const out: StreamChunk[] = [];
  let error: Error | undefined;
  try {
    for await (const c of it) {
      out.push(c);
      each?.(c);
    }
  } catch (e) {
    error = e as Error;
  }
  return { out, error, calls: out.filter((c) => c.type === 'tool_call'), text: out.map((c) => (c.type === 'token' ? c.text : '')).join('') };
}
const CALL = { path: 'a.css', content: 'b {\n  c: d;\n}\n' };
const sig = () => new AbortController().signal;

describe('R167 — the stream, with a fallback to native tools', () => {
  it('no tools field is sent; thinking first, typing next, then the same call native mode gives', async () => {
    const f = await fakeOllama(() => ({ lines: [{ message: { thinking: 'I need ```tool_call' } }, ...say(`Ok.\n${block('write_file', CALL)}`), DONE] }));
    const r = await collect(f.stream('u', 'm', ask(), sig()));
    expect(f.bodies).toHaveLength(1);
    expect(f.bodies[0].tools).toBeUndefined();
    expect(f.bodies[0].messages[0].content).toContain('tool_call');
    expect(r.calls).toEqual([{ type: 'tool_call', index: 0, id: expect.stringMatching(/^call_/), name: 'write_file', arguments: JSON.stringify(CALL) }]);
    expect(r.text.trim()).toBe('Ok.');
    const kinds = r.out.map((c) => c.type);
    expect(kinds.filter((k) => k === 'tool_typing').length).toBeGreaterThan(3);
    expect(kinds.indexOf('thinking')).toBeLessThan(kinds.indexOf('tool_typing'));
    expect(kinds.lastIndexOf('tool_typing')).toBeLessThan(kinds.indexOf('tool_call'));
    expect(kinds.at(-1)).toBe('done');
  });
  it('a broken second call: neither runs, the step goes once more with native tools, and the model stays native', async () => {
    const f = await fakeOllama((b) => (b.tools ? { lines: [native('write_file', CALL), DONE] } : { lines: [...say(`${block('read_file', { path: 'x' })}\n\`\`\`tool_call\n{"name": "write_file", "arguments": {"content": "<a b="c">"}}\n\`\`\``), DONE] }));
    const off = new Set<string>();
    const r = await collect(f.stream('u', 'm', ask(off), sig()));
    expect(f.bodies.map((b) => !!b.tools)).toEqual([false, true]);
    expect(f.bodies[1].messages).toEqual([{ role: 'user', content: 'go' }]);
    expect(r.calls.map((c) => c.type === 'tool_call' && [c.name, c.arguments])).toEqual([['write_file', JSON.stringify(CALL)]]);
    expect(r.out.filter((c) => c.type === 'tool_retry')).toHaveLength(1);
    await collect(f.stream('u', 'm', ask(off), sig()));
    expect(f.bodies.map((b) => !!b.tools)).toEqual([false, true, true]);
  });
  it('Ollama reads the call itself: used when complete, native tools when it fails on it', async () => {
    const f = await fakeOllama(() => ({ lines: [native('read_file', { path: 'a' }), DONE] }));
    expect((await collect(f.stream('u', 'm', ask(), sig()))).calls).toHaveLength(1);
    server!.close();
    const g = await fakeOllama((b) => (b.tools ? { lines: [native('read_file', { path: 'a' }), DONE] } : { lines: [{ error: 'error parsing tool call: raw=...' }] }));
    expect((await collect(g.stream('u', 'm', ask(), sig()))).calls).toHaveLength(1);
    expect(g.bodies).toHaveLength(2);
  });
  it('another error is not hidden behind a second try', async () => {
    const f = await fakeOllama(() => ({ lines: [{ error: 'out of memory' }] }));
    const r = await collect(f.stream('u', 'm', ask(), sig()));
    expect(r.error?.message).toMatch(/out of memory/);
    expect(f.bodies).toHaveLength(1);
  });
  it('cut off at the token limit: no call runs, not even a complete one before it', async () => {
    for (const text of [block('write_file', CALL), `${block('write_file', CALL)}\n\`\`\`tool_call\n{"name": "write_file", "arguments": {"path": "b`]) {
      const f = await fakeOllama(() => ({ lines: [...say(text), { ...DONE, done_reason: 'length' }] }));
      const r = await collect(f.stream('u', 'm', ask(), sig()));
      expect(r.calls).toEqual([]);
      expect(r.error?.message).toMatch(/tool call arguments were cut off/);
      server!.close();
    }
  });
  it('the connection breaks off after a complete call: that call does not run, native tools take over', async () => {
    const f = await fakeOllama((b) => (b.tools ? { lines: [native('read_file', { path: 'n' }), DONE] } : { lines: say(block('write_file', CALL)) }));
    const r = await collect(f.stream('u', 'm', ask(), sig()));
    expect(r.calls.map((c) => c.type === 'tool_call' && c.name)).toEqual(['read_file']);
  });
  it('stopped halfway or right after a whole call: nothing runs and nothing is asked again', async () => {
    for (const text of [block('write_file', CALL).slice(0, 60), block('write_file', CALL)]) {
      const f = await fakeOllama(() => ({ lines: say(text, 1000), hang: true }));
      const stop = new AbortController();
      const r = await collect(f.stream('u', 'm', ask(), stop.signal), (c) => c.type === 'tool_typing' && setTimeout(() => stop.abort(), 20));
      expect(r.calls).toEqual([]);
      expect(f.bodies).toHaveLength(1);
      server!.closeAllConnections();
      server!.close();
    }
  });
  it('native from the start: not asked for, no tools, or a step that must call a tool', () => {
    const off = new Set<string>();
    expect(useRawTools({ ...ask(), rawTools: undefined })).toBe(false);
    expect(useRawTools({ ...ask(), tools: [] })).toBe(false);
    expect(useRawTools(ask(off))).toBe(true);
    expect(useRawTools({ ...ask(off), toolChoice: 'required' })).toBe(false);
    expect(useRawTools(ask(off))).toBe(false);
  });
  it('the setting is on by default (also for older settings) and can be turned off', () => {
    expect(normalizeChatModelSettings({}).liveToolCalls).toBe(true);
    expect(normalizeChatModelSettings({ liveToolCalls: false }).liveToolCalls).toBe(false);
    expect(normalizeChatModelSettings({ gpuMove: true }, normalizeChatModelSettings({ liveToolCalls: false })).liveToolCalls).toBe(false);
  });
});

describe('R167 — a whole chat turn', () => {
  const SETTINGS: ChatModelSettings = {
    ...DEFAULT_CHAT_MODEL_SETTINGS,
    locked: { easy: 'p/easy', normal: 'p/normal', hard: 'p/hard' },
    unlocked: { easy: 'p/easy', normal: 'p/normal', hard: 'p/hard' },
    planner: { locked: 'p/plan', unlocked: 'p/plan' },
    supervisor: { ...DEFAULT_CHAT_MODEL_SETTINGS.supervisor!, enabled: false },
  };
  async function turn(first: (b: Record<string, any>) => Line[], more: Record<string, unknown> = {}) {
    const ran: unknown[] = [];
    const tool: AgentTool = { def: def('write_file'), label: (a: any) => `Writing ${a.path}`, run: async (a: unknown) => (ran.push(a), { text: 'written' }) } as never;
    let agentCalls = 0;
    const f = await fakeOllama((b) => {
      const isAgent = !!b.tools || JSON.stringify(b.messages).includes('# Tools');
      if (!isAgent) return { lines: [...say('{"level":"normal","action":"answer"}'), DONE] };
      return { lines: ++agentCalls === 1 || (b.tools && !ran.length) ? first(b) : [...say('All done.'), DONE] };
    });
    const now = new Date().toISOString();
    const chat = { id: 'c167', title: 't', lock: 'locked', preset: 'agent', attachments: [], artifacts: [], createdAt: now, updatedAt: now } as unknown as Chat;
    const attachments: ChatAttachment[] = [{ kind: 'mode', id: 'normal', name: 'Normal' }];
    const evs: ChatEvent[] = [];
    for await (const e of chatAgentTurn(
      { ownerId: 'u1', chat, history: [], message: { id: 'm1', role: 'user', text: 'write the file a.css please', createdAt: now }, attachments, signal: sig() },
      { settings: () => SETTINGS, stream: f.stream, tools: () => [tool], ...more } as never,
    ))
      evs.push(e);
    const live = evs.filter((e): e is LiveEvent => e.type === 'live' && e.kind === 'code');
    return { evs, ran, live, bodies: f.bodies };
  }
  it('shows the file as live code once, runs the call once, and keeps the call text out of the answer', async () => {
    const r = await turn(() => [...say(`Writing it.\n${block('write_file', CALL)}`), DONE]);
    expect(r.ran).toEqual([CALL]);
    expect(r.live.map((e) => e.text).join('')).toBe(CALL.content);
    expect(r.live.at(-1)).toMatchObject({ file: 'a.css', tool: 'write_file', stream: 'main' });
    expect(r.evs.map((e) => (e.type === 'token' ? e.text : '')).join('')).not.toMatch(/tool_call|"arguments"/);
    // The next step reads the call and its result as text too.
    const next = r.bodies.find((b) => JSON.stringify(b.messages).includes('</tool_result>'))!;
    expect(next.tools).toBeUndefined();
    expect(next.messages.some((m: { role: string }) => m.role === 'tool')).toBe(false);
  });
  it('a slow model is not stopped by the time limit of a streamed call; one that repeats itself for ever still is', async () => {
    const slow = await turn(() => [...say(block('write_file', CALL)), DONE], { toolCallMaxMs: -1 });
    expect(slow.ran).toEqual([CALL]);
    const loop = await turn((b) => (JSON.stringify(b.messages).includes('never finished') ? [...say('Stopped.'), DONE] : [...say(`\`\`\`tool_call\n{"name": "write_file", "arguments": {"path": "a", "content": "${'the same line again\\n'.repeat(400)}`, 40), DONE]));
    expect(loop.ran).toEqual([]);
    expect(loop.evs.some((e) => e.type === 'watch' && /write_file call keeps repeating/.test(e.note))).toBe(true);
  });
  it('a broken typed call never runs; the native one does, and the words before it are not doubled', async () => {
    const r = await turn((b) => (b.tools ? [...say('Writing it.'), native('write_file', CALL), DONE] : [...say('Writing it.\n```tool_call\n{"name": "write_file", "arguments": {"path": "a.css", "content": "<a b="c">"}}\n```'), DONE]));
    expect(r.ran).toEqual([CALL]);
    const lastRedo = r.evs.findIndex((e) => e.type === 'redo');
    expect(lastRedo).toBeGreaterThan(-1);
    const after = r.evs.slice(lastRedo).map((e) => (e.type === 'token' ? e.text : '')).join('');
    expect(after.match(/Writing it\./g)).toHaveLength(1);
  });
});

describe('R344 — a model that writes the same call for ever', () => {
  const req = { model: 'm', messages: [{ role: 'user', content: 'go' }], tools: TOOLS, rawTools: new Set<string>() } as unknown as ChatRequest;
  const run = async (piece: (i: number) => StreamChunk) => {
    let pulled = 0;
    async function* endless(): AsyncIterable<StreamChunk> {
      for (; pulled < 1000; ) yield piece(pulled++);
    }
    const out: StreamChunk[] = [];
    for await (const c of rawToolStream(() => endless(), req, new AbortController().signal)) out.push(c);
    return { pulled, calls: out.filter((c) => c.type === 'tool_call').map((c) => c.type === 'tool_call' && c.arguments) };
  };
  it('keeps one and stops reading, typed or read by Ollama; different calls all stay', async () => {
    const typed = await run(() => ({ type: 'token', text: `${block('read_file', { path: 'a' })}\n` }));
    expect(typed.calls).toEqual(['{"path":"a"}']);
    expect(typed.pulled).toBeLessThan(5);
    const own = await run((i) => ({ type: 'tool_call', index: i, name: 'read_file', arguments: '{"path":"a"}' }));
    expect(own).toEqual({ pulled: 2, calls: ['{"path":"a"}'] });
    expect(read(`${block('read_file', { path: 'a' })}\n${block('read_file', { path: 'b' })}`, 3).calls).toHaveLength(2);
  });
});
