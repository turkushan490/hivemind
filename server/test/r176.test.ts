// R176: the nights of the Model test and the agent test, with a fake clock and a fake model.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runJs } from '../src/agent/codeSandbox.js';
import { agentReserve, nightOrder, nightsFor } from '../src/agent/nightPlan.js';

const MIN = 60_000;

const hooks = vi.hoisted(() => ({
  calls: [] as string[],
  onCall: undefined as undefined | ((model: string, n: number) => void),
  hang: undefined as undefined | ((model: string, n: number) => boolean),
  freed: [] as string[],
  models: ['alpha', 'beta'],
}));

vi.mock('../src/agent/chatAgentDeps.js', async (orig) => ({
  ...(await orig<typeof import('../src/agent/chatAgentDeps.js')>()),
  streamModel: async function* (_uid: string, modelId: string, _req: unknown, signal: AbortSignal) {
    hooks.calls.push(modelId);
    const n = hooks.calls.filter((m) => m === modelId).length;
    hooks.onCall?.(modelId, n);
    if (hooks.hang?.(modelId, n)) {
      yield { type: 'loading' };
      await new Promise((_r, rej) => signal.addEventListener('abort', () => rej(new Error('aborted')), { once: true }));
    }
    yield { type: 'token', text: 'red blue green' };
    yield { type: 'done', outputTokens: 4, genMs: 400 };
  },
  freeGpu: async (_uid: string, model: string) => {
    hooks.freed.push(model);
    return true;
  },
}));
vi.mock('../src/api/providers.js', async (orig) => ({
  ...(await orig<typeof import('../src/api/providers.js')>()),
  usableRows: () => [{ id: 'fake176', name: 'Fake', local: 1, preset: 'ollama', kind: 'ollama', cpu_only: 0, enabled: 1, base_url: 'http://fake.invalid' }],
  allowedModelsOf: async () => hooks.models.map((model) => ({ model, sizeBytes: 1e9, modifiedAt: '2026-12-01' })),
}));
vi.mock('../src/services/routerStatus.js', async (orig) => ({
  ...(await orig<typeof import('../src/services/routerStatus.js')>()),
  routerStatus: async () => null,
}));
vi.mock('../src/services/modelTypeTags.js', async (orig) => ({
  ...(await orig<typeof import('../src/services/modelTypeTags.js')>()),
  onlineInfo: () => ({}),
  typeTagsOf: () => [],
}));
vi.mock('../src/api/chats.js', () => ({ runningTurns: () => 0 }));

const A = 'fake176/alpha';
const B = 'fake176/beta';
const local = (day: number, h: number, m = 0) => new Date(2026, 11, day, h, m, 0, 0);
let cur = local(22, 12);

async function boot(state?: unknown, times: unknown = { from: '05:00', to: '09:00' }) {
  vi.resetModules();
  const clock = await import('../src/clock.js');
  clock.setClock(() => cur);
  const { db, setSetting } = await import('../src/db/index.js');
  db.prepare("INSERT OR IGNORE INTO users (id, username, pw_hash, role) VALUES ('u176', 'bench176', 'x', 'admin')").run();
  setSetting('models.bench', state === undefined ? '' : JSON.stringify(state));
  setSetting('models.bench.nightMarks', '');
  setSetting('models.bench.window', times === null ? '' : JSON.stringify(times));
  const m = await import('../src/agent/modelBench.js');
  Object.assign(m.benchTiming, { tickMs: 10 });
  N = m.allItems().filter((i) => i.bench === 'instructions').length;
  return m;
}
const user = { id: 'u176', username: 'bench176', role: 'admin' } as never;
/** How many items the fake model is asked per model (the 'instructions' kind of test). */
let N = 0;
const casesOf = (m: Awaited<ReturnType<typeof boot>>, model: string) => m.getBench().results.find((r) => r.model === model)?.scores.instructions?.cases ?? [];

beforeEach(() => {
  hooks.calls = [];
  hooks.freed = [];
  hooks.onCall = undefined;
  hooks.hang = undefined;
  hooks.models = ['alpha', 'beta'];
});
afterEach(async () => {
  (await import('../src/clock.js')).setClock();
});

