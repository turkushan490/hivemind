import type { FastifyInstance } from 'fastify';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { bearer, testApp } from './helpers.js';

/** R131: the Ollama inside HiveMind: settings, install, start/stop, its providers and limits. */

let app: FastifyInstance;
let db: Awaited<ReturnType<typeof testApp>>['db'];
let engine: typeof import('../src/engines/localEngine.js');
let providers: typeof import('../src/api/providers.js');
let github: Server;
let base = '';
const root = mkdtempSync(join(tmpdir(), 'hm-engine-'));
const PORT = 18434;

const call = async (method: 'GET' | 'POST' | 'PUT' | 'DELETE', path = '', payload?: object, who = 'u1') => app.inject({ method, url: `/api/engines/ollama${path}`, headers: bearer(who), payload });
const urlOf = (id: string) => (db.prepare('SELECT base_url FROM providers WHERE id = ?').get(id) as { base_url: string } | undefined)?.base_url;
const fakeInstall = () => {
  mkdirSync(join(root, 'ollama', 'v1', 'bin'), { recursive: true });
  writeFileSync(join(root, 'ollama', 'v1', 'bin', 'ollama'), '');
  writeFileSync(join(root, 'ollama', 'version'), 'v1');
};

beforeAll(async () => {
  ({ app, db } = await testApp('engine', [
    ['u1', 'admin'],
    ['u2', 'user'],
  ]));
  engine = await import('../src/engines/localEngine.js');
  providers = await import('../src/api/providers.js');
  // A stand-in for GitHub; the checksum it gives does not belong to the file.
  github = createServer((req, res) => {
    if (req.url === '/latest')
      return res.end(
        JSON.stringify({
          tag_name: 'v9.9.9',
          assets: [
            { name: 'ollama-linux-amd64.tar.zst', browser_download_url: `${base}/file`, size: 5 },
            { name: 'sha256sum.txt', browser_download_url: `${base}/sums`, size: 5 },
          ],
        }),
      );
    if (req.url === '/sums') return res.end(`${'f'.repeat(64)}  ./ollama-linux-amd64.tar.zst\n`);
    res.end('hello');
  });
  await new Promise<void>((r) => github.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(github.address() as { port: number }).port}`;
  // A stand-in for the router: answers with its environment on OLLAMA_HOST.
  const router = join(root, 'router');
  writeFileSync(router, `#!${process.execPath}\nconst [h,p]=process.env.OLLAMA_HOST.split(':');require('http').createServer((q,s)=>s.end(JSON.stringify(process.env))).listen(+p,h);\n`, { mode: 0o755 });
  engine.configureEngine({ root, router, api: `${base}/latest`, force: true });
});
afterAll(async () => {
  await engine.stopEngineProcess();
  github.close();
  await app.close();
});
beforeEach(() => db.prepare('DELETE FROM providers').run());

