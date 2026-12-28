// R288, the rough edges of the live tests on v1.0.247: rows "not found" that can be found, text around a table that says
// something else, "~3 months ago", the same file made three times, an email that is only a link, and lines that stand twice.
import type { Chat, ChatEvent, ChatModelSettings, ChatTurnMessage } from '@hivemind/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import { joinTexts, madeBefore, seam, textsAsked, withTexts } from '../src/agent/answerText.js';
import type { AgentTool } from '../src/agent/chatAgent.js';
import { datedResult, pageDate, undoAgo, withDates } from '../src/agent/factWork.js';
import { badRows, claimsAsTable, datesInRows, lookAgain, openRows, PageBook, putRows } from '../src/agent/rowCheck.js';
import { testApp } from './helpers.js';

let agent: typeof import('../src/agent/chatAgent.js');
let chatToolsMod: typeof import('../src/agent/chatTools.js');
let folder: typeof import('../src/services/chatFolder.js');
let store: typeof import('../src/services/chatStore.js');
let base: ChatModelSettings;
type User = Parameters<typeof import('../src/agent/chatTools.js').chatTools>[0]['user'];
let user: User;

beforeAll(async () => {
  const { db } = await testApp('r288', [['n1', 'user']]);
  agent = await import('../src/agent/chatAgent.js');
  chatToolsMod = await import('../src/agent/chatTools.js');
  folder = await import('../src/services/chatFolder.js');
  store = await import('../src/services/chatStore.js');
  base = (await import('../src/agent/chatModelSettings.js')).DEFAULT_CHAT_MODEL_SETTINGS;
  user = db.prepare("SELECT * FROM users WHERE id = 'n1'").get() as unknown as User;
});

type Msg = { role: string; content: string };
type Call = [string, Record<string, unknown>];
type Step = { text?: string; call?: Call; cut?: boolean };
const fake = (name: string, run: (a: Record<string, unknown>) => Awaited<ReturnType<AgentTool['run']>>): AgentTool => ({
  def: { type: 'function', function: { name, description: name, parameters: { type: 'object', properties: { query: { type: 'string' }, url: { type: 'string' } } } } },
  label: (a) => `${name} ${String(a.url ?? a.query ?? '')}`,
  run: async (a) => run(a),
});

