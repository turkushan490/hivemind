// R275: its own bookkeeping stays out of the answer; chat files go into a project in one call; a missed edit shows the
// closest lines of the file.
import type { Chat, ChatEvent, ChatModelSettings, ChatTurnMessage } from '@hivemind/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import { closestLines } from '../src/agent/closestLines.js';
import { splitNotes, StepNotes } from '../src/agent/stepNotes.js';
import { testApp } from './helpers.js';

let agent: typeof import('../src/agent/chatAgent.js');
let toolsOf: typeof import('../src/agent/chatTools.js').chatTools;
let folder: typeof import('../src/services/chatFolder.js');
let projects: typeof import('../src/services/projects.js');
let store: typeof import('../src/services/chatStore.js');
let base: ChatModelSettings;
let user: Parameters<typeof toolsOf>[0]['user'];
const signal = new AbortController().signal;

beforeAll(async () => {
  const { db } = await testApp('r275', [['n1', 'user']]);
  agent = await import('../src/agent/chatAgent.js');
  toolsOf = (await import('../src/agent/chatTools.js')).chatTools;
  folder = await import('../src/services/chatFolder.js');
  projects = await import('../src/services/projects.js');
  store = await import('../src/services/chatStore.js');
  base = (await import('../src/agent/chatModelSettings.js')).DEFAULT_CHAT_MODEL_SETTINGS;
  user = db.prepare("SELECT * FROM users WHERE id = 'n1'").get() as unknown as typeof user;
});

const toolIn = (chat: Chat, name: string) => {
  const t = toolsOf({ user, chat, model: 'x', chatPictures: [] }).find((x) => x.def.function.name === name)!;
  return { def: t.def, label: t.label, run: (a: Record<string, unknown>) => t.run(a, signal) };
};

/** The answer without the site link code puts under it. */
const own = (t: string) => t.split('\n\n**Open the site:**')[0];

type Step = { text?: string; call?: [string, Record<string, unknown>] };
/** One turn with the real project tools; the model says and calls what `steps` says, the last step repeats. */
async function play(text: string, steps: Step[], chat = store.createChat('n1', { title: 'R275', lock: 'locked' })) {
  const m3 = { easy: 'p/m', normal: 'p/m', hard: 'p/m' };
  const settings = { ...base, locked: m3, unlocked: m3, planner: { locked: 'p/plan', unlocked: 'p/plan' }, supervisor: { ...base.supervisor, enabled: false } } as ChatModelSettings;
  let n = 0;
  const seen: { role: string; content: unknown }[][] = [];
  const stream = async function* (_o: string, model: string, req: { tools?: unknown[]; messages: { role: string; content: unknown }[] }) {
    if (model === 'p/plan') yield { type: 'token', text: '{"level":"normal","action":"answer","intents":["answer"]}' };
    else if (!req.tools?.length) yield { type: 'token', text: '{"ok":true,"problems":[]}' };
    else {
      seen.push(req.messages);
      const s = steps[Math.min(n++, steps.length - 1)];
      if (s.text) yield { type: 'token', text: s.text };
      if (s.call) yield { type: 'tool_call', index: 0, id: `t${n}`, name: s.call[0], arguments: JSON.stringify(s.call[1]) };
    }
    yield { type: 'done' };
  };
  const keep = new Set(['create_project', 'write_file', 'replace_in_file', 'copy_chat_file', 'read_file']);
  const remember = { def: { type: 'function', function: { name: 'memory_save', description: 'Save a fact', parameters: { type: 'object', properties: { fact: { type: 'string' } }, required: ['fact'] } } }, label: () => 'Remembering', run: async () => ({ text: 'Saved.' }) };
  const deps = { settings: () => settings, stream, tools: () => [...toolsOf({ user, chat, model: 'x', chatPictures: [] }).filter((t) => keep.has(t.def.function.name)), remember], pollMs: 5 } as never;
  const message = { id: 'u', role: 'user', text, createdAt: new Date().toISOString() } as ChatTurnMessage;
  const evs: ChatEvent[] = [];
  for await (const e of agent.chatAgentTurn({ ownerId: 'n1', chat, history: [], message, attachments: [], signal }, deps)) evs.push(e);
  // What the page shows while it streams: a redo starts the text over.
  let live = '';
  for (const e of evs) {
    if (e.type === 'token') live += e.text;
    else if (e.type === 'redo') live = '';
  }
  const card = evs.filter((e): e is Extract<ChatEvent, { type: 'watch' }> => e.type === 'watch').map((e) => e.note).join('\n');
  if (process.env.DBG) console.log(evs.filter((e) => ['watch', 'redo', 'error', 'token', 'done', 'tool'].includes(e.type)).map((e) => JSON.stringify(e).slice(0, 300)).join('\n'));
  return { evs, seen, live, card, answer: (evs.find((e) => e.type === 'done') as Extract<ChatEvent, { type: 'done' }>).message.text };
}

