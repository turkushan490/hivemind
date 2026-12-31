// R278, three failures from live tests: a turn that ended with only "Not finished", a follow-up change on a site made from
// memory, and a table of 15 countries with numbers no page said.
import type { Chat, ChatEvent, ChatModelSettings, ChatTurnMessage } from '@hivemind/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import type { AgentTool } from '../src/agent/chatAgent.js';
import { falseReadClaims, filesText, linesAbout } from '../src/agent/projectNow.js';
import { badRows, factLines, itemsCovered, markRows, PageBook, putRows, rowsMessage, rowsOf } from '../src/agent/rowCheck.js';
import { testApp } from './helpers.js';

let agent: typeof import('../src/agent/chatAgent.js');
let chatToolsMod: typeof import('../src/agent/chatTools.js');
let more: typeof import('../src/agent/moreTools.js');
let projects: typeof import('../src/services/projects.js');
let store: typeof import('../src/services/chatStore.js');
let base: ChatModelSettings;
type User = Parameters<typeof import('../src/agent/chatTools.js').chatTools>[0]['user'];
let user: User;

beforeAll(async () => {
  const { db } = await testApp('r278', [['n1', 'user']]);
  agent = await import('../src/agent/chatAgent.js');
  chatToolsMod = await import('../src/agent/chatTools.js');
  more = await import('../src/agent/moreTools.js');
  projects = await import('../src/services/projects.js');
  store = await import('../src/services/chatStore.js');
  base = (await import('../src/agent/chatModelSettings.js')).DEFAULT_CHAT_MODEL_SETTINGS;
  user = db.prepare("SELECT * FROM users WHERE id = 'n1'").get() as unknown as User;
});

type Msg = { role: string; content: string };
type Call = [string, Record<string, unknown>];
type Step = { text?: string; call?: Call };
interface Play {
  text: string;
  steps: Step[];
  plan?: Record<string, unknown>;
  /** What the supervisor says, one per look; none = no supervisor. */
  supervisor?: string[];
  /** What comes back when it is asked without tools. */
  write?: string;
  tools?: AgentTool[];
  chat?: Chat;
  history?: ChatTurnMessage[];
  signal?: AbortSignal;
}
const fake = (name: string, run: (a: Record<string, unknown>) => Awaited<ReturnType<AgentTool['run']>>): AgentTool => ({
  def: { type: 'function', function: { name, description: name, parameters: { type: 'object', properties: { query: { type: 'string' }, url: { type: 'string' } } } } },
  label: (a) => `${name} ${String(a.url ?? a.query ?? '')}`,
  run: async (a) => run(a),
});

/** One whole turn: the model says and calls what `steps` says, the last step repeats. */
async function play(o: Play) {
  const chat = o.chat ?? store.createChat('n1', { title: 'R278', lock: 'locked' });
  const m3 = { easy: 'p/m', normal: 'p/m', hard: 'p/m' };
  const settings = { ...base, locked: m3, unlocked: m3, planner: { locked: 'p/plan', unlocked: 'p/plan' }, supervisor: { ...base.supervisor, enabled: !!o.supervisor, locked: 'p/sup', unlocked: 'p/sup' } } as ChatModelSettings;
  const seen: Msg[][] = [];
  const writes: Msg[][] = [];
  let n = 0;
  let looks = 0;
  const stream = async function* (_o: string, model: string, req: { tools?: unknown[]; json?: unknown; messages: Msg[] }) {
    if (model === 'p/plan') yield { type: 'token', text: JSON.stringify({ level: 'normal', action: 'answer', intents: ['answer'], ...o.plan }) };
    else if (model === 'p/sup') yield { type: 'token', text: o.supervisor?.[Math.min(looks++, o.supervisor.length - 1)] ?? '{"done":true,"missing":[],"next":""}' };
    else if (/^Write the answer to the user now/.test(req.messages.at(-1)!.content)) {
      writes.push(req.messages);
      if (o.write) yield { type: 'token', text: o.write };
    } else if (req.json) yield { type: 'token', text: '{"parts":[],"facts":[]}' };
    else {
      seen.push(req.messages);
      const s = o.steps[Math.min(n++, o.steps.length - 1)];
      if (s.text) yield { type: 'token', text: s.text };
      if (s.call && req.tools?.length) yield { type: 'tool_call', index: 0, id: `t${n}`, name: s.call[0], arguments: JSON.stringify(s.call[1]) };
    }
    yield { type: 'done', inputTokens: 10 };
  };
  const own = new Set(['create_project', 'write_file', 'replace_in_file', 'read_file', 'list_files']);
  const deps = {
    settings: () => settings,
    stream,
    tools: () => o.tools ?? chatToolsMod.chatTools({ user, chat, model: 'x', chatPictures: [] }).filter((t) => own.has(t.def.function.name)),
    projectNow: (_id: string, c: Chat, scope: { text: string; ids: string[]; now?: string }, id?: string) => chatToolsMod.projectNowOf({ user, chat: c, scope, ...(id && { id }) }),
    pollMs: 5,
  } as never;
  const message = { id: 'u', role: 'user', text: o.text, createdAt: new Date().toISOString() } as ChatTurnMessage;
  const evs: ChatEvent[] = [];
  for await (const e of agent.chatAgentTurn({ ownerId: 'n1', chat, history: o.history ?? [], message, attachments: [], signal: o.signal ?? new AbortController().signal }, deps)) evs.push(e);
  let live = '';
  for (const e of evs) {
    if (e.type === 'token') live += e.text;
    else if (e.type === 'redo') live = '';
  }
  const card = evs.flatMap((e) => (e.type === 'watch' ? [e.note] : [])).join('\n');
  if (process.env.DBG) console.log(evs.filter((e) => ['watch', 'redo', 'error', 'token', 'done', 'tool', 'supervisor', 'ask'].includes(e.type)).map((e) => JSON.stringify(e).slice(0, 400)).join('\n'));
  const done = evs.find((e): e is Extract<ChatEvent, { type: 'done' }> => e.type === 'done')!;
  return { evs, seen, writes, live, card, answer: done.message.text, error: evs.find((e) => e.type === 'error') };
}

