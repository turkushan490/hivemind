// R305: Ollama pulls, model files on the server and the Whisper models: stop keeps or deletes, Retry goes on, Delete
// takes only what the download itself left.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PullJob } from '@hivemind/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bearer, testApp } from './helpers.js';

const { app, db } = await testApp('r305downloads', [['boss', 'admin'], ['kid', 'user']]);
const { setSetting } = await import('../src/db/index.js');
const { ggufDir, ggufModels } = await import('../src/services/ggufFolder.js');
const { unusedBlobs } = await import('../src/services/ollamaParts.js');

const dir = mkdtempSync(join(tmpdir(), 'hm-ollama-'));
const D = { used: 'a'.repeat(64), half: 'b'.repeat(64), layer: 'c'.repeat(64), other: 'd'.repeat(64) };
const blob = (name: string, n = 10) => writeFileSync(join(dir, 'blobs', `sha256-${name}`), Buffer.alloc(n));
let server: Server;
let mode: 'fail' | 'hang' | 'ok' = 'fail';
beforeAll(async () => {
  mkdirSync(join(dir, 'blobs'), { recursive: true });
  mkdirSync(join(dir, 'manifests/registry/library/good'), { recursive: true });
  writeFileSync(join(dir, 'manifests/registry/library/good/latest'), JSON.stringify({ layers: [{ digest: `sha256:${D.used}` }] }));
  blob(D.used, 1000);
  blob(`${D.other}-partial`, 7); // of a pull HiveMind does not know
  server = createServer((req, res) => {
    if (req.url !== '/api/pull') return void res.end('{"models":[]}');
    blob(D.layer, 20);
    blob(`${D.half}-partial`, 100);
    blob(`${D.half}-partial-0`, 5);
    for (const d of [D.used, D.layer, D.half]) res.write(`${JSON.stringify({ status: 'pulling', digest: `sha256:${d}`, total: 100, completed: 10 })}\n`);
    if (mode === 'fail') res.end('{"error":"no space left on device"}\n');
    if (mode === 'ok') res.end('{"status":"success"}\n');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  setSetting('engine.ollama', JSON.stringify({ port, modelsDir: dir }));
  db.prepare("INSERT INTO providers (id, preset, kind, name, base_url, local) VALUES ('oll', 'ollama', 'ollama', 'Ollama', ?, 1)").run(`http://127.0.0.1:${port}`);
});
afterAll(() => (server.closeAllConnections(), void server.close()));

const pulls = async () => (await app.inject({ url: '/api/ollama/pulls', headers: bearer('boss') })).json() as PullJob[];
const ask = (method: 'POST' | 'DELETE', url: string, who = 'boss', payload?: object) => app.inject({ method, url, headers: bearer(who), ...(payload && { payload }) });
const until = async (ok: (j?: PullJob) => boolean) => {
  let j: PullJob | undefined;
  for (let i = 0; i < 200 && !ok((j = (await pulls())[0])); i++) await new Promise((r) => setTimeout(r, 10));
  expect(ok(j)).toBe(true);
  return j!;
};

describe('R305: downloads that did not finish', () => {
  it('a failed pull shows what it left; Delete takes just that', async () => {
    await ask('POST', '/api/ollama/oll/pull', 'boss', { model: 'big' });
    const j = await until((x) => x?.state === 'error');
    expect(j.leftBytes).toBe(125);
    expect((await ask('DELETE', `/api/ollama/pulls/${j.id}`, 'kid')).statusCode).toBe(404);
    expect((await ask('DELETE', `/api/ollama/pulls/${j.id}`)).statusCode).toBe(200);
    expect(readdirSync(join(dir, 'blobs')).sort()).toEqual([`sha256-${D.used}`, `sha256-${D.other}-partial`]);
    expect(await pulls()).toEqual([]);
    expect(unusedBlobs(dir).map((f) => f.size)).toEqual([7]);
  });

  it('stopped: kept for Retry; deleted while it runs: gone', async () => {
    mode = 'hang';
    await ask('POST', '/api/ollama/oll/pull', 'boss', { model: 'big' });
    let j = await until((x) => !!x?.totalBytes);
    await ask('POST', `/api/ollama/pulls/${j.id}/cancel`);
    j = await until((x) => x?.state === 'cancelled');
    expect(j.leftBytes).toBe(125);
    await ask('POST', `/api/ollama/pulls/${j.id}/retry`);
    j = await until((x) => x?.state === 'running' && !!x.totalBytes);
    expect(await pulls()).toHaveLength(1);
    await ask('DELETE', `/api/ollama/pulls/${j.id}`);
    expect(unusedBlobs(dir).map((f) => f.size)).toEqual([7]);
  });

  it('files on the server: deletes one model, keeps the shared eyes, and leaves a file that is still coming in', async () => {
    const put = (f: string, old = true) => {
      mkdirSync(join(ggufDir(), 'Q'), { recursive: true });
      writeFileSync(join(ggufDir(), 'Q', f), 'x');
      if (old) utimesSync(join(ggufDir(), 'Q', f), 1e9, 1e9);
    };
    for (const f of ['a-Q4_K_M.gguf', 'b-Q4_K_M.gguf', 'mmproj.gguf', 'c-Q4_K_M.gguf.part']) put(f);
    put('d-Q4_K_M.gguf.part', false);
    const del = (f: string, who = 'boss') => ask('DELETE', `/api/ollama/gguf?id=${encodeURIComponent(`Q/${f}`)}`, who);
    expect((await del('a-Q4_K_M.gguf', 'kid')).statusCode).toBe(403);
    expect((await del('../../x.gguf')).statusCode).toBe(404);
    expect((await del('d-Q4_K_M.gguf.part')).statusCode).toBe(409);
    expect((await del('a-Q4_K_M.gguf')).statusCode).toBe(200);
    expect(existsSync(join(ggufDir(), 'Q/mmproj.gguf'))).toBe(true);
    expect((await del('b-Q4_K_M.gguf')).statusCode).toBe(200);
    expect((await del('c-Q4_K_M.gguf.part')).statusCode).toBe(200);
    expect(readdirSync(join(ggufDir(), 'Q'))).toEqual(['d-Q4_K_M.gguf.part']);
    expect(ggufModels()).toHaveLength(1);
  });

  it('Whisper: a half file shows its size and can be deleted', async () => {
    const { config } = await import('../src/config.js');
    const file = join(config.dataDir, 'whisper', 'models', 'ggml-tiny.bin.part');
    mkdirSync(join(config.dataDir, 'whisper', 'models'), { recursive: true });
    writeFileSync(file, Buffer.alloc(9));
    const tiny = async () => ((await app.inject({ url: '/api/voice/whisper', headers: bearer('boss') })).json().models as { id: string; partBytes?: number }[]).find((m) => m.id === 'tiny')!;
    expect((await tiny()).partBytes).toBe(9);
    await ask('DELETE', '/api/voice/whisper/tiny');
    expect(existsSync(file)).toBe(false);
    expect((await tiny()).partBytes).toBeUndefined();
  });
});
