// R305: the storage lines add up, half Ollama downloads can be cleared, and deleting a poor model from the Model test.
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bearer, testApp } from './helpers.js';

const { app, db } = await testApp('r305storage', [['boss', 'admin'], ['kid', 'user']]);
const { config } = await import('../src/config.js');
const { setSetting } = await import('../src/db/index.js');
const { diskBytes } = await import('../src/services/ollamaParts.js');
const { getBench } = await import('../src/agent/modelBench.js');

const written: string[] = [];
const put = (rel: string, bytes: number, old = false) => {
  const f = join(config.dataDir, rel);
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, randomBytes(bytes)); // zeros take no room on a disk that compresses
  written.push(f);
  if (old) utimesSync(f, 1e9, 1e9);
  return f;
};
const deleted: string[] = [];
let server: Server;
beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      if (req.url === '/api/delete') {
        const { model } = JSON.parse(body) as { model: string };
        if (model !== 'bad:1b') return void res.writeHead(404).end(`{"error":"model '${model}' not found"}`);
        deleted.push(model);
      }
      res.end('{"models":[]}');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  db.prepare("INSERT INTO providers (id, preset, kind, name, base_url, local) VALUES ('oll', 'ollama', 'ollama', 'Ollama', ?, 1)").run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
});
afterAll(() => void server.close());
const ask = (method: 'GET' | 'DELETE', url: string, who = 'boss') => app.inject({ method, url, headers: bearer(who) });

describe('R305 storage', () => {
  it('one line per kind, every byte once, and the lines are the total', async () => {
    setSetting('engine.ollama', JSON.stringify({ modelsDir: join(config.dataDir, 'ollama', 'models') }));
    put('colibri/models/.gguf/kimi/w.gguf', 5000);
    put(`ollama/models/blobs/sha256-${'a'.repeat(64)}`, 700, true);
    const half = put(`ollama/models/blobs/sha256-${'b'.repeat(64)}-partial`, 40, true);
    const fresh = put(`ollama/models/blobs/sha256-${'c'.repeat(64)}-partial`, 3);
    mkdirSync(join(config.dataDir, 'ollama/models/manifests/x'), { recursive: true });
    writeFileSync(join(config.dataDir, 'ollama/models/manifests/x/latest'), `{"digest":"sha256:${'a'.repeat(64)}"}`);
    put('models-gguf/x/x.gguf', 600);
    put('models3d/m/model.safetensors', 500);
    put('lab/train/t/out.bin', 400);
    put('projects/p/file', 300);
    // ZFS says what a new file takes only after it wrote it out, a few seconds later.
    await expect.poll(() => written.every((f) => diskBytes(statSync(f)) === statSync(f).size), { timeout: 30_000 }).toBe(true);
    expect((await ask('GET', '/api/storage', 'kid')).statusCode).toBe(403);
    const read = async () => (await ask('GET', '/api/storage?fresh=1')).json() as { lines: { kind: string; bytes: number; left?: number }[]; total: number };
    const st = await read();
    const by = Object.fromEntries(st.lines.map((l) => [l.kind, l]));
    expect(by.colibri).toMatchObject({ bytes: 5000, left: 5000 });
    expect(by.ollama.left).toBe(40);
    expect(by.gguf.bytes).toBe(600);
    expect(by['3d'].bytes).toBe(500);
    expect(by.training.bytes).toBeGreaterThanOrEqual(400); // the trainer's own scripts are in there too
    expect(by.rest.bytes).toBeGreaterThanOrEqual(300);
    expect(st.lines.reduce((n, l) => n + l.bytes, 0)).toBe(st.total);
    expect((await ask('DELETE', '/api/storage/ollama-left')).statusCode).toBe(200);
    expect([existsSync(half), existsSync(fresh)]).toEqual([false, true]);
    expect((await read()).lines.find((l) => l.kind === 'ollama')).not.toHaveProperty('left');
  }, 40_000);

  it('a poor model: says where it is used, then deletes it with its result; one that is gone already only loses its result', async () => {
    const res = (model: string) => ({ model, at: '2026-12-01', difficulty: 'normal', loadMs: null, firstMs: null, tps: 2, totalMs: 1, scores: {}, pct: 10, v: 2, rating: 10 });
    getBench().results = [res('oll/bad:1b'), res('oll/gone:1b'), res('oll/good:1b')] as never;
    db.prepare("INSERT INTO canvases (id, owner_id, name, graph) VALUES ('c1', 'boss', 'My flow', ?), ('c2', 'boss', 'Other', ?)").run(
      JSON.stringify({ nodes: [{ data: { model: { providerId: 'oll', model: 'bad:1b' } } }] }),
      JSON.stringify({ nodes: [{ data: { model: { providerId: 'oll', model: 'bad:1b-large' } } }] }),
    );
    const url = (m: string) => `/api/models/bench/model?model=${encodeURIComponent(m)}`;
    expect((await ask('GET', url('oll/bad:1b'))).json()).toEqual({ usedIn: ['workflow “My flow”'] });
    expect((await ask('DELETE', url('oll/bad:1b'), 'kid')).statusCode).toBe(403);
    expect((await ask('DELETE', url('oll/never-tested'))).statusCode).toBe(404);
    expect((await ask('DELETE', url('oll/bad:1b'))).statusCode).toBe(200);
    expect(deleted).toEqual(['bad:1b']);
    expect((await ask('DELETE', url('oll/gone:1b'))).statusCode).toBe(200);
    expect(getBench().results.map((r) => r.model)).toEqual(['oll/good:1b']);
  });
});