describe('1: a turn that read something never ends without an answer', () => {
  const PAGES: Record<string, string> = {
    'https://inkscape.org/release/1.4.4/': 'Inkscape 1.4.4 was released on 5 May 2026.',
    'https://handbrake.fr/downloads.php': 'HandBrake 1.10.2 is the current release.',
    'https://audacityteam.org/download/': 'Audacity 3.7.5 is the newest version.',
  };
  const tools = () => [
    fake('search_web', () => ({ text: `Web results for "x":\n${Object.keys(PAGES).map((u, i) => `${i + 1}. Page ${i + 1}\n   ${u}`).join('\n')}` })),
    fake('fetch_page', (a) => ({ text: `# Page\n${String(a.url)}\n\n${PAGES[String(a.url)]}`, link: String(a.url) })),
  ];
  const ASK = 'Look up the newest version of these 3 programs online: Inkscape, Audacity, HandBrake.';
  const PLAN = { intents: ['search'], exact: true };
  const NOT_DONE = '{"done":false,"missing":["Fetch official download pages","Compile results into a table"],"next":"make the table"}';
  const GOOD = 'Inkscape is at 1.4.4 (https://inkscape.org/release/1.4.4/), HandBrake at 1.10.2 and Audacity at 3.7.5; I found no release date for the last two.';
  const reads: Step[] = [{ call: ['search_web', { query: 'newest version' }] }, ...Object.keys(PAGES).map((url): Step => ({ call: ['fetch_page', { url }] }))];

  it('the live test: sent back, then silence: one last step without tools writes it, "Not finished" comes after it', async () => {
    const r = await play({ text: ASK, plan: PLAN, tools: tools(), supervisor: [NOT_DONE], steps: [...reads, { text: 'I have the pages.' }, {}], write: GOOD });
    expect(r.writes).toHaveLength(1);
    expect(r.writes[0].at(-1)!.content).toContain('say per part what was not found');
    expect(r.writes[0].map((m) => m.content).join('\n')).toContain('Audacity 3.7.5 is the newest');
    expect(r.answer.startsWith(GOOD)).toBe(true);
    expect(r.answer).toMatch(/\*\*Not finished:\*\* Fetch official download pages, Compile results into a table/);
    expect(r.live.trim()).toContain(GOOD);
    expect(r.error).toBeUndefined();
  });

  it('the draft that was sent back returns when nothing better follows', async () => {
    const r = await play({ text: ASK, plan: PLAN, tools: tools(), supervisor: [NOT_DONE], steps: [...reads, { text: GOOD }, {}], write: '' });
    expect(r.answer.startsWith(GOOD)).toBe(true);
    expect(r.answer).toContain('**Not finished:**');
  });

  it('nothing at all came from the AI: what was done still stands there', async () => {
    const r = await play({ text: ASK, plan: PLAN, tools: tools(), supervisor: [NOT_DONE], steps: [...reads, {}], write: '' });
    expect(r.answer).toMatch(/What was done:\n- search_web[\s\S]*fetch_page https:\/\/audacity[\s\S]*\*\*Not finished:\*\*/);
  });

  it('a normal end costs no extra step', async () => {
    const r = await play({ text: ASK, plan: PLAN, tools: tools(), steps: [...reads, { text: GOOD }], write: 'NO' });
    expect(r.writes).toHaveLength(0);
    expect(r.answer).toContain(GOOD);
    expect(r.answer).not.toContain('Not finished');
  });

  it('Stop is an immediate stop: no last step', async () => {
    const ctl = new AbortController();
    const stop = fake('fetch_page', () => {
      ctl.abort();
      throw new Error('stopped');
    });
    const r = await play({ text: ASK, plan: PLAN, tools: [tools()[0], stop], supervisor: [NOT_DONE], steps: [reads[0], reads[1], {}], write: GOOD, signal: ctl.signal });
    expect(r.writes).toHaveLength(0);
    expect(r.error).toBeDefined();
    expect(r.answer).not.toContain('Inkscape');
  });
});

