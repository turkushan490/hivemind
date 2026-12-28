// R273: the fact check asks WHAT a sentence is about, code reads its names and numbers, and its own sums and texts are no
// facts to look up. Seen live: another match of the tournament given as the final, and "77 days" searched on the web.
import type { Chat, ChatEvent } from '@hivemind/shared';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { AgentTool, ChatAgentDeps } from '../src/agent/chatAgent.js';
import { checkFacts, isSource, judgeFacts, openPageFor, pageAbout, partsForFacts, readFactList, sumSays, type AskedFact } from '../src/agent/factCheck.js';
import type { ChatRequest } from '../src/providers/types.js';

// Before the imports: they open the database.
await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  process.env.DATA_DIR = mkdtempSync(`${tmpdir()}/r273-`);
});
let agent: typeof import('../src/agent/chatAgent.js');
beforeAll(async () => {
  agent = await import('../src/agent/chatAgent.js');
});

const filler = (what: string, n = 12) => `${what} was described at length by the visitors, the press and the 2026 organisers of the event in the city. `.repeat(n);
const CUP = `Web results for "2026 World Cup final winner score":
1. 2026 FIFA World Cup - Wikipedia
   https://en.wikipedia.example/wiki/2026_FIFA_World_Cup
2. 2026 FIFA World Cup final - Wikipedia
   https://en.wikipedia.example/wiki/2026_FIFA_World_Cup_final

WHAT THE BEST PAGES SAY:
## 2026 FIFA World Cup - Wikipedia
https://en.wikipedia.example/wiki/2026_FIFA_World_Cup
${filler('The opening')}
Quarter-finals
Spain 2–1 Belgium
SoFi Stadium, Inglewood
${filler('The draw')}
## 2026 FIFA World Cup final - Wikipedia
https://en.wikipedia.example/wiki/2026_FIFA_World_Cup_final
${filler('The stadium')}
Spain won the final 1–0 against Argentina after extra time.
${filler('The ceremony')}`;
const ASK = 'Who won the 2026 World Cup final and what was the score?';
const DAYS = 'How many days are there from 27 December 2026 to 14 March 2027?';
const CALC = 'From 2026-12-27 (Sunday) to 2027-03-14 (Sunday): 77 days (11 weeks and 0 days)';
const one = (fact: string, quote: string, o: { ask?: string; english?: string; same?: boolean; says?: boolean; pages?: string } = {}) =>
  judgeFacts(JSON.stringify({ facts: [{ n: 1, quote, about: 'x', same: o.same ?? true, says: o.says ?? true }] }), o.pages ?? CUP, { facts: [{ fact, ask: o.ask ?? ASK, kind: 'look up', ...(o.english && { english: o.english }) }] }).length === 0;

