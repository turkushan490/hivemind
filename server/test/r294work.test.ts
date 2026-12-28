// R294 E: helpers next to the chat, waiting until something changes, a new chat for a task, renaming and archiving chats.
import type { ChatEvent, ChatTurnMessage } from '@hivemind/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentTool } from '../src/agent/chatAgent.js';
import type { ChatRequest, StreamChunk } from '../src/providers/types.js';
import { testApp } from './helpers.js';

const fake = vi.hoisted(() => ({ turn: undefined as undefined | ((i: { chat: { id: string }; message: ChatTurnMessage }) => Promise<string> | string) }));
vi.mock('../src/agent/chatAgent.js', async (orig) => ({
  ...(await orig<typeof import('../src/agent/chatAgent.js')>()),
  chatAgentTurn: async function* (i: never) {
    const text = await fake.turn!(i);
    yield { type: 'done', message: { id: `a${Math.random()}`, role: 'assistant', text, createdAt: '', meta: { model: 'm' } } } as ChatEvent;
  },
}));

let app: FastifyInstance;
let db: Awaited<ReturnType<typeof testApp>>['db'];
let plans: typeof import('../src/services/chatPlans.js');
let work: typeof import('../src/agent/workTools.js');
let help: typeof import('../src/agent/helperTools.js');
let wait: typeof import('../src/services/waitFor.js');
let store: typeof import('../src/services/chatStore.js');
let clock: typeof import('../src/clock.js');
let chats: typeof import('../src/api/chats.js');
let folder: typeof import('../src/services/chatFolder.js');
let projects: typeof import('../src/services/projects.js');
let unlock: typeof import('../src/services/unlock.js');
let person: typeof import('../src/services/personFirst.js');
beforeAll(async () => {
  ({ app, db } = await testApp('r294work', [['p1', 'user'], ['p2', 'user']]));
  plans = await import('../src/services/chatPlans.js');
  work = await import('../src/agent/workTools.js');
  help = await import('../src/agent/helperTools.js');
  wait = await import('../src/services/waitFor.js');
  store = await import('../src/services/chatStore.js');
  clock = await import('../src/clock.js');
  chats = await import('../src/api/chats.js');
  folder = await import('../src/services/chatFolder.js');
  projects = await import('../src/services/projects.js');
  unlock = await import('../src/services/unlock.js');
  person = await import('../src/services/personFirst.js');
}, 60_000);
afterAll(() => {
  clock.setClock();
  return app?.close();
});
const T0 = new Date(2027, 0, 4, 10, 0, 0);
let t = T0;
const later = (min: number) => (t = new Date(t.getTime() + min * 60_000));
beforeEach(() => {
  t = T0;
  clock.setClock(() => t);
  person.resetPerson(0);
  db.prepare('DELETE FROM chat_plans').run();
  wait.waitDeps.pause = 0;
  fake.turn = () => 'Done.';
});

const userOf = (id = 'p1') => db.prepare('SELECT * FROM users WHERE id = ?').get(id) as never;
const sig = () => new AbortController().signal;
const setup = (o: { lock?: 'locked' | 'unlocked'; by?: 'owner' | 'planned' | 'guest'; title?: string } = {}) => {
  const chat = store.createChat('p1', { title: o.title ?? 'Work', lock: o.lock ?? 'locked' });
  plans.setTurnBy(chat.id, o.by ?? 'owner');
  const project = (v: unknown) => projects.findProject(userOf(), v as string);
  const go = async (name: string, a: Record<string, unknown>, now?: string) => work.workTools({ user: userOf(), chat, project, ...(now && { now }) }).find((x) => x.def.function.name === name)!.run(a, sig());
  return { chat, go };
};
const tick = async (min: number) => {
  const did = plans.tickPlans(chats.planRunner, later(min));
  await plans.plansLooking();
  await plans.planRunning();
  return did;
};
const said = (chatId: string) => store.listMessages('p1', chatId).map((m) => m.text);

