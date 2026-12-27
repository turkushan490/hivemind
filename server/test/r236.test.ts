// R236: long chats keep their memory: the room follows the model, a long history is summed up in parts and once, and
// what was said earlier in this chat is found again word for word (also after summing up, never from another chat).
import type { Chat, ChatEvent, ChatModelSettings, ChatTurnMessage } from '@hivemind/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AgentTool, ChatAgentDeps, ChatTurnInput } from '../src/agent/chatAgent.js';
import type { ChatRequest, StreamChunk } from '../src/providers/types.js';
import { bearer, testApp } from './helpers.js';

/** The API tests below run the real routes and store with a scripted model. */
const fake = vi.hoisted(() => ({ over: {} as Record<string, unknown> }));
vi.mock('../src/agent/chatAgentDeps.js', async (orig) => {
  const real = await orig<typeof import('../src/agent/chatAgentDeps.js')>();
  return { ...real, defaultChatDeps: () => ({ ...real.defaultChatDeps(), ...fake.over }) };
});

let app: FastifyInstance;
let agent: typeof import('../src/agent/chatAgent.js');
let long: typeof import('../src/agent/longChat.js');
let store: typeof import('../src/services/chatStore.js');
let SETTINGS: ChatModelSettings;
beforeAll(async () => {
  ({ app } = await testApp('r236', [
    ['a', 'user'],
    ['b', 'user'],
  ]));
  agent = await import('../src/agent/chatAgent.js');
  long = await import('../src/agent/longChat.js');
  store = await import('../src/services/chatStore.js');
  const { DEFAULT_CHAT_MODEL_SETTINGS } = await import('../src/agent/chatModelSettings.js');
  const tiers = { easy: 'p/easy', normal: 'p/normal', hard: 'p/hard' };
  SETTINGS = { ...DEFAULT_CHAT_MODEL_SETTINGS, locked: tiers, unlocked: tiers, planner: { locked: 'p/plan', unlocked: 'p/plan' }, supervisor: { ...DEFAULT_CHAT_MODEL_SETTINGS.supervisor!, enabled: false } };
}, 30_000);
afterAll(() => app?.close());

const GB = 1024 ** 3;
const BIG = { max: 262_144 }; // no memory numbers: 128K is possible, so the room is the ceiling
let nr = 0;
const m = (role: ChatTurnMessage['role'], text: string, more: Partial<ChatTurnMessage> = {}): ChatTurnMessage => ({ id: `m${++nr}`, role, text, createdAt: '', ...more });
const textOf = (h: ChatTurnMessage[]) => h.map((x) => x.text).join('');
const live = () => new AbortController().signal;

const WORDS = 'garden window paper river engine carpet planet basket ladder orange copper meadow violin bridge candle harbor pencil rocket saddle tunnel'.split(' ');
/** Filler: a message of about `chars` characters with its own words and a number, never the planted fact. */
function filler(i: number, chars: number): string {
  let s = `Point ${i}: we use ${i * 3} pieces.`;
  for (let k = 0; s.length < chars; k++) s += ` ${WORDS[(i * 7 + k * 3) % WORDS.length]} ${WORDS[(i + k * k) % WORDS.length]}${k % 9 === 8 ? '.' : ''}`;
  return s;
}
const FACT = 'The code name is "Blue Heron", the tank is 37 by 12 cm, and one rule: the lid stays unpainted.';
/** A chat with the fact in its fifth message. */
const chatOf = (messages: number, chars: number) => Array.from({ length: messages }, (_, i) => m(i % 2 ? 'assistant' : 'user', i === 4 ? `${filler(i, 900)} ${FACT} ${filler(i + 1, 900)}` : filler(i, chars)));

