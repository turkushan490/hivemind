import { describe, expect, it } from 'vitest';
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
});
