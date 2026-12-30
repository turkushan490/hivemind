// R307: one list for all graphics cards: who takes what, a chat on one card, pause and resume.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pickNext, type QueueNow, type Size } from '../src/agent/benchQueue.js';
import { personBegins, resetPerson } from '../src/services/personFirst.js';

const G = 1024 ** 3;
const cards = [
  { uuid: 'GPU-a', label: 'RTX 3080', bytes: 10 * G },
  { uuid: 'GPU-b', label: 'Tesla T4', bytes: 16 * G },
];
const sizes: Record<string, Size> = { small: { bytes: 5 * G }, mid: { bytes: 13 * G }, huge: { bytes: 30 * G }, desk: { other: 'cpu' }, lm: { other: 'gpu' }, odd: {} };
const now = (o: Partial<QueueNow> = {}): QueueNow => ({ cards, size: (m) => sizes[m], running: [], idle: new Set(), ...o });

describe('the shared list', () => {
  it('a card takes the next model that fits on it alone', () => {
    expect(pickNext(0, ['mid', 'small'], now())).toEqual({ model: 'small', place: { kind: 'card', route: 'GPU-a' } });
    expect(pickNext(1, ['mid', 'small'], now())).toMatchObject({ model: 'mid', place: { route: 'GPU-b' } });
    expect(pickNext(0, ['mid', 'huge'], now({ running: ['card'] }))).toEqual({ why: 'nothing left that fits on 10 GB with its context (2 waiting for another card)' });
  });
  it('the first card goes first when both are free', () => {
    expect(pickNext(1, ['small', 'mid'], now({ idle: new Set([0]) }))).toMatchObject({ model: 'mid' });
    expect(pickNext(1, ['small'], now({ running: ['card'] }))).toHaveProperty('why'); // the fastest card tests it (R311)
  });
  it('partly on the CPU: only on the largest card, beside at most one full one, never two at once', () => {
    expect(pickNext(1, ['huge'], now({ running: ['card'] }))).toMatchObject({ model: 'huge', place: { kind: 'part', route: 'GPU-b' } });
    expect(pickNext(0, ['huge'], now())).toHaveProperty('why');
    expect(pickNext(1, ['desk'], now())).toEqual({ model: 'desk', place: { kind: 'part' } });
    expect(pickNext(1, ['huge'], now({ running: ['card', 'card'] }))).toHaveProperty('why');
    expect(pickNext(1, ['huge'], now({ running: ['part'] }))).toHaveProperty('why');
    expect(pickNext(0, ['small'], now({ running: ['part'] }))).toMatchObject({ model: 'small' });
    expect(pickNext(0, ['small'], now({ running: ['part', 'card'] }))).toHaveProperty('why');
  });
  it('what needs all cards comes last and alone', () => {
    const both = now({ both: 'GPU-a+GPU-b' });
    expect(pickNext(0, ['huge', 'small'], both)).toMatchObject({ model: 'small' });
    expect(pickNext(1, ['huge'], both)).toEqual({ model: 'huge', place: { kind: 'all', route: 'GPU-a+GPU-b' } });
    expect(pickNext(1, ['huge'], { ...both, running: ['card'] })).toHaveProperty('why');
    expect(pickNext(0, ['small'], now({ running: ['all'] }))).toHaveProperty('why');
    expect(pickNext(0, ['lm'], now())).toEqual({ model: 'lm', place: { kind: 'all' } });
    expect(pickNext(0, ['odd'], now())).toEqual({ model: 'odd', place: { kind: 'all' } });
  });
});

