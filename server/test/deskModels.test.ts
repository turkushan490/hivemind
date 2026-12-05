import { afterEach, describe, expect, it, vi } from 'vitest';
import { DESK_NUM_CTX, ollamaAdapter } from '../src/providers/ollama.js';

// hivebot-desk is the same model file as hivemind-desk-cpu: Ollama keeps one runner per file, so on the CPU Ollama both
// must ask for the same context size or they push each other out every minute.
const warmBody = async (cpuOnly: boolean, model: string, numCtx: number) => {
  const bodies: Record<string, unknown>[] = [];
  vi.stubGlobal('fetch', async (_u: string, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body ?? '{}')));
    return new Response('{}', { headers: { 'content-type': 'application/json' } });
  });
  await ollamaAdapter({ id: 'o', kind: 'ollama', preset: 'ollama', baseUrl: 'http://o.test', cpuOnly }).warm!(model, '-1', numCtx);
  return bodies[0] as { options: { num_ctx?: number; num_gpu?: number } };
};

afterEach(() => vi.unstubAllGlobals());

describe('hivebot-desk shares the desk runner on the CPU Ollama', () => {
  it('warms at the desk context size on the CPU Ollama', async () => {
    expect((await warmBody(true, 'hivebot-desk', 32768)).options).toEqual({ num_ctx: DESK_NUM_CTX, num_gpu: 0 });
  });
  it('keeps the canvas context on a GPU Ollama and for other models', async () => {
    expect((await warmBody(false, 'hivebot-desk', 16384)).options).toEqual({ num_ctx: 16384 });
    expect((await warmBody(true, 'gemma4:latest', 8192)).options).toEqual({ num_ctx: 8192, num_gpu: 0 });
  });
});