describe('2: a follow-up change on a site of this chat', () => {
  const HTML = '<h1>Test jar</h1>\n<div class="bar"><div id="fill"></div></div>\n<p id="total"></p>\n<script src="script.js"></script>';
  const JS = "const goal = 100;\nlet total = 0;\nfunction show() {\n  document.getElementById('total').textContent = total;\n  document.getElementById('fill').style.width = (total / goal) * 100 + '%';\n}\nshow();";
  const ASK = 'Two changes: show the amounts in euro with two decimals, and turn the progress bar green when the goal is reached.';
  const PLAN = { intents: ['build'] };
  let count = 0;
  const site = () => {
    const chat = store.createChat('n1', { title: 'Jar', lock: 'locked' });
    const p = projects.createProject(user, `test-jar-${++count}`, { origin: 'chat', chatId: chat.id });
    for (const [f, t] of [['index.html', HTML], ['script.js', JS], ['style.css', '.bar { height: 20px }\n#fill { background: blue }']]) projects.writeProjectFile(p, f, t);
    const at = new Date().toISOString();
    const history = [{ id: 'a', role: 'user', text: 'Build a small savings app', createdAt: at }, { id: 'b', role: 'assistant', text: 'The savings app is ready.', createdAt: at }] as ChatTurnMessage[];
    return { chat, p, history, read: (f: string) => projects.readProjectText(p, f)! };
  };
  const euro = (project: string): Call => ['replace_in_file', { project, path: 'script.js', find: '.textContent = total;', replace: ".textContent = '€' + total.toFixed(2);" }];
  const all = (m: Msg[]) => m.map((x) => x.content).join('\n');

  it('starts with the files as they are now', async () => {
    const s = site();
    const r = await play({ text: ASK, plan: PLAN, chat: s.chat, history: s.history, steps: [{ call: euro(s.p.name) }, { text: 'The amounts are in euro now.' }] });
    expect(all(r.seen[0])).toContain("document.getElementById('total').textContent = total;");
    expect(all(r.seen[0])).toContain('#fill { background: blue }');
    expect(s.read('script.js')).toContain('toFixed(2)');
    expect(r.answer).toContain('in euro now');
  });

  it('not in a first message, and not for a question', async () => {
    const s = site();
    const first = await play({ text: ASK, plan: PLAN, chat: s.chat, steps: [{ text: 'Which site?' }] });
    expect(all(first.seen[0])).not.toContain('THE PROJECT OF THIS CHAT');
    const other = await play({ text: 'Who won the Tour de France in 1996?', plan: { intents: ['answer'] }, chat: s.chat, history: s.history, steps: [{ text: 'Bjarne Riis.' }] });
    expect(all(other.seen[0])).not.toContain('THE PROJECT OF THIS CHAT');
  });

  it('"I have changed script.js" without any tool call goes back once with the real contents', async () => {
    const s = site();
    const r = await play({
      text: ASK, plan: PLAN, chat: s.chat, history: s.history,
      steps: [{ text: 'doing step 1: Reading index.html ... I have read index.html ... I changed script.js so the amounts are in euro.' }, { call: euro(s.p.name) }, { text: 'The amounts are in euro now.' }],
    });
    const back = r.seen[1].at(-1)!.content;
    expect(back).toMatch(/Your text says you read or changed script\.js, but no tool did that/);
    expect(back).toContain("document.getElementById('total').textContent = total;");
    expect(s.read('script.js')).toContain('toFixed(2)');
    expect(r.answer).not.toContain('doing step 1');
  });

  it('a missed edit gives the file back at once and is no "no progress"', async () => {
    const s = site();
    const miss = (find: string): Step => ({ call: ['replace_in_file', { project: s.p.name, path: 'script.js', find, replace: 'x' }] });
    const r = await play({ text: ASK, plan: PLAN, chat: s.chat, history: s.history, steps: [miss('zzz qqq 12345 kkkk'), miss('@@@@ ####'), { call: euro(s.p.name) }, { text: 'The amounts are in euro now.' }] });
    const told = r.seen[1].filter((m) => m.role === 'tool').at(-1)!.content;
    expect(told).toMatch(/nothing in the file looks like it/);
    expect(told).toContain('const goal = 100;');
    expect(r.card).not.toMatch(/No progress|mistakes in a row|Stuck/);
    expect(s.read('script.js')).toContain('toFixed(2)');
  });

  it('stuck: one more try with the files freshly in front of it, and only then the user is asked', async () => {
    const s = site();
    const miss = (i: number): Step => ({ call: ['replace_in_file', { project: s.p.name, path: 'script.js', find: `made up ${i} zzz`, replace: 'x' }] });
    const good = await play({ text: ASK, plan: PLAN, chat: s.chat, history: s.history, steps: [miss(1), miss(2), miss(3), { call: euro(s.p.name) }, { text: 'The amounts are in euro now.' }] });
    expect(good.card).toMatch(/one more try with the files of test-jar/);
    const again = good.seen[3];
    expect(again.at(-1)!.content).toMatch(/You got stuck[\s\S]*const goal = 100;[\s\S]*Two changes/);
    // The old copy of the files is gone: one truth.
    expect(all(again)).not.toContain('THE PROJECT OF THIS CHAT');
    expect(good.answer).toContain('in euro now');
    expect(good.evs.some((e) => e.type === 'ask')).toBe(false);

    const t = site();
    const never = await play({ text: ASK, plan: PLAN, chat: t.chat, history: t.history, steps: Array.from({ length: 12 }, (_, i): Step => ({ call: ['replace_in_file', { project: t.p.name, path: 'script.js', find: `made up ${i} zzz`, replace: 'x' }] })) });
    expect(never.card.match(/one more try with the files/g)).toHaveLength(1);
    expect(never.evs.some((e) => e.type === 'ask')).toBe(true);
  });

  it('files too big for the memory: the names and the exact lines that fit the request', () => {
    const big = Array.from({ length: 3000 }, (_, i) => (i === 1500 ? '.progress-bar.reached { background: blue }' : `.rule-${i} { margin: ${i}px }`)).join('\n');
    const f = filesText({ id: 'x', name: 'Jar', files: [{ path: 'style.css', size: big.length, text: big }, { path: 'index.html', size: 9, text: '<p>Hi</p>' }, { path: 'cat.png', size: 9 }] }, ASK, 6000);
    expect(f.text.length).toBeLessThan(7000);
    expect(f.text).toContain('Files: style.css, index.html, cat.png');
    expect(f.text).toContain('.progress-bar.reached { background: blue }');
    expect(f.text).toContain('<p>Hi</p>');
    expect([...f.whole]).toEqual(['index.html']);
    expect(linesAbout('a\nb\nprogress\nc', 'progress', 100)).toBe('(lines 1-4 of 4)\na\nb\nprogress\nc');
  });

  it('saved secrets stay out of the files and pages that code puts in front of the AI', async () => {
    const { redactTools } = await import('../src/agent/vaultTools.js');
    const key = `-----BEGIN OPENSSH PRIVATE KEY-----\n${'QUJD'.repeat(16)}\n-----END OPENSSH PRIVATE KEY-----`;
    const s = site();
    projects.writeProjectFile(s.p, 'notes.md', `key:\n${key}`);
    const file = chatToolsMod.projectNowOf({ user, chat: s.chat, scope: { text: '', ids: [] } })!.files.find((f) => f.path === 'notes.md')!;
    expect(file.text).toContain('[private key hidden]');
    const [tool] = redactTools('n1', [fake('fetch_page', () => ({ text: 'x', pages: [{ url: 'https://a.org/', title: 'A', text: key }] }))]);
    expect((await tool.run({}, new AbortController().signal)).pages![0].text).toContain('[private key hidden]');
  });

  it('only a claim about this turn counts as "read"', () => {
    const none = new Set<string>();
    expect(falseReadClaims('doing step 1: Reading index.html ... I have read style.css.', none)).toEqual(['index.html', 'style.css']);
    expect(falseReadClaims('I have read index.html.', new Set(['index.html']))).toEqual([]);
    expect(falseReadClaims('The page reads data.json when it opens. I will read index.html. I could not read app.js.', none)).toEqual([]);
  });
});