/** One whole turn: the model says and calls what `steps` says, the last step repeats. */
async function play(o: { text: string; steps: Step[]; plan?: Record<string, unknown>; tools?: AgentTool[]; chat?: Chat; write?: string }) {
  const chat = o.chat ?? store.createChat('n1', { title: 'R288', lock: 'locked' });
  const m3 = { easy: 'p/m', normal: 'p/m', hard: 'p/m' };
  const settings = { ...base, locked: m3, unlocked: m3, planner: { locked: 'p/plan', unlocked: 'p/plan' }, supervisor: { ...base.supervisor, enabled: false } } as ChatModelSettings;
  const seen: Msg[][] = [];
  let n = 0;
  const stream = async function* (_o: string, model: string, req: { tools?: unknown[]; json?: unknown; messages: Msg[] }) {
    let cut = false;
    if (model === 'p/plan') yield { type: 'token', text: JSON.stringify({ level: 'normal', action: 'answer', intents: ['answer'], ...o.plan }) };
    else if (/^Write the answer to the user now/.test(req.messages.at(-1)!.content)) yield { type: 'token', text: o.write ?? '' };
    else if (req.json) yield { type: 'token', text: '{"parts":[],"facts":[]}' };
    else {
      seen.push(req.messages);
      const s = o.steps[Math.min(n++, o.steps.length - 1)];
      cut = !!s.cut;
      if (s.text) yield { type: 'token', text: s.text };
      if (s.call && req.tools?.length) yield { type: 'tool_call', index: 0, id: `t${n}`, name: s.call[0], arguments: JSON.stringify(s.call[1]) };
    }
    yield { type: 'done', inputTokens: 10, ...(cut && { stopped: 'length' }) };
  };
  const own = new Set(['make_chat_file', 'file_link']);
  const deps = { settings: () => settings, stream, tools: () => [...(o.tools ?? []), ...chatToolsMod.chatTools({ user, chat, model: 'x', chatPictures: [] }).filter((t) => own.has(t.def.function.name))], pollMs: 5 } as never;
  const message = { id: 'u', role: 'user', text: o.text, createdAt: new Date().toISOString() } as ChatTurnMessage;
  const evs: ChatEvent[] = [];
  for await (const e of agent.chatAgentTurn({ ownerId: 'n1', chat, history: [], message, attachments: [], signal: new AbortController().signal }, deps)) evs.push(e);
  let live = '';
  for (const e of evs) {
    if (e.type === 'token') live += e.text;
    else if (e.type === 'redo') live = '';
  }
  const card = evs.flatMap((e) => (e.type === 'watch' ? [e.note] : [])).join('\n');
  if (process.env.DBG) console.log(evs.filter((e) => ['watch', 'redo', 'error', 'token', 'done', 'tool', 'ask'].includes(e.type)).map((e) => JSON.stringify(e).slice(0, 400)).join('\n'));
  return { evs, seen, live, card, chat, answer: evs.find((e): e is Extract<ChatEvent, { type: 'done' }> => e.type === 'done')!.message.text };
}
/** The stored answer has its columns lined up. */
const tight = (t: string) => t.replace(/-{3,}/g, '---').replace(/ *\| */g, ' | ').replace(/ +/g, ' ').replace(/^ | $/gm, '');
const times = (t: string, part: string) => t.split(part).length - 1;

const url = (c: string) => `https://en.wikipedia.org/wiki/${c}`;
const DATA: Record<string, [string, string, string]> = {
  Netherlands: ['Amsterdam', '17,712,345', '2026'],
  France: ['Paris', '68,605,616', '2026'],
  Spain: ['Madrid', '49,442,844', '2025'],
  Belgium: ['Brussels', '11,825,551', '2025'],
};
const page = (c: string) => `${c} is a country in Europe.\nCapital\n${DATA[c][0]}\nPopulation\n• ${DATA[c][2]} estimate\n${DATA[c][1]}\n${'The country has a long coast and many old towns. '.repeat(80)}`;
const HEAD = '| Country | Capital | Population | Year | Source |\n|---|---|---|---|---|';
const row = (c: string) => `| ${c} | ${DATA[c].join(' | ')} | ${url(c)} |`;
const LOST = `| Belgium | Brussels | not found | not found | ${url('Belgium')} |`;
const TABLE = `${HEAD}\n${['Netherlands', 'France', 'Spain'].map(row).join('\n')}\n${LOST}`;
const book = (names = Object.keys(DATA)) => {
  const b = new PageBook();
  for (const c of names) b.add({ url: url(c), title: `${c} - Wikipedia`, text: page(c), whole: true });
  return b;
};
const sig = () => new AbortController().signal;