describe('A: bookkeeping between tool calls', () => {
  const END = 'The test-jar savings tracker app is complete. You can add money, see the total and it is kept when you close the page.';

  it('is in the work card and not in the answer (the live test)', async () => {
    const r = await play('Build a small savings tracker web app called test-jar', [
      { text: "I'll create the test-jar savings tracker app and test it.", call: ['todo', { items: [{ text: 'Create index.html with the basic structure', status: 'todo' }, { text: 'Create style.css', status: 'todo' }] }] },
      { text: 'Setting up the project test-jar.', call: ['create_project', { name: 'test-jar' }] },
      { text: '> todo\n- Create index.html with the basic structure.\n- Create style.css with the colours.\n\ndoing step 1: Creating index.html', call: ['write_file', { project: 'test-jar', path: 'index.html', content: '<h1>Jar</h1>' }] },
      { text: '> todo\n- Create style.css with the colours.\n\ndoing step 2: Creating style.css', call: ['write_file', { project: 'test-jar', path: 'style.css', content: 'h1{color:red}' }] },
      { call: ['todo', { items: [{ text: 'Create index.html with the basic structure', status: 'done' }, { text: 'Create style.css', status: 'done' }] }] },
      { text: END },
    ]);
    expect(own(r.answer)).toBe(END);
    expect(r.live.trim()).toBe(END);
    expect(r.card).toContain('doing step 1: Creating index.html');
    expect(r.card).toContain("I'll create the test-jar savings tracker app");
  });

  it('a story written in several steps stays whole, only the progress line goes', async () => {
    const one = 'The old lighthouse keeper counted the waves every night. On the ninth night there was one too many, and it did not go back to the sea.';
    const two = 'He lit the lamp, and the wave bowed. "You are late," it said, and carried him home to the island where he was born, long ago.';
    const r = await play('Write a story in two parts and keep it in the project Lighthouse', [
      { text: one, call: ['create_project', { name: 'Lighthouse' }] },
      { text: `${two}\n\nWriting story.md`, call: ['write_file', { project: 'Lighthouse', path: 'story.md', content: `${one}\n${two}` }] },
      { text: 'Both parts of the story are in the project now, in one file that you can open and change.' },
    ]);
    expect(r.answer).toContain(one);
    expect(r.answer).toContain(two);
    expect(r.answer).not.toContain('Writing story.md');
    expect(r.answer).toMatch(/Both parts of the story/);
  });

  it('an answer given before a save to memory, and one before a last file, stays', async () => {
    const m = await play('My dog is called Rex, is that a common name?', [{ text: 'Rex is one of the most common dog names in Europe.', call: ['memory_save', { fact: 'The dog is called Rex' }] }, { text: 'Saved.' }]);
    expect(m.answer).toMatch(/^Rex is one of the most common dog names in Europe\./);
    const f = await play('When is the meeting? Put it in notes.md of the new project Agenda', [
      { call: ['create_project', { name: 'Agenda' }] },
      { text: 'The meeting is on Friday, I put it in notes.md.', call: ['write_file', { project: 'Agenda', path: 'notes.md', content: 'Friday' }] },
      { text: 'All of it is saved for you.' },
    ]);
    expect(f.answer).toMatch(/The meeting is on Friday[\s\S]*saved for you/);
  });

  it('keeps what was there when the last step says nothing', async () => {
    const r = await play('Build a page in the new project Petshop', [
      { call: ['create_project', { name: 'Petshop' }] },
      { text: 'Writing index.html with the three pets.', call: ['write_file', { project: 'Petshop', path: 'index.html', content: '<h1>Pets</h1>' }] },
      { text: 'Done.' },
    ]);
    expect(r.answer).toMatch(/^Writing index\.html with the three pets\.\s+Done\./);
    expect(r.live.trim()).toBe(own(r.answer));
  });

  it('decides on structure: code, tables, questions and lists of something else are content', () => {
    const work = { todo: ['Create index.html', 'Test the page'], targets: ['index.html', 'test-jar'], tools: new Set(['todo', 'write_file']) };
    const stays = (t: string) => expect(splitNotes(t, work)).toEqual({ keep: t, listed: '', prose: '' });
    stays('```html\n<!-- index.html -->\n\n<h1>Hi</h1>\n```');
    stays('| file | size |\n|---|---|\n| index.html | 2 KB |');
    stays('Should index.html be in Dutch or English?');
    stays('- milk\n- eggs\n- bread');
    stays('> todo\n- milk\n- eggs');
    stays('Put `color: red` in index.html to make the title red.');
    stays('The test began when the jar fell. Nobody saw it. The test-jar was gone.');
    expect(splitNotes('Look in index.html now', { ...work, written: 'a Look in index.html now b' }).keep).toBe('Look in index.html now');
    stays('Buy the red paint first. Then sand the door.');
    expect(splitNotes('Your list:\n\n- milk\n- eggs\n\n> todo\n\n- [x] Create index.html\n- [ ] Test the page', work)).toEqual({ keep: 'Your list:\n\n- milk\n- eggs', listed: '> todo\n- [x] Create index.html\n- [ ] Test the page', prose: '' });
  });

  it('does nothing in a turn that made no files', () => {
    const s = new StepNotes();
    const plan = '- Book the flight\n- Pack the bags';
    expect(s.add(`${plan}\n\n`, plan, [{ name: 'todo', args: {} }], ['Book the flight', 'Pack the bags'], new Set(['todo']))).toEqual({ answer: `${plan}\n\n`, moved: '' });
    expect(s.finish(`${plan}\n\nDone.`)).toBe(`${plan}\n\nDone.`);
  });
});