describe('3: every row stands on its own page', () => {
  const url = (c: string) => `https://en.wikipedia.org/wiki/${c}`;
  const filler = 'The country has a long coast and many old towns that visitors like. '.repeat(120);
  const DATA: Record<string, [string, string, string, string]> = {
    Netherlands: ['Amsterdam', '17,712,345', '17.7 million', '2023'],
    Spain: ['Madrid', '49,442,844', '~47.7 million', '2026 Q2'],
    Ireland: ['Dublin', '5,149,139', '7.2 million', '2022'],
    Belgium: ['Brussels', '11,825,551', '11.8 million', '2025'],
  };
  const YEARS: Record<string, string> = { Netherlands: '2023', Spain: '2025', Ireland: '2022', Belgium: '2025' };
  const page = (c: string) => `${c} is a country in Europe.\nCapital\nand largest city\n${DATA[c][0]}\nPopulation\n• ${YEARS[c]} estimate\n${DATA[c][1]}\n${filler}`;
  const row = (c: string, pop = DATA[c][2], year = DATA[c][3]) => `| ${c} | ${DATA[c][0]} | ${pop} | ${year} | [Wikipedia](${url(c)}) |`;
  const HEAD = '| Country | Capital | Population | Year | Source |\n|---|---|---|---|---|';
  const TABLE = `Here is the table:\n\n${HEAD}\n${Object.keys(DATA).map((c) => row(c)).join('\n')}\n\nAll from Wikipedia.`;
  const ASK = 'Look up for each of these countries the capital, population and year, with source link: Netherlands, Spain, Ireland, Belgium.';
  const PLAN = { intents: ['search'], exact: true, items: Object.keys(DATA) };
  const tools = () => [fake('search_web', () => ({ text: 'Web results for "x":\nnothing' })), fake('fetch_page', (a) => {
    const c = String(a.url).split('/').at(-1)!;
    // The model gets only the start; the whole page is kept by code.
    return { text: `# ${c}\n${String(a.url)}\n\n${c} is a country in Europe.`, link: String(a.url), pages: [{ url: String(a.url), title: `${c} - Wikipedia`, text: page(c) }] };
  })];
  /** The stored answer has its columns lined up. */
  const tight = (t: string) => t.replace(/-{3,}/g, '---').replace(/ *\| */g, ' | ').replace(/ +/g, ' ').replace(/^ | $/gm, '');
  const reads = Object.keys(DATA).map((c): Step => ({ call: ['fetch_page', { url: url(c) }] }));

  it('the rows that fail go back in one message with the lines of their page; the new rows go into the table', async () => {
    const r = await play({ text: ASK, plan: PLAN, tools: tools(), steps: [...reads, { text: TABLE }, { text: `${row('Spain', '49.4 million', '2025')}\n${row('Ireland', '5.1 million', '2022')}` }] });
    const back = r.seen[5].at(-1)!.content;
    expect(back).toMatch(/^2 rows have numbers/);
    expect(back).toContain('Population = ~47.7 million');
    expect(back).toContain('49,442,844');
    expect(back).toContain('5,149,139');
    expect(back).not.toContain('17,712,345');
    expect(r.seen).toHaveLength(6);
    const right = TABLE.replace(row('Spain'), row('Spain', '49.4 million', '2025')).replace(row('Ireland'), row('Ireland', '5.1 million', '2022'));
    expect(r.live).toBe(right);
    expect(tight(r.answer)).toBe(tight(right));
  });

  it('at most two rounds, then "not confirmed" in the row', async () => {
    const r = await play({ text: ASK, plan: PLAN, tools: tools(), steps: [...reads, { text: TABLE }] });
    expect(r.seen).toHaveLength(7);
    expect(tight(r.answer)).toContain('| ~47.7 million (not confirmed) | 2026 Q2 (not confirmed) |');
    expect(tight(r.answer)).toContain('| 7.2 million (not confirmed) | 2022 |');
    expect(tight(r.answer)).toContain('| 17.7 million | 2023 |');
    expect(r.answer).toMatch(/\*\*Not confirmed by the page of that row:\*\* Spain, Ireland/);
  });

  const book = () => {
    const b = new PageBook();
    for (const c of Object.keys(DATA)) b.add({ url: url(c), title: `${c} - Wikipedia`, text: page(c) });
    return b;
  };
  const names = (answer: string, free = '') => badRows(answer, book(), free).map((x) => x.row.label);

  it('rounding, separators, Dutch and English', () => {
    const t = (nl: string, es: string, be: string) => `${HEAD}\n${row('Netherlands', nl)}\n${row('Spain', es, '2025')}\n${row('Belgium', be)}`;
    expect(names(t('17,7 miljoen', '49.442.844', '11 825 551'))).toEqual([]);
    expect(names(t('17.7M', '49 miljoen', 'about 11.8 million (est.)'))).toEqual([]);
    expect(names(t('17,712,345', '49.44 million', '11.9 million'))).toEqual(['Belgium']);
    expect(names(t('18.7 miljoen', 'not found', '11.8'))).toEqual(['Netherlands', 'Belgium']);
  });

  it('lists, sources by number, links as labels, and a page that was not read', () => {
    const list = Object.keys(DATA).map((c, i) => `${i + 1}. **${c}**: ${DATA[c][0]}, ${c === 'Spain' ? '47.7 million' : DATA[c][1]} ([Wikipedia](${url(c)}))`).join('\n');
    expect(names(list)).toEqual(['Spain']);
    const refs = `${HEAD}\n${Object.keys(DATA).map((c, i) => `| ${c} | ${DATA[c][0]} | ${c === 'Spain' ? '47.7 million' : DATA[c][1]} | 2025 | [${i + 1}] |`).join('\n')}\n\n${Object.keys(DATA).map((c, i) => `[${i + 1}] ${url(c)}`).join('\n')}`;
    expect(names(refs, '2025')).toEqual(['Spain']);
    const linked = `${HEAD}\n${['Netherlands', 'Spain', 'Belgium'].map((c) => `| [${c}](${url(c)}) | x | ${DATA[c][1]} | |`).join('\n')}`;
    expect(rowsOf(linked).map((x) => x.label)).toEqual(['Netherlands', 'Spain', 'Belgium']);
    expect(names(linked)).toEqual([]);
    const far = `${HEAD}\n${row('Netherlands')}\n${row('Belgium')}\n| Malta | Valletta | 542,000 | 2023 | [W](${url('Malta')}) |`;
    const bad = badRows(far, book());
    expect(bad.map((x) => x.row.label)).toEqual(['Malta']);
    expect(rowsMessage(far, bad, ASK, true)).toMatch(/Its page was not read\. Open the page about it with fetch_page first/);
    // No list of things that were looked up, or nothing kept: no check.
    expect(names('- Step 1 takes 5 minutes\n- Step 2 takes 10 minutes\n- Step 3 takes 20 minutes')).toEqual([]);
    expect(badRows(TABLE, new PageBook())).toEqual([]);
  });

  it('puts new rows back by name, takes a whole new table, and marks a list', () => {
    expect(putRows(TABLE, 'I corrected it.')).toBeUndefined();
    expect(putRows(TABLE, row('Spain', '49.4 million', '2025'))!.split('\n')).toHaveLength(TABLE.split('\n').length);
    const other = '- Netherlands: 1\n- Spain: 2\n- Ireland: 3\n- Belgium: 4';
    expect(putRows(TABLE, other)).toBe(other);
    const list = `- Netherlands: 99 million ([W](${url('Netherlands')}))\n- Spain: 49,442,844 ([W](${url('Spain')}))\n- Belgium: 11,825,551 ([W](${url('Belgium')}))`;
    expect(markRows(list, badRows(list, book()), true).split('\n')[0]).toMatch(/\(niet bevestigd\)$/);
  });

  it('finds the lines of a page, also when the question is Dutch', () => {
    const lines = factLines(page('Spain'), [{ about: 'Inwoners', said: '47,7 miljoen' }]);
    expect(lines).toMatch(/Population .*2025 estimate/);
    expect(lines).toContain('49,442,844');
  });

  it('reads the pages out of what the search and the look-up workflow give, and fetch_page hands over the whole page', async () => {
    const b = new PageBook();
    b.addResult({ text: `WHAT THE BEST PAGES SAY:\n## Spain - Wikipedia\n${url('Spain')}\nPopulation 49,442,844\n\n## Malta\n${url('Malta')}\nPopulation 542,051` });
    expect(b.get(url('Spain'))!.text).not.toContain('542,051');
    expect(b.about('Malta')[0].text).toContain('542,051');
    const w = new PageBook();
    w.addResult({ text: `Italy\nPopulation: 58,9 million (${url('Italy')})\n\nFrance\nPopulation: 68 million (${url('France')})` });
    expect(w.get(url('Italy'))!.text).toContain('58,9');
    expect(w.get(url('Italy'))!.text).not.toContain('68 million');
    const long = `<html><title>Long</title><body><p>${'word '.repeat(6000)}</p><p>Population 123,456</p></body></html>`;
    const tool = more.moreTools({ user, chatPictures: [], resolve: async () => ['93.184.216.34'], fetchPage: async (u: URL) => ({ status: 200, type: 'text/html', body: long, url: u.toString() }) } as never).find((t) => t.def.function.name === 'fetch_page')!;
    const got = await tool.run({ url: 'https://long.example/' }, new AbortController().signal);
    expect(got.text).not.toContain('123,456');
    expect(got.pages![0].text).toContain('123,456');
  });
});

