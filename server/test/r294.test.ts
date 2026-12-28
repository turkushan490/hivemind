// R294 A: what a chat plans for later: reminders, tasks, messages on the page, going on by itself. One stored list.
import type { ChatEvent, ChatTurnMessage } from '@hivemind/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentTool } from '../src/agent/chatAgent.js';
import type { PlanRunner } from '../src/services/chatPlans.js';
import { bearer, testApp } from './helpers.js';

/** The real turn runs, with a scripted agent. */
const fake = vi.hoisted(() => ({ turn: undefined as undefined | ((i: { chat: { id: string }; history: ChatTurnMessage[]; message: ChatTurnMessage }) => { text: string; error?: string }) }));
vi.mock('../src/agent/chatAgent.js', async (orig) => ({
  ...(await orig<typeof import('../src/agent/chatAgent.js')>()),
  chatAgentTurn: async function* (i: never) {
    const r = fake.turn!(i);
    yield { type: 'done', message: { id: `a${Math.random()}`, role: 'assistant', text: r.text, createdAt: '', meta: { model: 'm', ...(r.error && { error: r.error }) } } };
  },
}));

let app: FastifyInstance;
let db: Awaited<ReturnType<typeof testApp>>['db'];
let plans: typeof import('../src/services/chatPlans.js');
let tools: typeof import('../src/agent/planTools.js');
let store: typeof import('../src/services/chatStore.js');
let clock: typeof import('../src/clock.js');
let unlock: typeof import('../src/services/unlock.js');
let chats: typeof import('../src/api/chats.js');
let person: typeof import('../src/services/personFirst.js');
beforeAll(async () => {
  ({ app, db } = await testApp('r294', [['p1', 'user'], ['p2', 'user']]));
  [plans, tools, store, clock, unlock, chats, person] = await Promise.all([import('../src/services/chatPlans.js'), import('../src/agent/planTools.js'), import('../src/services/chatStore.js'), import('../src/clock.js'), import('../src/services/unlock.js'), import('../src/api/chats.js'), import('../src/services/personFirst.js')]);
}, 60_000);
afterAll(() => {
  clock.setClock();
  return app?.close();
});
/** Monday 4 January 2027, 10:00 local time. */
const T0 = new Date(2027, 0, 4, 10, 0, 0);
let t = T0;
const later = (min: number) => (t = new Date(t.getTime() + min * 60_000));
beforeEach(() => {
  t = T0;
  clock.setClock(() => t);
  person.resetPerson(0);
  db.prepare('DELETE FROM chat_plans').run();
  db.prepare('DELETE FROM chat_notices').run();
  fake.turn = () => ({ text: 'Done.' });
});

const userOf = (id = 'p1') => db.prepare('SELECT * FROM users WHERE id = ?').get(id) as never;
const sig = () => new AbortController().signal;
const setup = (o: { lock?: 'locked' | 'unlocked'; by?: 'owner' | 'planned' | 'guest'; now?: string; who?: string } = {}) => {
  const chat = store.createChat(o.who ?? 'p1', { title: 'Plans', lock: o.lock ?? 'locked' });
  plans.setTurnBy(chat.id, o.by ?? 'owner');
  const list = (now = o.now): AgentTool[] => tools.planTools({ user: userOf(o.who), chat, ...(now && { now }) });
  const go = async (name: string, a: Record<string, unknown>, now?: string) => list(now).find((x) => x.def.function.name === name)!.run(a, sig());
  return { chat, go };
};
const idIn = (text: string) => /\(id ([\w-]+)\)/.exec(text)![1];
const notices = async (who = 'p1') => ((await app.inject({ method: 'GET', url: '/api/chat-notices', headers: bearer(who) })).json() as { notices: { id: string; text: string; chatId?: string }[] }).notices;
const runner = (o: Partial<PlanRunner> = {}) => {
  const ran: string[] = [];
  return { ran, busy: () => false, run: async (_u: unknown, p: { text: string }) => (ran.push(p.text), 'Answer'), ...o } as PlanRunner & { ran: string[] };
};

