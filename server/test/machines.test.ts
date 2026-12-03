import type { Machine } from '@hivemind/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { bearer, testApp } from './helpers.js';

let app: FastifyInstance;
let db: Awaited<ReturnType<typeof testApp>>['db'];

const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });

// What each fake server reports, and which hosts were actually called.
const ps = [
  { name: 'desk', size: 1.2e9, size_vram: 0, expires_at: new Date(Date.now() + 180_000).toISOString() },
  { name: 'qwen3.5:9b', size: 6.9e9, size_vram: 6.9e9 },
];
const stats = { devices: [{ vram_free: 4e9, vram_total: 24e9 }] };
let calledHosts: string[] = [];

beforeAll(async () => {
  ({ app, db } = await testApp('machines'));
  // Two providers on one Ollama server (a GPU one and its CPU twin), a ComfyUI on another host, and a cloud provider.
  db.prepare("INSERT INTO providers (id, preset, kind, name, base_url, local) VALUES ('ollama', 'ollama', 'ollama', 'Ollama', 'http://gpu.test:11434', 1)").run();
  db.prepare("INSERT INTO providers (id, preset, kind, name, base_url, local, cpu_only) VALUES ('ollama-cpu', 'ollama', 'ollama', 'Ollama · CPU', 'http://gpu.test:11434', 1, 1)").run();
  db.prepare("INSERT INTO providers (id, preset, kind, name, base_url, local) VALUES ('comfyui', 'comfyui', 'comfyui', 'ComfyUI', 'http://comfy.test:8188', 1)").run();
  db.prepare("INSERT INTO providers (id, preset, kind, name, base_url, local, api_key_enc) VALUES ('or', 'openrouter', 'openai', 'OpenRouter', 'https://openrouter.ai/api/v1', 0, 'x')").run();
});
afterAll(() => app.close());

beforeEach(() => {
  calledHosts = [];
  vi.stubGlobal('fetch', async (url: string) => {
    const u = String(url);
    calledHosts.push(new URL(u).host);
    if (u.endsWith('/api/ps')) return json({ models: ps });
    if (u.endsWith('/system_stats')) return json(stats);
    return new Response('not found', { status: 404 });
  });
});

describe('GET /api/machines', () => {
  it('groups servers by host, probes local ones, and lists cloud providers without calling them', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/machines', headers: bearer() });
    expect(res.statusCode).toBe(200);
    const machines = res.json() as Machine[];

    // Two local machines (gpu.test, comfy.test) first, then the cloud bucket.
    expect(machines.map((m) => m.host)).toEqual(['comfy.test', 'gpu.test', 'cloud']);

    const gpu = machines.find((m) => m.host === 'gpu.test')!;
    expect(gpu.local).toBe(true);
    // The two providers on one Ollama are one server, with the twin listed under "alsoUsedBy".
    expect(gpu.servers).toHaveLength(1);
    expect(gpu.servers[0]).toMatchObject({ providerId: 'ollama', reachable: true, alsoUsedBy: ['Ollama · CPU'] });
    expect(gpu.servers[0].loaded?.map((m) => m.model)).toEqual(['desk', 'qwen3.5:9b']);

    const comfy = machines.find((m) => m.host === 'comfy.test')!;
    expect(comfy.servers[0]).toMatchObject({ reachable: true, gpu: { freeBytes: 4e9, totalBytes: 24e9 } });

    const cloud = machines.find((m) => m.host === 'cloud')!;
    expect(cloud.local).toBe(false);
    expect(cloud.servers[0]).toMatchObject({ providerId: 'or' });
    expect(cloud.servers[0].reachable).toBeUndefined();

    // The cloud provider is never called from the overview.
    expect(calledHosts).not.toContain('openrouter.ai');
  });

  it('reports a local server that is down as unreachable', async () => {
    vi.stubGlobal('fetch', async (url: string) => {
      if (String(url).endsWith('/system_stats')) return json(stats);
      throw new Error('ECONNREFUSED');
    });
    const machines = (await app.inject({ method: 'GET', url: '/api/machines', headers: bearer() })).json() as Machine[];
    const gpu = machines.find((m) => m.host === 'gpu.test')!;
    expect(gpu.servers[0].reachable).toBe(false);
    expect(gpu.servers[0].error).toBeTruthy();
  });
});