describe('R282: the second live test', () => {
  const page = (u: string) => fake('fetch_page', () => ({ text: `# Page\n${u}\n\nKrita 5.3.5 is the newest.`, link: u }));
  const TABLE3 = '| Program | Version | Source |\n|---|---|---|\n| Krita | 5.3.5 | https://krita.org/en/ |';

  it('pages that can not be read are no reason to stop with "Not finished"', async () => {
    const tools = [
      fake('search_web', () => ({ text: 'Web results for "x":\n1. Krita\n   https://krita.org/en/' })),
      fake('fetch_page', (a) => {
        if (String(a.url).includes('good')) return { text: `# Page\n${String(a.url)}\n\nKrita 5.3.5`, link: String(a.url) };
        throw new Error(`${String(a.url)} does not let programs read it (HTTP 403).`);
      }),
    ];
    // As it went live: a page that opens between the ones that do not.
    const dead = ['site1', 'good1', 'site2', 'good2', 'site3'].map((n): Step => ({ call: ['fetch_page', { url: `https://${n}.org/` }] }));
    const r = await play({ text: 'Look up the newest version of Krita online.', plan: { intents: ['search'] }, tools, steps: [{ call: ['search_web', { query: 'krita' }] }, ...dead, { text: TABLE3 }] });
    expect(r.answer).toContain('5.3.5');
    expect(r.answer).not.toMatch(/Not finished|failed 3 times/);
    expect(r.seen[6].map((m) => m.content).join('\n')).toContain('3 pages could not be read');
  });

  it('"use that same workflow again" runs it; reading the pages itself is refused', async () => {
    const ran: string[] = [];
    const tools = [
      page('https://krita.org/en/'),
      fake('list_workflows', () => ({ text: 'Workflows (1):\nprogram-versions' })),
      fake('run_workflow', (a) => (ran.push(String(a.question)), { text: `Result:\n${TABLE3}` })),
    ];
    const r = await play({
      text: 'Use that same workflow again, now for these 3 programs: Inkscape, Audacity, HandBrake.',
      plan: { intents: ['search'] },
      tools,
      steps: [{ call: ['fetch_page', { url: 'https://krita.org/en/' }] }, { call: ['run_workflow', { workflow: 'program-versions', question: 'Inkscape\nAudacity\nHandBrake' }] }, { text: TABLE3 }],
    });
    expect(r.seen[1].at(-1)!.content).toMatch(/the user asked for the workflow itself/);
    expect(ran).toEqual(['Inkscape\nAudacity\nHandBrake']);
  });

  it('only a request to run one counts', () => {
    for (const t of ['Use that same workflow again, now for Inkscape.', 'draai die workflow nog eens voor 3 programma\'s', 'Run my workflow program-versions']) expect(agent.runsSaved(t), t).toBe(true);
    for (const t of ['Make a workflow and run it here', 'How do I run that workflow?', 'Look up these 3 programs', 'Change the workflow so it can run again']) expect(agent.runsSaved(t), t).toBe(false);
  });

  it('a remark under a table is no row', () => {
    const b = new PageBook();
    for (const [n, v] of [['Krita', '5.3.5'], ['GIMP', '3.2.8'], ['VLC', '3.0.24']]) b.add({ url: `https://${n}.org/`, title: n, text: `${n} ${v}` });
    const t = `| Program | Version | Source |\n|---|---|---|\n| Krita | 5.3.5 | https://krita.org/ |\n| GIMP | 3.2.8 | https://gimp.org/ |\n| VLC | 3.0.24 | https://vlc.org/ |\n\n- Blender's site blocks robots (HTTP 403): https://krita.org/`;
    expect(badRows(t, b)).toEqual([]);
  });
});

