// R151: the Model test only runs between the times the user sets. A fake clock and a fake model; nothing here talks to
// a real server, GPU or Ollama (providers, router, chats and the model stream are all stand-ins).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
  usableRows: () => [{ id: 'fake151', name: 'Fake', local: 1, preset: 'ollama', kind: 'ollama', cpu_only: 0, enabled: 1, base_url: 'http://fake.invalid' }],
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

const A = 'fake151/alpha';
const B = 'fake151/beta';
const local = (day: number, h: number, m = 0) => new Date(2026, 11, day, h, m, 0, 0);
let cur = local(22, 12);

async function boot(state?: unknown, times: unknown = { from: '03:00', to: '07:00' }) {
  vi.resetModules();
  const clock = await import('../src/clock.js');
  clock.setClock(() => cur);
  const { db, setSetting } = await import('../src/db/index.js');
  db.prepare("INSERT OR IGNORE INTO users (id, username, pw_hash, role) VALUES ('u151', 'bench151', 'x', 'admin')").run();
  setSetting('models.bench', state === undefined ? '' : JSON.stringify(state));
  setSetting('models.bench.window', times === null ? '' : JSON.stringify(times));
  const m = await import('../src/agent/modelBench.js');
  Object.assign(m.benchTiming, { tickMs: 10 });
  N = m.allItems().filter((i) => i.bench === 'instructions').length;
  return m;
}
const user = { id: 'u151', username: 'bench151', role: 'admin' } as never;
const opts = (over: Record<string, unknown> = {}) => ({ timed: true, benchmarks: ['instructions' as const], models: [A, B], ...over });
/** How many items the fake model is asked per model (the 'instructions' kind of test). */
let N = 0;
const rep = (model: string, k = N) => Array<string>(k).fill(model);
const casesOf = (m: Awaited<ReturnType<typeof boot>>, model: string) => m.getBench().results.find((r) => r.model === model)?.scores.instructions?.cases ?? [];
const oldResult = (model: string, hours: number) => ({ model, at: '2026-12-01T00:00:00Z', difficulty: 'normal', loadMs: null, firstMs: null, tps: null, totalMs: hours * 3600_000, scores: {}, pct: 0, v: 2 });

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

describe('R151 window maths', () => {
  it('open, closes, next opening — also across midnight', async () => {
    const { windowAt } = await import('../src/agent/benchWindow.js');
    const day = { from: '03:00', to: '07:00' };
    let w = windowAt(day, local(22, 2));
    expect(w.open).toBe(false);
    expect(w.nextOpen).toEqual(local(22, 3));
    expect(w.closesAt).toEqual(local(22, 7));
    expect(w.lengthMin).toBe(240);
    w = windowAt(day, local(22, 5));
    expect(w.open).toBe(true);
    expect(w.openedAt).toEqual(local(22, 3));
    expect(w.closesAt).toEqual(local(22, 7));
    expect(w.nextOpen).toEqual(local(23, 3));
    expect(windowAt(day, local(22, 7)).open).toBe(false);
    expect(windowAt(day, local(22, 7)).nextOpen).toEqual(local(23, 3));

    const night = { from: '22:00', to: '06:00' };
    w = windowAt(night, local(22, 23, 30));
    expect([w.open, w.openedAt, w.closesAt, w.lengthMin]).toEqual([true, local(22, 22), local(23, 6), 480]);
    w = windowAt(night, local(22, 1));
    expect([w.open, w.openedAt, w.closesAt, w.nextOpen]).toEqual([true, local(21, 22), local(22, 6), local(22, 22)]);
    w = windowAt(night, local(22, 12));
    expect([w.open, w.nextOpen, w.closesAt]).toEqual([false, local(22, 22), local(23, 6)]);
  });

  it('own times are checked; not set = 05:00–09:00 (R176)', async () => {
    await boot(undefined, null);
    const bw = await import('../src/agent/benchWindow.js');
    expect(bw.benchWindowSettings()).toMatchObject({ own: false, from: '05:00', to: '09:00' });
    expect(() => bw.saveBenchWindow({ from: '04:00', to: '04:00' })).toThrow('must not be the same');
    expect(() => bw.saveBenchWindow({ from: '4am', to: '06:00' })).toThrow('24-hour');
    expect(bw.saveBenchWindow({ from: '22:00', to: '06:00' })).toEqual({ from: '22:00', to: '06:00', own: true });
  });
});