describe('historyRoom', () => {
  it('follows what the model and the server can hold, between the floor and the ceiling', () => {
    expect(long.historyRoom(undefined)).toBe(24_000);
    expect(long.historyRoom({ max: 8192 })).toBe(24_000);
    expect(long.historyRoom({ max: 65_536 })).toBe(Math.floor(65_536 * 0.6));
    expect(long.historyRoom(BIG)).toBe(long.HISTORY_CEILING);
    expect(long.historyRoom({ max: 1_000_000, perToken: 20_480, free: 60 * GB })).toBe(78_000);
    expect(long.historyRoom({ max: 262_144, perToken: 200_000, free: 9 * GB })).toBe(24_000); // little memory free
    expect(long.historyRoom(BIG, { ceiling: 50_000 })).toBe(50_000);
  });
  it('the window always holds a full room, its rules and tools', () => {
    for (const l of [undefined, { max: 65_536 }, BIG, { max: 262_144, perToken: 200_000, free: 9 * GB }, { max: 262_144, perToken: 200_000, free: 28 * GB }]) {
      const chars = long.historyRoom(l) * 4;
      const size = agent.contextFor([{ content: 'x'.repeat(chars) }], [{ t: 'y'.repeat(12_000) }], l);
      expect(size).toBeGreaterThanOrEqual((chars + 12_000) / 3.2 + 4096);
    }
  });
  it('contextFor climbs the ladder up to the cap, never under the normal window', () => {
    const p = (tokens: number) => [{ content: 'x'.repeat(Math.round(tokens * 3.2)) }];
    expect(agent.contextFor(p(1000), [], { max: 8192 })).toBe(agent.CHAT_CONTEXT);
    expect(agent.contextFor(p(50_000), [], BIG)).toBe(65_536);
    expect(agent.contextFor(p(150_000), [], { max: 262_144, perToken: 20_480, free: 60 * GB })).toBe(196_608);
    expect(agent.contextFor(p(900_000), [], { max: 262_144, perToken: 20_480, free: 60 * GB })).toBe(262_144);
    expect(agent.contextFor(p(900_000), [])).toBe(131_072); // limits not known: as before
  });
});

describe('what stays whole', () => {
  it('4 messages, more when small, fewer only when 4 do not fit', () => {
    expect(long.keepWhole(Array.from({ length: 30 }, () => m('user', 'x'.repeat(8000))), 24_000)).toBe(4);
    expect(long.keepWhole(Array.from({ length: 30 }, () => m('user', 'x'.repeat(2400))), 24_000)).toBe(10);
    expect(long.keepWhole(Array.from({ length: 30 }, () => m('user', 'x'.repeat(90_000))), 24_000)).toBe(2);
    expect(long.keepWhole([m('user', 'hi')], 24_000)).toBe(1);
  });
  it('a small older part is not summed up again and again', () => {
    expect(long.worthSumming([m('summary', 'x'.repeat(90_000)), m('user', 'ok')], 24_000)).toBe(false);
    expect(long.worthSumming([m('summary', 's'), m('user', 'x'.repeat(8000))], 24_000)).toBe(true);
    expect(long.worthSumming([], 24_000)).toBe(false);
  });
});

describe('partsOf', () => {
  it('cuts at message borders, in order, and leaves nothing out', () => {
    const h = Array.from({ length: 40 }, (_, i) => m(i % 2 ? 'assistant' : 'user', filler(i, 700)));
    const parts = long.partsOf(h, 3000);
    expect(parts.length).toBeGreaterThan(5);
    expect(parts.flat().map((x) => x.id)).toEqual(h.map((x) => x.id));
    for (const p of parts) expect(p.map(long.historyLine).join('\n\n').length).toBeLessThanOrEqual(3000);
  });
  it('one huge message is cut inside; its pictures are named once', () => {
    const big = m('user', `${filler(1, 9000)}\n${'😀'.repeat(3000)}`, { images: ['chats/a/1.png'] });
    const h = [m('user', 'before'), big, m('assistant', 'after')];
    const parts = long.partsOf(h, 2000);
    expect(textOf(parts.flat())).toBe(textOf(h));
    for (const p of parts) expect(p.map(long.historyLine).join('\n\n').length).toBeLessThanOrEqual(2000);
    expect(parts.flat().filter((x) => x.images?.length)).toHaveLength(1);
    for (const p of parts.flat()) expect(p.text).not.toMatch(/[\ud800-\udbff]$/);
    expect(long.partsOf([], 2000)).toEqual([]);
  });
  it('more time for more calls', () => {
    expect(long.summaryMs([m('user', 'hi')])).toBe(600_000);
    expect(long.summaryMs([m('user', 'hi')], 120_000)).toBe(120_000);
    // 14 parts and the join, 2 minutes each.
    expect(long.summaryMs([m('user', 'x'.repeat(1_000_000))])).toBe(15 * 120_000);
  });
});

