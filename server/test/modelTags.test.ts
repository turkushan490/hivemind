import type { FastifyInstance } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bearer, testApp } from './helpers.js';

let app: FastifyInstance;
let db: DatabaseSync;

beforeAll(async () => {
  ({ app, db } = await testApp('modeltags', [
    ['u1', 'admin'],
    ['u2', 'user'],
    ['v1', 'viewer'],
  ]));
  db.prepare("INSERT INTO providers (id, preset, kind, name, base_url, local) VALUES ('box', 'ollama', 'ollama', 'Fake box', 'http://box.test', 1)").run();
});
afterAll(() => app?.close());

const put = (payload: unknown, who = 'u1') => app.inject({ method: 'PUT', url: '/api/model-tags', headers: bearer(who), payload: payload as Record<string, unknown> });
const get = async (who = 'u1') => (await app.inject({ method: 'GET', url: '/api/model-tags', headers: bearer(who) })).json() as Record<string, string[]>;

describe('Settings → Models: user tags per model', () => {
  it('stores tags (cleaned, no duplicates) and lists them by "provider/model"', async () => {
    const res = await put({ providerId: 'box', model: 'hf.co/x/y:Q4_K_M', tags: ['  coding ', 'Coding', 'HiveBot', '', 42, 'a'.repeat(60)] });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ tags: ['coding', 'HiveBot', 'a'.repeat(24)] });
    expect((await get())['box/hf.co/x/y:Q4_K_M']).toEqual(['coding', 'HiveBot', 'a'.repeat(24)]);
  });

  it('an empty list removes the entry', async () => {
    await put({ providerId: 'box', model: 'gone:latest', tags: ['tmp'] });
    expect((await get())['box/gone:latest']).toEqual(['tmp']);
    await put({ providerId: 'box', model: 'gone:latest', tags: [] });
    expect((await get())['box/gone:latest']).toBeUndefined();
  });

  it('refuses bad input, unknown providers and viewers', async () => {
    expect((await put({ providerId: 'box', model: 'm' })).statusCode).toBe(400);
    expect((await put({ providerId: 'box', tags: [] })).statusCode).toBe(400);
    expect((await put({ providerId: 'a/b', model: 'm', tags: [] })).statusCode).toBe(400);
    expect((await put({ providerId: 'nope', model: 'm', tags: ['x'] })).statusCode).toBe(404);
    expect((await put({ providerId: 'box', model: 'm', tags: ['x'] }, 'v1')).statusCode).toBe(403);
  });

  it('needs a login', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/model-tags' });
    expect(res.statusCode).toBe(401);
  });
});