describe('B: several chat files in one call', () => {
  const site = () => {
    const chat = store.createChat('n1', { title: 'Files', lock: 'locked' });
    for (const f of ['index.html', 'app.js', 'style.css']) folder.saveInChatFolder('n1', chat, f, `/* ${f} */`);
    return chat;
  };

  it('takes a list, "all" and the old single form, and names what is not in the project yet', async () => {
    const chat = site();
    const p = projects.createProject(user, 'r275-list', {});
    const t = toolIn(chat, 'copy_chat_file');
    let r = await t.run({ project: p.id, file: 'index.html' });
    expect(r.text).toMatch(/Copied 1 chat file into r275-list: index\.html\./);
    expect(r.text).toMatch(/NOT in r275-list yet: (app\.js, style\.css|style\.css, app\.js)/);
    r = await t.run({ project: p.id, files: ['index.html', 'app.js'] });
    expect(r.text).toMatch(/Copied 2 chat files/);
    expect(r.text).toMatch(/NOT in r275-list yet: style\.css\./);
    r = await t.run({ project: p.id, files: ['all'] });
    expect(r.text).toMatch(/Copied 3 chat files/);
    expect(r.text).not.toMatch(/NOT in/);
    expect(projects.readProjectText(p, 'style.css')).toBe('/* style.css */');
    await expect(t.run({ project: p.id })).rejects.toThrow(/Give "files"/);
    expect(t.label({ project: 'x', files: ['["a.js", "b.js"]'] })).toBe('Copying chat files a.js, b.js into x');
    expect(t.label({ project: 'x', files: ['a.js', 'b.js'] })).toBe('Copying chat files a.js, b.js into x');
  });

  it('several files never land on one path, and a comma in a name is no list', async () => {
    const chat = site();
    folder.saveInChatFolder('n1', chat, 'plan, new.md', 'plan');
    const p = projects.createProject(user, 'r275-path', {});
    const t = toolIn(chat, 'copy_chat_file');
    await t.run({ project: p.id, files: 'app.js, style.css', to: 'src/app.js' });
    expect(projects.projectTree(p).map((f) => f.path).filter((x) => x.includes('.')).sort()).toEqual(['src/app.js', 'src/style.css']);
    expect((await t.run({ project: p.id, files: ['plan, new.md'] })).text).toMatch(/Copied 1 chat file/);
  });

  it('through the agent: a file named as missing does not count as written', async () => {
    const chat = site();
    const r = await play('Make a project of my files', [
      { call: ['create_project', { name: 'r275-agent' }] },
      { call: ['copy_chat_file', { project: 'r275-agent', files: ['index.html', 'app.js'] }] },
      { text: 'I created index.html, app.js and style.css in the project.' },
      { text: 'index.html and app.js are in the project, the third file is not.' },
    ], chat);
    expect(r.card).toMatch(/It said it changed style\.css, but no tool wrote that file/);
  });
});

