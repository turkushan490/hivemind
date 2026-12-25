import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { laneWithRoom, retryOnGpu } from '../src/services/gpuFallback.js';
import { isFellToCpu, resetGpuPriority } from '../src/services/gpuPriority.js';
import { gpuFull, ollamaAdapter, setGpuRetryTiming } from '../src/providers/ollama.js';

const GB = 1024 ** 3;
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });
const OOM = 'llama-server process has terminated: exit status 1: cudaMalloc failed: out of memory';
const line = (v: unknown) => `${JSON.stringify(v)}\n`;

/**
 * A fake ollama-gpu-router with two cards. A call without a pin goes to the card the router picks (`pick`); a call
 * that does not fit there fails with out of memory. A num_gpu 0 call runs on the CPU and streams slowly (thinking
 * first) until it is stopped.
 */
function fakeRouter() {
  const st = {
    cards: [
      { uuid: 'GPU-a', name: 'GPU 0 (NVIDIA GeForce RTX 3080)', free: 1 * GB },
      { uuid: 'GPU-b', name: 'GPU 1 (Tesla T4)', free: 15.8 * GB },
    ],
    pick: 'GPU-a',
    size: 6.1 * GB,
    chats: [] as { route?: string; numGpu?: number }[],
    unloads: [] as { model: string; route?: string }[],
    cpuStopped: false,
  };
  const fits = (uuid: string) => (st.cards.find((c) => c.uuid === uuid)?.free ?? 0) >= st.size * 1.15;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const u = String(url);
    const route = (init?.headers as Record<string, string> | undefined)?.['X-Ollama-Route'];
    if (u.endsWith('/router/status'))
      return json({ routes: [...st.cards.map((c, i) => ({ option: i + 1, name: c.name, cpu: false, uuid: c.uuid, free_mb: Math.round(c.free / 1024 / 1024), inflight: 0, models: [] })), { option: 3, name: 'CPU', cpu: true, free_mb: -1, inflight: 0 }] });
    if (u.endsWith('/api/ps')) return json({ models: [] });
    if (u.endsWith('/api/tags')) return json({ models: [{ name: 'talk:8b', size: st.size }] });
    const body = JSON.parse(String(init?.body ?? '{}'));
    if (u.endsWith('/api/generate') && body.keep_alive === 0) {
      st.unloads.push({ model: body.model, ...(route && { route }) });
      return json({ done: true });
    }
    if (u.endsWith('/api/chat')) {
      st.chats.push({ ...(route && { route }), ...(body.options?.num_gpu !== undefined && { numGpu: body.options.num_gpu }) });
      if (body.options?.num_gpu === 0) {
        const signal = init?.signal;
        const stream = new ReadableStream({
          start(ctl) {
            ctl.enqueue(new TextEncoder().encode(line({ message: { thinking: 'hmm' } })));
            signal?.addEventListener('abort', () => {
              st.cpuStopped = true;
              ctl.error(new DOMException('aborted', 'AbortError'));
            });
          },
        });
        return new Response(stream);
      }
      const card = route ?? st.pick;
      if (!fits(card)) return json({ error: OOM }, 500);
      return new Response(line({ message: { content: `hi from ${card}` } }) + line({ done: true }));
    }
    return new Response('not found', { status: 404 });
  });
  return st;
}

beforeEach(() => {
  resetGpuPriority();
  setGpuRetryTiming({ waits: [1, 1, 1], watchMs: 50 });
});
afterEach(() => {
  setGpuRetryTiming({});
  vi.unstubAllGlobals();
});

const run = async (base: string, signal = new AbortController().signal) => {
  const a = ollamaAdapter({ id: 'ollama', kind: 'ollama', preset: 'ollama', baseUrl: base });
  const out: { type: string; text?: string }[] = [];
  for await (const c of a.stream({ model: 'talk:8b', messages: [{ role: 'user', content: 'x' }] }, signal)) out.push(c as { type: string; text?: string });
  return out;
};

