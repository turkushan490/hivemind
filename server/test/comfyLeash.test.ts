import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { testApp } from './helpers.js';

/** Rollout R3b: an idle ComfyUI is told to unload its models after the set minutes, once per idle stretch. */

let db: Awaited<ReturnType<typeof testApp>>['db'];
let app: Awaited<ReturnType<typeof testApp>>['app'];
let leash: typeof import('../src/services/comfyLeash.js');
let busy = false;
const frees: string[] = [];
let t4Busy = false;

beforeAll(async () => {
  ({ app, db } = await testApp('comfyleash', [['a1', 'admin']]));
  leash = await import('../src/services/comfyLeash.js');
  db.prepare("INSERT INTO providers (id, preset, kind, name, base_url, local) VALUES ('comfy', 'comfyui', 'comfyui', 'ComfyUI', 'http://gpu.test:8188', 1)").run();
  vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === 'http://gpu.test:8188/queue') return Response.json({ queue_running: busy ? [[1]] : [], queue_pending: [] });
    if (url === 'http://gpu.test:8188/free' && init?.method === 'POST') {
      frees.push(url);
      return Response.json({});
    }
    if (url === 'http://gpu.test:11434/router/status')
      return Response.json({ routes: [
        { option: 1, name: 'GPU 0 (RTX 3080)', cpu: false, uuid: 'a', free_mb: 900, inflight: 0, models: [] },
        { option: 2, name: 'GPU 1 (Tesla T4)', cpu: false, uuid: 'b', free_mb: 9000, inflight: t4Busy ? 1 : 0, models: [{ name: 'x', size: 5, size_vram: 5 }] },
      ] });
    return new Response('not found', { status: 404 });
  });
});
afterAll(() => {
  vi.unstubAllGlobals();
  return app?.close();
});

describe('ComfyUI on a leash', () => {
  it('waits while busy, frees after the idle minutes, once', async () => {
    leash.setComfyIdleFreeMin(3);
    const t0 = 1_000_000;
    busy = true;
    expect(await leash.comfyLeashTick(t0)).toEqual([]);
    busy = false;
    expect(await leash.comfyLeashTick(t0 + 60_000)).toEqual([]); // idle 1 min
    expect(await leash.comfyLeashTick(t0 + 4 * 60_000)).toEqual(['comfy']); // idle 3+ min: freed
    expect(await leash.comfyLeashTick(t0 + 10 * 60_000)).toEqual([]); // already freed this idle stretch
    expect(frees.length).toBe(1);
    busy = true;
    await leash.comfyLeashTick(t0 + 11 * 60_000); // a new picture: free again after the next idle stretch
    busy = false;
    await leash.comfyLeashTick(t0 + 12 * 60_000);
    expect(await leash.comfyLeashTick(t0 + 16 * 60_000)).toEqual(['comfy']);
  });

  it('R221: a chat model answering on the slower card gets the card after 10 s', async () => {
    db.prepare("INSERT INTO providers (id, preset, kind, name, base_url, local) VALUES ('oll', 'ollama', 'ollama', 'Ollama', 'http://gpu.test:11434', 1)").run();
    leash.setComfyIdleFreeMin(3);
    const t0 = 50_000_000;
    busy = true;
    t4Busy = true;
    expect(await leash.comfyLeashTick(t0)).toEqual([]); // a running picture is never cut off
    busy = false;
    expect(await leash.comfyLeashTick(t0 + 5_000)).toEqual([]);
    expect(await leash.comfyLeashTick(t0 + 10_000)).toEqual(['comfy']);
    expect(await leash.comfyLeashTick(t0 + 15_000)).toEqual([]);
  });

  it('R336: between the pictures of a series the card stays with ComfyUI', async () => {
    const t0 = 80_000_000;
    for (const at of [0, 60_000]) {
      busy = true;
      await leash.comfyLeashTick(t0 + at);
      busy = false;
      expect(await leash.comfyLeashTick(t0 + at + 40_000)).toEqual(at ? [] : ['comfy']); // one picture alone: at once
    }
    expect(await leash.comfyLeashTick(t0 + 130_000)).toEqual([]);
    expect(await leash.comfyLeashTick(t0 + 140_000)).toEqual(['comfy']); // 80 s after the last picture
  });

  it('R221: what counts as wanted', () => {
    const r = (cpu: boolean, isBusy: boolean, vramBytes: number) => ({ option: 1, name: 'x', cpu, busy: isBusy, models: [{ model: 'm', sizeBytes: 100, vramBytes }] });
    const w = (...routes: ReturnType<typeof r>[]) => leash.firstCardWanted({ idleMove: true, moves: [], routes });
    expect(w(r(false, true, 100), r(false, false, 100))).toBe(false); // whole on the first card
    expect(w(r(false, true, 60))).toBe(true); // half on the processor
    expect(w(r(false, false, 100), r(false, true, 100))).toBe(true); // on the second card
    expect(w(r(false, false, 100), r(true, true, 0))).toBe(false); // the small helpers belong on the processor
    expect(w(r(false, false, 100), { ...r(false, true, 0), models: [] })).toBe(true); // R335: still loading on the second card
    expect(leash.firstCardWanted(null)).toBe(false);
  });

  it('0 minutes = off', async () => {
    leash.setComfyIdleFreeMin(0);
    expect(await leash.comfyLeashTick(9_000_000_000)).toEqual([]);
  });
});
