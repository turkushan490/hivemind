import { describe, expect, it, vi } from 'vitest';
import { getSetting } from '../src/db/index.js';
import { gpuPinFor, modelUse, noteUse, pinGpu, resetModelUse, useAs } from '../src/services/modelUse.js';
import { byModel, type BenchResult } from '../src/agent/modelBench.js';

describe('R104 what loaded a model', () => {
  it('keeps the caller through async work and tells loaded-by from last-used-by', async () => {
    resetModelUse();
    await useAs('Model test', async () => {
      await new Promise((r) => setTimeout(r, 5));
      noteUse('http://o:11434/', 'qwen3-coder:latest', true);
    });
    await useAs('Chat “hi”', async () => noteUse('http://o:11434', 'qwen3-coder', false));
    const u = modelUse('http://o:11434', 'qwen3-coder:latest')!;
    expect(u.loadedBy).toBe('Model test');
    expect(u.lastBy).toBe('Chat “hi”');
    noteUse('http://o:11434', 'other', true);
    expect(modelUse('http://o:11434', 'other')!.loadedBy).toBe('HiveMind (background)');
  });
  it('R107: is saved, so a restart keeps who loaded it', () => {
    vi.useFakeTimers();
    try {
      resetModelUse();
      useAs('Hidden chat', () => noteUse('http://o:11434', 'omni', true));
      vi.advanceTimersByTime(6_000);
      const saved = JSON.parse(getSetting('models.use') ?? '{}') as Record<string, { loadedBy?: string }>;
      expect(saved['http://o:11434|omni']?.loadedBy).toBe('Hidden chat');
    } finally {
      vi.useRealTimers();
    }
  });
  it('R108: a pinned GPU goes with the flow, only for its own model', async () => {
    expect(gpuPinFor('qwen3')).toBeUndefined();
    // As in the Model test: the pin is set after the run's first await (its own async flow).
    await useAs('Model test', async () => {
      await new Promise((r) => setTimeout(r, 1));
      pinGpu('GPU-abc', 'qwen3:latest');
      await new Promise((r) => setTimeout(r, 1));
      expect(gpuPinFor('qwen3')).toBe('GPU-abc');
      expect(gpuPinFor('QWEN3:latest')).toBe('GPU-abc');
      expect(gpuPinFor('judge-model')).toBeUndefined();
    });
    expect(gpuPinFor('qwen3')).toBeUndefined();
  });
  it('R108: the router pick wins over a result pinned to one GPU', () => {
    const r = (gpu?: string, pct = 50) => ({ model: 'o/m', gpu, pct }) as BenchResult;
    expect(byModel([r(undefined, 70), r('GPU-a', 90)]).get('o/m')!.pct).toBe(70);
    expect(byModel([r('GPU-a', 90), r(undefined, 70)]).get('o/m')!.pct).toBe(70);
    expect(byModel([r('GPU-a', 90)]).get('o/m')!.pct).toBe(90);
  });
});