const hooks = vi.hoisted(() => ({ calls: [] as { model: string; pin?: string }[], hang: new Set<string>(), freed: [] as string[] }));
vi.mock('../src/agent/chatAgentDeps.js', async (orig) => ({
  ...(await orig<typeof import('../src/agent/chatAgentDeps.js')>()),
  streamModel: async function* (_uid: string, model: string, _req: unknown, signal: AbortSignal) {
    const { gpuPinFor } = await import('../src/services/modelUse.js');
    hooks.calls.push({ model: model.split('/')[1], pin: gpuPinFor(model.split('/')[1]) });
    yield { type: 'token', text: 'x' };
    while (hooks.hang.has(model.split('/')[1]) && !signal.aborted) await new Promise((r) => setTimeout(r, 5));
    if (signal.aborted) throw new Error('aborted');
    yield { type: 'done', outputTokens: 4, genMs: 400 };
  },
  freeGpu: async (_u: string, m: string) => (hooks.freed.push(m.split('/')[1]), true),
}));
vi.mock('../src/api/providers.js', async (orig) => ({
  ...(await orig<typeof import('../src/api/providers.js')>()),
  usableRows: () => [{ id: 'fake307', name: 'Fake', local: 1, preset: 'ollama', kind: 'ollama', cpu_only: 0, enabled: 1, base_url: 'http://fake307.invalid' }],
  allowedModelsOf: async () => [['large', 9e9], ['a', 1e9], ['b', 1e9]].map(([model, sizeBytes]) => ({ model, sizeBytes, modifiedAt: '2026-12-01' })),
}));
vi.mock('../src/engines/localEngine.js', async (orig) => ({ ...(await orig<typeof import('../src/engines/localEngine.js')>()), smiOutput: async () => '0, GPU-a, 10240, 1, 40, 16, RTX 3080\n1, GPU-b, 16384, 1, 40, 8, Tesla T4' }));
vi.mock('../src/services/routerStatus.js', async (orig) => ({
  ...(await orig<typeof import('../src/services/routerStatus.js')>()),
  routerStatus: async () => ({ idleMove: true, moves: [], routes: [{ option: 0, name: 'GPU 0 (NVIDIA GeForce RTX 3080)', cpu: false, uuid: 'GPU-a', busy: false, models: [] }, { option: 1, name: 'GPU 1 (Tesla T4)', cpu: false, uuid: 'GPU-b', busy: false, models: [] }, { option: 2, name: 'CPU', cpu: true, busy: false, models: [] }] }),
}));
vi.mock('../src/services/modelTypeTags.js', async (orig) => ({ ...(await orig<typeof import('../src/services/modelTypeTags.js')>()), onlineInfo: () => ({}), typeTagsOf: () => [] }));
vi.mock('../src/api/chats.js', () => ({ runningTurns: () => 0 }));