describe('lookBack', () => {
  const chat = [...chatOf(60, 800), m('summary', 'Blue Heron is in the summary too')];
  it('finds the message with its number and who said it, about 600 characters around the hit', () => {
    const [p] = long.lookBack(chat, 'what is the code name again?');
    expect(p).toMatchObject({ n: 5, who: 'user' });
    expect(p.text).toContain('Blue Heron');
    expect(p.text.length).toBeLessThanOrEqual(604);
    expect(long.lookBack(chat, 'hoe groot is de tank?')[0].text).toContain('37 by 12 cm');
    expect(long.lookBack(chat, 'x', { max: 2 }).length).toBeLessThanOrEqual(2);
  });
  it('rare words, numbers, names and quotes count more; stop words of both languages do not count', () => {
    const h = [m('user', 'the shed and the garden and the garden path'), m('assistant', 'part PX-4410 for the garden'), m('user', 'garden garden garden')];
    expect(long.lookBack(h, 'garden PX-4410')[0].n).toBe(2);
    expect(long.lookBack(h, 'garden 4410')[0].n).toBe(2);
    expect(long.lookBack(h, 'what did you say about it, en wat was dat ook alweer met de')).toEqual([]);
    const q = [m('user', 'red door, blue wall'), m('user', 'a blue door it is'), m('user', 'the door is not blue')];
    expect(long.lookBack(q, 'which one was the "blue door"')[0].n).toBe(2);
  });
  it('newest first among equals, the same text once, a message still in the prompt is skipped but keeps its number', () => {
    const h = [m('user', 'colour is teal, one'), m('user', 'colour is teal, two'), m('user', 'colour is teal, two')];
    expect(long.lookBack(h, 'colour teal').map((p) => p.n)).toEqual([3, 1]);
    expect(long.lookBack(h, 'colour teal', { skip: new Set([h[2].id]) }).map((p) => p.n)).toEqual([2, 1]);
  });
  it('an earlier question does not win from the answer', () => {
    const h = [m('user', 'The roof colour is teal.'), m('assistant', 'Noted.'), m('user', 'What is the roof colour?')];
    expect(long.lookBack(h, 'roof colour')[0].n).toBe(1);
  });
  it('strong: nothing for a message that does not point back', () => {
    for (const q of ['thanks, go on', 'what should we do next?', 'write a poem about a llama in Paris with an engine']) expect(long.lookBack(chat, q, { strong: true })).toEqual([]);
    expect(long.lookBack(chat, 'is the lid painted or unpainted?', { strong: true, max: 3 })[0].text).toContain('unpainted');
  });
  it('the block for the prompt has a clear heading and at most 2,500 characters', () => {
    const p = (n: number) => ({ n, who: 'user' as const, text: 'y'.repeat(600), score: 1 });
    const b = long.earlierBlock([1, 2, 3, 4, 5, 6].map(p));
    expect(b).toContain('FROM EARLIER IN THIS CHAT (word for word)');
    expect(b).toMatch(/quotes of earlier messages/);
    expect(b.length).toBeLessThanOrEqual(2500);
    expect(b).toContain('[message 3, the user]');
    expect(long.earlierBlock([])).toBe('');
  });
  it('the tool: quotes, a plain line when nothing matches, and an error without a query', async () => {
    const t = long.lookBackTool(() => chat);
    expect(t.def.function.name).toBe('look_back');
    expect((await t.run({ query: 'Blue Heron' }, live())).text).toMatch(/\[message 5, the user\][\s\S]*37 by 12/);
    expect((await t.run({ query: 'zeppelin' }, live())).text).toMatch(/Nothing in the earlier messages/);
    expect((await t.run({}, live())).failed).toBe(true);
  });
});