describe('1: "not found" is looked for once more', () => {
  const ASK = 'Look up online for each of these countries the capital, the population and the year, with source link: Netherlands, France, Spain, Belgium.';
  const PLAN = { intents: ['search'], exact: true, items: Object.keys(DATA) };

  it('knows what is missing, also for other things than countries', () => {
    expect(openRows(TABLE).map((o) => [o.row.label, o.want, o.number])).toEqual([['Belgium', ['Population'], true]]);
    const t = '| Program | Version | Release date | Source |\n|---|---|---|---|\n| Krita | 5.3.1 | 12 November 2026 | x |\n| GIMP | 3.2.0 | not found | not found |\n| VLC | 3.0.24 | 1 June 2026 | x |';
    expect(openRows(t).map((o) => [o.row.label, o.want])).toEqual([['GIMP', ['Release date']]]);
    expect(openRows('- **Ada**: born: not found\n- **Bob**: born: 1980\n- **Cyd**: born: 1990')[0].want).toEqual(['born']);
    expect(openRows(`${HEAD}\n${row('Spain')}\n${row('France')}\n${row('Netherlands')}`)).toEqual([]);
  });

  it('the live test: the page the row names is opened by code, and only that row is written again', async () => {
    const opened: string[] = [];
    const tools = [
      fake('search_web', () => ({ text: 'Web results for "x":\nnothing' })),
      fake('make_workflow', () => ({ text: Object.keys(DATA).map((c) => (c === 'Belgium' ? `Belgium\nCapital: Brussels (${url(c)})` : `${c}\n${DATA[c].join(', ')} (${url(c)})`)).join('\n\n') })),
      fake('fetch_page', (a) => {
        opened.push(String(a.url));
        const c = String(a.url).split('/').at(-1)!;
        return { text: `# ${c}\n${String(a.url)}\n\nstart`, link: String(a.url), pages: [{ url: String(a.url), title: `${c} - Wikipedia`, text: page(c) }] };
      }),
    ];
    const r = await play({ text: ASK, plan: PLAN, tools, steps: [{ call: ['make_workflow', {}] }, { text: `Here it is:\n\n${TABLE}` }, { text: `${row('Belgium')}\n| Spain | Madrid | 1 | 1999 | ${url('Spain')} |` }] });
    expect(opened).toEqual([url('Belgium')]);
    const back = r.seen[2].at(-1)!.content;
    expect(back).toContain('One row says "not found"');
    expect(back).toContain('11,825,551');
    expect(back).not.toContain('17,712,345');
    expect(tight(r.answer)).toBe(tight(`Here it is:\n\n${HEAD}\n${['Netherlands', 'France', 'Spain', 'Belgium'].map(row).join('\n')}`));
    expect(r.live).not.toContain('not found');
    // Once only, and a wrong number still does not pass.
    expect(r.seen).toHaveLength(3);
    const bad = await play({ text: ASK, plan: PLAN, tools, steps: [{ call: ['make_workflow', {}] }, { text: TABLE }, { text: row('Belgium').replace('11,825,551', '12,999,999') }] });
    expect(bad.answer).toContain('12,999,999 (not confirmed)');
  });

  it('the page says nothing or can not be read: one search and its best page', async () => {
    const asked: string[] = [];
    const found = await lookAgain(openRows(TABLE), new PageBook(), {
      open: async (u) => {
        asked.push(u);
        if (u === url('Belgium')) throw new Error('HTTP 403');
        return { url: u, title: 'Belgium: population', text: 'Belgium\nPopulation 11,825,551 on 1 January 2025' };
      },
      search: async (q) => (asked.push(q), '1. Rivers of Europe\n   https://a.org/rivers\n2. Belgium figures\n   https://b.org/belgium'),
    }, { asked: ASK, signal: sig() });
    expect(asked).toEqual([url('Belgium'), 'Belgium Population', 'https://b.org/belgium']);
    expect(found).toHaveLength(1);
    expect(found[0].url).toBe('https://b.org/belgium');
    expect(found[0].lines).toContain('11,825,551');
  });

  it('a page with a list of many things gives only the line of this one', async () => {
    const text = 'Countries by population\nNetherlands\n17,712,345\nBelgium\n11,825,551\nSpain\n49,442,844';
    const [f] = await lookAgain(openRows(TABLE.replace(LOST, LOST.replace(url('Belgium'), 'https://c.org/list'))), new PageBook(), { open: async (u) => ({ url: u, title: 'Countries by population', text }) }, { asked: ASK, signal: sig() });
    expect(f.lines.trim()).toBe('Belgium | 11,825,551');
  });

  it('side by side, and it stops at its time limit with what it has', async () => {
    const many = `${HEAD}\n${row('Spain')}\n${row('France')}\n${['A1', 'B2', 'C3', 'D4'].map((n) => `| ${n} | x | not found | not found | https://x.org/${n} |`).join('\n')}`;
    let busy = 0;
    let most = 0;
    const t0 = Date.now();
    const found = await lookAgain(openRows(many), new PageBook(), {
      open: async (u) => {
        most = Math.max(most, ++busy);
        await new Promise((r) => setTimeout(r, u.endsWith('D4') ? 5000 : 20));
        busy--;
        return { url: u, title: u, text: `${u.split('/').at(-1)}\nPopulation 1,234,567` };
      },
    }, { asked: ASK, signal: sig(), ms: 400 });
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(most).toBe(4);
    expect(found.map((f) => f.row.label).sort()).toEqual(['A1', 'B2', 'C3']);
  });

  it('only the rows that were looked up change, and only for the better', () => {
    expect(putRows(TABLE, row('Belgium'), ['Belgium'])).toContain('11,825,551');
    expect(putRows(TABLE, row('Spain').replace('2025', '1999'), ['Belgium'])).toBeUndefined();
    expect(putRows(TABLE, '| Belgium | not found | not found | not found | x |', ['Belgium'])).toBeUndefined();
  });

  it('the filled-in rows still go through the row check', () => {
    const good = putRows(TABLE, row('Belgium'), ['Belgium'])!;
    expect(badRows(good, book())).toEqual([]);
    expect(badRows(good.replace('11,825,551', '12,999,999'), book()).map((x) => x.row.label)).toEqual(['Belgium']);
  });
});

