// R307: one list for all graphics cards: who takes what, a chat on one card, pause and resume.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FINISHED, pickNext, type Kind, type QueueNow, type Size } from '../src/agent/benchQueue.js';
import type { Benchmark } from '../src/agent/modelBench.js';
import { personBegins, resetPerson } from '../src/services/personFirst.js';

const G = 1024 ** 3;
const cards = [
  { uuid: 'GPU-a', label: 'RTX 3080', bytes: 10 * G },
  { uuid: 'GPU-b', label: 'Tesla T4', bytes: 16 * G },
];
const sizes: Record<string, Size> = { small: { bytes: 5 * G }, mid: { bytes: 13 * G }, huge: { bytes: 30 * G }, desk: { other: 'cpu' }, bird: { other: 'colibri' }, lm: { other: 'gpu' }, odd: {} };
const now = (o: Partial<QueueNow> = {}): QueueNow => ({ cards, size: (m) => sizes[m], running: new Map(), ...o });
const on = (...l: [number, Kind][]) => now({ running: new Map(l) });

describe('the shared list', () => {
  it('a card takes the next model that fits on it; the fastest card that holds a model tests it', () => {
    expect(pickNext(0, ['mid', 'small'], now())).toEqual({ model: 'small', place: { kind: 'card', route: 'GPU-a' } });
    expect(pickNext(1, ['small', 'mid'], now())).toMatchObject({ model: 'mid', place: { route: 'GPU-b' } });
    expect(pickNext(1, ['small'], on([0, 'card']))).toEqual({ why: 'waits for the long texts and speed tests of the faster card' });
  });
  it('R308: what fits on no card goes to the largest one with the CPU, and never holds up the other', () => {
    expect(pickNext(1, ['huge'], on([0, 'card']))).toEqual({ model: 'huge', place: { kind: 'part', route: 'GPU-b' } });
    expect(pickNext(0, ['small'], on([1, 'part']))).toMatchObject({ model: 'small' });
    expect(pickNext(0, ['mid', 'huge', 'bird'], on([1, 'part']))).toEqual({ why: FINISHED });
    expect(pickNext(1, ['desk'], now())).toEqual({ model: 'desk', place: { kind: 'part' } });
    expect(pickNext(1, ['bird'], now())).toEqual({ model: 'bird', place: { kind: 'part', route: 'GPU-b' } });
    expect(pickNext(1, ['odd'], now())).toEqual({ model: 'odd', place: { kind: 'part', route: 'GPU-b' } });
  });
  it('a server that chooses its own cards comes last and alone', () => {
    expect(pickNext(1, ['lm', 'small'], now())).toHaveProperty('why');
    expect(pickNext(0, ['lm'], on([1, 'part']))).toEqual({ why: FINISHED });
    expect(pickNext(0, ['lm'], now())).toEqual({ model: 'lm', place: { kind: 'all' } });
    expect(pickNext(1, ['small'], on([0, 'all']))).toEqual({ why: 'the model tested now uses all cards' });
  });
});