/** A summary model: `say` gives the text (or throws) for each call. */
function summariser(say: (req: ChatRequest, n: number) => string) {
  const calls: ChatRequest[] = [];
  const deps = {
    settings: () => SETTINGS,
    stream: async function* (_o: string, _m: string, req: ChatRequest): AsyncGenerator<StreamChunk> {
      calls.push(req);
      yield { type: 'token', text: say(req, calls.length) };
      yield { type: 'done' };
    },
  } as ChatAgentDeps;
  return { calls, deps };
}
const sys = (r: ChatRequest) => String(r.messages[0]?.content ?? '');
const partNo = (r: ChatRequest) => Number(/This is part (\d+) of/.exec(sys(r))?.[1] ?? 0);

describe('summarizeHistory', () => {
  it('a short history is one call', async () => {
    const s = summariser(() => 'All of it.');
    const out = await agent.summarizeHistory(s.deps, 'a', 'p/x', chatOf(10, 500), live());
    expect(s.calls).toHaveLength(1);
    expect(out).toMatch(/^All of it\.[\s\S]*KEPT FACTS[\s\S]*Blue Heron/);
  });
  it('a long one: every part in order, then one join; nothing of the text is left out and each call fits', async () => {
    const h = chatOf(100, 4000);
    const s = summariser((r) => (partNo(r) ? `Summary ${partNo(r)}` : 'Joined.'));
    const out = await agent.summarizeHistory(s.deps, 'a', 'p/x', h, live());
    const n = long.partsOf(h, long.SUMMARY_PART_CHARS).length;
    expect(n).toBeGreaterThan(3);
    expect(s.calls.map(partNo)).toEqual([...Array.from({ length: n }, (_, i) => i + 1), 0]);
    const read = s.calls.slice(0, n).map((c) => c.messages[1].content).join('\n\n');
    for (const x of h) expect(read.includes(x.text)).toBe(true);
    expect(s.calls[n].messages[1].content).toBe(Array.from({ length: n }, (_, i) => `Summary ${i + 1}`).join('\n\n'));
    for (const c of s.calls) expect(c.numCtx).toBe(agent.CHAT_CONTEXT);
    expect(out).toMatch(/^Joined\.[\s\S]*KEPT FACTS/);
  });
  it('a part that fails is tried once more; failing again, its own lines stand in', async () => {
    const h = chatOf(100, 4000);
    const once = summariser((r, n) => {
      if (n === 1) throw new Error('busy');
      return partNo(r) ? `Summary ${partNo(r)}` : 'Joined.';
    });
    expect(await agent.summarizeHistory(once.deps, 'a', 'p/x', h, live())).not.toMatch(/could not be summed up/);
    expect(once.calls.filter((c) => partNo(c) === 1)).toHaveLength(2);

    const never = summariser((r) => {
      if (partNo(r) === 1) throw new Error('busy');
      return partNo(r) ? `Summary ${partNo(r)}` : 'Joined.';
    });
    const out = await agent.summarizeHistory(never.deps, 'a', 'p/x', h, live());
    expect(never.calls.filter((c) => partNo(c) === 1)).toHaveLength(2);
    expect(out).toMatch(/Part 1 of \d+ could not be summed up[\s\S]*Blue Heron[\s\S]*KEPT FACTS/);
  });
  it('a failed join keeps the summaries of the parts; an earlier summary in a failed part stays whole', async () => {
    const h = [m('summary', 'The boat is called Otter.'), ...chatOf(100, 4000)];
    const s = summariser((r) => (partNo(r) > 1 ? `Summary ${partNo(r)}` : ''));
    const out = await agent.summarizeHistory(s.deps, 'a', 'p/x', h, live());
    expect(out).toContain('Summary 2\n\nSummary 3');
    expect(out).toContain('The boat is called Otter.');
  });
  it('nothing works: it throws, so the caller keeps the messages', async () => {
    const s = summariser(() => {
      throw new Error('no model');
    });
    await expect(agent.summarizeHistory(s.deps, 'a', 'p/x', chatOf(100, 4000), live())).rejects.toThrow('no model');
  });
  it('Stop ends it at once', async () => {
    const c = new AbortController();
    const s = summariser((_r, n) => {
      if (n === 2) c.abort(new Error('stopped'));
      return 'x';
    });
    await expect(agent.summarizeHistory(s.deps, 'a', 'p/x', chatOf(100, 4000), c.signal)).rejects.toThrow('stopped');
    expect(s.calls).toHaveLength(2);
  });
});