describe('the sentence is really there and holds the fact', () => {
  it('another match of the same tournament is not the final', () => {
    const wrong = 'Spain won the 2026 World Cup final 2-1 against Belgium.';
    expect(one(wrong, 'Spain 2–1 Belgium', { same: false })).toBe(false);
    // Also when the model says yes to everything: the line stands under "Quarter-finals", which is not "final".
    expect(one(wrong, 'Spain 2–1 Belgium')).toBe(false);
    expect(one(wrong, 'Spain won the final 1–0 against Argentina after extra time.')).toBe(false);
    expect(one(wrong, 'Spain beat Belgium 2–1 in the final.')).toBe(false);
  });
  it('the right one passes, whichever way round it is written', () => {
    expect(one('Spain won the 2026 World Cup final 1-0 against Argentina.', 'Spain won the final 1–0 against Argentina after extra time.')).toBe(true);
    expect(one('Argentina lost the final 0-1 to Spain.', 'Spain won the final 1–0 against Argentina')).toBe(true);
    expect(one('Spanje won de WK-finale van 2026 met 1-0 van Argentinië.', 'Spain won the final 1–0 against Argentina after extra time.', { ask: `Wie won de WK-finale van 2026? ${ASK}`, english: 'Spain won the 2026 World Cup final 1-0 against Argentina.' })).toBe(true);
  });
  it('one digit wrong is wrong', () => {
    expect(one('Spain won the final 3-0 against Argentina.', 'Spain won the final 1–0 against Argentina after extra time.')).toBe(false);
  });
  it('works for any subject', () => {
    const pages = '## Acme phones\nThe Acme One Pro weighs 189 g and costs € 1,299. The Acme One weighs 171 g.\nJane Roe is co-founder of Acme. John Doe is the founder of Acme.\nKimi Antonelli drove for Mercedes. He won the title with 442 points.\nThe town has 1,234,567 inhabitants.';
    const t = (fact: string, quote: string, ask: string) => one(fact, quote, { ask, pages });
    expect(t('The Acme One Pro costs 1299 euro.', 'The Acme One Pro weighs 189 g and costs € 1,299.', 'What does the Acme One Pro cost?')).toBe(true);
    expect(t('The Acme One weighs 189 g.', 'The Acme One weighs 171 g.', 'What does the Acme One weigh?')).toBe(false);
    expect(t('Jane Roe is the founder of Acme.', 'Jane Roe is co-founder of Acme.', 'Who is the founder of Acme?')).toBe(false);
    expect(t('John Doe is the founder of Acme.', 'John Doe is the founder of Acme.', 'Who is the founder of Acme?')).toBe(true);
    expect(t('Kimi Antonelli won the title with 442 points.', 'He won the title with 442 points.', 'Who won the title?')).toBe(true);
    expect(t('The town has 1.2 million inhabitants.', 'The town has 1,234,567 inhabitants.', 'How many people live in the town?')).toBe(true);
    expect(t('The town has 1.3 million inhabitants.', 'The town has 1,234,567 inhabitants.', 'How many people live in the town?')).toBe(false);
  });
  it('the words of its own search are no source, and a cut-off reply is no verdict on the rest', () => {
    const pages = 'Web results for "Spain 2-1 Belgium 2026 World Cup final":\n1. Tickets\n   https://a.example/t';
    expect(one('Spain won the final 2-1 against Belgium.', 'Spain 2-1 Belgium 2026 World Cup final', { pages })).toBe(false);
    const facts: AskedFact[] = [{ fact: 'Spain won 9-9.', ask: ASK, kind: 'look up' }, { fact: 'Argentina won 8-8.', ask: ASK, kind: 'look up' }];
    expect(judgeFacts('{"facts":[{"n":1,"quote":"","about":"","same":false,"says":false},{"n":2,"quo', CUP, { facts }).map((f) => f.fact)).toEqual(['Spain won 9-9.']);
    expect(judgeFacts('{"facts":[{"n":1,"quote":"","about":"","same":false,"says":false}]}', CUP, { facts })).toHaveLength(2);
  });
});

describe('the parts of the pages', () => {
  it('each question gets its own, with four other tasks in the same message', () => {
    const noise = Array.from({ length: 14 }, (_, i) => filler(`Shop name ${i}, an email to Belgium about Excel days and 14 March 2027`)).join('\n');
    const pages = `${noise}\n${CUP}\n${noise}`;
    const got = partsForFacts(pages, [ASK, 'What is the capital of Peru?'], ['Spain won the 2026 World Cup final 2-1 against Belgium.']);
    expect(pages.length).toBeGreaterThan(40_000);
    expect(got.length).toBeLessThan(16_000);
    expect(got).toContain('1–0 against Argentina');
    expect(got).toContain('Spain 2–1 Belgium');
    expect(got).toContain('from the page: 2026 FIFA World Cup final');
  });
  it('names the page to open', () => {
    expect(pageAbout(CUP, ASK)).toBe('https://en.wikipedia.example/wiki/2026_FIFA_World_Cup_final');
    expect(pageAbout(CUP, 'What does a kettle cost?')).toBeUndefined();
    const say = openPageFor([{ fact: 'Spain won 2-1.', ask: ASK }], CUP);
    expect(say).toContain('Spain won 2-1.');
    expect(say).toContain(ASK);
    expect(say).toContain('World_Cup_final');
  });
});

