import { afterEach, describe, expect, it, vi } from 'vitest';
import { ollamaAdapter } from '../src/providers/ollama.js';

const tags = { models: [{ name: 'big:latest' }, { name: 'small:latest' }, { name: 'hivemind-desk-cpu:latest' }, { name: 'jev:latest', capabilities: ['decision'] }] };
afterEach(() => vi.unstubAllGlobals());

describe('one Ollama in HiveMind, CPU side', () => {
  it('offers only the ticked models and the desk model, each marked "CPU only"', async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify(tags)));
    const list = await ollamaAdapter({ id: 'ollama-cpu', kind: 'ollama', preset: 'ollama', name: 'x', baseUrl: 'http://127.0.0.1:11434', cpuOnly: true, cpuModels: ['small:latest'] }).listModels();
    expect(list.map((m) => m.model)).toEqual(['small:latest', 'hivemind-desk-cpu:latest']);
    expect(list.every((m) => m.name.endsWith('· CPU only'))).toBe(true);
  });
  it('the GPU side offers every chat model, without the desk model or the CPU label', async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify(tags)));
    const list = await ollamaAdapter({ id: 'ollama', kind: 'ollama', preset: 'ollama', name: 'x', baseUrl: 'http://127.0.0.1:11434' }).listModels();
    expect(list.map((m) => m.name)).toEqual(['big:latest', 'small:latest']);
  });
});