describe('R151 timed runs', () => {
  it('started outside the window it is planned (not refused); Stop cancels it while it waits', async () => {
    cur = local(22, 14);
    const m = await boot();
    const st = await m.startBench(user, opts());
    expect(st).toMatchObject({ status: 'paused', pausedBy: 'window', planned: true, total: 2, done: 0, timed: true });
    expect(st.waitUntil).toBe(local(23, 3).toISOString());
    expect(hooks.calls).toEqual([]);
    expect(await m.benchWindowTick()).toBe('waiting');
    expect(m.stopBench()).toMatchObject({ status: 'done', planned: false });
    expect(m.getBench().resume).toBeUndefined();
  });

  it('R168: "Run now anyway" on a waiting run starts it at once and it stops following the times', async () => {
    cur = local(22, 14);
    const m = await boot();
    await m.startBench(user, opts());
    await m.continueBench(user);
    expect(m.getBench()).toMatchObject({ status: 'paused', pausedBy: 'window' }); // a plain Continue still waits
    await m.continueBench(user, true);
    await vi.waitFor(() => expect(m.getBench().status).toBe('done'));
    expect(hooks.calls).toEqual([...rep(A), ...rep(B)]);
    expect(m.getBench().timed).toBeFalsy();
  });

  it('Start now ignores the window', async () => {
    cur = local(22, 14);
    const m = await boot();
    await m.startBench(user, opts({ timed: false }));
    await vi.waitFor(() => expect(m.getBench().status).toBe('done'));
    expect(hooks.calls).toEqual([...rep(A), ...rep(B)]);
    expect(m.getBench().timed).toBeFalsy();
  });

  it('pauses itself at the end (the asked item finishes), frees the GPU, and goes on next night: nothing lost or done twice', async () => {
    cur = local(22, 3);
    const m = await boot();
    hooks.onCall = (model, n) => {
      if (model === A && n === 2) cur = local(22, 7, 1);
    };
    await m.startBench(user, opts());
    await vi.waitFor(() => expect(m.getBench().status).toBe('paused'));
    let st = m.getBench();
    expect(st.pausedBy).toBe('window');
    expect(st.waitUntil).toBe(local(23, 3).toISOString());
    expect(hooks.calls).toEqual([A, A]); // the second item ran out, the third never started
    expect(Object.keys(st.resume?.partial?.[`normal|${A}`] ?? {})).toHaveLength(2);
    await vi.waitFor(() => expect(hooks.freed).toEqual([A]));

    cur = local(22, 7, 30);
    expect(await m.benchWindowTick()).toBe('waiting');
    cur = local(23, 2, 59);
    expect(await m.benchWindowTick()).toBe('waiting');
    hooks.onCall = undefined;
    cur = local(23, 3);
    expect(await m.benchWindowTick()).toBe('continued');
    await vi.waitFor(() => expect(m.getBench().status).toBe('done'));
    expect(hooks.calls).toEqual([...rep(A), ...rep(B)]);
    st = m.getBench();
    expect(casesOf(m, A)).toHaveLength(N);
    expect(casesOf(m, A).some((c) => c.notRun)).toBe(false);
    expect(casesOf(m, B)).toHaveLength(N);
    expect(st.done).toBe(2);
    expect(st.pausedBy).toBeUndefined();
  });

  it('an item that runs on is cut off at most the grace time after the end; that item is asked again later', async () => {
    cur = local(22, 6, 30);
    const m = await boot();
    hooks.hang = (model, n) => model === A && n === 1;
    hooks.onCall = (model, n) => {
      if (model === A && n === 1) cur = local(22, 7);
    };
    await m.startBench(user, opts());
    await vi.waitFor(() => expect(m.getBench().pausing).toBe(true));
    expect(m.getBench().status).toBe('running'); // still in its grace time
    cur = local(22, 7, 5);
    await vi.waitFor(() => expect(m.getBench().status).toBe('paused'));
    expect(m.getBench().pausedBy).toBe('window');
    expect(m.getBench().resume?.partial?.[`normal|${A}`]).toBeUndefined();
    await vi.waitFor(() => expect(hooks.freed).toEqual([A]));
  });

  it('a restart while waiting still goes on when the window opens', async () => {
    cur = local(22, 14);
    let m = await boot();
    await m.startBench(user, opts());
    vi.resetModules(); // the restart: same DB, fresh module
    (await import('../src/clock.js')).setClock(() => cur);
    m = await import('../src/agent/modelBench.js');
    expect(m.getBench()).toMatchObject({ status: 'paused', pausedBy: 'window', planned: true });
    expect(await m.resumeAfterRestart(1, 1)).toBe('not needed');
    cur = local(23, 3, 1);
    expect(await m.benchWindowTick()).toBe('continued');
    await vi.waitFor(() => expect(m.getBench().status).toBe('done'));
    expect(hooks.calls).toEqual([...rep(A), ...rep(B)]);
  });

  it('a timed run cut off by a restart after its window waits for the next one, keeping what it had finished', async () => {
    cur = local(22, 9);
    const partial = { [`normal|${A}`]: { 'instructions.easy': { name: 'x', ok: true, why: 'kept', level: 'easy', points: 3, max: 3 } } };
    const m = await boot({ status: 'running', timed: true, total: 2, done: 0, results: [], skipped: [], resume: { userId: 'u151', opts: opts(), done: [], partial } });
    expect(m.getBench()).toMatchObject({ status: 'paused', pausedBy: 'window', waitUntil: local(23, 3).toISOString() });
    expect(await m.resumeAfterRestart(1, 1)).toBe('not needed');
    cur = local(23, 3);
    expect(await m.benchWindowTick()).toBe('continued');
    await vi.waitFor(() => expect(m.getBench().status).toBe('done'));
    expect(hooks.calls.filter((c) => c === A)).toHaveLength(N - 1); // the kept item is not asked again
    expect(casesOf(m, A).find((c) => c.why === 'kept')).toBeTruthy();
  });

  it('old stored state without the new fields loads', async () => {
    const m = await boot({ status: 'paused', total: 3, done: 1, results: [], skipped: [], resume: { userId: 'u151', opts: {}, done: ['normal|o/a'] } });
    expect(m.getBench()).toMatchObject({ status: 'paused', pausedBy: 'user' });
    expect(await m.benchWindowTick()).toBe('nothing');
  });

  it('a pause by the user is not continued by the clock', async () => {
    cur = local(22, 14);
    const m = await boot();
    await m.startBench(user, opts());
    expect(m.pauseBench()).toMatchObject({ status: 'paused', pausedBy: 'user' });
    cur = local(23, 3);
    expect(await m.benchWindowTick()).toBe('nothing');
    expect(hooks.calls).toEqual([]);
    await m.continueBench(user); // the user continues, inside the window
    await vi.waitFor(() => expect(m.getBench().status).toBe('done'));
    expect(hooks.calls).toEqual([...rep(A), ...rep(B)]);
  });

  it('a model that does not fit in what is left waits for the next window; one that never fits starts at the opening', async () => {
    cur = local(22, 6);
    // alpha takes 2 h (does not fit in the hour left), beta 5 h (never fits the 4 h window).
    const m = await boot({ status: 'done', total: 0, done: 0, results: [oldResult(A, 2), oldResult(B, 5)], skipped: [] });
    await m.startBench(user, opts());
    await vi.waitFor(() => expect(m.getBench().status).toBe('paused'));
    expect(m.getBench()).toMatchObject({ pausedBy: 'window', waitUntil: local(23, 3).toISOString() });
    expect(hooks.calls).toEqual([]);
    cur = local(22, 6, 30);
    expect(await m.benchWindowTick()).toBe('waiting'); // not again in the same window
    cur = local(23, 3, 5);
    expect(await m.benchWindowTick()).toBe('continued');
    await vi.waitFor(() => expect(m.getBench().status).toBe('done'));
    expect(hooks.calls).toEqual([...rep(A), ...rep(B)]); // the smallest first (R309); the one that never fits gets its turn after it
  });

  it('a model that never fits is not started late in the window, but is the next night', async () => {
    hooks.models = ['alpha'];
    cur = local(22, 4);
    const m = await boot({ status: 'done', total: 0, done: 0, results: [oldResult(A, 5)], skipped: [] });
    await m.startBench(user, opts({ models: [A] }));
    await vi.waitFor(() => expect(m.getBench().status).toBe('paused'));
    expect(hooks.calls).toEqual([]);
    cur = local(23, 3);
    expect(await m.benchWindowTick()).toBe('continued');
    await vi.waitFor(() => expect(m.getBench().status).toBe('done'));
    expect(hooks.calls).toEqual(rep(A));
  });

  it('changing the times while waiting takes effect at once', async () => {
    cur = local(22, 14);
    const m = await boot();
    await m.startBench(user, opts());
    expect(m.getBench().waitUntil).toBe(local(23, 3).toISOString());
    await m.setBenchTimes({ from: '15:00', to: '18:00' });
    expect(m.getBench().waitUntil).toBe(local(22, 15).toISOString());
    await m.setBenchTimes({ from: '13:00', to: '18:00' });
    await vi.waitFor(() => expect(m.getBench().status).toBe('done'));
    expect(hooks.calls).toEqual([...rep(A), ...rep(B)]);
    await expect(m.setBenchTimes({ from: '13:00', to: '13:00' })).rejects.toThrow('must not be the same');
  });
});