describe('settings', () => {
  it('keeps numbers within limits and only takes real cards', () => {
    const s = engine.saveEngineSettings({ port: PORT, cpuCores: 9999, ramGb: -3, routes: ['GPU-2592b05e-6273', 'GPU-2592b05e-6273+GPU-143db18f-03da', 'cpu', 'cpu', 'rm -rf /'], motor: 'x' as never });
    expect(s.cpuCores).toBeLessThan(9999);
    expect(s.ramGb).toBe(0);
    expect(s.routes).toEqual(['GPU-2592b05e-6273', 'GPU-2592b05e-6273+GPU-143db18f-03da', 'cpu']);
    expect(s.motor).toBe('standard');
    expect(() => engine.saveEngineSettings({ routes: ['nonsense'] })).toThrow(/at least one card/);
    expect(() => engine.saveEngineSettings({ modelsDir: 'ollama' })).toThrow(/full path/);
  });

  it('gives the router the order of the cards, the limits and the MoE cache, and no secrets of HiveMind', () => {
    process.env.SECRET_KEY_TEST = 'geheim';
    const s = { ...engine.engineSettings(), motor: 'moe' as const, keepFreeGb: 2, cpuCores: 6, modelsDir: '/ollama/models' };
    const env = engine.engineEnv(s, '/x/ollama');
    expect(env).toMatchObject({
      OLLAMA_HOST: `127.0.0.1:${PORT}`,
      OLLAMA_MODELS: '/ollama/models',
      OLLAMA_ROUTES: 'GPU-2592b05e-6273,GPU-2592b05e-6273+GPU-143db18f-03da,cpu',
      ROUTER_OLLAMA_BIN: '/x/ollama',
      OLLAMA_GPU_OVERHEAD: String(2 * 1024 ** 3),
      LLAMA_ARG_THREADS: '6',
    });
    expect(Number(env.ROUTER_MOE_FIT)).toBeLessThan(1);
    expect(env.SECRET_KEY_TEST).toBeUndefined();
    const plain = engine.engineEnv({ ...s, motor: 'standard', openToOthers: true }, '/x/ollama');
    expect(plain.ROUTER_MOE_FIT).toBeUndefined();
    expect(plain.OLLAMA_HOST).toBe(`0.0.0.0:${PORT}`);
  });

  it('reads the cards and a checksum list', () => {
    expect(engine.parseGpus('0, GPU-aa11, 10240, 1, 43, 16, NVIDIA GeForce RTX 3080\n1, GPU-bb22, 15360, 3, [N/A], 4, Tesla T4\nNo devices\n')).toEqual([
      { index: 0, uuid: 'GPU-aa11', totalMb: 10240, usedMb: 1, temp: 43, lanes: 16, name: 'RTX 3080' },
      { index: 1, uuid: 'GPU-bb22', totalMb: 15360, usedMb: 3, lanes: 4, name: 'Tesla T4' },
    ]);
    expect(engine.parseGpus('0, GPU-aa11, 10240, 1, 43, NVIDIA GeForce RTX 3080')[0].name).toBe('RTX 3080');
    expect(engine.sumOf(`${'a'.repeat(64)}  ./x.zip\n${'B'.repeat(64)} *y.zip`, 'y.zip')).toBe('b'.repeat(64));
  });
});

describe('the RAM limit', () => {
  it('unloads the models with the biggest part in RAM until the rest fits', async () => {
    const gb = 1e9;
    const models = [
      { name: 'on-card', size: 8 * gb, size_vram: 8 * gb },
      { name: 'big', size: 40 * gb, size_vram: 10 * gb },
      { name: 'small', size: 6 * gb, size_vram: 0 },
    ];
    const gone: string[] = [];
    const unload = async (m: string) => void gone.push(m);
    engine.saveEngineSettings({ ramGb: 0 });
    expect(await engine.ramTick(async () => models, unload)).toEqual([]);
    engine.saveEngineSettings({ ramGb: 10 });
    expect(await engine.ramTick(async () => models, unload)).toEqual(['big']);
    expect(gone).toEqual(['big']);
    engine.saveEngineSettings({ ramGb: 0 });
  });
});

