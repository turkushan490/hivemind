import { afterEach, describe, expect, it, vi } from 'vitest';
import { gpuOfCopy, reallyFree } from '../src/services/routerStatus.js';
import { ollamaAdapter } from '../src/providers/ollama.js';
import type { RouterStatus } from '@hivemind/shared';

const GB = 1e9;
const st: RouterStatus = {
  idleMove: true,
  moves: [],
  routes: [
    { option: 1, name: 'GPU 0 (NVIDIA GeForce RTX 3080)', cpu: false, uuid: 'a', freeBytes: 9.2 * GB, busy: true, models: [{ model: 'x:latest', sizeBytes: 8 * GB, vramBytes: 5.6 * GB }] },
    { option: 2, name: 'GPU 1 (Tesla T4)', cpu: false, uuid: 'b', freeBytes: 15 * GB, busy: false, models: [{ model: 'x:latest', sizeBytes: 5.5 * GB, vramBytes: 5.5 * GB }] },
  ],
};

describe('R220: the loaded models window', () => {
  it('shows what is really empty, not what could be freed', () => {
    expect(reallyFree(st.routes[0])).toBeCloseTo(3.6 * GB, -3);
    expect(reallyFree({ models: [] })).toBeUndefined();
    expect(reallyFree({ freeBytes: 1, models: [{ vramBytes: 5 }] })).toBe(0);
  });
  it('names the right card for each of two copies', () => {
    expect(gpuOfCopy(st, { model: 'x', sizeBytes: 8 * GB, vramBytes: 5.6 * GB })).toBe('RTX 3080');
    expect(gpuOfCopy(st, { model: 'x', sizeBytes: 5.5 * GB, vramBytes: 5.5 * GB })).toBe('Tesla T4');
    expect(gpuOfCopy(null, { model: 'x', sizeBytes: 1, vramBytes: 1 })).toBeUndefined();
  });
});

describe('R220: a smaller question on a model loaded with a bigger context', () => {
  afterEach(() => vi.unstubAllGlobals());
  const first = async (base: string, router: boolean, numCtx: number) => {
    vi.stubGlobal('fetch', async (u: string) => {
      if (u.endsWith('/api/ps')) return Response.json({ models: [{ name: 'x:latest', context_length: 32768 }] });
      if (u.endsWith('/router/status')) return router ? Response.json({ routes: [], moves: [] }) : new Response('', { status: 404 });
      return new Response('{"message":{"content":"hi"},"done":true}\n');
    });
    for await (const c of ollamaAdapter({ id: 'p', name: 'p', kind: 'ollama', baseUrl: base } as never).stream({ model: 'x:latest', messages: [{ role: 'user', content: 'q' }], numCtx }, new AbortController().signal)) return c.type;
  };
  it('is no load with the router, which keeps the copy', async () => {
    expect(await first('http://r220-a', true, 8192)).toBe('warm');
    expect(await first('http://r220-a', true, 65536)).toBe('loading');
  });
  it('is a load on a plain Ollama', async () => {
    expect(await first('http://r220-b', false, 8192)).toBe('loading');
  });
});