describe('R188b: a full card is never straight to the processor', () => {
  it('the case of 2026-12-25: 3080 full (a 3D job), T4 empty → the call goes to the T4, not the processor', async () => {
    const st = fakeRouter();
    const out = await run('http://router-1.test:11434');
    expect(out).toContainEqual({ type: 'note', text: 'The RTX 3080 was full: using the Tesla T4' });
    expect(out).toContainEqual({ type: 'token', text: 'hi from GPU-b' });
    // Never num_gpu 0.
    expect(st.chats.some((c) => c.numGpu === 0)).toBe(false);
    expect(st.chats.map((c) => c.route)).toEqual([undefined, 'GPU-b']);
  });

  it('every card full, then a card frees up before any text: the processor call is stopped and started again on the card', async () => {
    const st = fakeRouter();
    st.cards[1].free = 1 * GB;
    const base = 'http://router-2.test:11434';
    const p = run(base);
    // Give it time to fall to the processor, then the T4 frees up (the router status is cached for 2 s).
    await new Promise((r) => setTimeout(r, 300));
    expect(isFellToCpu(base, 'talk:8b')).toBe(true);
    st.cards[1].free = 15.8 * GB;
    const out = await p;
    expect(st.cpuStopped).toBe(true);
    expect(out.some((c) => c.type === 'note' && /^No graphics card had room for talk:8b/.test(c.text ?? ''))).toBe(true);
    expect(out).toContainEqual({ type: 'note', text: 'A card has room again: moved talk:8b from the processor to the Tesla T4 and started again there' });
    expect(out).toContainEqual({ type: 'token', text: 'hi from GPU-b' });
    // The processor copy is unloaded on the CPU route, so the next call goes to a card.
    expect(st.unloads).toContainEqual({ model: 'talk:8b', route: 'cpu' });
    expect(isFellToCpu(base, 'talk:8b')).toBe(false);
  }, 15_000);
});

describe('R188b: the GPU watcher moves a model that is fully on the processor only because the cards were full', () => {
  it('fully on the processor: left alone, unless it belongs on a card', async () => {
    const { movable } = await import('../src/services/gpuWatcher.js');
    const m = { model: 'talk:8b', sizeBytes: 6 * GB, vramBytes: 0 };
    const g = { free: 15 * GB, total: 16 * GB };
    expect(movable(m, g)).toBeUndefined();
    expect(movable(m, g, true)).toEqual({ cpuPct: 100, onOther: 0 });
    // Does not fit on the card now: stays.
    expect(movable(m, { free: 2 * GB, total: 16 * GB }, true)).toBeUndefined();
  });
});

describe('retryOnGpu (fakes)', () => {
  const ok = () => new Response('{}');
  const full = () => new Response(JSON.stringify({ error: OOM }), { status: 500 });
  const sleep = async () => {};
  it('a plain Ollama: makes room, waits and loads on the card the second time', async () => {
    let n = 0;
    let rooms = 0;
    const r = await retryOnGpu(
      { chat: async () => (++n < 2 ? full() : ok()), lanes: async () => undefined, sizeBytes: async () => 4 * GB, makeRoom: async () => (rooms++, ['Unloaded old:4b: unused for 5 min, needed for a chat']), isFull: gpuFull, sleep },
      new AbortController().signal,
    );
    expect(r.res?.ok).toBe(true);
    expect(rooms).toBe(2);
    expect(r.notes[0]).toMatch(/^Unloaded old:4b/);
  });
  it('nothing fits within the tries: no answer (then the processor)', async () => {
    let n = 0;
    const r = await retryOnGpu({ chat: async () => (n++, full()), lanes: async () => [{ uuid: 'a', name: 'RTX 3080', freeBytes: GB }], sizeBytes: async () => 6 * GB, makeRoom: async () => [], isFull: gpuFull, sleep }, new AbortController().signal);
    expect(r.res).toBeUndefined();
    expect(n).toBe(3);
  });
  it('another error than "full" goes back as it was', async () => {
    const r = await retryOnGpu({ chat: async () => new Response('bad template', { status: 500 }), lanes: async () => undefined, sizeBytes: async () => undefined, makeRoom: async () => [], isFull: gpuFull, sleep }, new AbortController().signal);
    expect(r.res?.status).toBe(500);
    expect(await r.res!.text()).toBe('bad template');
  });
  it('laneWithRoom needs the whole model plus room for its context', () => {
    expect(laneWithRoom([{ uuid: 'a', name: 'x', freeBytes: 7 * GB }], 6.1 * GB)).toBeUndefined();
    expect(laneWithRoom([{ uuid: 'a', name: 'x', freeBytes: 9 * GB }], 6.1 * GB)?.uuid).toBe('a');
    expect(laneWithRoom([{ uuid: 'a', name: 'x', freeBytes: 9 * GB }], undefined)).toBeUndefined();
  });
});
