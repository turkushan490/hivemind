// R348: the best model for the work on the cards as they are NOW: reading counts, each card has its own speed, and a model
// that pushes out one in use starts later.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { BUSY_WAIT_MS, type Candidate, type CardNow, type PickCase, pickModel, pickWork, rowsFor, seat, WORKS } from '@hivemind/shared';
import { choiceLine } from '../src/agent/bestModel.js';
import { testApp } from './helpers.js';

const GB = 1024 ** 3;
const right = (pct: number): PickCase[] => Array.from({ length: 20 }, (_, i) => ({ ok: i < pct / 5, level: 'normal' }));
const m = (id: string, pct: number, tps: number, x: Partial<Candidate> = {}): Candidate => ({ id: `o/${id}-uncensored`, cases: right(pct), tps, loadMs: 1000, ...x });
const SCALE = { 'RTX 3080': { tps: 180, read: 8000 }, 'Tesla T4': { tps: 60, read: 2000 }, CPU: { tps: 18, read: 300 } };
const cards = (a: Partial<CardNow> = {}, b: Partial<CardNow> = {}): CardNow[] => [
  { label: 'RTX 3080', total: 10 * GB, free: 9.4 * GB, models: [], ...a },
  { label: 'Tesla T4', total: 16 * GB, free: 15.8 * GB, models: [], ...b },
];
const small = (x: Partial<Candidate> = {}) => m('small', 100, 90, { read: 6000, card: 'RTX 3080', size: 5e9, ...x });
const big = (x: Partial<Candidate> = {}) => m('big', 100, 45, { read: 400, card: 'Tesla T4', size: 12e9, ...x });

describe('R348: the time of the whole task', () => {
  it('reading counts: the faster writer that reads slowly loses; a long turn counts as long', () => {
    const list = [m('writer', 100, 60, { read: 100 }), m('reader', 100, 50, { read: 3000 })];
    expect(pickModel('agent', 'normal', list)!.id).toBe('o/reader-uncensored');
    const two = [m('writer', 100, 60, { read: 1000 }), m('reader', 100, 50, { read: 3000 })];
    expect(pickWork('chat', 'normal', two)!.id).toBe('o/writer-uncensored');
    expect(pickWork('chat', 'normal', two, undefined, 30_000)!.id).toBe('o/reader-uncensored');
  });
  it('no reading speed known: a guess, never no time at all', () => {
    const [r] = rowsFor('agent', 'normal', [m('a', 100, 50)]);
    expect(r.ms).toBe(1000 + (WORKS.agent.reads.normal / 500 + WORKS.agent.tokens.normal / 50) * 1000);
  });
});

describe('R348: the card it gets now', () => {
  it('measured there first, else scaled by the two cards; a load is never faster than the disk', () => {
    const full = cards({ free: 1 * GB });
    expect(seat(small(), cards(), SCALE)).toMatchObject({ card: 'RTX 3080', tps: 90, read: 6000, loadMs: 6250 });
    expect(seat(small({ speeds: { 'Tesla T4': { tps: 25, read: 700 } } }), full, SCALE)).toMatchObject({ card: 'Tesla T4', tps: 25, read: 700, busy: 'RTX 3080' });
    expect(seat(small(), full, SCALE)).toMatchObject({ card: 'Tesla T4', tps: 30, read: 1500 });
    // Tested on the slow card, and the fast one has room.
    expect(seat(small({ card: 'Tesla T4', tps: 20, read: 500 }), cards(), SCALE)).toMatchObject({ card: 'RTX 3080', tps: 60, read: 2000 });
  });
  it('larger than every card: the speed it was measured with while that room is there, slower with less', () => {
    const huge = m('huge', 100, 35, { read: 100, card: 'Tesla T4', size: 30e9 });
    expect(seat(huge, cards(), SCALE)).toMatchObject({ card: 'Tesla T4', tps: 35 });
    const less = seat(huge, cards({ free: 0 }, { free: 10 * GB }), SCALE);
    expect(less.card).toBe('Tesla T4 + CPU');
    expect(less.tps).toBeLessThan(25);
    expect(seat(huge, cards({ free: 0 }, { free: 1 * GB }), SCALE).card).toBe('CPU');
  });
  it('no cards known: as measured; never measured: not known', () => {
    expect(seat(small(), [], SCALE)).toEqual(small());
    expect(seat(small({ tps: null }), cards(), SCALE).tps).toBeNull();
  });
  it('a busy card: what is loaded or fits beside it needs no wait, what pushes a model out does', () => {
    const used = cards({ free: 0 }, { busy: true, models: [{ id: 'x', bytes: 14 * GB }] });
    expect(seat(small(), used, SCALE)).toMatchObject({ waitMs: BUSY_WAIT_MS, busy: 'Tesla T4' });
    expect(seat(small(), cards({ free: 0 }, { busy: true, models: [{ id: 'x', bytes: 4 * GB }] }), SCALE).waitMs).toBeUndefined();
    const own = seat(big({ id: 'x' }), used, SCALE);
    expect(own).toMatchObject({ loaded: true, card: 'Tesla T4' });
    expect(own.waitMs).toBeUndefined();
    // The router goes to the card that is not answering.
    expect(seat(small(), cards({ busy: true }), SCALE)).toMatchObject({ card: 'Tesla T4', busy: 'RTX 3080' });
  });
});

