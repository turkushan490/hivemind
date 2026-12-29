// R307: the real GPU turns: two pinned test calls run side by side, a chat takes the freed card, ComfyUI waits for both.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { db } from '../src/db/index.js';
import { streamModel } from '../src/agent/chatAgentDeps.js';
import { gpuHostOf } from '../src/api/providers.js';
import { holdHost } from '../src/engine/run.js';
import { pinGpu, testLanes, useAs } from '../src/services/modelUse.js';

const G = 1024 ** 3;
let srv: Server;
let base = '';
/** The calls being answered: model → route and how to end it. */
const open = new Map<string, { route?: string; end: () => void }>();
beforeAll(async () => {
  srv = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const json = (x: unknown) => res.end(JSON.stringify(x));
      const on = (uuid: string) => [...open.values()].filter((o) => o.route === uuid).length;
      if (req.url === '/router/status') return json({ routes: [{ option: 0, name: 'GPU 0 (NVIDIA GeForce RTX 3080)', cpu: false, uuid: 'GPU-a', free_mb: 9500, inflight: on('GPU-a') }, { option: 1, name: 'GPU 1 (Tesla T4)', cpu: false, uuid: 'GPU-b', free_mb: 15000, inflight: on('GPU-b') }] });
      if (req.url === '/api/tags') return json({ models: ['one', 'two', 'chat', 'giant'].map((name) => ({ name, model: name, size: name === 'giant' ? 30 * G : 2 * G })) });
      if (req.url !== '/api/chat') return json({ models: [] });
      const { model } = JSON.parse(body) as { model: string };
      const end = () => (open.delete(model), res.end(`${JSON.stringify({ message: { content: 'ok' }, done: true, eval_count: 1 })}\n`));
      open.set(model, { route: req.headers['x-ollama-route'] as string | undefined, end });
      res.on('close', () => open.delete(model));
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  db.prepare("INSERT OR IGNORE INTO users (id, username, pw_hash, role) VALUES ('u307l', 'lanes307', 'x', 'admin')").run();
  db.prepare("INSERT INTO providers (id, name, preset, kind, base_url, local, enabled) VALUES ('ol307', 'Ollama', 'ollama', 'ollama', ?, 1, 1)").run(base);
});
afterAll(() => ((testLanes.on = false), srv.close()));

const call = (model: string, signal = new AbortController().signal) =>
  (async () => {
    for await (const _ of streamModel('u307l', `ol307/${model}`, { model, messages: [{ role: 'user', content: 'hi' }] }, signal));
  })();
const test = (model: string, route: string, signal?: AbortSignal) => useAs('Model test', async () => (pinGpu(route, model), call(model, signal)));

describe('GPU turns of the Model test', () => {
  it('two cards at once; a chat takes the card that was freed; an exclusive job waits for all', async () => {
    testLanes.on = true;
    const stop = new AbortController();
    const one = test('one', 'GPU-a', stop.signal).catch(() => 'stopped');
    const two = test('two', 'GPU-b');
    await vi.waitFor(() => expect([...open].map(([m, o]) => `${m} ${o.route}`).sort()).toEqual(['one GPU-a', 'two GPU-b']), 8000);
    stop.abort();
    await one;
    const chat = call('chat');
    await vi.waitFor(() => expect(open.get('chat')?.route).toBe('GPU-a'), 8000);
    expect(open.has('two')).toBe(true);
    let comfy = false;
    const job = holdHost(gpuHostOf({ preset: 'ollama', base_url: base })).then((release) => ((comfy = true), release()));
    open.get('chat')!.end();
    await chat;
    expect(comfy).toBe(false);
    open.get('two')!.end();
    await two;
    await job;
    expect(comfy).toBe(true);
  });
  it('a chat model that fits on no single card waits for the whole machine', async () => {
    const two = test('two', 'GPU-b');
    await vi.waitFor(() => expect(open.has('two')).toBe(true), 8000);
    const chat = call('giant');
    await new Promise((r) => setTimeout(r, 3500));
    expect(open.has('giant')).toBe(false);
    open.get('two')!.end();
    await two;
    await vi.waitFor(() => expect(open.has('giant')).toBe(true), 8000);
    open.get('giant')!.end();
    await chat;
  });
});