describe('its own work', () => {
  const f = (fact: string, kind: AskedFact['kind'] = 'work out', ask = DAYS): AskedFact => ({ fact, kind, ask });
  it('the result of the calculator is right, another number is not', () => {
    for (const kind of ['work out', 'look up'] as const) {
      expect(sumSays(f('There are 77 days between 27 December 2026 and 14 March 2027.', kind), CALC)).toBe(true);
      expect(sumSays(f('There are 78 days between 27 December 2026 and 14 March 2027.', kind), CALC)).toBe(false);
    }
    expect(sumSays(f('That is exactly 11 weeks.'), CALC)).toBe(true);
    expect(sumSays(f('Three boxes hold 43 screws in 3 rows.', 'work out', 'How many screws are in 3 boxes of 14?'), '3*14 = 42')).toBe(false);
    expect(sumSays(f('Each gets 33.33 euro.', 'work out', 'Split 100 euro by 3'), '100/3 = 33.333333333333')).toBe(true);
  });
  it('a fact about the world is never proved by a sum', () => {
    expect(sumSays(f('Spain won the final 2-1 against Belgium.', 'look up', ASK), '2+1 = 3\n3-2 = 1')).toBeUndefined();
    expect(sumSays(f('Spain won the final 2-1 against Belgium.', 'look up', ASK), CALC)).toBeUndefined();
  });
  it('what it made is no source and no fact to look up', () => {
    for (const t of ['calculate', 'table_math', 'make_chat_file', 'write_file', 'todo']) expect(isSource(t)).toBe(false);
    for (const t of ['search_web', 'fetch_page', 'read_file', 'make_workflow', 'run_workflow']) expect(isSource(t)).toBe(true);
    const parts = [{ ask: ASK, english: '', kind: 'look up' }, { ask: 'Give 3 shop names', english: '', kind: 'make' }];
    const read = readFactList(JSON.stringify({ parts, facts: [{ part: 2, fact: 'A shop name is Bloom & Stem.', english: '' }, { part: 2, fact: 'Spain won the 2026 World Cup final 2-1.', english: '' }] }), 'q');
    expect(read.map((x) => x.kind)).toEqual(['make', 'look up']);
  });
  it('only what must be looked up goes to the second step', async () => {
    const asked: string[] = [];
    const bad = await checkFacts({ question: `${ASK} ${DAYS} Give 3 shop names.`, answer: 'x', pages: CUP, sums: CALC, exact: true }, async (_s, user) => {
      asked.push(user);
      return asked.length === 1
        ? JSON.stringify({ parts: [{ ask: ASK, kind: 'look up' }, { ask: DAYS, kind: 'work out' }, { ask: 'Give 3 shop names', kind: 'make' }], facts: [{ part: 1, fact: 'Spain won the 2026 World Cup final 1-0 against Argentina.' }, { part: 2, fact: 'There are 77 days.' }, { part: 3, fact: 'Bloom & Stem is a shop name.' }] })
        : JSON.stringify({ facts: [{ n: 1, quote: 'Spain won the final 1–0 against Argentina after extra time.', about: 'the final', same: true, says: true }] });
    });
    expect(bad).toEqual([]);
    expect(asked).toHaveLength(2);
    expect(asked[1]).not.toMatch(/77 days|Bloom/);
  });
});

// ---- the whole turn ----------------------------------------------------------------------------------------------------

const text = (c: unknown) => (typeof c === 'string' ? c : JSON.stringify(c ?? ''));
const tool = (name: string, run: AgentTool['run']): AgentTool => ({ def: { type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {} } } }, label: () => name, run });
const MESSAGE = `Five things: 1) ${ASK} Give the source. 2) ${DAYS} 3) Write a short email to my team about the meeting. 4) Make an Excel file with 3 rows. 5) Think of 3 shop names.`;
const PARTS = [{ ask: ASK, english: '', kind: 'look up' }, { ask: DAYS, english: '', kind: 'work out' }, { ask: 'Write a short email', english: '', kind: 'make' }, { ask: 'Make an Excel file', english: '', kind: 'make' }, { ask: 'Think of 3 shop names', english: '', kind: 'make' }];