describe('R151 nightly', () => {
  it('is always timed and does not run past the end; a person’s run is never blocked by it', async () => {
    cur = local(22, 6, 10); // the end of the night comes before its hour is used up
    const m = await boot();
    m.resetNightlyBench();
    const deps = {
      open: () => true,
      night: () => 'n151',
      busy: async () => false,
      owner: () => user,
      models: async () => ({ [A]: 's', [B]: 's' }),
      start: (u: never, o: Parameters<typeof m.startBench>[1]) => m.startBench(u, o),
    };
    hooks.onCall = (model, n) => {
      if (model === A && n === 1) cur = local(22, 7, 1);
    };
    expect(await m.nightlyBenchTick(deps)).toEqual([A, B]);
    await vi.waitFor(() => expect(m.getBench().status).toBe('paused'));
    expect(m.getBench()).toMatchObject({ pausedBy: 'window', timed: true });
    expect(hooks.calls).toEqual([A]);
    expect(m.getBench().resume?.opts.nightly).toBe(true);

    // The next night it goes on; a person's run meanwhile stops it and starts at once.
    hooks.onCall = undefined;
    hooks.calls = [];
    cur = local(23, 3);
    hooks.hang = (model) => model === A;
    expect(await m.benchWindowTick()).toBe('nothing'); // R176: the nightly check starts tonight's list, not this one
    expect(await m.nightlyBenchTick({ ...deps, night: () => 'n152' })).toEqual([A, B]);
    await vi.waitFor(() => expect(hooks.calls).toContain(A));
    hooks.hang = undefined;
    const st = await m.startBench(user, { benchmarks: ['instructions'], models: [B] });
    expect(st.resume?.opts.nightly).toBeUndefined();
    await vi.waitFor(() => expect(m.getBench().status).toBe('done'));
    expect(m.getBench().resume).toBeUndefined();
    expect(casesOf(m, B)).toHaveLength(N);
  });
});
