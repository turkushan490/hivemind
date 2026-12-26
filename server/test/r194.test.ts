// R194: a person goes before the night work: a message in a chat or to HiveBot stops the night's tests at once and frees
// their model; they go on, with the same question again, after a quiet spell. Fake clock window, fake model, no server.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hooks = vi.hoisted(() => ({ calls: [] as string[], freed: [] as string[], onCall: undefined as undefined | ((n: number) => void), hangAt: 0, aborted: 0 }));

vi.mock('../src/agent/chatAgentDeps.js', async (orig) => ({
  ...(await orig<typeof import('../src/agent/chatAgentDeps.js')>()),
  streamModel: async function* (_uid: string, modelId: string, _req: unknown, signal: AbortSignal) {
    hooks.calls.push(modelId);
    const n = hooks.calls.length;
    if (n === hooks.hangAt) {
      yield { type: 'loading' };
      setTimeout(() => hooks.onCall?.(n), 5);
      await new Promise((_r, rej) => signal.addEventListener('abort', () => (hooks.aborted++, rej(new Error('aborted'))), { once: true }));
    }
    yield { type: 'token', text: 'red blue green' };
    yield { type: 'done', outputTokens: 4, genMs: 400 };
  },
  freeGpu: async (_uid: string, model: string) => (hooks.freed.push(model), true),
}));
vi.mock('../src/api/providers.js', async (orig) => ({
  ...(await orig<typeof import('../src/api/providers.js')>()),
  usableRows: () => [{ id: 'fake194', name: 'Fake', local: 1, preset: 'ollama', kind: 'ollama', cpu_only: 0, enabled: 1, base_url: 'http://fake.invalid' }],
  allowedModelsOf: async () => [{ model: 'alpha', sizeBytes: 1e9, modifiedAt: '2026-12-01' }],
}));
vi.mock('../src/services/routerStatus.js', async (orig) => ({ ...(await orig<typeof import('../src/services/routerStatus.js')>()), routerStatus: async () => null }));
vi.mock('../src/services/modelTypeTags.js', async (orig) => ({ ...(await orig<typeof import('../src/services/modelTypeTags.js')>()), onlineInfo: () => ({}), typeTagsOf: () => [] }));
vi.mock('../src/api/chats.js', () => ({ runningTurns: () => 0 }));

const A = 'fake194/alpha';
const user = { id: 'u194', username: 'bench194', role: 'admin' } as never;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function boot(quietMs: number) {
  vi.resetModules();
  const clock = await import('../src/clock.js');
  clock.setClock(() => new Date(2026, 11, 22, 3, 30));
  const { db, setSetting } = await import('../src/db/index.js');
  db.prepare("INSERT OR IGNORE INTO users (id, username, pw_hash, role) VALUES ('u194', 'bench194', 'x', 'admin')").run();
  setSetting('models.bench', '');
  setSetting('models.bench.window', JSON.stringify({ from: '03:00', to: '07:00' }));
  const person = await import('../src/services/personFirst.js');
  person.resetPerson(quietMs);
  const m = await import('../src/agent/modelBench.js');
  Object.assign(m.benchTiming, { tickMs: 10, quietMs: 10 });
  return { m, person, items: m.allItems().filter((i) => i.bench === 'instructions').length, work: await import('../src/services/workTracker.js') };
}
const until = async (ok: () => boolean) => {
  for (let i = 0; i < 400 && !ok(); i++) await sleep(10);
  expect(ok()).toBe(true);
};

beforeEach(() => Object.assign(hooks, { calls: [], freed: [], onCall: undefined, hangAt: 0, aborted: 0 }));
afterEach(async () => {
  (await import('../src/clock.js')).setClock();
});

describe('R194: who is a person', () => {
  it('a chat, HiveBot or API call counts until five quiet minutes after it; a workflow does not', async () => {
    const { person, work } = await boot(60);
    expect(person.PERSON_QUIET_MS).toBe(300_000);
    expect(person.personHere()).toBe(false); // right after a start nothing has to wait
    work.beginWork('workflow')();
    expect(person.personHere()).toBe(false);
    const end = work.beginWork('hivebot');
    expect(person.personWhy()).toContain('HiveBot is answering');
    await sleep(80);
    expect(person.personHere()).toBe(true); // a long answer: still there
    end();
    end();
    expect(person.personWorking()).toBe(false);
    expect(person.personHere()).toBe(true);
    await sleep(80);
    expect(person.personHere()).toBe(false);
  });

  it('a piece of night work stops at once, also when the person was already there; an outer stop is not a yield', async () => {
    const { person } = await boot(20);
    const y = person.personStops(new AbortController().signal);
    const end = person.personBegins();
    expect([y.signal.aborted, y.yielded()]).toEqual([true, true]);
    expect(person.personStops(new AbortController().signal).yielded()).toBe(true);
    end();
    const outer = new AbortController();
    const z = person.personStops(outer.signal);
    outer.abort('user');
    expect([z.signal.aborted, z.yielded()]).toEqual([true, false]);
  });
});

describe('R194: the Model test', () => {
  it('at night: the question is cut off, the model leaves the GPU, nothing runs while the person is there, then the same question is asked again', async () => {
    const { m, work, items } = await boot(150);
    hooks.hangAt = 2;
    let end = () => {};
    hooks.onCall = () => (end = work.beginWork('hivebot'));
    await m.startBench(user, { timed: true, benchmarks: ['instructions'], models: [A] });
    await until(() => hooks.aborted === 1 && hooks.freed.includes(A));
    await sleep(60);
    expect(hooks.calls).toHaveLength(2);
    expect(m.getBench().phase).toContain('waiting');
    end();
    const ended = Date.now();
    await sleep(60);
    expect(hooks.calls).toHaveLength(2); // the quiet spell is not over
    await until(() => hooks.calls.length > 2);
    expect(Date.now() - ended).toBeGreaterThanOrEqual(140);
    await until(() => m.getBench().status === 'done');
    // Every item asked once, plus the one that was cut off; none of them counts as "not run".
    expect(hooks.calls).toHaveLength(items + 1);
    const cases = m.getBench().results[0].scores.instructions!.cases!;
    expect(cases).toHaveLength(items);
    expect(cases.some((c) => c.notRun)).toBe(false);
  }, 20_000);

  it('a test the user started by hand is not cut off', async () => {
    const { m, work, items } = await boot(60_000);
    let end = () => {};
    hooks.hangAt = 0;
    end = work.beginWork('hivebot');
    await m.startBench(user, { benchmarks: ['instructions'], models: [A] });
    await until(() => m.getBench().status === 'done');
    end();
    expect(hooks.calls).toHaveLength(items);
  }, 20_000);

  it('Stop during the wait stops it', async () => {
    const { m, work } = await boot(60_000);
    work.beginWork('v1')();
    await m.startBench(user, { timed: true, benchmarks: ['instructions'], models: [A] });
    await sleep(50);
    expect(hooks.calls).toHaveLength(0);
    m.stopBench();
    await until(() => m.getBench().status === 'done');
    expect(hooks.calls).toHaveLength(0);
  }, 20_000);
});