const hooks = vi.hoisted(() => ({ calls: [] as { model: string; pin?: string; ctx?: number }[], hang: new Set<string>(), freed: [] as string[], models: [] as [string, number][], slow: { 'GPU-b': 2, cpu: 20 } as Record<string, number>, reads: false }));
const ALL: [string, number][] = [['large', 9e9], ['a', 1e9], ['b', 1e9]];
vi.mock('../src/agent/chatAgentDeps.js', async (orig) => ({
  ...(await orig<typeof import('../src/agent/chatAgentDeps.js')>()),
  streamModel: async function* (_uid: string, model: string, req: { numCtx?: number }, signal: AbortSignal) {
    const { gpuPinFor } = await import('../src/services/modelUse.js');
    const { ctxText } = await import('../src/agent/benchCtx.js');
    hooks.calls.push({ model: model.split('/')[1], pin: gpuPinFor(model.split('/')[1]), ctx: req.numCtx });
    const long = req.numCtx && ctxText(req.numCtx).expected.map((x, i) => `${i + 1}. ${x}`).join('\n');
    yield { type: 'token', text: long || 'x' };
    while (hooks.hang.has(model.split('/')[1]) && !signal.aborted) await new Promise((r) => setTimeout(r, 5));
    if (signal.aborted) throw new Error('aborted');
    const pin = gpuPinFor(model.split('/')[1]);
    yield { type: 'done', outputTokens: 4, genMs: 400 * (hooks.slow[pin ?? ''] ?? 1), ...(hooks.reads && { inputTokens: (req.numCtx ?? 0) / 4, readMs: 1000 }) };
  },
  freeGpu: async (_u: string, m: string) => (hooks.freed.push(m.split('/')[1]), true),
}));
vi.mock('../src/api/providers.js', async (orig) => ({
  ...(await orig<typeof import('../src/api/providers.js')>()),
  usableRows: () => [{ id: 'fake307', name: 'Fake', local: 1, preset: 'ollama', kind: 'ollama', cpu_only: 0, enabled: 1, base_url: 'http://fake307.invalid' }],
  allowedModelsOf: async () => hooks.models.map(([model, sizeBytes]) => ({ model, sizeBytes, modifiedAt: '2026-12-01' })),
}));
vi.mock('../src/engines/localEngine.js', async (orig) => ({ ...(await orig<typeof import('../src/engines/localEngine.js')>()), gpuDriver: async () => 'd', smiOutput: async () => '0, GPU-a, 10240, 1, 40, 16, RTX 3080\n1, GPU-b, 16384, 1, 40, 8, Tesla T4' }));
vi.mock('../src/services/routerStatus.js', async (orig) => ({
  ...(await orig<typeof import('../src/services/routerStatus.js')>()),
  routerStatus: async () => ({ idleMove: true, moves: [], routes: [{ option: 0, name: 'GPU 0 (NVIDIA GeForce RTX 3080)', cpu: false, uuid: 'GPU-a', busy: false, models: [] }, { option: 1, name: 'GPU 1 (Tesla T4)', cpu: false, uuid: 'GPU-b', busy: false, models: [] }, { option: 2, name: 'CPU', cpu: true, busy: false, models: [] }] }),
}));
vi.mock('../src/services/modelTypeTags.js', async (orig) => ({ ...(await orig<typeof import('../src/services/modelTypeTags.js')>()), onlineInfo: () => ({}), typeTagsOf: () => [] }));
vi.mock('../src/api/chats.js', () => ({ runningTurns: () => 0 }));