describe('R286: a full list is done, and never replaced by a shorter one', () => {
  const items = ['Krita', 'GIMP', 'VLC', 'OBS Studio', 'Blender'];
  const table = (names: string[]) => `| Program | Version | Source |\n|---|---|---|\n${names.map((n) => `| ${n} | 5.3.5 | https://krita.org/en/ |`).join('\n')}`;
  const search = fake('search_web', () => ({ text: 'Web results for "x":\n1. Krita\n   https://krita.org/en/\n   Krita GIMP VLC OBS Studio Blender 5.3.5' }));
  const flow = fake('make_workflow', () => ({ text: 'Result: Krita GIMP VLC OBS Studio Blender 5.3.5 https://krita.org/en/' }));
  const nag = ['{"done":false,"missing":["search the remaining programs"],"next":"search the rest"}'];
  const start: Step = { call: ['make_workflow', { task: 'version', items }] };
  const text = `Look up online for each of these 5 programs the newest version: ${items.join(', ')}.`;

  it('counts the things with a row and a number; "not found" is none', () => {
    expect(itemsCovered(items, table(items))).toBe(5);
    expect(itemsCovered(items, `${table(items.slice(0, 3))}\n| Blender | not found | https://krita.org/en/ |`)).toBe(3);
    expect(itemsCovered(items, '- **OBS Studio**: 33.0.3\n- **VLC** (player): 3.0.24')).toBe(2);
  });

  it('the supervisor does not send a full table back', async () => {
    const r = await play({ text, plan: { intents: ['search'], items }, tools: [search, flow], supervisor: nag, steps: [start, { text: table(items) }, { text: 'Still need: Blender.' }] });
    expect(itemsCovered(items, r.answer)).toBe(5);
    expect(r.answer).not.toMatch(/Still need|Not finished/);
  });

  it('a later answer with fewer rows does not take the place of the fuller one', async () => {
    const r = await play({ text, plan: { intents: ['search'], items }, tools: [search, flow], supervisor: nag, steps: [start, { text: table(items.slice(0, 4)) }, { call: ['search_web', { query: 'Blender' }] }, { text: `${table(items.slice(0, 2))}\n\nStill need: Blender.` }] });
    expect(itemsCovered(items, r.answer)).toBe(4);
  });
});

describe('R304: a check the answer says it did', () => {
  it('"verified via `fetch_page`" with only a search goes back, also when an earlier answer named that tool', async () => {
    const tools = [
      fake('search_web', () => ({ text: 'Web results for "x":\n1. Krita\n   https://krita.org/en/\n   Krita 5.3.5 is the newest version.' })),
      fake('fetch_page', () => ({ text: '# Page' })),
    ];
    const r = await play({
      text: 'Look up the newest version of Krita online.',
      plan: { intents: ['search'] },
      tools,
      history: [
        { id: 'a', role: 'user', text: 'And of Inkscape?', createdAt: '2026-12-01T00:00:00Z' },
        { id: 'b', role: 'assistant', text: 'Inkscape 1.4.4, verified via `fetch_page`.', createdAt: '2026-12-01T00:00:01Z' },
      ] as ChatTurnMessage[],
      steps: [{ call: ['search_web', { query: 'krita' }] }, { text: 'The newest version of Krita is 5.3.5, verified via `fetch_page`.' }, { text: 'The newest version of Krita is 5.3.5.' }],
    });
    expect(r.card).toContain('names fetch_page, which did not run');
    expect(r.answer).toContain('5.3.5');
    expect(r.answer).not.toContain('fetch_page');
  });
});
