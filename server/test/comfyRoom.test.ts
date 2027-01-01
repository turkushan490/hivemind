import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { comfyOutOfMemory, makeRoomForComfyWith, sameCard, withComfyRoom, type ComfyRoomDeps, type RouterLane } from '../src/services/comfyRoom.js';
import { currentGpuClass, enterGpuClass, gpuDecisions, modelCallStarted, noteTalk, resetGpuPriority, setGpuClock, setVoiceRelease, withGpuClass } from '../src/services/gpuPriority.js';

const GB = 1024 ** 3;
const MIN = 60_000;
let now = 2_000_000_000;
const base = 'http://router.test:11434';

/** The server on 2026-12-25: ComfyUI on the RTX 3080 (1 GB free), the T4 nearly empty; a router with both cards. */
function fakeHost(o: { free?: number; on3080: Record<string, number>; t4Free?: number }) {
  const lanes: RouterLane[] = [
    { uuid: 'GPU-a', name: 'RTX 3080', freeBytes: o.free ?? 1 * GB, models: Object.entries(o.on3080).map(([model, vramBytes]) => ({ model, vramBytes })) },
    { uuid: 'GPU-b', name: 'Tesla T4', freeBytes: o.t4Free ?? 15 * GB, models: [] },
  ];
  const log: string[] = [];
  const deps: ComfyRoomDeps = {
    card: async () => ({ name: 'cuda:0 NVIDIA GeForce RTX 3080 : cudaMallocAsync', free: o.free ?? 1 * GB }),
    ollamas: async () => [
      {
        base,
        loaded: async () => lanes.flatMap((l) => l.models),
        lanes: async () => lanes.map((l) => ({ ...l, models: [...l.models] })),
        unload: async (m, lane) => void log.push(`unload ${m} @${lane}`),
        warmOn: async (m, lane) => void log.push(`warm ${m} @${lane}`),
        pinned: (m) => m.startsWith('hivemind-desk'),
      },
    ],
  };
  return { deps, log };
}
const used = (model: string, cls?: Parameters<typeof modelCallStarted>[2]) => modelCallStarted(base, model, cls)();

beforeEach(() => {
  resetGpuPriority();
  setGpuClock(() => now);
});
afterEach(() => resetGpuPriority());

describe("R188b: makeRoomForComfy on ComfyUI's own card", () => {
  it('reads the card from ComfyUI and matches the router lane by name', () => {
    expect(sameCard('cuda:0 NVIDIA GeForce RTX 3080 : cudaMallocAsync', 'RTX 3080')).toBe(true);
    expect(sameCard('cuda:0 NVIDIA GeForce RTX 3080 : cudaMallocAsync', 'Tesla T4')).toBe(false);
  });
  it('idle models on that card go first', async () => {
    const h = fakeHost({ on3080: { 'old:4b': 4 * GB } });
    used('old:4b');
    now += 10 * MIN;
    const notes = await makeRoomForComfyWith(h.deps, 4 * GB, 'background', 'the 3D job');
    expect(h.log).toEqual(['unload old:4b @GPU-a']);
    expect(notes).toEqual(['Unloaded old:4b: unused for 10 min, needed for the 3D job']);
  });
  it('the case of 2026-12-25 while talking: the talk model on the 3080 moves to the T4 (kept loaded), the voice engine stays', async () => {
    const h = fakeHost({ on3080: { 'talk:8b': 6.1 * GB } });
    let voiceAsked = 0;
    setVoiceRelease(async () => (voiceAsked++, true));
    noteTalk('c1', 'your talk with Jarvis');
    used('talk:8b', 'conversation');
    now += 20_000;
    const notes = await makeRoomForComfyWith(h.deps, 9 * GB, 'background', 'the 3D job');
    expect(h.log).toEqual(['unload talk:8b @GPU-a', 'warm talk:8b @GPU-b']);
    expect(notes).toEqual(['Moved talk:8b to the Tesla T4, to make room on the RTX 3080 for the 3D job']);
    expect(voiceAsked).toBe(0);
    expect(gpuDecisions().length).toBe(1);
  });
  it('the same case after the talk ended: the talk model goes first, and the idle voice engine lets go', async () => {
    const h = fakeHost({ on3080: { 'talk:8b': 6.1 * GB } });
    let voiceAsked = 0;
    setVoiceRelease(async () => (voiceAsked++, true));
    used('talk:8b', 'conversation');
    now += 2 * MIN;
    const notes = await makeRoomForComfyWith(h.deps, 9 * GB, 'background', 'the 3D job');
    expect(h.log).toEqual(['unload talk:8b @GPU-a']);
    expect(notes[0]).toBe('Unloaded talk:8b: its conversation ended, needed for the 3D job');
    // 1 + 6.1 = 7.1 GB < 9 GB: the voice engine gives its memory back too.
    expect(voiceAsked).toBe(1);
    expect(notes[1]).toMatch(/^Unloaded the voice engine/);
  });
  it('background never unloads a conversation model while talking, nor one whose call runs; the voice engine stays while talking', async () => {
    const h = fakeHost({ on3080: { 'talk:8b': 6.1 * GB, 'busy:4b': 3 * GB }, t4Free: 1 * GB });
    let voiceAsked = 0;
    setVoiceRelease(async () => (voiceAsked++, true));
    used('talk:8b', 'conversation');
    const end = modelCallStarted(base, 'busy:4b');
    noteTalk('c1', 'your talk with Jarvis');
    now += 30_000;
    // Everything is "recent" and the T4 has no room: nothing may go.
    expect(await makeRoomForComfyWith(h.deps, 9 * GB, 'background')).toEqual([]);
    expect(h.log).toEqual([]);
    expect(voiceAsked).toBe(0);
    end();
  });
  it('the card has room: nothing happens', async () => {
    const h = fakeHost({ free: 9.5 * GB, on3080: { 'x:4b': 4 * GB } });
    now += 30 * MIN;
    expect(await makeRoomForComfyWith(h.deps, 9 * GB)).toEqual([]);
    expect(h.log).toEqual([]);
  });
  it('desk models stay', async () => {
    const h = fakeHost({ on3080: { 'hivemind-desk-cpu:latest': 4 * GB } });
    now += 60 * MIN;
    await makeRoomForComfyWith(h.deps, 4 * GB);
    expect(h.log).toEqual([]);
  });
});

