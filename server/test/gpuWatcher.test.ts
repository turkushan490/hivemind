import { beforeEach, describe, expect, it } from 'vitest';
import type { LoadedModel } from '@hivemind/shared';
import { callStarted, checkOnce, moveSettled, movable, resetGpuWatcher, type WatchTarget, type WatcherDeps } from '../src/services/gpuWatcher.js';

/** R92: a model loaded partly on the CPU moves fully onto the GPU once VRAM is free — only between requests. */

const GB = 1e9;
const BASE = 'http://ollama:11434';
const MODEL = 'hf.co/x/TwIL-8B-Abliterated:Q4_K_M';

/** A fake Ollama (/api/ps, keep_alive 0, warm) and a fake ComfyUI free-VRAM reading. */
function fake(o: { size: number; vram: number; free: number | undefined; total?: number; fitsAfter?: boolean }) {
  let ps: LoadedModel[] = [{ model: MODEL, sizeBytes: o.size, vramBytes: o.vram, contextLength: 8192, expiresAt: new Date(Date.now() + 30 * 60_000).toISOString() }];
  const calls: string[] = [];
  const target: WatchTarget = {
    base: BASE,
    hostKey: 'ollama',
    ollama: {
      loaded: async () => ps.map((m) => ({ ...m })),
      unload: async (m) => {
        calls.push(`unload ${m}`);
        ps = ps.filter((x) => x.model !== m);
      },
      warm: async (m, keep, ctx) => {
        calls.push(`warm ${m} ${keep} ${ctx}`);
        ps.push({ model: m, sizeBytes: o.size, vramBytes: o.fitsAfter === false ? o.vram : o.size, contextLength: ctx });
      },
    },
    // The T4 as ComfyUI sees it: after the reload the model's memory is used on it.
    gpu: async () => {
      if (o.free === undefined) return undefined;
      const onT4 = ps.find((m) => m.model === MODEL && m.vramBytes === o.size) ? o.size : 0;
      return { free: o.free - onT4, total: o.total ?? 16 * GB, name: 'cuda:0 Tesla T4 : cudaMallocAsync' };
    },
  };
  const logs: string[] = [];
  let lockHeld = false;
  const deps: WatcherDeps = {
    targets: async () => [target],
    enabled: () => true,
    hostBusy: () => lockHeld,
    hold: async () => {
      lockHeld = true;
      calls.push('lock');
      return () => {
        lockHeld = false;
        calls.push('unlock');
      };
    },
    log: (m) => logs.push(m),
    stepMs: 0,
  };
  return { target, deps, calls, logs, setBusy: (b: boolean) => (lockHeld = b) };
}

beforeEach(() => resetGpuWatcher());