/** A checker like a small model: it copies the facts of the answer, and calls the first line with the names "the final". */
async function turn(answers: (string | string[])[]) {
  const ran: string[] = [];
  const said: string[] = [];
  let lists = 0;
  let n = 0;
  const stream: ChatAgentDeps['stream'] = async function* (_o, _id, req: ChatRequest) {
    const s = text(req.messages[0].content);
    const u = text(req.messages.at(-1)!.content);
    if (s.startsWith('You plan ONE turn')) yield { type: 'token', text: JSON.stringify({ level: 'normal', action: 'answer', intents: ['answer', 'search'], why: 'x', web: true, exact: true }) };
    else if (s.includes('This is step 1')) {
      lists++;
      const a = u.split('ANSWER:')[1];
      const score = /Spain won the final (\d-\d) against (\w+)/.exec(a);
      const days = /(\d+) days/.exec(a);
      yield { type: 'token', text: JSON.stringify({ parts: PARTS, facts: [...(score ? [{ part: 1, fact: `${score[0]}.`, english: '' }] : []), ...(days ? [{ part: 2, fact: `There are ${days[1]} days between 27 December 2026 and 14 March 2027.`, english: '' }] : []), { part: 5, fact: 'Bloom & Stem is a shop name.', english: '' }] }) };
    } else if (s.includes('This is step 2')) {
      const quote = /Belgium/.test(u.split('PAGES:')[0]) ? 'Spain 2–1 Belgium' : 'Spain won the final 1–0 against Argentina after extra time.';
      yield { type: 'token', text: JSON.stringify({ facts: [{ n: 1, quote, about: 'the final', same: true, says: true }] }) };
    } else if (s.startsWith("You check an assistant's")) yield { type: 'token', text: '{"ok":true}' };
    else {
      if (req.messages.at(-1)!.role === 'user') said.push(u);
      const r = answers[Math.min(n++, answers.length - 1)];
      if (Array.isArray(r)) for (const [index, name] of r.entries()) yield { type: 'tool_call', index, id: `c${n}_${index}`, name, arguments: name === 'calculate' ? '{"from":"2026-12-27","to":"2027-03-14"}' : '{}' };
      else yield { type: 'token', text: r };
    }
    yield { type: 'done', inputTokens: 10 };
  };
  const tools = [
    tool('search_web', async () => (ran.push('search_web'), { text: CUP })),
    tool('fetch_page', async () => (ran.push('fetch_page'), { text: '# 2026 FIFA World Cup final\nSpain won the final 1–0 against Argentina after extra time.', link: 'https://en.wikipedia.example/wiki/2026_FIFA_World_Cup_final' })),
    tool('make_chat_file', async () => (ran.push('make_chat_file'), { text: 'Made rows.csv' })),
  ];
  const chat: Chat = { id: 'c1', title: 'T', lock: 'locked', preset: 'agent', attachments: [], artifacts: [], createdAt: '', updatedAt: '' };
  const m = { easy: 'p/easy', normal: 'p/normal', hard: 'p/hard' };
  const evs: ChatEvent[] = [];
  for await (const e of agent.chatAgentTurn({ ownerId: 'a', chat, history: [], message: { id: 'u1', role: 'user', text: MESSAGE, createdAt: '' }, attachments: [], signal: new AbortController().signal } as never, { settings: () => ({ locked: m, unlocked: m, planner: { locked: 'p/plan', unlocked: 'p/plan' } }), stream, tools: () => tools } as never)) evs.push(e);
  return { ran, said, lists, notes: evs.flatMap((e) => (e.type === 'watch' ? [e.note] : [])), answer: evs.find((e): e is Extract<ChatEvent, { type: 'done' }> => e.type === 'done')!.message.text };
}
const whole = (score: string, days: number) => `Spain won the final ${score}. It is ${days} days. Email: Hi team, see you at the meeting. The file is ready. Names: Bloom & Stem, Oak & Ivy, Tidewell.`;