/** Boots with a night's helper: `tick` is what the server does every minute, for these models. */
async function night(state?: unknown, times?: unknown, models: string[] = [A, B]) {
  const m = await (times === undefined ? boot(state) : boot(state, times));
  m.resetNightlyBench();
  const deps = {
    open: () => m.benchPart().open,
    night: () => m.nightOf(cur),
    busy: async () => busy,
    owner: () => user,
    models: async () => Object.fromEntries(models.map((x) => [x, '1000|x'])),
    start: (u: never, o: Parameters<typeof m.startBench>[1]) => m.startBench(u, { ...o, benchmarks: ['instructions'] }),
  };
  return { m, tick: () => m.nightlyBenchTick(deps) };
}
let busy = false;
beforeEach(() => {
  busy = false;
});
const idle = (m: Awaited<ReturnType<typeof boot>>) => vi.waitFor(() => expect(m.getBench().status).not.toBe('running'));

describe('R176 the plan of a night', () => {
  it('keeps the last run of the agent test plus 20% free; 75 minutes when unknown; none when off or done', () => {
    expect(agentReserve({ on: true, lastMs: 55 * MIN, windowMin: 240 })).toBe(66 * MIN);
    expect(agentReserve({ on: true, windowMin: 240 })).toBe(75 * MIN);
    expect(agentReserve({ on: false, windowMin: 240 })).toBe(0);
    expect(agentReserve({ on: true, windowMin: 240, doneTonight: true })).toBe(0);
    expect(agentReserve({ on: true, windowMin: 60 })).toBe(40 * MIN); // the models keep a part too
  });
  it('counts the nights left, also for a model longer than a night', () => {
    expect(nightsFor([], 100)).toBe(0);
    expect(nightsFor([50, 50, 50], 100)).toBe(2);
    expect(nightsFor([250], 100)).toBe(3);
    expect(nightsFor([10], 0)).toBeNull();
  });
  it('the smallest first (the owner, 29 Dec), then the fastest', () => {
    const size = (m: string) => ({ a: 3, b: 2, c: 1, d: 9 })[m] ?? 0;
    expect(nightOrder({ models: ['a', 'b', 'd', 'c'], time: (m) => (m === 'd' ? 1 : 5), size })).toEqual(['c', 'b', 'a', 'd']);
  });
});