describe('wait_for', () => {
  it('looks at a page now and then, and the chat goes on when it changed (a clock on it does not count)', async () => {
    const { chat, go } = setup();
    let n = 0;
    let body = 'Tickets\nSold out for now';
    wait.waitDeps.page = async () => `${body}\nIt is ${n++} seconds past`;
    const r = await go('wait_for', { page: 'https://example.com/tickets', note: 'Tell the user the price' });
    expect(r.text).toMatch(/looks every 10 minutes, until Tuesday 2027-01-05 10:00/);
    await tick(10);
    await tick(10);
    expect(said(chat.id)).toEqual([]);
    body = 'Tickets\nOn sale: 25 euro';
    await tick(10);
    await tick(1);
    expect(said(chat.id)[0]).toMatch(/^⏰ What you waited for happened: https:\/\/example\.com\/tickets has changed \(\d+ new lines, \d+ gone\)\. Read it with fetch_page\.\nYour note: Tell the user the price$/);
    // What a page says never reads as the user's own words.
    expect(said(chat.id)[0]).not.toContain('25 euro');
    expect(said(chat.id)[1]).toBe('Done.');
    await tick(30);
    expect(said(chat.id)).toHaveLength(2);
  });
  it('waits for words; says it when they never came; a page that is down is tried again', async () => {
    const { chat, go } = setup();
    let page = 'Status: building';
    wait.waitDeps.page = async () => {
      if (page === 'down') throw new Error('the page answered HTTP 502');
      return page;
    };
    await expect(go('wait_for', { page: 'https://example.com', words: 'building', note: 'x' })).rejects.toThrow(/on the page already/);
    await go('wait_for', { page: 'https://example.com', words: 'Ready', note: 'Start the test', hours: 1 });
    page = 'down';
    await tick(10);
    expect((db.prepare('SELECT last_result AS r FROM chat_plans').get() as { r: string }).r).toMatch(/could not look: the page answered HTTP 502/);
    page = 'Status: building';
    for (let i = 0; i < 6; i++) await tick(10);
    await tick(1);
    expect(said(chat.id)[0]).toMatch(/did not happen in time: nothing until Monday 2027-01-04 11:00[\s\S]*Start the test/);
  });
  it('waits for a file of the chat, and for a file of a project', async () => {
    const { chat, go } = setup();
    await go('wait_for', { file: 'report.txt', note: 'Read it' });
    await tick(1);
    expect(said(chat.id)).toEqual([]);
    folder.saveInChatFolder('p1', chat, 'report.txt', Buffer.from('here'));
    await tick(1);
    await tick(1);
    expect(said(chat.id)[0]).toMatch(/report\.txt is there now/);

    const two = setup();
    const p = projects.createProject(userOf(), 'Log keeper');
    projects.writeProjectFile(p, 'build.log', Buffer.from('busy'));
    await two.go('wait_for', { file: 'build.log', project: p.id, words: 'finished', note: 'Go' });
    projects.writeProjectFile(p, 'build.log', Buffer.from('busy, more'));
    await tick(1);
    expect(said(two.chat.id)).toEqual([]);
    projects.writeProjectFile(p, 'build.log', Buffer.from('it is Finished'));
    await tick(1);
    await tick(1);
    expect(said(two.chat.id)[0]).toMatch(/"finished" is in build\.log now/);
  });
  it('says what is wrong: nothing to wait for, a private address, an unknown run, a guest', async () => {
    const { go } = setup();
    await expect(go('wait_for', { note: 'x' })).rejects.toThrow(/page, file or run/);
    await expect(go('wait_for', { run: 'job_nope', note: 'x' })).rejects.toThrow(/no run "job_nope" of this chat/);
    wait.waitDeps.page = wait.readPage;
    await expect(go('wait_for', { page: 'http://127.0.0.1:1/x', note: 'x' })).rejects.toThrow();
    await expect(go('wait_for', { page: 'http://10.0.0.1/', note: 'x' })).rejects.toThrow();
    await expect(setup({ by: 'guest' }).go('wait_for', { file: 'a', note: 'x' })).rejects.toThrow(/Only the owner/);
    expect(db.prepare('SELECT * FROM chat_plans').all()).toEqual([]);
  });
});

