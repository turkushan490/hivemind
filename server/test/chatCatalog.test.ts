import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { bearer, testApp } from './helpers.js';

/**
 * Chat F: GET /v1/models enriches each single model with the flags the picker groups and filters by (local / free /
 * paid / uncensored / colibri) and the REAL RAM — the loaded in-memory footprint from /api/ps when the model is
 * loaded, else its on-disk file size from /api/tags. The catalog used to carry only the on-disk size.
 */

let app: FastifyInstance;
let db: Awaited<ReturnType<typeof testApp>>['db'];

// On disk (from /api/tags).
const TAGS = {
  models: [
    { name: 'gemma3:4b', size: 3.3e9, details: { parameter_size: '4B', quantization_level: 'Q4_K_M' } },
    { name: 'dolphin-mistral:7b', size: 4.1e9, details: { parameter_size: '7B' } },
  ],
};
// Loaded now (from /api/ps): gemma3 is in memory and takes MORE than its disk size; dolphin is not loaded.
const PS = { models: [{ name: 'gemma3:4b', size: 5.0e9, size_vram: 4.8e9, expires_at: new Date(Date.now() + 1e5).toISOString() }] };
const json = (v: unknown) => new Response(JSON.stringify(v), { headers: { 'content-type': 'application/json' } });

beforeAll(async () => {
  ({ app, db } = await testApp('chatcat'));
  db.prepare("INSERT INTO providers (id, preset, kind, name, base_url, local) VALUES ('ollama', 'ollama', 'ollama', 'Ollama', 'http://ol.test:11434', 1)").run();
});
afterAll(() => app?.close());
afterEach(() => vi.unstubAllGlobals());

beforeEach(() => {
  vi.stubGlobal('fetch', async (url: string) => {
    const u = String(url);
    if (u.endsWith('/api/tags')) return json(TAGS);
    if (u.endsWith('/api/ps')) return json(PS);
    return new Response('not found', { status: 404 });
  });
});

describe('/v1/models catalog for the Chat picker', () => {
  it('flags local/free/paid/uncensored and shows real RAM (loaded footprint, else disk size)', async () => {
    const data = (await app.inject({ method: 'GET', url: '/v1/models', headers: bearer() })).json() as {
      data: { id: string; owned_by?: string; hivemind?: Record<string, unknown> }[];
    };
    const gemma = data.data.find((m) => m.id === 'ollama/gemma3:4b');
    const dolphin = data.data.find((m) => m.id === 'ollama/dolphin-mistral:7b');

    // A loaded Ollama model: local + free, not paid, and the RAM is the /api/ps footprint (5.0 GB), not the 3.3 GB on disk.
    expect(gemma?.hivemind).toMatchObject({ kind: 'model', provider: 'ollama', local: true, free: true, paid: false, loaded: true, ramBytes: 5.0e9, sizeBytes: 3.3e9, vramBytes: 4.8e9 });
    expect(gemma?.hivemind?.uncensored).toBeUndefined();

    // Not loaded: RAM falls back to the on-disk size; the name marks it uncensored (dolphin).
    expect(dolphin?.hivemind).toMatchObject({ kind: 'model', local: true, ramBytes: 4.1e9, uncensored: true });
    expect(dolphin?.hivemind?.loaded).toBeUndefined();
  });

  it('still lists the models when /api/ps is unreachable — RAM falls back to the disk size', async () => {
    vi.stubGlobal('fetch', async (url: string) => {
      const u = String(url);
      if (u.endsWith('/api/tags')) return json(TAGS);
      return new Response('down', { status: 500 }); // /api/ps fails
    });
    const data = (await app.inject({ method: 'GET', url: '/v1/models', headers: bearer() })).json() as { data: { id: string; hivemind?: Record<string, unknown> }[] };
    const gemma = data.data.find((m) => m.id === 'ollama/gemma3:4b');
    expect(gemma?.hivemind).toMatchObject({ ramBytes: 3.3e9 });
    expect(gemma?.hivemind?.loaded).toBeUndefined();
  });
});