describe('R176 whole nights', () => {
  it('waits for a busy server, tests everything, and asks nothing twice in one night', async () => {
    cur = local(22, 4, 59);
    const { m, tick } = await night();
    expect(await tick()).toEqual([]); // before 05:00
    cur = local(22, 5);
    busy = true;
    expect(await tick()).toEqual([]);
    busy = false;
    expect((await tick()).sort()).toEqual([A, B]);
    await idle(m);
    expect(m.getBench().status).toBe('done');
    expect(m.getBench().nightly?.tested.sort()).toEqual([A, B]);
    expect(await tick()).toEqual([]);
  }, 20_000);

  it('stops at the end, saves no half result, and goes on with the kept questions after a restart', async () => {
    cur = local(22, 5);
    const one = await night(undefined, undefined, [A]);
    hooks.onCall = (_m, n) => {
      if (n === 2) cur = local(22, 9, 5);
    };
    await one.tick();
    await idle(one.m);
    expect(one.m.getBench()).toMatchObject({ status: 'paused', pausedBy: 'window' });
    expect(one.m.getBench().results).toHaveLength(0);
    const asked = hooks.calls.length;
    expect(asked).toBeLessThan(N);

    // The server restarts during the day; the next night the same model goes on.
    const saved = JSON.parse(JSON.stringify(one.m.getBench()));
    hooks.onCall = undefined;
    hooks.calls = [];
    cur = local(23, 5);
    const two = await night(saved, undefined, [A]);
    expect(await two.tick()).toEqual([A]);
    await idle(two.m);
    expect(two.m.getBench().status).toBe('done');
    expect(hooks.calls.length).toBeLessThan(N); // not from the start again
    expect(casesOf(two.m, A)).toHaveLength(N);
  });

  it('one slow model does not hold up the night: it gives its turn away, goes on at the end (R305), and after its hour the owner is asked (R306)', async () => {
    cur = local(22, 5);
    const { m, tick } = await night();
    // Alpha comes first (nothing is known yet) and takes 21 minutes a question; beta is quick.
    hooks.onCall = (model) => {
      if (model === A) cur = new Date(cur.getTime() + 21 * MIN);
    };
    expect(await tick()).toEqual([A, B]);
    await idle(m);
    const firstB = hooks.calls.indexOf(B);
    expect(firstB).toBeGreaterThan(0);
    expect(firstB).toBeLessThan(6);
    expect(hooks.calls.slice(firstB, firstB + N)).toEqual(Array(N).fill(B)); // beta all of it, then alpha again
    expect(hooks.calls.at(-1)).toBe(A);
    const { nightMarks } = await import('../src/agent/nightMarks.js');
    expect(nightMarks()[A].ask?.why).toBe('it was not finished in its 60 minutes');
    expect(hooks.calls.filter((c) => c === A).length).toBeLessThan(7);
    expect(m.getBench().results.map((r) => r.model)).toEqual([B]);
    expect(m.getBench().nightly?.tested[0]).toBe(B);
    // What alpha spent already counts: with something new to test it is last.
    const time = m.nightTime([], () => 1, { [`normal|${A}`]: { x: { name: 'x', ok: true, why: '', ms: 99 * MIN } } });
    expect(time(A)).toBe(99 * MIN);
    expect(time('fake176/new')).toBeLessThan(time(A));
  }, 20_000);

  it('a window over midnight is one night', async () => {
    cur = local(22, 23, 30);
    const { m, tick } = await night(undefined, { from: '23:00', to: '03:00' });
    expect(await tick()).toHaveLength(2);
    await idle(m);
    cur = local(23, 1);
    expect(await tick()).toEqual([]);
  });

  it('nothing left to test: nothing starts, and the agent test may go', async () => {
    cur = local(22, 5);
    const { m, tick } = await night(undefined, undefined, []);
    expect(await tick()).toEqual([]);
    expect(hooks.calls).toEqual([]);
    expect(m.benchDoneTonight()).toBe(true);
  });

  it('the agent test gets the last part of the window, whatever the Model test did', async () => {
    const { m } = await night();
    cur = local(22, 6);
    expect(m.benchDoneTonight(m.nightOf(cur), 66 * MIN)).toBe(false);
    cur = local(22, 7, 55);
    expect(m.benchDoneTonight(m.nightOf(cur), 66 * MIN)).toBe(true);
  });

  it('tells last night and tonight', async () => {
    cur = local(22, 5);
    const { m, tick } = await night();
    const { nightReport, resetNightReport } = await import('../src/agent/nightReport.js');
    expect((await nightReport()).tonight).toMatchObject({ from: '05:00', to: '09:00', open: true });
    await tick();
    await idle(m);
    cur = local(22, 14);
    resetNightReport();
    expect(await nightReport()).toMatchObject({ known: true, bench: { tested: 2 } });
  });
});

describe('R176 code of a tested model', () => {
  it('a promise it leaves rejecting, now or later, only fails that test', async () => {
    const loose: unknown[] = [];
    const on = (e: unknown) => loose.push(e);
    process.on('unhandledRejection', on);
    try {
      const bad = 'class Q{ add(f){ return new Promise((res)=>{ Promise.resolve().then(()=>{ this.t.reject(new Error("x")) }) }) } }';
      expect(await runJs(bad, [['new Q().add(()=>1)', 1], ['1+1', 2]])).toMatchObject({ passed: 1, total: 2 });
      await new Promise((r) => setTimeout(r, 50));
      expect(loose).toEqual([]);
    } finally {
      process.off('unhandledRejection', on);
    }
  });
  it('an endless loop does not hold up the server', async () => {
    let ticks = 0;
    const t = setInterval(() => ticks++, 20);
    const r = await runJs('function f(){ for(;;){} }', [['f()', 1]]);
    clearInterval(t);
    expect(r.passed).toBe(0);
    expect(ticks).toBeGreaterThan(20);
  });
});