describe('a run over two cards', () => {
  const user = { id: 'u307', username: 'bench307', role: 'admin' } as never;
  const start = async () => {
    const { db } = await import('../src/db/index.js');
    db.prepare("INSERT OR IGNORE INTO users (id, username, pw_hash, role) VALUES ('u307', 'bench307', 'x', 'admin')").run();
    const m = await import('../src/agent/modelBench.js');
    m.stopBench();
    await vi.waitFor(() => expect(m.getBench().status).not.toBe('running'));
    hooks.calls.length = hooks.freed.length = 0;
    m.benchTiming.quietMs = 10;
    resetPerson(0);
    // 9 GB + 16K of context (3.7 GB) = 12.7 GB: only on the T4.
    await m.startBench(user, { benchmarks: ['instructions'] });
    return m;
  };
  const row = (m: Awaited<ReturnType<typeof start>>, lane: number) => m.benchLive().lanes.find((l) => l.lane === lane);
  afterEach(() => (hooks.hang.clear(), resetPerson()));

  it('the 3080 does the small ones while the T4 does the large one, then says why it is idle', async () => {
    hooks.hang.add('large');
    const m = await start();
    await vi.waitFor(() => expect(row(m, 0)).toMatchObject({ model: '', gpuName: 'RTX 3080', note: 'no models left, the other card does the last one' }), 5000);
    await vi.waitFor(() => expect(row(m, 1)).toMatchObject({ model: 'fake307/large', gpuName: 'Tesla T4', doing: 'writing' }));
    expect(m.getBench()).toMatchObject({ done: 2, total: 3 });
    hooks.hang.clear();
    await vi.waitFor(() => expect(m.getBench().status).toBe('done'), 5000);
    expect(new Set(hooks.calls.map((c) => `${c.model} ${c.pin}`))).toEqual(new Set(['large GPU-b', 'a GPU-a', 'b GPU-a', 'a GPU-b', 'b GPU-b'])); // R311: the T4 only measures their speed
    expect(m.getBench().results.find((r) => r.model === 'fake307/a')).toMatchObject({ speeds: { 'Tesla T4': 10 } });
    const large = m.getBench().results.find((r) => r.model === 'fake307/large')!;
    expect(large.beside).toEqual(['a on RTX 3080', 'b on RTX 3080']);
    expect(large.gpu).toBeUndefined();
  });

  it('a chat stops the 3080 only; its question is asked again afterwards', async () => {
    hooks.hang.add('large').add('a');
    const m = await start();
    await vi.waitFor(() => expect(hooks.calls).toHaveLength(2));
    const done = personBegins();
    await vi.waitFor(() => expect(row(m, 0)).toMatchObject({ model: 'fake307/a', doing: 'waiting', note: 'a chat is answering' }));
    expect(hooks.freed).toEqual(['a']);
    expect(row(m, 1)).toMatchObject({ model: 'fake307/large', doing: 'writing' });
    done();
    await vi.waitFor(() => expect(hooks.calls.filter((c) => c.model === 'a')).toHaveLength(2));
    expect(hooks.calls.filter((c) => c.model === 'large')).toHaveLength(1);
    hooks.hang.clear();
    await vi.waitFor(() => expect(m.getBench().status).toBe('done'), 5000);
  });

  it('a chat whose model needs the whole machine stops the T4 too', async () => {
    hooks.hang.add('large').add('a');
    const m = await start();
    await vi.waitFor(() => expect(hooks.calls).toHaveLength(2));
    const { holdHost, holdHostShared } = await import('../src/engine/run.js');
    const { gpuHostOf } = await import('../src/api/providers.js');
    const key = gpuHostOf({ preset: 'ollama', base_url: 'http://fake307.invalid' });
    const test = await holdHostShared(key);
    const done = personBegins();
    const chat = holdHost(key, { label: 'Chat' });
    await vi.waitFor(() => expect(row(m, 1)).toMatchObject({ model: 'fake307/large', doing: 'waiting' }), 5000);
    expect(hooks.freed.sort()).toEqual(['a', 'large']);
    test();
    (await chat)();
    done();
    hooks.hang.clear();
    await vi.waitFor(() => expect(m.getBench().status).toBe('done'), 5000);
  });

  it('Skip ends one card only; Pause stops both, and Continue does only what is left', async () => {
    hooks.hang.add('large').add('a').add('b');
    const m = await start();
    await vi.waitFor(() => expect(hooks.calls).toHaveLength(2));
    m.skipBenchModel(0);
    await vi.waitFor(() => expect(row(m, 0)).toMatchObject({ model: 'fake307/b', doing: 'writing' }));
    expect(row(m, 1)).toMatchObject({ model: 'fake307/large', doing: 'writing' });
    m.pauseBench();
    hooks.hang.clear();
    await vi.waitFor(() => expect(m.getBench().status).toBe('paused'), 5000);
    expect(m.getBench().resume).toMatchObject({ done: ['normal|fake307/a'], cards: ['GPU-a', 'GPU-b'] });
    hooks.calls.length = 0;
    await m.continueBench(user);
    await vi.waitFor(() => expect(m.getBench().status).toBe('done'), 5000);
    expect(new Set(hooks.calls.map((c) => `${c.model} ${c.pin}`))).toEqual(new Set(['large GPU-b', 'b GPU-a', 'b GPU-b']));
    expect(m.getBench()).toMatchObject({ done: 3, total: 3 });
  });
});