describe('R188b: a ComfyUI out-of-memory error waits for room and tries again (bounded)', () => {
  it('makes room and tries again; the turn does not fail', async () => {
    let n = 0;
    let rooms = 0;
    const status: string[] = [];
    const r = await withComfyRoom(
      async () => {
        if (++n < 2) throw new Error('VRAM grow failed: would exceed allowed memory');
        return 'model.glb';
      },
      async () => (rooms++, ['Unloaded old:4b: unused for 5 min, needed for the 3D job']),
      { waitMs: 1, onStatus: (t) => status.push(t) },
    );
    expect(r).toBe('model.glb');
    expect(rooms).toBe(1);
    expect(status[0]).toMatch(/^ComfyUI ran out of graphics memory/);
  });
  it('gives up after the tries, and other errors go up at once', async () => {
    let n = 0;
    await expect(withComfyRoom(async () => (n++, Promise.reject(new Error('CUDA out of memory'))), async () => [], { waitMs: 1, tries: 2 })).rejects.toThrow(/out of memory/);
    expect(n).toBe(2);
    let m = 0;
    await expect(withComfyRoom(async () => (m++, Promise.reject(new Error('no such node'))), async () => [], { waitMs: 1 })).rejects.toThrow(/no such node/);
    expect(m).toBe(1);
    expect(comfyOutOfMemory('torch.OutOfMemoryError')).toBe(true);
  });
});

describe('R188b: classes', () => {
  it('a chat is watched while its page is open, background when nobody looks', async () => {
    let open = true;
    const seen: (string | undefined)[] = [];
    await (async () => {
      enterGpuClass(() => (open ? 'watched' : 'background'));
      await new Promise((r) => setTimeout(r, 1));
      seen.push(currentGpuClass());
      open = false;
      await new Promise((r) => setTimeout(r, 1));
      seen.push(currentGpuClass());
    })();
    expect(seen).toEqual(['watched', 'background']);
  });
  it("HiveBot's spoken line inside a background agent turn is conversation", async () => {
    const cls = await withGpuClass('background', () => withGpuClass('conversation', async () => currentGpuClass()));
    expect(cls).toBe('conversation');
  });
});

describe('R338: an answer being written on that card', () => {
  it('is waited for, and a stop ends the waiting', async () => {
    const h = fakeHost({ free: 1 * GB, on3080: { coder: 8 * GB }, t4Free: 1 * GB });
    const done = modelCallStarted(base, 'coder', 'background');
    const at = Date.now();
    setTimeout(done, 60);
    await makeRoomForComfyWith(h.deps, 7 * GB, 'background', 'the music', { waitMs: 5000, pollMs: 10 });
    expect(Date.now() - at).toBeGreaterThanOrEqual(50);
    const again = modelCallStarted(base, 'coder', 'background');
    const stop = AbortSignal.timeout(40);
    await makeRoomForComfyWith(h.deps, 7 * GB, 'background', 'the music', { waitMs: 60_000, pollMs: 10, signal: stop });
    again();
  });
});