describe('new_chat', () => {
  it('makes a chat of the same lock state with the project and the files, and works there by itself', async () => {
    const { chat, go } = setup({ title: 'Holiday' });
    folder.saveInChatFolder('p1', chat, 'plan.txt', Buffer.from('Rome'));
    const p = projects.createProject(userOf(), 'Trip site');
    const r = await go('new_chat', { title: 'Hotels in Rome', task: 'Find three hotels in Rome for two people in May 2027, under 150 euro.', project: p.id, files: ['plan.txt'] });
    const id = /chat=([\w-]+)/.exec(r.text)![1];
    const made = store.getChat('p1', id)!;
    expect(made).toMatchObject({ title: 'Hotels in Rome', lock: 'locked', attachments: [{ kind: 'project', id: p.id }] });
    expect(folder.listChatFolder(id).map((f) => f.name)).toContain('plan.txt');
    let by = '';
    fake.turn = (i) => ((by = plans.turnBy(i.chat.id)), 'Three hotels.');
    await tick(1);
    expect(said(id)).toEqual([expect.stringMatching(/^From your chat “Holiday”: Find three hotels[\s\S]*Files in this chat: plan\.txt$/), 'Three hotels.']);
    // That turn cannot start chats itself.
    expect(by).toBe('planned');
    await expect(setup({ by: 'planned' }).go('new_chat', { title: 'x', task: 'A long enough task for another chat.' })).rejects.toThrow(/started by a planned task/);
  });
  it('wants the whole task, and files that are there', async () => {
    const { go } = setup();
    const before = store.listChats('p1').length;
    await expect(go('new_chat', { title: 'x', task: 'do that' })).rejects.toThrow(/does not know this conversation/);
    await expect(go('new_chat', { title: 'x', task: 'A long enough task for another chat.', files: ['nope.txt'] })).rejects.toThrow(/no files yet/);
    expect(store.listChats('p1')).toHaveLength(before);
  });
});

describe('manage_chats', () => {
  it('lists and renames; another chat than this one is asked first', async () => {
    const { chat, go } = setup({ title: 'Untitled one' });
    const other = store.createChat('p1', { title: 'Garden', lock: 'locked' });
    store.createChat('p2', { title: 'Of someone else', lock: 'locked' });
    const list = (await go('manage_chats', { action: 'list' })).text;
    expect(list).toContain('Garden');
    expect(list).toContain('this chat');
    expect(list).not.toContain('Of someone else');
    await go('manage_chats', { action: 'rename', title: 'Taxes 2027' });
    expect(store.getChat('p1', chat.id)!.title).toBe('Taxes 2027');
    const ask = { action: 'rename', chat: 'garden', title: 'Garden plan' };
    await go('manage_chats', ask);
    await go('manage_chats', ask, 'yes please');
    expect(store.getChat('p1', other.id)!.title).toBe('Garden');
    await go('manage_chats', ask);
    await go('manage_chats', ask, 'Yes, rename it');
    expect(store.getChat('p1', other.id)!.title).toBe('Garden plan');
  });
  it('archives after a yes, exactly what was asked; never this chat, never one that is locked away or of someone else', async () => {
    const { chat, go } = setup();
    const a = store.createChat('p1', { title: 'Old A', lock: 'locked' });
    const b = store.createChat('p1', { title: 'Old B', lock: 'locked' });
    store.appendMessage('p1', a.id, { role: 'user', text: 'Hello' });
    const hidden = store.createChat('p1', { title: 'Hidden one', lock: 'unlocked' });
    const theirs = store.createChat('p2', { title: 'Theirs', lock: 'locked' });
    await expect(go('manage_chats', { action: 'archive', chats: [hidden.id] })).rejects.toThrow(/no chat/);
    await expect(go('manage_chats', { action: 'archive', chats: [theirs.id] })).rejects.toThrow(/no chat/);
    await expect(go('manage_chats', { action: 'archive', chats: [chat.id] })).rejects.toThrow(/cannot archive itself/);
    await expect(go('manage_chats', { action: 'delete', chats: [a.id] })).rejects.toThrow(/list, rename or archive/);
    await go('manage_chats', { action: 'archive', chats: ['Old A'] });
    expect(store.getChat('p1', a.id)).toBeTruthy();
    const r = await go('manage_chats', { action: 'archive', chats: ['Old B'] }, 'Yes, archive');
    expect(r.text).toMatch(/Archived: Old A\./);
    expect(store.listChats('p1').map((c) => c.id)).not.toContain(a.id);
    expect(store.listChats('p1').map((c) => c.id)).toContain(b.id);
    await expect(setup({ by: 'planned' }).go('manage_chats', { action: 'list' })).rejects.toThrow(/planned task/);
  });
});