describe('when', () => {
  const say = (a: object) => plans.sayMoment(plans.whenOf(a, T0).nextAt);
  it('reads the ways a model writes a moment', () => {
    expect(say({ at: '2027-01-05 09:30' })).toBe('Tuesday 2027-01-05 09:30');
    expect(say({ at: '2027-01-05T09:30:00' })).toBe('Tuesday 2027-01-05 09:30');
    expect(say({ at: '05-01-2027 9:30' })).toBe('Tuesday 2027-01-05 09:30');
    expect(say({ at: '09:30' })).toBe('Tuesday 2027-01-05 09:30');
    expect(say({ at: '11:00' })).toBe('Monday 2027-01-04 11:00');
    expect(say({ at: 'tomorrow 8:05' })).toBe('Tuesday 2027-01-05 08:05');
    expect(say({ at: '2027-02-01' })).toBe('Monday 2027-02-01 09:00');
    expect(say({ in_minutes: 90 })).toBe('Monday 2027-01-04 11:30');
    expect(say({ at: '08:00', days: ['every'] })).toBe('Tuesday 2027-01-05 08:00');
    expect(say({ at: '18:00', days: ['wednesday', 'fri'] })).toBe('Wednesday 2027-01-06 18:00');
    expect(say({ every_minutes: 30 })).toBe('Monday 2027-01-04 10:30');
  });
  it('says what is wrong and how to write it', () => {
    expect(() => say({})).toThrow(/When\?.*YYYY-MM-DD HH:MM.*it is now 2027-01-04 10:00/);
    expect(() => say({ at: 'soon' })).toThrow(/no moment I can read/);
    expect(() => say({ at: '2027-02-30 10:00' })).toThrow(/no real date/);
    expect(() => say({ at: '2026-12-01 10:00' })).toThrow(/is over/);
    expect(() => say({ at: '25:00' })).toThrow(/no real time/);
    expect(() => say({ every_minutes: 1 })).toThrow(/15 to 10080/);
    expect(() => say({ at: '10:00', days: ['someday'] })).toThrow(/"someday" is no day/);
  });
});

