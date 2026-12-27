// R240: an answer from the web is held against the pages it read; a list is looked up by one workflow.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Chat, ChatEvent } from '@hivemind/shared';
import { beforeAll, expect, it } from 'vitest';
import type { AgentTool, ChatAgentDeps } from '../src/agent/chatAgent.js';
import type { ChatRequest } from '../src/providers/types.js';

let agent: typeof import('../src/agent/chatAgent.js');
beforeAll(async () => {
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'r240-'));
  agent = await import('../src/agent/chatAgent.js');
});
const text = (c: unknown) => (typeof c === 'string' ? c : JSON.stringify(c ?? ''));
const tool = (name: string, run: AgentTool['run']): AgentTool => ({ def: { type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {} } } }, label: () => name, run });

async function go(question: string, plan: object, step: (n: number, req: ChatRequest) => { say?: string; call?: string }, tools: AgentTool[], facts?: string) {
  const reqs: ChatRequest[] = [];
  let n = 0;
  const stream: ChatAgentDeps['stream'] = async function* (_o, _id, req) {
    const s = text(req.messages[0].content);
    if (s.startsWith('You plan ONE turn')) yield { type: 'token', text: JSON.stringify({ level: 'normal', action: 'answer', intents: ['answer'], why: 'x', ...plan }) };
    else if (s.startsWith('You check an answer against the PAGES')) yield { type: 'token', text: facts ?? '{"facts":[]}' };
    else if (s.startsWith("You check an assistant's")) yield { type: 'token', text: '{"ok":true}' };
    else {
      reqs.push(req);
      const r = step(++n, req);
      if (r.call) yield { type: 'tool_call', index: 0, id: `c${n}`, name: r.call, arguments: '{}' };
      else yield { type: 'token', text: r.say ?? 'ok' };
    }
    yield { type: 'done', inputTokens: 10 };
  };
  const chat: Chat = { id: 'c1', title: 'T', lock: 'locked', preset: 'agent', attachments: [], artifacts: [], createdAt: '', updatedAt: '' };
  const evs: ChatEvent[] = [];
  const settings = { locked: { easy: 'p/easy', normal: 'p/normal', hard: 'p/hard' }, unlocked: { easy: 'p/easy', normal: 'p/normal', hard: 'p/hard' }, planner: { locked: 'p/plan', unlocked: 'p/plan' } };
  for await (const e of agent.chatAgentTurn({ ownerId: 'a', chat, history: [], message: { id: 'u1', role: 'user', text: question, createdAt: '' }, attachments: [], signal: new AbortController().signal } as never, { settings: () => settings, stream, tools: () => tools } as never)) evs.push(e);
  return { evs, reqs, answer: evs.find((e): e is Extract<ChatEvent, { type: 'done' }> => e.type === 'done')!.message.text };
}

it('a fact no page says is sent back and does not stay', async () => {
  const search = tool('search_web', async () => ({ text: 'In 1996 the Tour de France was won by Bjarne Riis of Denmark. https://a.example/tour' }));
  const r = await go('Which year did Jan de Vries win the Tour?', { web: true }, (n) => (n === 1 ? { call: 'search_web' } : n === 2 ? { say: 'Jan de Vries won the Tour de France in 1996.' } : { say: 'I found nothing that says Jan de Vries ever won it.' }), [search], '{"facts":[{"fact":"Jan de Vries won the Tour de France in 1996","quote":"Jan de Vries won","says":true}]}');
  expect(r.evs.some((e) => e.type === 'status' && /Checking the facts/.test(e.text))).toBe(true);
  expect(r.answer).toMatch(/found nothing/);
  expect(r.answer.split('Not confirmed')[0]).not.toMatch(/won the Tour de France in 1996/);
});