describe('helpers', () => {
  type Say = (req: ChatRequest) => { text?: string; calls?: [string, object][] } | Promise<{ text?: string; calls?: [string, object][] }>;
  const reader: AgentTool = { def: { type: 'function', function: { name: 'fetch_page', description: 'Reads a page.', parameters: { type: 'object', properties: { url: { type: 'string' } } } } }, label: () => 'Reading', run: async (a) => ({ text: `Page of ${String(a.url)}: 42` }) };
  const writer: AgentTool = { ...reader, def: { type: 'function', function: { name: 'write_file', description: 'Writes.', parameters: { type: 'object', properties: {} } } } };
  const team = (say: Say, by: 'owner' | 'guest' = 'owner') => {
    const id = `c${Math.random()}`;
    plans.setTurnBy(id, by);
    const seen: ChatRequest[] = [];
    const stream = async function* (req: ChatRequest, signal: AbortSignal): AsyncIterable<StreamChunk> {
      seen.push(structuredClone(req));
      const r = await Promise.race([say(req), new Promise<never>((_, no) => signal.addEventListener('abort', () => no(new Error('aborted')), { once: true }))]);
      if (r.text) yield { type: 'token', text: r.text } as StreamChunk;
      for (const [i, [name, a]] of (r.calls ?? []).entries()) yield { type: 'tool_call', index: i, id: `x${i}`, name, arguments: JSON.stringify(a) } as StreamChunk;
    };
    const turn = new AbortController();
    const list = help.helperTools({ chatId: id, model: 'prov/m1', tools: [reader, writer], stream });
    return { id, seen, turn, go: (name: string, a: Record<string, unknown> = {}) => list.find((x) => x.def.function.name === name)!.run(a, turn.signal) };
  };
  const never = () => new Promise<never>(() => {});

  it('one looks things up with the chat’s model and only the looking tools, and reports', async () => {
    const h = team((r) => (r.messages.at(-1)!.role === 'tool' ? { text: '<think>hm</think>The answer is 42.' } : { calls: [['fetch_page', { url: 'https://example.com' }], ['write_file', {}]] }));
    expect((await h.go('start_helper', { task: 'Read the page', name: 'reader' })).text).toMatch(/Helper 1 \(reader\) is working.*list_helpers/s);
    expect((await h.go('list_helpers', { wait: true })).text).toMatch(/Helper 1 \(reader\): done\nThe answer is 42\./);
    expect(h.seen[0].model).toBe('prov/m1');
    expect(h.seen[0].tools!.map((x) => x.function.name)).toEqual(['fetch_page']);
    expect(h.seen[1].messages.at(-1)!.content).toMatch(/no tool "write_file" for a helper/);
    // It still knows what it found, and goes on with a next question.
    await h.go('message_helper', { helper: 'reader', text: 'And in words?' });
    await h.go('list_helpers', { wait: true });
    expect(h.seen[2].messages.map((m) => m.content).join('\n')).toMatch(/Page of https:\/\/example\.com: 42[\s\S]*And in words\?/);
  });
  it('a running one gets a message at its next step', async () => {
    let open = () => {};
    const gate = new Promise<void>((r) => (open = r));
    const h = team(async (r) => {
      if (!r.messages.some((m) => m.role === 'tool')) {
        await gate;
        return { calls: [['fetch_page', { url: 'a' }]] };
      }
      return { text: r.messages.some((m) => m.content === 'Only 2027') ? 'Got it' : 'Missed it' };
    });
    await h.go('start_helper', { task: 'Look' });
    expect((await h.go('message_helper', { helper: '1', text: 'Only 2027' })).text).toMatch(/next step/);
    open();
    expect((await h.go('list_helpers', { wait: true })).text).toContain('Got it');
  });
  it('at most two at once; stopping one makes room; the end of the turn stops them all', async () => {
    const h = team(never);
    await h.go('start_helper', { task: 'One' });
    await h.go('start_helper', { task: 'Two' });
    await expect(h.go('start_helper', { task: 'Three' })).rejects.toThrow(/2 helpers are working already/);
    expect((await h.go('stop_helper', { helper: '1' })).text).toBe('Stopped: helper 1.');
    expect(help.helpersOf(h.id).map((x) => x.state)).toEqual(['stopped', 'working']);
    await h.go('start_helper', { task: 'Three' });
    help.stopHelpers(h.id);
    expect(help.helpersOf(h.id)).toEqual([]);
    const s = team(never);
    await s.go('start_helper', { task: 'One' });
    s.turn.abort();
    await new Promise((r) => setTimeout(r, 20));
    expect(help.helpersOf(s.id)[0].state).toBe('stopped');
  });
  it('the end of a real turn stops its helpers', async () => {
    const { chat } = setup();
    const list = help.helperTools({ chatId: chat.id, model: 'm', tools: [], stream: async function* () { await never(); } });
    fake.turn = async () => {
      await list.find((x) => x.def.function.name === 'start_helper')!.run({ task: 'Look' }, sig());
      expect(help.helpersOf(chat.id)).toHaveLength(1);
      return 'Ready';
    };
    plans.addPlan({ ownerId: 'p1', chatId: chat.id, hidden: false, kind: 'task', text: 'Go', when: { nextAt: t.getTime(), days: [] } });
    await tick(1);
    expect(said(chat.id)[1]).toBe('Ready');
    expect(help.helpersOf(chat.id)).toEqual([]);
  });
  it('one that never ends is cut off with a report; an error of the model is said; not for guests; unknown names', async () => {
    let n = 0;
    const h = team((r) => (n++, r.tools ? { calls: [['fetch_page', { url: 'again' }]] } : { text: 'What I have so far' }));
    await h.go('start_helper', { task: 'Look' });
    expect((await h.go('list_helpers', { wait: true })).text).toMatch(/done\nWhat I have so far/);
    expect(n).toBe(25);
    const bad = team(() => {
      throw new Error('the model is gone');
    });
    await bad.go('start_helper', { task: 'Look' });
    expect((await bad.go('list_helpers', { wait: true })).text).toMatch(/failed\nIt did not work: the model is gone/);
    await expect(bad.go('message_helper', { helper: 'bob', text: 'x' })).rejects.toThrow(/no helper "bob".*1 \(helper 1\)/);
    await expect(team(never, 'guest').go('start_helper', { task: 'Look' })).rejects.toThrow(/owner/);
  });
  it('the chat gets them, without what is switched off', async () => {
    const deps = (await import('../src/agent/chatAgentDeps.js')).defaultChatDeps();
    const sw = await import('../src/agent/toolSwitch.js');
    const { chat } = setup();
    const names = () => sw.withSwitches(deps, 'p1').tools!({ ownerId: 'p1', chat, model: 'm', chatPictures: [] } as never).map((x) => x.def.function.name);
    expect(names()).toEqual(expect.arrayContaining(['start_helper', 'message_helper', 'list_helpers', 'stop_helper', 'wait_for', 'new_chat', 'manage_chats']));
    sw.setTool(userOf(), 'start_helper', false);
    expect(names()).not.toContain('start_helper');
    sw.allToolsOn('p1');
  });
});

it('a hidden chat waits only while unlock mode is on', async () => {
  const { chat, go } = setup({ lock: 'unlocked' });
  await go('wait_for', { file: 'x.txt', note: 'Read it' });
  folder.saveInChatFolder('p1', chat, 'x.txt', Buffer.from('1'));
  await tick(1);
  expect((db.prepare('SELECT data FROM chat_plans').get() as { data: string }).data).not.toContain('happened');
  expect(unlock.isUnlocked(userOf())).toBe(false);
});