describe('2: the text around a table says what the table says', () => {
  it('the live test', () => {
    const r = claimsAsTable(`${TABLE}\n\n**Notes:**\n- Most recent data (2026): Netherlands, Belgium, France, Spain\n- All 4 links have been verified.\n\nAll from Wikipedia.`, book());
    expect(r.answer).toContain('- Most recent data (2026): Netherlands, France\n');
    expect(r.answer).not.toMatch(/verified/);
    expect(r.answer).toContain('All from Wikipedia.');
    expect(r.out).toHaveLength(2);
  });

  it('a list under a line, a number for one row, and a heading with nothing left', () => {
    const list = claimsAsTable(`${TABLE}\n\nData from 2026:\n- Netherlands\n- Belgium`, book()).answer;
    expect(list.endsWith('Data from 2026:\n- Netherlands')).toBe(true);
    const one = claimsAsTable(`The population of Spain is 47.1 million. France has a population of 68.6 million.\n\n${TABLE}\n\n## Check\nEvery row was verified.`, book());
    expect(one.answer.startsWith('France has a population of 68.6 million.')).toBe(true);
    expect(one.answer).not.toMatch(/47\.1|Check/);
  });

  it('what is true, or about something else, stays', () => {
    const full = `${HEAD}\n${Object.keys(DATA).map(row).join('\n')}`;
    for (const say of ['All 4 links have been verified.', 'Most recent data (2026): Netherlands and France.', 'Spain joined the EU in 1986.', 'France (68.6 million, 2026) is the largest, Belgium (11.8 million, 2025) the smallest.', 'The Netherlands, Belgium and Spain have a combined population of 79 million.']) {
      expect(claimsAsTable(`${full}\n\n${say}`, book()).out, say).toEqual([]);
    }
    expect(claimsAsTable(`${TABLE}\n\nFor Belgium the 2026 figure was not found.`, book()).out).toEqual([]);
    expect(claimsAsTable(`${full}\n\nAll links have been verified.`, book(['Spain'])).out).toHaveLength(1);
  });
});