describe('R348: who does it', () => {
  const pick = (now: CardNow[], ...list: Candidate[]) => pickWork('agent', 'normal', list.map((c) => seat(c, now, SCALE)))!;
  it('both free: the fast card; the fast card taken: the other model, and the line says why', () => {
    const slowHere = small({ speeds: { 'Tesla T4': { tps: 20, read: 500 } } });
    const free = pick(cards(), slowHere, big());
    expect([free.id, free.busy]).toEqual(['o/small-uncensored', undefined]);
    const p = pick(cards({ free: 0 }), slowHere, big());
    expect(p.id).toBe('o/big-uncensored');
    expect(choiceLine({ ...p, slower: undefined })).toBe('🏅 big-uncensored for normal agent work: 100%, 45 tokens/s on the Tesla T4, the RTX 3080 is busy');
  });
  it('equally good: the one that starts soonest; a clearly better one still wins, and says that its card is busy', () => {
    const used = cards({ free: 0 }, { busy: true, models: [{ id: 'o/there-uncensored', bytes: 14 * GB }] });
    const there = (pct: number) => m('there', pct, 30, { read: 300, card: 'Tesla T4', size: 12e9 });
    expect(pick(used, big(), there(100)).id).toBe('o/there-uncensored');
    const p = pick(used, big(), there(80));
    expect(p.id).toBe('o/big-uncensored');
    expect(p.why).toContain('45 tokens/s on the Tesla T4 (busy now)');
  });
});

