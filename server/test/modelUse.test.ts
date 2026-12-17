import { describe, expect, it, vi } from 'vitest';
import { getSetting } from '../src/db/index.js';
import { modelUse, noteUse, resetModelUse, useAs } from '../src/services/modelUse.js';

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
});