describe('the API', () => {
  it('is for admins only', async () => {
    expect((await call('GET', '', undefined, 'u2')).statusCode).toBe(403);
    expect((await call('POST', '/install', {}, 'u2')).statusCode).toBe(403);
    expect((await call('DELETE', '', undefined, 'u2')).statusCode).toBe(403);
  });

  it('a damaged download is refused and nothing is installed', async () => {
    expect((await call('POST', '/install', { settings: { port: PORT } })).statusCode).toBe(200);
    for (let i = 0; i < 100 && engine.engineJob()?.state === 'running'; i++) await new Promise((r) => setTimeout(r, 30));
    expect(engine.engineJob()).toMatchObject({ state: 'error', error: expect.stringMatching(/checksum/) });
    expect(engine.installedVersion()).toBeUndefined();
    expect(existsSync(join(root, 'download.tmp'))).toBe(false);
  });

  it('does a set-up that was put ready in the data folder once', async () => {
    const { bootInstall } = await import('../src/api/engines.js');
    const file = join(root, 'ready.json');
    writeFileSync(file, JSON.stringify({ settings: { port: PORT, motor: 'moe' }, move: ['ollama'] }));
    bootInstall(file);
    expect(existsSync(file)).toBe(false);
    for (let i = 0; i < 100 && engine.engineJob()?.state === 'running'; i++) await new Promise((r) => setTimeout(r, 30));
    expect(engine.engineJob()).toMatchObject({ what: 'ollama', state: 'error', error: expect.stringMatching(/checksum/) });
    bootInstall(file);
  });

  it('takes over an Ollama with its decision models, and gives everything back', async () => {
    const add = db.prepare('INSERT INTO providers (id, preset, kind, name, base_url, local) VALUES (?, ?, ?, ?, ?, 1)');
    add.run('ollama', 'ollama', 'ollama', 'Ollama', 'http://192.168.1.5:11434');
    add.run('dec', 'ollama-decisions', 'decision', 'Decisions', 'http://192.168.1.5:11434/');
    add.run('cpu', 'ollama', 'ollama', 'CPU', 'http://192.168.1.5:11435');
    add.run('comfy', 'comfyui', 'comfyui', 'ComfyUI', 'http://192.168.1.5:8188');
    const mine = `http://127.0.0.1:${PORT}`;
    const st = (await call('POST', '/use', { move: ['ollama'] })).json() as { others: { id: string }[]; replaced: Record<string, string> };
    expect([urlOf('ollama'), urlOf('dec'), urlOf('cpu')]).toEqual([mine, mine, 'http://192.168.1.5:11435']);
    expect(st.others.map((o) => o.id)).toEqual(['cpu']);
    expect(Object.keys(st.replaced).sort()).toEqual(['dec', 'ollama']);
    // One GPU queue with ComfyUI on the same machine.
    expect(providers.gpuHostOf({ preset: 'ollama', base_url: mine })).toBe('192.168.1.5');
    // Another port: its providers follow.
    expect((await call('PUT', '', { port: PORT + 200 })).statusCode).toBe(200);
    expect(urlOf('ollama')).toBe(`http://127.0.0.1:${PORT + 200}`);
    await call('PUT', '', { port: PORT });
    await call('POST', '/use', { back: true });
    expect([urlOf('ollama'), urlOf('dec')]).toEqual(['http://192.168.1.5:11434', 'http://192.168.1.5:11434/']);
  });

  it('without another Ollama it becomes a provider itself, and uninstall takes it away again', async () => {
    await call('POST', '/use', {});
    const rows = db.prepare('SELECT name, base_url FROM providers').all();
    expect(rows).toEqual([{ name: 'Ollama (in HiveMind)', base_url: `http://127.0.0.1:${PORT}` }]);
    expect(providers.gpuHostOf({ preset: 'ollama', base_url: `http://127.0.0.1:${PORT}` })).toBe('127.0.0.1');
    fakeInstall();
    expect((await call('DELETE')).statusCode).toBe(200);
    expect(engine.installedVersion()).toBeUndefined();
    expect(db.prepare('SELECT 1 FROM providers').all()).toEqual([]);
  });

  it('decision models run on it too: the provider there is moves along, else a new one is made', async () => {
    const mine = `http://127.0.0.1:${PORT}`;
    expect((await call('POST', '/decisions', {})).statusCode).toBe(400);
    fakeInstall();
    const made = (await call('POST', '/decisions', { cpuOnly: true })).json() as { providerId: string; ollamaId: string };
    const row = (id: string) => db.prepare('SELECT preset, kind, base_url, cpu_only FROM providers WHERE id = ?').get(id);
    expect(row(made.providerId)).toEqual({ preset: 'ollama-decisions', kind: 'decision', base_url: mine, cpu_only: 1 });
    expect(row(made.ollamaId)).toMatchObject({ preset: 'ollama', base_url: mine });
    db.prepare("UPDATE providers SET base_url = 'http://192.168.1.5:11434' WHERE id = ?").run(made.providerId);
    expect((await call('POST', '/decisions', {})).json()).toEqual(made);
    expect(row(made.providerId)).toMatchObject({ base_url: mine, cpu_only: 0 });
    expect((await call('GET')).json().decisions).toEqual({ id: made.providerId, cpuOnly: false });
    expect((await call('POST', '/decisions', {}, 'u2')).statusCode).toBe(403);
    await call('POST', '/use', { back: true });
    expect(urlOf(made.providerId)).toBe('http://192.168.1.5:11434');
    await call('DELETE');
  });

  it('does not start when nothing is installed, and says so', async () => {
    const res = await call('PUT', '', { on: true });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/not installed/);
  });

  it.skipIf(process.platform === 'win32')('starts, starts again with new settings, and stops', async () => {
    fakeInstall();
    const modelsDir = join(root, 'models');
    expect((await call('PUT', '', { on: true, modelsDir, keepAliveMin: 5 })).json().state).toBe('running');
    const env = async () => (await (await fetch(`http://127.0.0.1:${PORT}/`)).json()) as Record<string, string>;
    expect((await env()).OLLAMA_KEEP_ALIVE).toBe('300s');
    await call('PUT', '', { keepAliveMin: 10 });
    expect((await env()).OLLAMA_KEEP_ALIVE).toBe('600s');
    expect((await call('PUT', '', { on: false })).json().state).toBe('stopped');
    await expect(env()).rejects.toThrow();
  });
});

