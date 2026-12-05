import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { testApp } from './helpers.js';

/**
 * Chat F / H36.2a: desk models on a normal (GPU) Ollama provider also come back after an Ollama restart. keep_alive:-1
 * only lasts while the server runs; once it restarts, /api/ps is empty and the re-warm loads the model again — on the
 * GPU (no num_gpu 0), with the canvas's own context size.
 */

let app: FastifyInstance;
let db: Awaited<ReturnType<typeof testApp>>['db'];
let warm: typeof import('../src/services/keepWarm.js');

const o = { loaded: new Map<string, unknown>(), warms: [] as Record<string, unknown>[] };
const json = (v: unknown) => new Response(JSON.stringify(v), { headers: { 'content-type': 'application/json' } });

beforeAll(async () => {
  ({ app, db } = await testApp('deskwarm'));
  warm = await import('../src/services/keepWarm.js');
  // A GPU Ollama (not cpu_only) and a desk canvas that pins a model with keep_alive -1 (forever).
  db.prepare("INSERT INTO providers (id, preset, kind, name, base_url, local) VALUES ('ollama', 'ollama', 'ollama', 'Ollama', 'http://gpu.test:11434', 1)").run();
  const g = { nodes: [{ id: 'c', type: 'llm', position: { x: 0, y: 0 }, config: { model: { providerId: 'ollama', model: 'hivebot-desk' }, keepAlive: '-1', numCtx: 16384 } }], edges: [] };
  db.prepare("INSERT INTO canvases (id, owner_id, name, graph) VALUES ('hb', 'u1', 'HiveBot', ?)").run(JSON.stringify(g));
});
afterAll(() => app?.close());

beforeEach(() => {
  o.loaded.clear();
  o.warms = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const u = String(url);
    if (u.endsWith('/api/ps')) return json({ models: [...o.loaded.keys()].map((name) => ({ name, size: 7e9, size_vram: 7e9 })) });
    if (u.endsWith('/api/generate')) {
      const body = JSON.parse(String(init?.body ?? '{}'));
      o.warms.push(body);
      o.loaded.set(body.model, true);
      return json({ done: true });
    }
    return new Response('not found', { status: 404 });
  });
});

describe('a GPU desk model re-warms after an Ollama restart', () => {
  it('reloads the model on the GPU (num_gpu stays unset) with the canvas context, then nothing to do', async () => {
    // Ollama just restarted: /api/ps is empty.
    expect(await warm.keepWarmTick()).toEqual(['hivebot-desk']);
    expect(o.warms).toEqual([{ model: 'hivebot-desk', prompt: '', keep_alive: '-1', options: { num_ctx: 16384 } }]);
    // No num_gpu:0 — it loads on the GPU.
    expect((o.warms[0].options as { num_gpu?: number }).num_gpu).toBeUndefined();
    // Loaded now: the next tick leaves it alone.
    expect(await warm.keepWarmTick()).toEqual([]);
  });
});

describe('keep-warm waits while the GPU is in use', () => {
  it('does not reload a GPU model while ComfyUI (or another job) holds that GPU', async () => {
    const { holdHost } = await import('../src/engine/run.js');
    const release = await holdHost('gpu.test', { label: 'Chat pictures' });
    try {
      expect(await warm.keepWarmTick()).toEqual([]);
      expect(o.warms).toEqual([]);
    } finally {
      release();
    }
    await new Promise((r) => setTimeout(r, 0)); // the lock lets go a tick later
    expect(await warm.keepWarmTick()).toEqual(['hivebot-desk']);
  });
});