describe('five things in one message', () => {
  it('the wrong match is caught, the page about it opened, and the sum is left alone', async () => {
    const r = await turn([['search_web', 'calculate', 'make_chat_file'], whole('2-1 against Belgium', 77), ['fetch_page'], whole('1-0 against Argentina', 77)]);
    const back = r.said.find((s) => s.includes('No page you read says this yet'))!;
    expect(back).toContain('Spain won the final 2-1 against Belgium');
    expect(back).toContain(ASK);
    expect(back).toContain('https://en.wikipedia.example/wiki/2026_FIFA_World_Cup_final');
    expect(back).not.toMatch(/77|Bloom/);
    expect(r.ran.filter((x) => x === 'search_web')).toHaveLength(1);
    expect(r.answer).toContain('1-0 against Argentina');
    expect(r.answer).not.toMatch(/Belgium|Not confirmed/);
  });
  it('a number that is not the calculator\'s is put right without a search', async () => {
    const r = await turn([['search_web', 'calculate', 'make_chat_file'], whole('1-0 against Argentina', 78), whole('1-0 against Argentina', 77)]);
    expect(r.notes.join('\n')).toContain('Not what the calculator gave: There are 78 days');
    expect(r.said.some((s) => s.includes('The calculator gave:') && s.includes('77 days'))).toBe(true);
    expect(r.ran.filter((x) => x === 'search_web')).toHaveLength(1);
    expect(r.answer).toContain('77 days');
    expect(r.answer).not.toMatch(/78|Not what/);
  });
  it('R281: with both dates in the sentence code counts the days itself', async () => {
    const dated = (days: number) => whole('1-0 against Argentina', days).replace('It is', 'From 27 December 2026 to 14 March 2027 is');
    const r = await turn([['search_web', 'calculate', 'make_chat_file'], dated(78), dated(77)]);
    expect(r.notes.join('\n')).toContain('The number of days is not right');
    expect(r.said.some((x) => x.startsWith('Counted on the calendar:') && x.includes('77 days'))).toBe(true);
    expect(r.answer).toContain('77 days');
    expect(r.answer).not.toMatch(/78|calendar/);
  });
  it('it never checks more than three times, and says what stays unproved', async () => {
    const r = await turn([['search_web', 'calculate', 'make_chat_file'], whole('2-1 against Belgium', 77), `Here it is. ${whole('2-1 against Belgium', 77)}`, `All five, in short. ${whole('2-1 against Belgium', 77)} Good luck!`]);
    expect(r.lists).toBe(3);
    expect(r.answer).toContain('Not confirmed by a page I read:** Spain won the final 2-1 against Belgium');
  });
});

it('a page it looked up keeps the part about the search when the memory fills up', () => {
  const call = (id: string, name: string) => ({ role: 'assistant' as const, content: '', toolCalls: [{ id, name, arguments: '{}' }] });
  const msgs = [{ role: 'user' as const, content: MESSAGE }, call('a', 'search_web'), { role: 'tool' as const, content: CUP, toolCallId: 'a', toolName: 'search_web' }, call('b', 'read_file'), { role: 'tool' as const, content: 'x'.repeat(5000), toolCallId: 'b', toolName: 'read_file' }, call('c', 'calculate')];
  const once = agent.compactSteps(msgs, 1, MESSAGE);
  expect(once[2].content).toContain('1–0 against Argentina');
  expect(once[2].content).toContain('World_Cup_final');
  expect(once[2].content.length).toBeLessThan(2600);
  expect(once[4].content.length).toBeLessThan(400);
  expect(agent.compactSteps(once, 1, MESSAGE)[2].content).toBe(once[2].content);
});