describe('chonk.cpp', () => {
  it('falls back to Ollama’s own llama.cpp for a model it cannot open', () => {
    const sh = engine.chonkScript('/e/chonk', '/e/lib', '/e/not-for.txt', ['GPU-aa11']);
    expect(sh).toContain('own="/e/lib/llama-server"');
    expect(sh).toContain('LLAMA_ARG_MOE_CACHE_FIT=1');
    expect(sh).toContain('echo "$model" >> "/e/not-for.txt"');
  });

  it.skipIf(process.platform === 'win32')('uses the MoE cache only on its cards, and picks the cards on a wide slot', async () => {
    const { execFileSync } = await import('node:child_process');
    const sh = engine.moeScript('/bin', ['GPU-aa11', 'GPU-cc33']).replace('exec "/bin/llama-server" "$@"', 'echo "${LLAMA_ARG_MOE_CACHE_FIT:-off}"');
    const runOn = (cards: string) => execFileSync('sh', ['-c', sh], { env: { CUDA_VISIBLE_DEVICES: cards } }).toString().trim();
    expect([runOn('GPU-aa11'), runOn('GPU-bb22'), runOn('GPU-bb22,GPU-aa11'), runOn('-1')]).toEqual(['1', 'off', '1', 'off']);
    expect(engine.moeScript('/bin', [])).toContain('if false;');
    const gpus = [{ uuid: 'GPU-aa11', lanes: 16 }, { uuid: 'GPU-bb22', lanes: 4 }, { uuid: 'GPU-cc33' }] as never;
    expect(await engine.cacheCards({ ...engine.engineSettings(), moeCards: undefined }, gpus)).toEqual(['GPU-aa11', 'GPU-cc33']);
    expect(await engine.cacheCards({ ...engine.engineSettings(), moeCards: ['GPU-bb22'] }, gpus)).toEqual(['GPU-bb22']);
    expect(engine.saveEngineSettings({ moeCards: ['GPU-143db18f-03da', 'x; rm'] }).moeCards).toEqual(['GPU-143db18f-03da']);
    expect(engine.saveEngineSettings({ moeCards: null as never }).moeCards).toBeUndefined();
  });
});