/** The chat model of a whole turn: plans, sums up, looks back once when it can, then answers. */
function model(o: { look?: string } = {}) {
  const reqs: { model: string; req: ChatRequest }[] = [];
  const stream: ChatAgentDeps['stream'] = async function* (_o, id, req) {
    reqs.push({ model: id, req });
    const s = sys(req);
    if (s.startsWith('You plan ONE turn')) yield { type: 'token', text: '{"level":"normal","action":"answer","intents":["answer"],"why":"a question"}' };
    else if (s.startsWith('Summarise this conversation')) yield { type: 'token', text: 'They talked about many things.' };
    else if (o.look && req.tools?.some((t) => t.function.name === 'look_back') && !req.messages.some((x) => x.toolCalls?.length)) yield { type: 'tool_call', index: 0, id: 'c1', name: 'look_back', arguments: JSON.stringify({ query: o.look }) };
    else yield { type: 'token', text: 'It is what you said.' };
    yield { type: 'done', inputTokens: 10 };
  };
  const sums = () => reqs.filter((r) => sys(r.req).startsWith('Summarise this conversation'));
  const answers = () => reqs.filter((r) => /^p\/(?:easy|normal|hard)$/.test(r.model) && !sys(r.req).startsWith('Summarise') && !sys(r.req).startsWith("You check an assistant's"));
  return { reqs, stream, sums, answers };
}
const reader: AgentTool = { def: { type: 'function', function: { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: {} } } }, label: () => 'Reading', run: async () => ({ text: 'x' }) };
const writer: AgentTool = { def: { type: 'function', function: { name: 'write_file', description: 'Write a file', parameters: { type: 'object', properties: {} } } }, label: () => 'Writing', run: async () => ({ text: 'x' }) };
const theChat = (id: string): Chat => ({ id, title: 'T', lock: 'locked', preset: 'agent', attachments: [], artifacts: [], createdAt: '', updatedAt: '' });
const notes = (evs: ChatEvent[]) => evs.flatMap((e) => (e.type === 'watch' ? [e.note] : []));
async function run(text: string, history: ChatTurnMessage[], deps: Partial<ChatAgentDeps>, more: Partial<ChatTurnInput> = {}) {
  const evs: ChatEvent[] = [];
  const message = m('user', text);
  for await (const e of agent.chatAgentTurn({ ownerId: 'a', chat: theChat('c1'), history, message, attachments: [{ kind: 'mode', id: 'normal', name: 'Normal' }], signal: live(), ...more }, { settings: () => SETTINGS, stream: model().stream, ...deps })) evs.push(e);
  return { evs, message };
}