describe('a run over two cards', () => {
  const user = { id: 'u307', username: 'bench307', role: 'admin' } as never;
  const start = async (models = ALL, benchmarks: Benchmark[] = ['instructions'], known = true, gpus?: string[]) => {
    const { db } = await import('../src/db/index.js');
    db.prepare("INSERT OR IGNORE INTO users (id, username, pw_hash, role) VALUES ('u307', 'bench307', 'x', 'admin')").run();
    const m = await import('../src/agent/modelBench.js');
    m.stopBench();
    await vi.waitFor(() => expect(m.getBench().status).not.toBe('running'));
    hooks.calls.length = hooks.freed.length = 0;
    m.benchTiming.quietMs = 10;
    hooks.models = models;
    const { setSetting } = await import('../src/db/index.js');
    if (known) setSetting('models.bench.cards', JSON.stringify({ key: 'd|', at: '', models: [], cards: [{ uuid: 'GPU-a' }, { uuid: 'GPU-b' }] }));
    (await import('../src/api/providers.js')).forgetModels('fake307');
    for (const [x] of [...ALL, ['mid']]) m.forgetBenchModel(`fake307/${x}`);
    resetPerson(0);
    // 9 GB + 16K of context (3.7 GB) = 12.7 GB: only on the T4.
    if (!known) setSetting('models.bench.cards', '');
    await m.startBench(user, { benchmarks, ...(gpus && { gpus }) });
    return m;
  };
  const row = (m: Awaited<ReturnType<typeof start>>, lane: number) => m.benchLive().lanes.find((l) => l.lane === lane);
  afterEach(() => (hooks.hang.clear(), resetPerson()));

  it('the 3080 does the small ones while the T4 does the large one, then says why it is idle', async () => {
    hooks.hang.add('large');
    const m = await start();
    await vi.waitFor(() => expect(row(m, 0)).toMatchObject({ model: '', gpuName: 'RTX 3080', note: FINISHED }), 5000);
    expect(hooks.freed).toContain('b'); // R308: its last model leaves it at once
    await vi.waitFor(() => expect(row(m, 1)).toMatchObject({ model: 'fake307/large', gpuName: 'Tesla T4', doing: 'writing' }));
    expect(m.getBench()).toMatchObject({ done: 2, total: 3 });
    hooks.hang.clear();
    await vi.waitFor(() => expect(m.getBench().status).toBe('done'), 5000);
    expect(new Set(hooks.calls.map((c) => `${c.model} ${c.pin}`))).toEqual(new Set(['large GPU-b', 'a GPU-a', 'b GPU-a', 'a GPU-b', 'b GPU-b', 'large cpu', 'a cpu', 'b cpu'])); // R311: the T4 only measures their speed
    expect(m.getBench().results.find((r) => r.model === 'fake307/a')).toMatchObject({ tps: 10, ranOn: { label: 'RTX 3080' }, speeds: { 'Tesla T4': { tps: 5 }, CPU: { tps: 0.5 } } });
    const large = m.getBench().results.find((r) => r.model === 'fake307/large')!;
    expect(large.beside).toEqual(expect.arrayContaining(['a on RTX 3080', 'b on RTX 3080']));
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
    expect(new Set(hooks.calls.map((c) => `${c.model} ${c.pin}`))).toEqual(new Set(['large GPU-b', 'b GPU-a', 'b GPU-b', 'b cpu', 'large cpu']));
    expect(m.getBench()).toMatchObject({ done: 3, total: 3 });
  });

  it('R308: a text length that does not fit on the 3080 is a small job for the T4, in one result; the 3080 goes on', async () => {
    // 5 GB: with 32K of context on the 3080, with 64K only on the T4.
    const m = await start([['mid', 5e9], ['a', 1e9]], ['long']);
    await vi.waitFor(() => expect(m.getBench().status).toBe('done'), 5000);
    expect(hooks.calls.filter((c) => c.model === 'mid').map((c) => [c.ctx, c.pin])).toEqual(expect.arrayContaining([[4096, 'GPU-a'], [16384, 'GPU-a'], [32768, 'GPU-a'], [65536, 'GPU-b']]));
    expect(hooks.calls.filter((c) => c.model === 'mid' && c.ctx! > 16384)).toHaveLength(2);
    const r = m.getBench().results.find((x) => x.model === 'fake307/mid')!;
    expect(r.ctx).toMatchObject({ good: 65536 });
    expect(r.ctx!.later).toBeUndefined();
    expect(r.scores.long).toMatchObject({ pct: 100, done: 4, asked: 4 });
    expect(m.getBench()).toMatchObject({ done: 2, total: 2 });
  });

  it('R308: the cards are measured first; the fastest one tests everything it holds, the other only measures speed', async () => {
    hooks.slow = { 'GPU-a': 3, cpu: 20 };
    hooks.reads = true;
    const m = await start(ALL, ['instructions'], false);
    await vi.waitFor(() => expect(m.getBench().status).toBe('done'), 5000);
    expect(m.benchCards()).toMatchObject({ models: ['fake307/a', 'fake307/b'], left: 0, cards: [{ label: 'Tesla T4', tps: 10, read: 4096 }, { label: 'RTX 3080', tps: 3.3 }, { label: 'CPU' }] });
    const r = m.getBench().results.find((x) => x.model === 'fake307/a')!;
    expect(r).toMatchObject({ ranOn: { label: 'Tesla T4' }, speeds: { 'RTX 3080': { tps: 3.3, read: 4096 } } });
    // Nothing to test and nothing to measure: nothing starts. One speed missing: only that.
    hooks.calls.length = 0;
    delete r.speeds!['RTX 3080'];
    await m.startBench(user, { speeds: true });
    await vi.waitFor(() => expect(m.getBench().status).toBe('done'), 5000);
    expect(new Set(hooks.calls.map((c) => `${c.model} ${c.pin}`))).toEqual(new Set(['a GPU-a']));
    hooks.slow = { 'GPU-b': 2, cpu: 20 };
    hooks.reads = false;
  });

  it('R308: two ticked cards are one test per model and a speed for the other card, not the CPU', async () => {
    const m = await start([['a', 1e9]], ['instructions'], true, ['GPU-a', 'GPU-b']);
    await vi.waitFor(() => expect(m.getBench().status).toBe('done'), 5000);
    const mine = m.getBench().results.filter((x) => x.model === 'fake307/a');
    expect(mine).toHaveLength(1);
    expect(Object.keys(mine[0].speeds!)).toEqual(['Tesla T4']);
    expect(hooks.calls.some((c) => c.pin === 'cpu')).toBe(false);
  });

  it('R308: a run that goes on leaves out a model that was deleted meanwhile', async () => {
    hooks.hang.add('large').add('a');
    const m = await start();
    await vi.waitFor(() => expect(hooks.calls).toHaveLength(2));
    m.pauseBench();
    hooks.hang.clear();
    await vi.waitFor(() => expect(m.getBench().status).toBe('paused'), 5000);
    hooks.models = ALL.filter(([x]) => x !== 'b');
    (await import('../src/api/providers.js')).forgetModels('fake307');
    hooks.calls.length = 0;
    await m.continueBench(user);
    await vi.waitFor(() => expect(m.getBench().status).toBe('done'), 5000);
    expect(hooks.calls.some((c) => c.model === 'b')).toBe(false);
    expect(m.getBench().done).toBe(m.getBench().total);
  });
});
