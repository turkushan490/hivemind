import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { outsidePlace, outsideTurn } from '../src/services/outsideLine.js';
import { bearer, testApp } from './helpers.js';

const wait = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
let app: FastifyInstance;
beforeAll(async () => {
  let db;
  ({ app, db } = await testApp('r353', [['u1', 'admin']]));
  db.prepare("INSERT INTO providers (id, preset, kind, name, base_url, local) VALUES ('home', 'custom', 'openai', 'Home', 'http://home.test/v1', 1)").run();
});
afterAll(() => (vi.unstubAllGlobals(), app?.close()));

it('outside calls go one at a time, and the waiting one reads its place', async () => {
  let busy = 0;
  let most = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (String(url).endsWith('/models')) return new Response(JSON.stringify({ data: [{ id: 'm', context_length: 32000 }] }), { headers: { 'content-type': 'application/json' } });
    most = Math.max(most, ++busy);
    await wait(150);
    busy--;
    return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: 'hi' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
  }));
  const ask = (stream: boolean) => app.inject({ method: 'POST', url: '/v1/chat/completions', headers: { ...bearer(), 'x-hivemind-client': 'Game' }, payload: { model: 'home/m', stream, messages: [{ role: 'user', content: 'x' }] } });
  const first = ask(true);
  await wait(60);
  const all = await Promise.all([first, ask(true), ask(false)]);
  expect(most).toBe(1);
  expect(all.map((r) => r.statusCode)).toEqual([200, 200, 200]);
  expect(all[0].body).not.toContain('in the queue');
  expect(all[1].body).toContain('in the queue, place 1: HiveMind works for Game (m) now');
  // The place never ends up in the answer.
  const text = all[1].body.split('\n').filter((l) => l.startsWith('data: {')).map((l) => JSON.parse(l.slice(6)).choices?.[0]?.delta?.content ?? '').join('');
  expect(text).toBe('hi');
  expect(all[2].json().choices[0].message.content).toBe('hi');
});

it('code goes before pictures that wait, and who leaves is out of the line', async () => {
  const done: string[] = [];
  let free = () => {};
  const gone = new AbortController();
  const a = outsideTurn('a', 'A (3D model)', () => new Promise<void>((ok) => (free = ok)), { priority: 150 });
  const pic = outsideTurn('pic', 'P', async () => void done.push('pic'), { priority: 150 });
  const left = outsideTurn('left', 'L', async () => void done.push('left'), { priority: 100, signal: gone.signal });
  const code = outsideTurn('code', 'C', async () => void done.push('code'), { priority: 100 });
  expect([outsidePlace('left')?.place, outsidePlace('code')?.place, outsidePlace('pic')?.place, outsidePlace('a')]).toEqual([1, 2, 3, undefined]);
  gone.abort();
  await expect(left).rejects.toThrow('Cancelled');
  expect(outsidePlace('code')?.place).toBe(1);
  free();
  await Promise.all([a, pic, code]);
  expect(done).toEqual(['code', 'pic']);
});
