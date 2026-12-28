// R303 E: model files on the server (parts + mmproj) become a normal Ollama model.
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bearer, testApp } from './helpers.js';

const { app, db } = await testApp('r303gguf', [['boss', 'admin'], ['kid', 'user']]);
const { ggufDir, ggufModels, logSays, ollamaName } = await import('../src/services/ggufFolder.js');

const blobs = new Map<string, Buffer>();
let created: { model: string; files: Record<string, string> } | undefined;
let server: Server;
const Q = 'Qwen4-35B-A3B-Uncensored-GGUF';
const put = (dir: string, f: string, text: string) => (mkdirSync(join(ggufDir(), dir), { recursive: true }), writeFileSync(join(ggufDir(), dir, f), text));
beforeAll(async () => {
  server = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (d: Buffer) => parts.push(d));
    req.on('end', () => {
      const body = Buffer.concat(parts);
      const blob = /^\/api\/blobs\/(.+)$/.exec(req.url!)?.[1];
      if (blob && req.method === 'HEAD') return void res.writeHead(blobs.has(blob) ? 200 : 404).end();
      if (blob) return blobs.set(blob, body), void res.writeHead(201).end();
      if (req.url === '/api/create') created = JSON.parse(body.toString());
      res.end(JSON.stringify(req.url === '/api/tags' ? { models: [] } : { status: 'success' }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  put(Q, 'Qwen4-35B-A3B-Uncensored-AD-IQ3_S-00001-of-00002.gguf', 'part one');
  put(Q, 'Qwen4-35B-A3B-Uncensored-AD-IQ3_S-00002-of-00002.gguf', 'part two');
  put(Q, 'mmproj-Qwen4-35B-A3B-BF16.gguf', 'eyes');
  put('Half-GGUF', 'Half-Q4_K_M-00001-of-00003.gguf', 'x');
  put('Bad-GGUF', 'Bad-Q4_K_M.gguf', 'x');
  writeFileSync(join(ggufDir(), 'get.log'), `${Q}/mmproj-Qwen4-35B-A3B-BF16.gguf: OK\nBad-GGUF/Bad-Q4_K_M.gguf: FAILED\nfinished\n`);
  db.prepare("INSERT INTO providers (id, preset, kind, name, base_url, local) VALUES ('oll', 'ollama', 'ollama', 'Ollama', ?, 1)").run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
});
afterAll(() => void server.close());

describe('R303: model files on the server', () => {
  it('names them like the others, open ones stay recognisable', () => {
    expect(ollamaName('Qwen4-35B-A3B-Uncensored-AD-IQ3_S-00001-of-00002.gguf')).toBe('qwen4-35b-a3b-uncensored:ad-iq3_s');
    expect(ollamaName('Muse-Glimmer-1.5-30B-Uncensored-IQ3_XXS.gguf')).toBe('muse-glimmer-1.5-30b-uncensored:iq3_xxs');
    expect(ollamaName('plain.gguf')).toBe('plain');
    expect(logSays('a/b.gguf: OK\nnoise\n').get('b.gguf')).toBe('OK');
  });
  it('puts parts and eyes together, and says what is not complete', () => {
    const l = ggufModels();
    expect(l.find((m) => m.name.startsWith('qwen4'))).toMatchObject({ sees: true, sizeBytes: 20, files: [expect.stringMatching(/00001/), expect.stringMatching(/00002/), expect.stringMatching(/^mmproj/)] });
    expect(l.find((m) => m.name.startsWith('qwen4'))!.problem).toBeUndefined();
    expect(l.find((m) => m.name.startsWith('half'))!.problem).toBe('2 of the 3 parts are missing');
    expect(l.find((m) => m.name.startsWith('bad'))!.problem).toMatch(/FAILED/);
  });
  it('an admin adds it: every file uploaded, one model made; others cannot', async () => {
    const id = ggufModels().find((m) => m.sees)!.id;
    const post = (who: string, payload: object) => app.inject({ method: 'POST', url: '/api/ollama/oll/gguf', headers: bearer(who), payload });
    expect((await post('kid', { id })).statusCode).toBe(403);
    expect((await app.inject({ url: '/api/ollama/gguf', headers: bearer('kid') })).statusCode).toBe(403);
    expect((await post('boss', { id: '../../secret.key' })).statusCode).toBe(404);
    expect((await post('boss', { id: ggufModels().find((m) => m.name.startsWith('half'))!.id })).statusCode).toBe(409);
    expect((await post('boss', { id })).json()).toMatchObject({ state: 'running', model: 'qwen4-35b-a3b-uncensored:ad-iq3_s' });
    const job = async () => (await app.inject({ url: '/api/ollama/pulls', headers: bearer('boss') })).json()[0];
    await expect.poll(async () => (await job()).state, { timeout: 5000 }).toBe('done');
    const sha = (t: string) => `sha256:${createHash('sha256').update(t).digest('hex')}`;
    expect(created).toEqual({ model: 'qwen4-35b-a3b-uncensored:ad-iq3_s', stream: false, files: { 'Qwen4-35B-A3B-Uncensored-AD-IQ3_S-00001-of-00002.gguf': sha('part one'), 'Qwen4-35B-A3B-Uncensored-AD-IQ3_S-00002-of-00002.gguf': sha('part two'), 'mmproj-Qwen4-35B-A3B-BF16.gguf': sha('eyes') } });
    expect(blobs.get(sha('part two'))?.toString()).toBe('part two');
    expect(await job()).toMatchObject({ doneBytes: 40, totalBytes: 40 });
  });
});