describe('remind_me and notify_me', () => {
  it('a reminder shows on the page at its time, once, and stays until it is read', async () => {
    const { chat, go } = setup();
    expect((await go('remind_me', { text: 'Bring the bins out', in_minutes: 30 })).text).toMatch(/Bring the bins out.*Monday 2027-01-04 10:30/);
    const r = runner();
    plans.tickPlans(r, later(29));
    expect(await notices()).toEqual([]);
    plans.tickPlans(r, later(1));
    plans.tickPlans(r, later(1));
    const got = await notices();
    expect(got).toMatchObject([{ text: '⏰ Bring the bins out', chatId: chat.id }]);
    expect(await notices('p2')).toEqual([]);
    expect((await app.inject({ method: 'POST', url: `/api/chat-notices/${got[0].id}/seen`, headers: bearer('p2') })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/chat-notices/${got[0].id}/seen`, headers: bearer('p1') })).statusCode).toBe(200);
    expect(await notices()).toEqual([]);
  });
  it('a repeating one comes back at its next time; one missed while HiveMind was off is still told', async () => {
    const { go } = setup();
    await go('remind_me', { text: 'Pills', at: '11:00', days: ['mon', 'tue'] });
    plans.tickPlans(runner(), later(60));
    expect(plans.listPlans('p1', false)[0]).toMatchObject({ enabled: true, nextAt: new Date(2027, 0, 5, 11).getTime() });
    plans.tickPlans(runner(), later(60 * 24 * 3));
    expect((await notices()).map((n) => n.text)).toEqual(['⏰ Pills', '⏰ Pills (planned for Tuesday 2027-01-05 11:00)']);
  });
  it('without a text, or for a guest, it does not work', async () => {
    await expect(setup().go('remind_me', { in_minutes: 5 })).rejects.toThrow(/Give text/);
    await expect(setup({ by: 'guest' }).go('remind_me', { text: 'x', in_minutes: 5 })).rejects.toThrow(/Only the owner/);
    await expect(setup({ by: 'guest' }).go('notify_me', { text: 'x' })).rejects.toThrow(/Only the owner/);
    await expect(setup().go('notify_me', {})).rejects.toThrow(/Give text/);
  });
  it('notify_me is on the page at once; from an unlocked chat only that there is something', async () => {
    await setup().go('notify_me', { text: 'The film is ready' });
    later(1);
    await setup({ lock: 'unlocked' }).go('notify_me', { text: 'Secret thing' });
    expect((await notices()).map((n) => n.text)).toEqual(['The film is ready', 'A message from a hidden chat. Unlock to read it.']);
  });
});

describe('schedule_task', () => {
  it('add, list, change, off, run now, delete', async () => {
    const { chat, go } = setup();
    const id = idIn((await go('schedule_task', { action: 'add', task: 'Read the news and sum it up', at: '08:00', days: ['every'] })).text);
    expect((await go('schedule_task', { action: 'list' })).text).toMatch(new RegExp(`${id}: task “Read the news.*every day at 08:00, next Tuesday 2027-01-05 08:00`));
    expect((await go('schedule_task', { action: 'change', id, at: '07:30' })).text).toMatch(/every day at 07:30/);
    expect((await go('schedule_task', { action: 'change', id, days: ['sat'] })).text).toMatch(/Saturday at 07:30, next Saturday 2027-01-09 07:30/);
    expect((await go('schedule_task', { action: 'change', id, on: false })).text).toMatch(/switched off/);
    plans.tickPlans(runner(), later(60 * 24 * 7));
    expect(plans.planRunning()).toBeUndefined();
    expect((await go('schedule_task', { action: 'run_now', id })).text).toMatch(/starts within about a minute/);
    const r = runner();
    plans.tickPlans(r, later(1));
    await plans.planRunning();
    expect(r.ran).toEqual(['Read the news and sum it up']);
    expect((await notices())[0]).toMatchObject({ chatId: chat.id, text: 'Planned task done: Read the news and sum it up\nAnswer' });
    expect((await go('schedule_task', { action: 'delete', id })).text).toMatch(/Deleted/);
    expect((await go('schedule_task', { action: 'list' })).text).toBe('Nothing is planned.');
  });
  it('says what there is when the id is wrong, and what is missing', async () => {
    const { go } = setup();
    await expect(go('schedule_task', { action: 'delete', id: 'nope' })).rejects.toThrow(/no plan "nope"[^]*nothing/);
    await expect(go('schedule_task', { action: 'add', at: '10:00' })).rejects.toThrow(/Give task/);
    const id = idIn((await go('schedule_task', { action: 'add', task: 'x', in_minutes: 5 })).text);
    await expect(go('schedule_task', { action: 'change', id })).rejects.toThrow(/Say what changes/);
    // Not of another user, not from the other side of the lock.
    await expect(setup({ who: 'p2' }).go('schedule_task', { action: 'delete', id })).rejects.toThrow(/no plan/);
    await expect(setup({ lock: 'unlocked' }).go('schedule_task', { action: 'delete', id })).rejects.toThrow(/no plan/);
  });
  it('what another chat planned is asked first: only the pressed button deletes it', async () => {
    const id = idIn((await setup().go('schedule_task', { action: 'add', task: 'x', in_minutes: 50 })).text);
    const { go } = setup();
    const ask = (await go('schedule_task', { action: 'delete', id }, 'delete that')).event as Extract<ChatEvent, { type: 'ask' }>;
    expect(ask.buttons).toEqual(['Yes, delete it', 'No, leave it']);
    expect((await go('schedule_task', { action: 'delete', id }, 'hm')).event?.type).toBe('ask');
    expect(plans.getPlan('p1', id)).toBeDefined();
    expect((await go('schedule_task', { action: 'delete', id }, 'Yes, delete it')).text).toMatch(/Deleted/);
  });
  it('waits while a person is being answered, runs one at a time, and is stored (a restart loses nothing)', async () => {
    const { go } = setup();
    for (const task of ['one', 'two']) await go('schedule_task', { action: 'add', task, in_minutes: 5 });
    const done = person.personBegins();
    const r = runner();
    expect(plans.tickPlans(r, later(5))).toEqual([]);
    done();
    expect(plans.tickPlans(runner({ busy: () => true }), later(1))).toEqual([]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM chat_plans WHERE enabled = 1').get()).toEqual({ n: 2 });
    expect(plans.tickPlans(r, later(1))).toHaveLength(1);
    await plans.planRunning();
    expect(plans.tickPlans(r, later(1))).toHaveLength(1);
    await plans.planRunning();
    expect(r.ran.sort()).toEqual(['one', 'two']);
  });
  it('a repeating one that was missed for hours waits for its next time and says so; one that fails says why', async () => {
    const { go } = setup();
    await go('schedule_task', { action: 'add', task: 'morning', at: '11:00', days: ['every'] });
    const r = runner({ run: async () => { throw new Error('no model'); } });
    expect(plans.tickPlans(r, later(60 * 5))).toEqual([]);
    expect((await notices())[0].text).toMatch(/was missed. Next time: Tuesday 2027-01-05 11:00/);
    plans.tickPlans(r, later(60 * 20));
    await plans.planRunning();
    expect((await notices())[1].text).toBe('The planned task “morning” did not work: no model');
    expect(plans.listPlans('p1', false)[0].lastResult).toBe('failed: no model');
  });
  it('of an unlocked chat: only while unlock mode is on, and not in the lists of the others', async () => {
    const { go } = setup({ lock: 'unlocked' });
    await go('schedule_task', { action: 'add', task: 'hidden work', in_minutes: 5 });
    expect((await setup().go('schedule_task', { action: 'list' })).text).toBe('Nothing is planned.');
    const page = async () => JSON.stringify((await app.inject({ method: 'GET', url: '/api/timers', headers: bearer('p1') })).json());
    expect(await page()).not.toContain('hidden work');
    const r = runner();
    expect(plans.tickPlans(r, later(6))).toEqual([]);
    db.prepare("UPDATE users SET role = 'admin' WHERE id = 'p1'").run();
    unlock.setUnlocked({ id: 'p1' }, true);
    expect(unlock.isUnlocked(userOf())).toBe(true);
    expect(plans.tickPlans(r, later(1))).toHaveLength(1);
    await plans.planRunning();
    expect(r.ran).toEqual(['hidden work']);
    unlock.setUnlocked({ id: 'p1' }, false);
    db.prepare("UPDATE users SET role = 'user' WHERE id = 'p1'").run();
  });
  it('on the Timers page: off, on and delete, only by the owner', async () => {
    const { go } = setup();
    const id = idIn((await go('schedule_task', { action: 'add', task: 'Weekly check', at: '09:00', days: ['mon'] })).text);
    const row = async () => ((await app.inject({ method: 'GET', url: '/api/timers', headers: bearer('p1') })).json() as { timers: { id: string; on: boolean; when: string }[] }).timers.find((x) => x.id === `plan:${id}`);
    expect(await row()).toMatchObject({ on: true, when: 'Monday at 09:00', kind: 'chat' });
    const call = (method: 'PATCH' | 'DELETE', who: string, payload?: object) => app.inject({ method, url: `/api/chat-plans/${id}`, headers: bearer(who), ...(payload && { payload }) });
    expect((await call('PATCH', 'p2', { enabled: false })).statusCode).toBe(404);
    expect((await call('PATCH', 'p1', { enabled: 'no' })).statusCode).toBe(400);
    expect((await call('PATCH', 'p1', { enabled: false })).statusCode).toBe(200);
    expect((await row())?.on).toBe(false);
    expect((await call('PATCH', 'p1', { enabled: true })).statusCode).toBe(200);
    expect((await row())?.on).toBe(true);
    expect((await call('DELETE', 'p2')).statusCode).toBe(404);
    expect((await call('DELETE', 'p1')).statusCode).toBe(200);
    expect(await row()).toBeUndefined();
  });
});

describe('the planned turn itself', () => {
  it('is an ordinary turn of its chat: the vault is shut, an open question is not answered, and it cannot plan new tasks', async () => {
    const { vaultTurnOpen } = await import('../src/services/vault.js');
    const { chat, go } = setup();
    store.appendMessage('p1', chat.id, { role: 'user', text: 'Clean the project' });
    store.appendMessage('p1', chat.id, { role: 'assistant', text: 'Shall I delete these files?', meta: { model: 'm', askedFor: 'Clean the project', buttons: ['Yes', 'No'] } });
    const id = idIn((await go('schedule_task', { action: 'add', task: 'Tell me the weather', in_minutes: 5 })).text);
    plans.setTurnBy(chat.id, undefined);
    let seen: unknown;
    let refused: Promise<string> | undefined;
    fake.turn = (i) => {
      const last = i.history.at(-1)?.meta;
      seen = { by: plans.turnBy(chat.id), vault: vaultTurnOpen(chat.id, 'p1'), asked: last?.askedFor ?? last?.buttons ?? 'nothing', text: i.message.text, planned: i.message.meta?.planned };
      refused = go('remind_me', { text: 'again', in_minutes: 5 }).then(() => '', (e: Error) => e.message);
      return { text: 'It rains.' };
    };
    plans.tickPlans(chats.planRunner, later(5));
    await plans.planRunning();
    expect(seen).toEqual({ by: 'planned', vault: false, asked: 'nothing', text: '⏰ Planned task (once): Tell me the weather', planned: id });
    expect(await refused).toMatch(/cannot plan new tasks/);
    expect(store.listMessages('p1', chat.id).slice(-2).map((m) => m.text)).toEqual(['⏰ Planned task (once): Tell me the weather', 'It rains.']);
    expect((await notices())[0].text).toBe('Planned task done: Tell me the weather\nIt rains.');
    expect(plans.turnBy(chat.id)).toBe('guest');
  });
  it('a chat in the trash runs nothing and says so', async () => {
    const { chat, go } = setup();
    await go('schedule_task', { action: 'add', task: 'x', in_minutes: 5 });
    store.trashChat('p1', chat.id);
    plans.tickPlans(chats.planRunner, later(5));
    await plans.planRunning();
    expect((await notices())[0].text).toMatch(/did not work: its chat is in the trash/);
  });
});

describe('wake_up_later', () => {
  it('goes on by itself with its note; a second call moves the first', async () => {
    const { chat, go } = setup();
    await go('wake_up_later', { minutes: 5, note: 'look if the video is ready' });
    await go('wake_up_later', { minutes: 10, note: 'look again' });
    expect(plans.listPlans('p1', false)).toHaveLength(1);
    let text = '';
    fake.turn = (i) => ((text = i.message.text), { text: 'It is ready.' });
    plans.tickPlans(chats.planRunner, later(10));
    await plans.planRunning();
    expect(text).toBe('⏰ You wanted to go on now: look again');
    expect(store.listMessages('p1', chat.id).at(-1)?.text).toBe('It is ready.');
  });
  it('a planned turn may wake itself, but not for ever', async () => {
    const { chat, go } = setup({ by: 'planned' });
    store.appendMessage('p1', chat.id, { role: 'user', text: 'Watch this' });
    expect((await go('wake_up_later', { minutes: 5, note: 'x' })).text).toMatch(/goes on by itself/);
    for (let i = 0; i < tools.MAX_WAKES; i++) store.appendMessage('p1', chat.id, { role: 'user', text: '⏰', meta: { planned: 'x' } });
    await expect(go('wake_up_later', { minutes: 5, note: 'x' })).rejects.toThrow(/without a word from the user/);
    await expect(go('wake_up_later', { minutes: 1, note: 'x' })).rejects.toThrow(/2 to 1440/);
  });
});