describe('3: "~3 months ago" becomes a month and a year', () => {
  const now = new Date('2026-12-31T12:00:00Z');
  it('is worked out from today, or from the date of the page', () => {
    expect(withDates('Blender 5.1 · 3 months ago', now)).toBe('Blender 5.1 · 3 months ago (about September 2026)');
    expect(withDates('released two weeks ago, first seen 2 years ago', now)).toBe('released two weeks ago (about December 2026), first seen 2 years ago (about 2024)');
    expect(withDates('5 days ago', now)).toBe('5 days ago (about 26 December 2026)');
    const old = 'Published 12 May 2025\nVersion 4 came out 3 months ago.';
    expect(pageDate(old, now)?.toISOString().slice(0, 10)).toBe('2025-05-12');
    expect(withDates(old, now)).toContain('3 months ago (about February 2025)');
    expect(withDates(withDates('3 months ago', now), now)).toBe('3 months ago (about September 2026)');
    // Each hit of a search counts from its own date.
    const hits = datedResult({ text: '1. A\n   https://a.org/\n   Published May 12, 2025. Out 1 month ago\n2. B\n   https://b.org/\n   Out 1 month ago' }, now).text;
    expect(hits).toMatch(/April 2025[\s\S]*November 2026/);
  });

  it('a cell never keeps it, in English or Dutch', () => {
    expect(undoAgo('~3 months ago', now, false)).toBe('about September 2026');
    expect(undoAgo('about 3 months ago (about September 2026)', now, false)).toBe('about September 2026');
    expect(undoAgo('ruim drie maanden geleden', now, true)).toBe('ongeveer september 2026');
    const b = new PageBook();
    b.add({ url: 'https://blender.org/', title: 'Blender', text: 'Published 2026-06-15\nBlender 5.1 came out 3 months ago' });
    const t = '| Program | Version | Released | Source |\n|---|---|---|---|\n| Blender | 5.1 | ~3 months ago | https://blender.org/ |\n\nChecked 3 months ago.';
    expect(datesInRows(t, b, false, now)).toBe(t.replace('~3 months ago', 'about March 2026'));
  });

  it('the live test: the row gets the month, and its year stands on the page', async () => {
    const t = (d: string) => `| Program | Version | Released | Source |\n|---|---|---|---|\n| Blender | 5.1 | ${d} | https://blender.org/x |\n| Krita | 5.3.1 | 12 November 2026 | https://krita.org/x |\n| GIMP | 3.2.0 | 1 June 2026 | https://gimp.org/x |`;
    const tools = [fake('search_web', () => ({ text: 'Web results for "x":\n1. Blender\n   https://blender.org/x\n   Blender 5.1, 3 months ago\n2. Krita\n   https://krita.org/x\n   5.3.1 of 12 November 2026\n3. GIMP\n   https://gimp.org/x\n   3.2.0 of 1 June 2026' }))];
    const r = await play({ text: 'Look up the newest stable version and its release date of Blender, Krita and GIMP.', plan: { intents: ['search'] }, tools, steps: [{ call: ['search_web', { query: 'x' }] }, { text: t('~3 months ago') }] });
    expect(r.answer).toMatch(/\| about \p{L}+ 20\d\d +\|/u);
    expect(r.answer).not.toMatch(/ago|not confirmed/);
  });
});

const MAIL = 'Subject: Work on the fence\n\nDear neighbour,\n\nNext Saturday we replace the wooden fence between our gardens. It takes one morning.\n\nKind regards,\nSam';
const COSTS = 'Item,Price\nWood,120\nScrews,15';

