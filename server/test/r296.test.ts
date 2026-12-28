// R296: "Unload the model when done" is on in every chat unless the user switched it off, and the model never leaves the
// GPU while something else uses it. Scripted turns and a recorded unload: no real model, no server.
import type { Chat } from '@hivemind/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { bearer, testApp } from './helpers.js';

const fake = vi.hoisted(() => ({ freed: [] as string[], gates: new Map<string, Promise<void>>(), models: new Map<string, string>() }));
vi.mock('../src/agent/chatAgentDeps.js', async (orig) => {
  const real = await orig<typeof import('../src/agent/chatAgentDeps.js')>();
  return { ...real, defaultChatDeps: () => ({ ...real.defaultChatDeps(), freeGpu: async (_o: string, m: string) => (fake.freed.push(m), true) }) };
});
vi.mock('../src/agent/chatAgent.js', async (orig) => ({
  ...(await orig<typeof import('../src/agent/chatAgent.js')>()),
  chatAgentTurn: async function* ({ chat }: { chat: Chat }) {
    const model = fake.models.get(chat.id) ?? M;
    yield { type: 'model', model, level: 'normal', reason: 'test' };
    await fake.gates.get(chat.id);
    yield { type: 'token', text: 'Done.' };
    yield { type: 'done', message: { id: `a${Math.random()}`, role: 'assistant', text: 'Done.', createdAt: '', meta: { model } } };
  },
}));

const BASE = 'http://gpu.invalid:11434';
const M = 'p296/big:9b';
let app: FastifyInstance;
let store: typeof import('../src/services/chatStore.js');
let chats: typeof import('../src/api/chats.js');
let needed: (since?: number) => Promise<string>;
const user = { id: 'a', username: 'user_a', role: 'admin' } as never;
const api = (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: unknown) => app.inject({ method, url, headers: bearer('a'), ...(payload !== undefined && { payload: payload as Record<string, unknown> }) });
const make = async () => (await api('POST', '/api/chats', {})).json() as Chat;
const turn = (id: string) => api('POST', `/api/chats/${id}/turn`, { text: 'hello' });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Holds the answer of this chat until the returned function is called. */
const hold = (id: string) => {
  let open = () => {};
  fake.gates.set(id, new Promise<void>((r) => (open = r)));
  return () => (fake.gates.delete(id), open());
};
const freed = () => vi.waitFor(() => expect(fake.freed).toEqual([M]), { timeout: 3000, interval: 10 });
/** Several looks long. */
const LOOKS = 400;

beforeAll(async () => {
  let db: typeof import('../src/db/index.js').db;
  ({ app, db } = await testApp('r296', [['a', 'admin']]));
  db.prepare("INSERT INTO providers (id, name, preset, kind, base_url, local, enabled) VALUES ('p296', 'GPU', 'ollama', 'ollama', ?, 1, 1)").run(BASE);
  store = await import('../src/services/chatStore.js');
  chats = await import('../src/api/chats.js');
  Object.assign(chats.autoTiming, { pauseMs: 40, unloadMs: 40 });
  const { modelNeeded } = await import('../src/services/unloadWhenDone.js');
  needed = (since = Date.now()) => modelNeeded(user, M, since);
}, 60_000);
afterAll(() => app?.close());
beforeEach(async () => {
  await sleep(100);
  fake.freed.length = 0;
});

describe('the setting', () => {
  it('an old chat with nothing stored is on, whatever the old setting says', async () => {
    const { db, setSetting } = await import('../src/db/index.js');
    setSetting('chats.unloadWhenDone', '["someone"]');
    db.prepare("INSERT INTO chats (id, owner_id, title, title_set, lock, preset) VALUES ('old296', 'a', 'Old', 1, 'locked', 'chat')").run();
    expect(store.getChat('a', 'old296').unloadWhenDone).toBe(true);
  });
  it('an archived chat keeps its choice when it is put back', async () => {
    const { archiveChat, restoreArchived } = await import('../src/services/chatArchive.js');
    const c = store.createChat('a', { title: 'Archive me' });
    store.appendMessage('a', c.id, { role: 'user', text: 'hi' });
    store.setUnloadWhenDone('a', c.id, false);
    const { path, space } = archiveChat('a', c.id);
    expect(restoreArchived('a', space, path).unloadWhenDone).toBe(false);
  });
});