describe('R348: in the server', () => {
  let deps: typeof import('../src/agent/chatAgentDeps.js');
  let drawing = false;
  const routes = (used: boolean) => [
    { option: 1, name: 'GPU 0 (NVIDIA GeForce RTX 3080)', cpu: false, uuid: 'GPU-r348a', free_mb: 9600, inflight: 0, models: [] },
    { option: 2, name: 'GPU 1 (Tesla T4)', cpu: false, uuid: 'GPU-r348b', free_mb: 16_000, inflight: used ? 1 : 0, models: used ? [{ name: 'other:30b', size: 14 * GB, size_vram: 14 * GB }] : [] },
  ];
  let used = false;
  beforeAll(async () => {
    const { db } = await testApp('r348', [['u1', 'admin']]);
    const add = db.prepare('INSERT OR REPLACE INTO providers (id, preset, kind, name, base_url, local) VALUES (?, ?, ?, ?, ?, 1)');
    for (const n of [1, 2, 3]) add.run(`s${n}`, 'ollama', 'ollama', `S${n}`, `http://cards${n}.test:11434`);
    add.run('comfy', 'comfyui', 'comfyui', 'ComfyUI', 'http://comfy.test:8188');
    const json = (v: unknown) => new Response(JSON.stringify(v), { headers: { 'content-type': 'application/json' } });
    const sizes = { 'sees-uncensored:8b': 5e9, 'blind-uncensored:8b': 5e9 };
    vi.stubGlobal('fetch', async (url: string) => {
      const u = String(url);
      if (u.endsWith('/router/status')) return json({ routes: routes(used) });
      if (u.endsWith('/queue')) return json({ queue_running: drawing ? [[1]] : [], queue_pending: [] });
      if (u.endsWith('/system_stats')) return json({ devices: [{ name: 'cuda:0 NVIDIA GeForce RTX 3080 : cudaMallocAsync', vram_free: 1 }] });
      if (u.endsWith('/api/tags')) return json({ models: Object.entries(sizes).map(([name, size]) => ({ name, model: name, size, details: {}, capabilities: ['completion', 'tools', ...(name.startsWith('sees') ? ['vision'] : [])] })) });
      if (u.endsWith('/api/show')) return json({ details: {}, model_info: {}, capabilities: ['completion', 'tools'] });
      return new Response('not found', { status: 404 });
    });
    const score = (pct: number) => ({ pct, ms: 1, note: '', sample: '', cases: right(pct) });
    const result = (n: number, name: string, tps: number, vision: number) => ({ v: 2, model: `s${n}/${name}`, at: '2026-12-28T06:00:00.000Z', difficulty: 'normal', loadMs: 9000, firstMs: 1, tps, readTps: 6000, totalMs: 1, pct: 100, sizeBytes: 5e9, ranOn: { kind: 'gpu', label: 'RTX 3080', gpuPct: 100 }, scores: { agent: score(100), tools: score(100), vision: score(vision) } });
    const { setSetting } = await import('../src/db/index.js');
    setSetting('models.bench', JSON.stringify({ status: 'done', results: [1, 2, 3].flatMap((n) => [result(n, 'sees-uncensored:8b', 25, 100), result(n, 'blind-uncensored:8b', 120, 0)]), skipped: [] }));
    setSetting('models.bench.cards', JSON.stringify({ key: 'k', at: '', models: [], cards: Object.entries(SCALE).map(([label, s]) => ({ uuid: label, label, ...s })) }));
    deps = await import('../src/agent/chatAgentDeps.js');
    const { getChatModelSettings, setChatModelSettings } = await import('../src/agent/chatModelSettings.js');
    const s = getChatModelSettings('u1');
    setChatModelSettings('u1', { ...s, images: { ...s.images, providerId: 'comfy' } });
  });
  afterAll(() => vi.unstubAllGlobals());

  const row = async (n: number) => (await deps.bestForWork('u1', 'agent', 'normal')).rows.find((r) => r.id === `s${n}/blind-uncensored:8b`)!;
  it('the router and ComfyUI say which card it gets', async () => {
    expect(await row(1)).toMatchObject({ card: 'RTX 3080', tps: 120 });
  });
  it('a picture: the blind one with a reader only when it pays', async () => {
    const p = (await deps.defaultChatDeps().benchPick!('u1', 'chat', 's1/sees-uncensored:8b', undefined, true, { work: 'agent', level: 'normal', sees: true }))!;
    expect(p.model).toContain('/blind-uncensored:8b');
    const w = (id: string, score: number, ms: number) => ({ id, known: true, row: { id, score, sure: score, done: 20, units: 20, ms } }) as never;
    expect(deps.readerPays(w('a', 100, 100), w('b', 100, 45), w('e', 100, 10))).toBe(false);
    expect(deps.readerPays(w('a', 100, 100), w('b', 100, 35), w('e', 100, 10))).toBe(true);
    expect(deps.readerPays(w('a', 80, 100), w('b', 100, 500), w('e', 100, 10))).toBe(true);
    expect(deps.readerPays(w('a', 100, 100), w('b', 100, 1), w('e', 20, 10))).toBe(false);
  });
  it('ComfyUI draws: its card is taken; a model in use on the other one: a wait', async () => {
    drawing = used = true;
    vi.useFakeTimers({ now: Date.now() + 60_000, toFake: ['Date'] });
    try {
      expect(await row(2)).toMatchObject({ card: 'Tesla T4', tps: 40, busy: 'Tesla T4', waitMs: BUSY_WAIT_MS });
    } finally {
      vi.useRealTimers();
    }
  });
});