describe('a whole turn in a chat of about 400k tokens', () => {
  it('sums up once, still knows the planted fact, finds it with look_back, and never reads another chat', async () => {
    const stored: Record<string, ChatTurnMessage[]> = { c1: chatOf(400, 4100), c2: [m('user', 'The code name is "Red Otter".')] };
    expect(long.historyTokens(stored.c1)).toBeGreaterThan(390_000);
    const asked: string[] = [];
    const chatMessages = (owner: string, id: string) => {
      asked.push(`${owner}/${id}`);
      return stored[id];
    };
    const deps = { memoryLimits: async () => BIG, chatMessages, tools: () => [reader, writer] };
    const saved: { text: string; upTo: string }[] = [];
    const m1 = model();
    const first = await run('What is the code name, and how big is the tank?', stored.c1, { ...deps, stream: m1.stream }, { onSummary: (s) => void saved.push(s) });
    expect(m1.sums().length).toBeGreaterThan(5);
    expect(saved).toHaveLength(1);
    expect(notes(first.evs).filter((n) => /summarised \d+ earlier messages/.test(n))).toHaveLength(1);
    // The prompt: the quote word for word, under its heading.
    const prompt = JSON.stringify(m1.answers()[0].req.messages);
    expect(prompt).toContain(long.EARLIER_HEADING);
    expect(sys(m1.answers()[0].req).split(long.EARLIER_HEADING)[1]).toMatch(/Blue Heron[\s\S]*37 by 12 cm[\s\S]*lid stays unpainted/);

    // The caller saved it: the next message does not sum up again and still has the fact.
    const answer = first.evs.find((e): e is Extract<ChatEvent, { type: 'done' }> => e.type === 'done')!.message;
    stored.c1 = [...stored.c1, first.message, m('summary', saved[0].text, { meta: { compactedUpTo: saved[0].upTo } }), answer];
    const m2 = model({ look: 'code name' });
    const second = await run('And what was the rule about the lid?', agent.agentHistory(stored.c1), { ...deps, stream: m2.stream }, { onSummary: (s) => void saved.push(s) });
    expect(m2.sums()).toHaveLength(0);
    expect(saved).toHaveLength(1);
    expect(sys(m2.answers()[0].req)).toMatch(/lid stays unpainted/);
    // A read-only turn (a question): the writing tool is gone, look_back is there and finds the message.
    const offered = m2.answers()[0].req.tools!.map((t) => t.function.name);
    expect(offered).toContain('look_back');
    expect(offered).not.toContain('write_file');
    const row = second.evs.find((e): e is Extract<ChatEvent, { type: 'tool' }> => e.type === 'tool' && e.status === 'done' && /Looking back/.test(e.name));
    expect(row).toBeTruthy();
    expect(JSON.stringify(m2.answers()[1].req.messages)).toMatch(/Quotes from earlier messages[\s\S]*message 5, the user[\s\S]*Blue Heron/);
    // Only this chat was read.
    expect(new Set(asked)).toEqual(new Set(['a/c1']));
    expect(JSON.stringify([...m1.reqs, ...m2.reqs])).not.toContain('Red Otter');
  }, 60_000);

  it('a chat that fits is not summed up: the window grows, said once', async () => {
    const h = chatOf(60, 4000); // about 60k tokens
    const m1 = model({ look: 'tank' });
    const { evs } = await run('What is the code name?', h, { stream: m1.stream, memoryLimits: async () => BIG, chatMessages: () => h, tools: () => [reader] });
    expect(m1.sums()).toHaveLength(0);
    expect(notes(evs).filter((n) => /^Memory 32K to 128K: this chat is long$/.test(n))).toHaveLength(1);
    expect(m1.answers()[0].req.numCtx).toBe(131_072);
    // No summary: nothing is quoted by code (it is all in the prompt), but the tool is there after 20 messages.
    expect(sys(m1.answers()[0].req)).not.toContain(long.EARLIER_HEADING);
    expect(m1.answers()[0].req.tools!.map((t) => t.function.name)).toContain('look_back');
  });

  it('a short chat gets no look_back and no notes', async () => {
    const h = chatOf(6, 300);
    const m1 = model();
    const { evs } = await run('What is the code name?', h, { stream: m1.stream, memoryLimits: async () => BIG, chatMessages: () => h, tools: () => [reader] });
    expect(m1.answers()[0].req.tools!.map((t) => t.function.name)).not.toContain('look_back');
    expect(notes(evs).filter((n) => /^Memory|summarised/.test(n))).toEqual([]);
  });

  it('summing up fails: the turn goes on with every message and says so', async () => {
    const h = chatOf(60, 4000);
    const m1 = model();
    const stream: ChatAgentDeps['stream'] = async function* (o, id, req, sig) {
      if (sys(req).startsWith('Summarise this conversation')) throw new Error('no');
      yield* m1.stream(o, id, req, sig);
    };
    const saved: unknown[] = [];
    const { evs } = await run('What is the code name?', h, { stream }, { onSummary: (s) => void saved.push(s) });
    expect(saved).toEqual([]);
    expect(notes(evs).some((n) => /did not work this time/.test(n))).toBe(true);
    expect(JSON.stringify(m1.answers()[0].req.messages)).toContain('Blue Heron');
  });
});