describe('4: a file is made once', () => {
  const tools = () => {
    const chat = store.createChat('n1', { title: 'Files', lock: 'locked' });
    const list = chatToolsMod.chatTools({ user, chat, model: 'x', chatPictures: [] });
    const run = (name: string, a: Record<string, unknown>) => list.find((t) => t.def.function.name === name)!.run(a, sig());
    return { chat, run, made: () => folder.listChatFolder(chat.id).map((f) => f.name).sort() };
  };

  it('the same name and content gives the link of the file that is there', async () => {
    const t = tools();
    const one = await t.run('make_chat_file', { name: 'email_to_neighbour.txt', content: MAIL });
    for (const name of ['email_to_neighbour.txt', 'email_neighbour.txt']) {
      const r = await t.run('make_chat_file', { name, content: MAIL });
      expect(r.link).toBe(one.link);
      expect(r.failed).toBeUndefined();
      expect(r.text).toMatch(/already there/);
    }
    expect(t.made()).toEqual(['email_to_neighbour.txt']);
    // Another turn (new tools) knows it from the folder.
    const later = chatToolsMod.chatTools({ user, chat: t.chat, model: 'x', chatPictures: [] }).find((x) => x.def.function.name === 'make_chat_file')!;
    expect((await later.run({ name: 'email_to_neighbour.txt', content: MAIL }, sig())).link).toBe(one.link);
  });

  it('a better version goes into the same file, another file stays another file', async () => {
    const t = tools();
    await t.run('make_chat_file', { name: 'email_neighbour.txt', content: MAIL });
    await t.run('make_chat_file', { name: 'email_to_neighbour.txt', content: MAIL.replace('Saturday', 'Sunday') });
    expect(t.made()).toEqual(['email_neighbour.txt']);
    const { readFileSync } = await import('node:fs');
    const { safePath } = await import('../src/services/files.js');
    expect(readFileSync(safePath(folder.listChatFolder(t.chat.id)[0].path), 'utf8')).toContain('Sunday');
    await t.run('make_chat_file', { name: 'config_dev.json', content: '{"a":1}' });
    await t.run('make_chat_file', { name: 'config_prod.json', content: '{"a":1}' });
    await t.run('make_chat_file', { name: 'email_neighbour.txt', content: 'Something else altogether, about the garden party in June with music.' });
    expect(t.made()).toEqual(['config_dev.json', 'config_prod.json', 'email_neighbour (2).txt', 'email_neighbour.txt']);
    expect(madeBefore([{ name: 'a.txt', content: 'x' }], 'a.md', 'x')).toBeUndefined();
  });

  it('the link tool knows the files of this chat, however they are named', async () => {
    const t = tools();
    const { link } = await t.run('make_chat_file', { name: 'email.txt', content: MAIL });
    for (const a of [{ project: 'chats', path: 'made/email.txt' }, { path: 'email.txt' }, { project: 'chats', path: `chats/${t.chat.id}/made/email.txt` }, { project: `chats/${t.chat.id}/made/email.txt` }, { project: 'Nope', path: 'email.txt' }])
      expect((await t.run('file_link', a)).link, JSON.stringify(a)).toBe(link);
    await expect(t.run('file_link', { path: 'other.txt' })).rejects.toThrow(/no file "other\.txt"\. Its files: email\.txt/);
    await t.run('create_project', { name: 'link-site' });
    await t.run('write_file', { project: 'link-site', path: 'index.html', content: 'x' });
    expect((await t.run('file_link', { project: 'link-site', path: 'index.html' })).link).toMatch(/\/api\/projects\/site\//);
    expect((await t.run('file_link', { project: 'link-site', path: 'made/email.txt' })).link).toBe(link);
  });

  it('a model that keeps making it: no error, one file, and then the answer', async () => {
    const make: Step = { call: ['make_chat_file', { name: 'costs.csv', content: COSTS }] };
    const r = await play({ text: 'Make a csv file with the costs.', steps: [make, make, make, { text: 'The costs are in [costs.csv](/x).' }] });
    expect(folder.listChatFolder(r.chat.id).map((f) => f.name)).toEqual(['costs.csv']);
    expect(r.card).not.toMatch(/Loop:|No progress|mistakes/);
    expect(r.answer).toContain('The costs are in');
    expect(r.answer).not.toContain('Not finished');
  });
});

describe('5: a text that was asked for stands in the answer', () => {
  it('knows when a text is wanted, and when a file', () => {
    expect(textsAsked('1) Look up the price. 2) Write an email to the neighbour about the fence. 3) Make an Excel file with the costs.')).toEqual(['an email to the neighbour about the fence']);
    expect(textsAsked('Schrijf een kort berichtje aan mijn team')).toHaveLength(1);
    expect(textsAsked('Write an e-mail to my boss and put the hours in an Excel file.')).toHaveLength(1);
    for (const t of ['Write an email to Sam and save it as a txt file.', 'Make a login page that sends an email', 'What is an email?', 'Write a story about a cat']) expect(textsAsked(t), t).toEqual([]);
  });

  it('the live test: only a link, so the text of the file is put under it', async () => {
    const r = await play({
      text: 'Two things: 1) Write an email to the neighbour about the fence. 2) Make a csv file with the costs.',
      steps: [
        { call: ['make_chat_file', { name: 'email_neighbour.txt', content: MAIL }] },
        { call: ['make_chat_file', { name: 'costs.csv', content: COSTS }] },
        { text: 'Both are ready:\n\n- email_neighbour.txt - ready to copy\n- costs.csv - the costs' },
      ],
    });
    expect(r.seen[0].map((m) => m.content).join('\n')).toContain('The user wants a text written (an email to the neighbour about the fence)');
    expect(r.answer).toContain('> Dear neighbour,');
    expect(times(r.answer, 'wooden fence')).toBe(1);
    expect(r.answer).not.toContain('Screws');
  });

  it('nothing is added when it is there already, or when the file was asked for', () => {
    const files = [{ name: 'email_neighbour.txt', link: '/x', content: MAIL }];
    expect(withTexts(`${MAIL}\n\nAlso as a file.`, ['email to the neighbour'], files).put).toEqual([]);
    expect(withTexts('See email_neighbour.txt', [], files).put).toEqual([]);
    expect(withTexts('See notes.txt', ['email to the neighbour'], [{ name: 'notes.txt', link: '/x', content: MAIL }]).put).toEqual([]);
  });
});

describe('6: nothing stands twice', () => {
  const FILES = '- email_neighbour.txt - ready to copy and send\n- costs_table.csv - the costs per item';
  it('a list from an earlier step that the last one writes again', async () => {
    const last = `The hours add up to 40.\n\nYour files:\n${FILES}`;
    const r = await play({
      text: 'Make a csv file with the costs and tell me the hours.',
      steps: [{ text: `I added it all up.\n\nYour files:\n${FILES}`, call: ['make_chat_file', { name: 'costs_table.csv', content: COSTS }] }, { text: last }],
    });
    for (const t of [r.answer, r.live]) {
      expect(times(t, 'costs_table.csv')).toBe(1);
      expect(times(t, 'Your files:')).toBe(1);
      expect(t).toContain('I added it all up.');
      expect(t).toContain('add up to 40');
    }
  });

  it('an answer that was cut off and starts again with its last lines', async () => {
    const r = await play({ text: 'Tell me about fences and give the list.', steps: [{ text: `Fences come in wood and steel.\n\n${FILES}`, cut: true }, { text: '- costs_table.csv - the costs per item\n\nThat is all of it.' }] });
    expect(times(r.answer, 'costs_table.csv')).toBe(1);
    expect(r.answer).toContain('That is all of it.');
    expect(seam('one two three four', ' five')).toBe('one two three four five');
  });

  it('the same file in other words is the same line; other text stays as it was', () => {
    expect(joinTexts('Done with the mail.\n\n- [a.txt](/x) - the mail\n\n', 'All ready.\n\n- **a.txt** — ready to copy')).toBe('Done with the mail.\n\nAll ready.\n\n- **a.txt** — ready to copy');
    const story = 'Chapter one. The fox ran.\n\n';
    expect(joinTexts(story, 'Chapter two. The fox slept.')).toBe(`${story}Chapter two. The fox slept.`);
    expect(joinTexts('| a | b |\n|---|---|\n| 1 | 2 |\n\n', '| a | b |\n|---|---|\n| 1 | 3 |')).toContain('| 1 | 2 |');
  });
});
