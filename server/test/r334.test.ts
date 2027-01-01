// R334: every model call is counted for the chat, program or workflow that made it, and hidden names stay hidden.
import { readFileSync } from 'node:fs';
import type { UsageReport } from '@hivemind/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { bearer, testApp } from './helpers.js';

let app: FastifyInstance;
let db: Awaited<ReturnType<typeof testApp>>['db'];
let log: typeof import('../src/services/usageLog.js');
beforeAll(async () => {
  ({ app, db } = await testApp('r334', [['u1', 'admin'], ['u2', 'user']]));
  log = await import('../src/services/usageLog.js');
  db.exec("INSERT INTO chats (id, owner_id, title, lock) VALUES ('c1', 'u1', 'Boat plan', 'locked'), ('c2', 'u1', 'Secret name', 'unlocked'), ('c3', 'u2', 'Of someone else', 'locked')");
});
afterAll(() => app?.close());

const adapter = () =>
  log.counted({ listModels: async () => [], stream: async function* () { yield { type: 'token', text: 'hi' } as const; yield { type: 'done', inputTokens: 1000, outputTokens: 100 } as const; } }, 'p1', () => 0);
const call = async () => {
  for await (const _ of adapter().stream({ model: 'm1', messages: [] }, new AbortController().signal));
};
const user = (id: string, role: 'admin' | 'user', extra = {}) => ({ id, username: id, role, ...extra });
const group = (r: UsageReport, key: string) => r.groups.find((g) => g.key === key);

it('counts per chat, program and own work, and says no hidden or foreign names', async () => {
  await log.usageAs({ kind: 'chat', ownerId: 'u1', ref: 'c1' }, call);
  // A workflow the chat starts stays with the chat.
  await log.usageAs({ kind: 'chat', ownerId: 'u1', ref: 'c1' }, () => log.usageAs({ kind: 'workflow', ownerId: 'u1', ref: 'w1' }, call));
  await log.usageAs({ kind: 'chat', ownerId: 'u1', ref: 'c2' }, call);
  await log.usageAs({ kind: 'chat', ownerId: 'u2', ref: 'c3' }, call);
  await log.usageAs({ kind: 'api', ownerId: 'u1', name: 'Claude Code', tokenId: 't1' }, call);
  await call();

  const mine = log.usageReport(user('u1', 'admin'), 7, false);
  expect(group(mine, 'chat')!.items.map((i) => [i.label, i.calls, i.input, i.output])).toEqual([['Boat plan', 2, 2000, 200], ['Hidden (turn on unlock mode to see them)', 1, 1000, 100]]);
  expect(group(mine, 'api:Claude Code:t1')).toMatchObject({ label: 'Claude Code', items: [{ calls: 1 }] });
  expect(group(mine, 'own')!.items[0].calls).toBe(1);
  expect(mine.byDay).toHaveLength(7);
  expect(mine.byDay.at(-1)).toMatchObject({ calls: 4, input: 4000 });

  const all = log.usageReport(user('u1', 'admin'), 1, true);
  expect(group(all, 'chat')!.items.some((i) => i.key === 'user:u2')).toBe(true);
  expect(JSON.stringify(all)).not.toMatch(/Of someone else|Secret name/);
  // Somebody else sees only their own, and a program with a key no chat names at all.
  expect(log.usageReport(user('u2', 'user'), 1, true).groups.map((g) => g.key)).toEqual(['chat']);
  expect(JSON.stringify(log.usageReport(user('u1', 'admin', { tokenId: 't1' }), 1, false))).not.toContain('Boat plan');
});

it('R337: an answer that was stopped halfway counts too, and every group has its days', async () => {
  const cut = log.counted({ listModels: async () => [], stream: async function* () { yield { type: 'token', text: 'x'.repeat(400) } as const; throw new Error('stopped'); } } as never, 'p', () => 0);
  const run = async () => { for await (const _ of cut.stream({ model: 'm1', messages: [{ role: 'user', content: 'y'.repeat(40) }] }, new AbortController().signal)); };
  await log.usageAs({ kind: 'api', ownerId: 'u2', name: 'Game' }, () => run().catch(() => {}));
  const g = group(log.usageReport(user('u2', 'user'), 1, false), 'api:Game:')!;
  expect(g.items[0]).toMatchObject({ calls: 1, input: 10, output: 100 });
  expect(g.byDay).toMatchObject([{ calls: 1, input: 10, output: 100 }]);
});

it('the route answers, and asks for a login', async () => {
  expect((await app.inject({ url: '/api/stats/usage?days=1' })).statusCode).toBe(401);
  const r = await app.inject({ url: '/api/stats/usage?days=1', headers: bearer('u1') });
  expect(r.statusCode).toBe(200);
  expect(r.json().compare[0]).toMatchObject({ id: 'claude-opus-5-6', input: 4, output: 20 });
});

it('what was counted before the update is taken over', () => {
  const src = readFileSync(new URL('../src/db/index.ts', import.meta.url), 'utf8');
  const from = src.indexOf('INSERT INTO usage_log (at, owner_id, kind, ref, provider_id');
  db.exec(`DELETE FROM usage_log;
    INSERT INTO extern_chats (id, owner_id, title, client, session, created_at, updated_at) VALUES ('e1', 'u1', 'Game code', 'Claude Code', 's', 0, 0);
    INSERT INTO extern_messages (chat_id, role, text, tokens, ms, status, at) VALUES ('e1', 'assistant', '', 70, 2000, 'done', unixepoch('2026-12-31 10:00:00') * 1000);
    INSERT INTO run_usage (run_id, owner_id, node_id, node_type, provider_id, model, input_tokens, output_tokens, cost, at) VALUES
      ('r1', 'u1', 'v1', 'api', 'p', 'm', 500, 70, 0, '2026-12-31 10:00:03'), ('r2', 'u1', 'n', 'llm', 'p', 'm', 5, 6, 0, '2026-12-30 10:00:03');
    INSERT INTO chat_messages (id, chat_id, role, text, meta, created_at) VALUES
      ('m1', 'c1', 'assistant', '', '{"stats":{"model":"m","inputTokens":900,"outputTokens":80,"seconds":1}}', '2026-12-30T05:49:38.196Z'),
      ('m2', 'c1', 'assistant', '', 'broken', '2026-12-30T05:49:38.196Z'), ('m3', 'c1', 'assistant', '', NULL, '2026-12-30T05:49:38.196Z');`);
  db.exec(src.slice(from, src.indexOf('`', from)));
  expect(db.prepare('SELECT kind, ref, name, input, output, at > 1e12 AS ms FROM usage_log ORDER BY kind').all()).toEqual([
    { kind: 'api', ref: 'e1', name: 'Claude Code', input: 500, output: 70, ms: 1 },
    { kind: 'chat', ref: 'c1', name: null, input: 900, output: 80, ms: 1 },
    { kind: 'workflow', ref: null, name: null, input: 5, output: 6, ms: 1 },
  ]);
});
