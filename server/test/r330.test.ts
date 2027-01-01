import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { testApp } from './helpers.js';

let app: FastifyInstance;
let db: typeof import('../src/db/index.js').db;
const as = (who: string) => ({ cookies: { hm_session: who } });

beforeAll(async () => {
  ({ app, db } = await testApp('r330', [['u1', 'admin'], ['u2', 'user']]));
  const { sha256 } = await import('../src/crypto.js');
  for (const u of ['u1', 'u2']) db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)').run(sha256(u), u, Date.now() + 600_000);
  db.prepare("INSERT INTO api_tokens (id, user_id, name, token_hash, prefix) VALUES ('old', 'u1', 'old', ?, 'hm_old')").run(sha256('hm_old_key'));
});
afterAll(() => app?.close());

it('R330: the owner gets the key back in the browser; nobody else, and no key can read keys', async () => {
  const made = (await app.inject({ method: 'POST', url: '/api/tokens', payload: { name: 'claude' }, ...as('u1') })).json() as { id: string; token: string };
  const url = `/api/tokens/${made.id}/key`;
  expect((await app.inject({ method: 'GET', url, ...as('u1') })).json()).toEqual({ token: made.token });
  expect((await app.inject({ method: 'GET', url, ...as('u2') })).statusCode).toBe(404);
  expect((await app.inject({ method: 'GET', url })).statusCode).toBe(401);
  expect((await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${made.token}` } })).statusCode).toBe(403);
  expect((db.prepare('SELECT token_enc AS e FROM api_tokens WHERE id = ?').get(made.id) as { e: string }).e).not.toContain(made.token);
  expect((await app.inject({ method: 'GET', url: '/api/tokens', ...as('u1') })).body).not.toContain(made.token);
});

it('R330: an older key fills in once it is used', async () => {
  const get = () => app.inject({ method: 'GET', url: '/api/tokens/old/key', ...as('u1') });
  expect((await get()).statusCode).toBe(409);
  await app.inject({ method: 'GET', url: '/api/tokens', headers: { authorization: 'Bearer hm_old_key' } });
  expect((await get()).json()).toEqual({ token: 'hm_old_key' });
});