describe('C: an edit whose old text is not there', () => {
  const FILE = ['<!doctype html>', '<html>', '<body>', '  <h1>Savings</h1>', '  <form id="add">', '    <input id="amount" type="number" required>', '    <button class="btn">Add money</button>', '  </form>', '  <ul id="list"></ul>', '  <footer>Made with care</footer>', '</body>', '</html>'].join('\n');

  it('shows the closest lines with a few around them, and then the edit works', async () => {
    const chat = store.createChat('n1', { title: 'Edit', lock: 'locked' });
    const p = projects.createProject(user, 'r275-edit', {});
    projects.writeProjectFile(p, 'index.html', FILE);
    const t = toolIn(chat, 'replace_in_file');
    const e = (await t.run({ project: p.id, path: 'index.html', find: '<input id="amount" type="text" required>\n<button class="button">Add money</button>', replace: 'x' }).catch((x: Error) => x)) as Error;
    expect(e.message).toMatch(/^That old text is not in index\.html\. Nothing was changed\.\n/);
    expect(e.message).toContain('    <input id="amount" type="number" required>\n    <button class="btn">Add money</button>');
    expect(e.message).toContain('lines 3-10');
    expect(e.message).not.toContain('<!doctype');
    await t.run({ project: p.id, path: 'index.html', find: '<button class="btn">Add money</button>', replace: '<button>Save</button>' });
    expect(projects.readProjectText(p, 'index.html')).toContain('<button>Save</button>');
    await expect(t.run({ project: p.id, path: 'index.html', find: 'zzz qqq 12345 kkkk', replace: 'x' })).rejects.toThrow(/nothing in the file looks like it/);
  });

  it('is capped in size', () => {
    const line = (i: number, end = '') => `const value${i} = compute(${i}); // ${'x'.repeat(200)}${end}`;
    const near = closestLines(Array.from({ length: 400 }, (_, i) => line(i)).join('\n'), Array.from({ length: 60 }, (_, i) => line(i + 100, 'y')).join('\n'))!;
    expect(near.text.length).toBeLessThanOrEqual(2400);
    expect(near.cut).toBe(true);
    expect(closestLines('a{b:c}'.repeat(2000), 'a{b:c}'.repeat(60))!.text.length).toBe(500);
  });

  it('matches several lines in a file with Windows line ends', async () => {
    const chat = store.createChat('n1', { title: 'Crlf', lock: 'locked' });
    const p = projects.createProject(user, 'r275-crlf', {});
    projects.writeProjectFile(p, 'a.txt', Buffer.from('one\r\ntwo\r\nthree\r\n'));
    await toolIn(chat, 'replace_in_file').run({ project: p.id, path: 'a.txt', find: 'one\ntwo', replace: '1\n2' });
    expect(projects.readProjectFile(p, 'a.txt').toString('utf8')).toBe('1\r\n2\r\nthree\r\n');
  });

  it('through the agent: the model gets the lines, the step row only the reason', async () => {
    const r = await play('Change the button in the new project r275-jar', [
      { call: ['create_project', { name: 'r275-jar' }] },
      { call: ['write_file', { project: 'r275-jar', path: 'index.html', content: FILE }] },
      { call: ['replace_in_file', { project: 'r275-jar', path: 'index.html', find: '<button class="button">Add money</button>', replace: '<button>Save</button>' }] },
      { call: ['replace_in_file', { project: 'r275-jar', path: 'index.html', find: '<button class="btn">Add money</button>', replace: '<button>Save</button>' }] },
      { text: 'The button now says Save.' },
    ]);
    const told = String(r.seen[3].filter((m) => m.role === 'tool').at(-1)!.content);
    expect(told).toContain('Failed: That old text is not in index.html');
    expect(told).toContain('    <button class="btn">Add money</button>');
    const row = r.evs.find((e): e is Extract<ChatEvent, { type: 'tool' }> => e.type === 'tool' && e.status === 'error')!;
    expect(row.detail).toBe('That old text is not in index.html. Nothing was changed.');
    expect(own(r.answer)).toBe('The button now says Save.');
  });
});