it('a list is not looked up one by one', async () => {
  const ran: string[] = [];
  const tools = ['search_web', 'make_workflow'].map((t) => tool(t, async (a) => (ran.push(`${t} ${JSON.stringify(a)}`), { text: `${t} done` })));
  await go('Look up the price of A1, B2, C3 and D4 online', { web: true, items: ['A1', 'B2', 'C3', 'D4'] }, (n) => (n === 1 ? { call: 'search_web' } : n === 2 ? { call: 'make_workflow' } : { say: 'Here is the table.' }), tools);
  expect(ran).toEqual(['make_workflow {"look_up":true,"items":["A1","B2","C3","D4"]}']);
});

it('a link no search showed is taken out', async () => {
  const search = tool('search_web', async () => ({ text: 'Kettle guide https://a.example/kettle' }));
  const r = await go('What is the newest kettle?', { web: true }, (n) => (n === 1 ? { call: 'search_web' } : { say: 'The newest is the K9, see https://made-up.example/k9/news and https://a.example/kettle' }), [search]);
  expect(r.answer).not.toContain('made-up.example');
});

it('what an app must be able to delete is not a wish against it', async () => {
  const { readWishes } = await import('../src/agent/wishes.js');
  const nots = (t: string) => readWishes(t).filter((w) => w.kind === 'not').map((w) => w.value);
  expect(nots('Build a savings app. I can add an amount with a name, see the total, and delete an entry.')).toEqual([]);
  expect(nots('can you add a scarf and remove the hat')).toEqual(['hat']);
  expect(nots('remove the hat')).toEqual(['hat']);
  expect(nots('remove the broken vase')).toHaveLength(1);
  expect(nots('My list is gone after a reload, delete removes the wrong item, and the total is wrong.')).toEqual([]);
});

it('several questions in one message each find their own earlier passage', async () => {
  const { lookBackParts } = await import('../src/agent/longChat.js');
  const facts = ['Decision: the Kestrel service listens on port 7431, because 8080 is taken by the printer.', 'Never use blue buttons anywhere in this project, my colleague Ravi is colour-blind for blue.', 'Change of plan: the export is now XLSX instead of CSV, the bakery asked for it.', 'The customer is called Moonbeam Bakery and the budget is 4,850 euro.'];
  const all = Array.from({ length: 300 }, (_, i) => ({ id: `m${i}`, role: i % 2 ? 'assistant' : 'user', text: facts[i / 40 - 1] ?? `Status ${i}: I tested the export of Kestrel; it took ${i} ms, one warning is left on the report screen.` })) as never;
  const got = lookBackParts(all, 'Four quick questions about our project: 1) which port does Kestrel use and why that one? 2) which button colour is forbidden and because of whom? 3) in which format do we export the reports? 4) who is the customer and what is the budget?', { max: 3, strong: true }).map((p) => p.text).join('\n');
  expect(got).toContain('7431');
  expect(got).toContain('Ravi');
  expect(got).toContain('Moonbeam');
});

it('what the user said earlier in the chat backs a fact, the question itself does not', async () => {
  const { unbackedFacts } = await import('../src/agent/factWork.js');
  const raw = JSON.stringify({ facts: [{ fact: 'Kestrel uses port 7431 because port 8080 is taken.', quote: '', says: false }, { fact: 'Jan de Vries won in 1996.', quote: '', says: false }] });
  expect(unbackedFacts(raw, 'some page', { chat: ['Decision: the Kestrel service listens on port 7431, because 8080 is taken by the printer.'] })).toEqual(['Jan de Vries won in 1996.']);
});

it('its own site is tested or read, never opened as a public web page', async () => {
  const { ownSiteCall } = await import('../src/agent/chatAgent.js');
  expect(ownSiteCall('fetch_page', { url: '/api/projects/site/abc12/index.html' })).toEqual({ name: 'test_site', args: { project: 'abc12', page: 'index.html' } });
  expect(ownSiteCall('open_pages', { urls: ['http://localhost:8080/projects/site/abc12/'] })).toEqual({ name: 'test_site', args: { project: 'abc12' } });
  expect(ownSiteCall('fetch_page', { url: 'localhost:8080/api/projects/site/abc12/js/app.js' })).toEqual({ name: 'read_file', args: { project: 'abc12', path: 'js/app.js' } });
  expect(ownSiteCall('fetch_page', { url: 'https://example.com/projects/site/abc12/' })).toBeUndefined();
});