describe('the unload', () => {
  it('goes after an answer; not in a chat where it is off', async () => {
    const off = await make();
    store.setUnloadWhenDone('a', off.id, false);
    await turn(off.id);
    await sleep(LOOKS);
    expect(fake.freed).toEqual([]);
    await turn((await make()).id);
    await freed();
  });
  it('a later answer in a chat where it is off does not stop the unload of this one', async () => {
    const off = await make();
    store.setUnloadWhenDone('a', off.id, false);
    await turn((await make()).id);
    await turn(off.id);
    await freed();
  });
  it('waits while another chat answers with the same model, then goes once', async () => {
    const [a, b] = [await make(), await make()];
    const open = hold(b.id);
    const other = turn(b.id);
    await turn(a.id);
    await sleep(LOOKS);
    expect(fake.freed).toEqual([]);
    open();
    await other;
    await freed();
    await sleep(LOOKS);
    expect(fake.freed).toEqual([M]);
  });
  it('does not wait for a chat on another model', async () => {
    const [a, b] = [await make(), await make()];
    fake.models.set(b.id, 'p296/small:2b');
    const open = hold(b.id);
    const other = turn(b.id);
    await sleep(50);
    await turn(a.id);
    await freed();
    open();
    await other;
    await sleep(LOOKS); // its own unload
  });
  it('never while the user sent a new message', async () => {
    const c = await make();
    await turn(c.id);
    const open = hold(c.id);
    const next = turn(c.id);
    await sleep(LOOKS);
    expect(fake.freed).toEqual([]);
    open();
    await next;
    await freed();
  });
});

describe('what else needs the model', () => {
  it('HiveBot, an API call, a conversation, a job, a call right now or a moment ago', async () => {
    const { beginWork } = await import('../src/services/workTracker.js');
    const { noteTalk, endTalk } = await import('../src/services/gpuPriority.js');
    const { callStarted } = await import('../src/services/gpuWatcher.js');
    const { nightGpuUser } = await import('../src/services/nightGpu.js');
    const { holdHost } = await import('../src/engine/run.js');
    const { resolverFor } = await import('../src/api/providers.js');
    expect(await needed()).toBe('free');
    for (const kind of ['hivebot', 'v1'] as const) {
      const end = beginWork(kind);
      expect(await needed()).toBe('wait');
      end();
    }
    noteTalk('t296');
    expect(await needed()).toBe('wait');
    endTalk('t296');
    let training = true;
    nightGpuUser('r296 job', () => training);
    expect(await needed()).toBe('wait');
    training = false;
    const release = await holdHost((await resolverFor(user)('p296')).hostKey, { model: `checker:${M}` });
    expect(await needed()).toBe('wait');
    release();
    const before = Date.now() - 1;
    const done = callStarted(BASE, 'big:9b');
    expect(await needed()).toBe('wait');
    done();
    expect(await needed(before)).toBe('wait'); // someone else's call after the answer
    expect(await needed(Date.now() + 1)).toBe('free'); // the chat's own last call
  });
  it('a desk model is never touched', async () => {
    const { modelNeeded } = await import('../src/services/unloadWhenDone.js');
    expect(await modelNeeded(user, 'p296/hivemind-desk-cpu', 0)).toBe('keep');
  });
});

// Last: it loads the modules again.
describe('after a restart', () => {
  it('on in a new chat and in the list; off stays off when it is read from the database again; on again', async () => {
    const c = await make();
    expect(c.unloadWhenDone).toBe(true);
    expect(((await api('PATCH', `/api/chats/${c.id}`, { unloadWhenDone: false })).json() as Chat).unloadWhenDone).toBe(false);
    vi.resetModules(); // a restart: a fresh store on the same database file
    const again = await import('../src/services/chatStore.js');
    expect(again).not.toBe(store);
    expect(again.getChat('a', c.id).unloadWhenDone).toBe(false);
    expect(again.listChats('a').find((x) => x.id === c.id)?.unloadWhenDone).toBe(false);
    expect(((await api('PATCH', `/api/chats/${c.id}`, { unloadWhenDone: true })).json() as Chat).unloadWhenDone).toBe(true);
    expect(again.getChat('a', c.id).unloadWhenDone).toBe(true);
  });
});