describe('the chat API', () => {
  const post = (url: string, payload: unknown) => app.inject({ method: 'POST', url, headers: bearer('a'), payload: payload as Record<string, unknown> });
  const make = async (messages: number) => {
    const c = (await post('/api/chats', { preset: 'agent' })).json() as Chat;
    for (const x of chatOf(messages, 4000)) store.appendMessage('a', c.id, { role: x.role, text: x.text });
    return c.id;
  };
  const script = (limits: (id: string) => object | undefined) => {
    const md = model();
    fake.over = { stream: md.stream, settings: () => SETTINGS, memoryLimits: async (_o: string, id: string) => limits(id), available: async () => true, canSee: async () => false, gpuBusy: undefined, isGpuModel: undefined, freeGpu: undefined, warmChat: undefined, modelSize: undefined, tagged: undefined, benchPick: undefined, modelCatalog: undefined, gpuTrouble: undefined, recall: undefined };
    return md;
  };
  const summaries = (id: string) => store.listMessages('a', id).filter((x) => x.role === 'summary');

  it('60k tokens: summed up before the turn only when the model cannot hold it, shown as a note, and once', async () => {
    const id = await make(60);
    let md = script(() => BIG);
    await post(`/api/chats/${id}/turn`, { text: 'What is the code name?' });
    expect(md.sums()).toHaveLength(0);
    expect(summaries(id)).toHaveLength(0);

    md = script(() => ({ max: 65_536 }));
    const res = await post(`/api/chats/${id}/turn`, { text: 'What is the code name?' });
    expect(md.sums().length).toBeGreaterThan(0);
    expect(res.body).toMatch(/summarised \d+ earlier messages/);
    expect(summaries(id)).toHaveLength(1);
    const saved = store.listMessages('a', id).at(-1)!;
    expect(saved.events!.filter((e) => e.type === 'watch' && /summarised/.test(e.note))).toHaveLength(1);
    expect(sys(md.answers()[0].req)).toMatch(/Blue Heron/);

    md = script(() => ({ max: 65_536 }));
    await post(`/api/chats/${id}/turn`, { text: 'And the tank?' });
    expect(md.sums()).toHaveLength(0);
    expect(summaries(id)).toHaveLength(1);
  }, 60_000);

  it('a summary written inside the turn is saved before the answer, and not written again', async () => {
    const id = await make(60);
    // The chat's normal model holds it all; the model that runs this turn (Fast) does not.
    const limits = (x: string) => (x === 'p/normal' ? BIG : undefined);
    await app.inject({ method: 'PATCH', url: `/api/chats/${id}`, headers: bearer('a'), payload: { attachments: [{ kind: 'mode', id: 'fast', name: 'Fast' }] } });
    let md = script(limits);
    await post(`/api/chats/${id}/turn`, { text: 'What is the code name?' });
    expect(md.sums().length).toBeGreaterThan(0);
    expect(store.listMessages('a', id).slice(-3).map((x) => x.role)).toEqual(['user', 'summary', 'assistant']);
    md = script(limits);
    await post(`/api/chats/${id}/turn`, { text: 'And the tank?' });
    expect(md.sums()).toHaveLength(0);
    expect(summaries(id)).toHaveLength(1);
  }, 60_000);

  it('the real dep reads the messages of the owner of the chat only', async () => {
    const id = await make(2);
    fake.over = {};
    const { defaultChatDeps } = await import('../src/agent/chatAgentDeps.js');
    expect(defaultChatDeps().chatMessages!('a', id)).toHaveLength(2);
    expect(() => defaultChatDeps().chatMessages!('b', id)).toThrow();
  });
});