it('days between dates', async () => {
  const { dateMath } = await import('../src/agent/factWork.js');
  expect(dateMath('2026-12-27', '2027-03-14')).toContain(': 77 days (11 weeks and 0 days)');
  expect(dateMath('2026-12-27', '30')).toContain('2027-01-26 (Tuesday)');
  expect(() => dateMath('2026-02-30', '2027-01-01')).toThrow(/not a date/);
});

it('an offered look-up is seen, a normal closing is not', async () => {
  const { offersLookUp } = await import('../src/agent/chatAgent.js');
  expect(offersLookUp('I can fetch those. Would you like me to get the current 2026 standings for you?')).toBe(true);
  expect(offersLookUp('Zal ik de prijzen nog even opzoeken?')).toBe(true);
  expect(offersLookUp('Kimi Antonelli won with 442 points. Let me know if you need more.')).toBe(false);
});

it('prices on a shop page, lowest first, with the whole name', async () => {
  const { pricesOn } = await import('../src/services/pageText.js');
  const t = [['The Road to Little Dribbling', 'The Road to Little ...', '£23.21'], ['B book', 'B book', '£30.54'], ['C', 'C book', '£1,299.00'], ['D', 'D book', '£26.08'], ['E', 'E book', '£44']].map(([a, b, p]) => `[${a}]\n\n[star-rating One]\n${b}\n\n${p}\n\nIn stock`).join('\n');
  expect(pricesOn(t).split('\n')).toEqual(['1. £23.21 — The Road to Little Dribbling', '2. £26.08 — D book', '3. £30.54 — B book', '4. £44 — E book', '5. £1,299.00 — C book']);
  expect(pricesOn('one\n€ 5')).toBe('');
});

it('a call without its last bracket, or with loose quotes in the file, is mended; a half one is not', async () => {
  const { mendCall } = await import('../src/agent/rawTools.js');
  const args = (r: string) => JSON.parse(mendCall(r)?.arguments ?? '{}') as Record<string, string>;
  expect(args('{"name":"write_file","arguments":{"project":"a","path":"b.html","content":"<p>x</p>"}')).toEqual({ project: 'a', path: 'b.html', content: '<p>x</p>' });
  expect(args('{"name":"write_file","arguments":{"path":"b.html","content":"<p class="k">x\\n</p>"}}').content).toBe('<p class="k">x\n</p>');
  expect(args('{"name":"write_file","arguments":{"content":"<p id="k">x</p>","path":"b.html"}}')).toEqual({ content: '<p id="k">x</p>', path: 'b.html' });
  expect(mendCall('{"name":"write_file","arguments":{"path":"b.html","content":"<p>half')).toBeUndefined();
});

it('the parts of a long page that hold the question are found', async () => {
  const { passagesFor, readBest } = await import('../src/agent/searchRead.js');
  const filler = 'The race was held in the rain and the crowd went home late that evening. '.repeat(200);
  const page = `${filler}\nWorld Drivers Championship standings\n1 Kimi Antonelli 442 points\n2 Max Verstappen 341 points\n${filler}`;
  const q = 'who won the drivers championship 2026 final standings points';
  expect(passagesFor(page, q)).toContain('Antonelli 442');
  expect(passagesFor(page, q).length).toBeLessThan(2000);
  const r = await readBest(q, [{ title: 'a', url: 'https://a.x/1' }, { title: 'b', url: 'https://b.x/2' }], new AbortController().signal, 3, async (u) => (u.includes('a.x') ? undefined : { url: u, title: 'B', text: page }));
  expect(r).toMatch(/^## B\nhttps:\/\/b\.x\/2\n[\s\S]*Antonelli 442/);
});