describe('GPU watcher (R92)', () => {
  it('reloads a model partly on the CPU once it fits, under the GPU lock, with its keep_alive and context', async () => {
    const f = fake({ size: 8.8 * GB, vram: 3 * GB, free: 13 * GB });
    callStarted(BASE, MODEL, '20m')(); // the last call's keep_alive is reused
    const notes = await checkOnce(f.deps);
    expect(notes).toEqual(['🚀 GPU free again — moved TwIL-8B-Abliterated fully onto the T4 (was 66% CPU)']);
    expect(f.calls).toEqual(['lock', `unload ${MODEL}`, `warm ${MODEL} 20m 8192`, 'unlock']);
    expect(f.logs[0]).toMatch(/moved .* fully onto the T4/);
    // The note shows once, in the next call to that model.
    expect(await moveSettled(BASE, MODEL)).toMatch(/GPU free again/);
    expect(await moveSettled(BASE, MODEL)).toBeUndefined();
  });

  it('waits while a call to that model runs, and moves it after', async () => {
    const f = fake({ size: 8.8 * GB, vram: 3 * GB, free: 14 * GB });
    const done = callStarted(BASE, MODEL);
    expect(await checkOnce(f.deps)).toEqual([]);
    expect(f.calls).toEqual([]);
    done();
    expect(await checkOnce(f.deps)).toHaveLength(1);
  });

  it('waits while someone holds the GPU lock (a picture job, the checker)', async () => {
    const f = fake({ size: 8.8 * GB, vram: 3 * GB, free: 14 * GB });
    f.setBusy(true);
    expect(await checkOnce(f.deps)).toEqual([]);
    expect(f.calls).toEqual([]);
  });

  it('leaves a model that would not fit, one fully on the GPU, one fully on the CPU, and an unknown free VRAM', async () => {
    for (const o of [
      { size: 8.8 * GB, vram: 3 * GB, free: 5 * GB },
      { size: 8.8 * GB, vram: 8.8 * GB, free: 7 * GB },
      { size: 0.6 * GB, vram: 0, free: 14 * GB },
      { size: 8.8 * GB, vram: 3 * GB, free: undefined },
    ]) {
      const f = fake(o);
      expect(await checkOnce(f.deps)).toEqual([]);
      expect(f.calls).toEqual([]);
    }
    expect(movable({ model: 'm', sizeBytes: 8.8 * GB, vramBytes: 3 * GB }, { free: 6.4 * GB })).toEqual({ cpuPct: 66, onOther: 0 });
    // Too big for the T4 alone: left spread over T4 + 1650 + CPU.
    expect(movable({ model: 'm', sizeBytes: 20 * GB, vramBytes: 15 * GB }, { free: 1 * GB, total: 16 * GB })).toBeUndefined();
  });

  it('moves a model sitting mostly on the other GPU (1650) + CPU onto the T4 once the T4 has room, and says where it was', async () => {
    // 2.6 GB on the 1650, 0.4 GB on the T4 (T4 shows 0.4 GB used), 66% on the CPU.
    const f = fake({ size: 8.8 * GB, vram: 3 * GB, free: 15.6 * GB });
    expect(await checkOnce(f.deps)).toEqual(['🚀 GPU free again — moved TwIL-8B-Abliterated fully onto the T4 (was 2.6 GB on the other GPU + 66% CPU)']);
    // Fully on the GPUs but split T4 + 1650 while the T4 is free: moved too.
    expect(movable({ model: 'm', sizeBytes: 6 * GB, vramBytes: 6 * GB }, { free: 13 * GB, total: 16 * GB })).toEqual({ cpuPct: 0, onOther: 3 * GB });
    // Fully on the T4 (ComfyUI busy beside it): left alone.
    expect(movable({ model: 'm', sizeBytes: 6 * GB, vramBytes: 6 * GB }, { free: 1 * GB, total: 16 * GB })).toBeUndefined();
  });

  it('logs a reload that still lands partly on the CPU and does not retry it at once', async () => {
    const f = fake({ size: 8.8 * GB, vram: 3 * GB, free: 14 * GB, fitsAfter: false });
    expect(await checkOnce(f.deps)).toEqual([]);
    expect(f.logs[0]).toMatch(/not fully on the T4 \(now .*66% CPU/);
    f.calls.length = 0;
    expect(await checkOnce(f.deps)).toEqual([]);
    expect(f.calls).toEqual([]);
  });

  it('does nothing when the setting is off', async () => {
    const f = fake({ size: 8.8 * GB, vram: 3 * GB, free: 14 * GB });
    expect(await checkOnce({ ...f.deps, enabled: () => false })).toEqual([]);
    expect(f.calls).toEqual([]);
  });

  it('R109: an Ollama that is down for a restart is not reported; one down 10 minutes is, once', async () => {
    const f = fake({ size: 8.8 * GB, vram: 3 * GB, free: 13 * GB });
    f.target.ollama.loaded = async () => {
      throw new Error('fetch failed');
    };
    const t0 = 1_000_000;
    for (const min of [0, 3, 6, 9]) await checkOnce(f.deps, t0 + min * 60_000);
    expect(f.logs).toEqual([]);
    await checkOnce(f.deps, t0 + 10 * 60_000);
    await checkOnce(f.deps, t0 + 13 * 60_000);
    expect(f.logs).toEqual([`GPU watcher: ${BASE} has not answered for 10 minutes`]);
  });
});
