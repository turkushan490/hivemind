// R219: the Problems page: only a real problem is red and counts for the badge; HiveMind's own normal work is a notice.
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance } from 'fastify';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Problem } from '@hivemind/shared';
import { bearer, testApp } from './helpers.js';

let app: FastifyInstance;
let db: typeof import('../src/db/index.js').db;
let errors: typeof import('../src/errors.js');

beforeAll(async () => {
  ({ app, db } = await testApp('r219', [['u1', 'admin'], ['x1', 'user']]));
  errors = await import('../src/errors.js');
});

const call = (who: string, method: 'GET' | 'POST' | 'DELETE', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: bearer(who), ...(payload !== undefined && { payload: payload as Record<string, unknown> }) });

describe('R219: migration of old rows', () => {
  it('marks only our own normal messages as notices; anything that failed stays a problem', () => {
    const source = readFileSync(new URL('../src/db/index.ts', import.meta.url), 'utf8');
    const list = source.slice(source.indexOf('export const MIGRATIONS'), source.indexOf('];\n', source.indexOf('export const MIGRATIONS')));
    const all = [...list.matchAll(/`([\s\S]*?)`,/g)].map((m) => m[1]);
    const at = all.findIndex((m) => /ALTER TABLE error_log ADD COLUMN level/.test(m));
    expect(at).toBe(all.length - 1);
    const d = new DatabaseSync(':memory:');
    for (const m of all.slice(0, at)) d.exec(m);
    const add = d.prepare('INSERT INTO error_log (source, message) VALUES (?, ?)');
    const rows: [string, string, 'problem' | 'notice'][] = [
      ['provider', 'GPU priority: Moved qwen3:8b to the Tesla T4, to make room on the RTX 3080 for the pictures', 'notice'],
      ['provider', 'GPU priority: Unloaded gemma3: unused for 12 min, needed for a conversation', 'notice'],
      ['provider', 'GPU priority: moving qwen3 failed: out of memory', 'problem'],
      ['server', 'Nightly model test: 13 models tested — a, b, c', 'notice'],
      ['server', 'Nightly model test: 2 models failed — a: timed out', 'problem'],
      ['provider', 'GPU watcher: moved qwen3 fully onto the GPU (was 40% CPU, 5 GB)', 'notice'],
      ['provider', 'GPU watcher: moving qwen3 onto the GPU failed', 'problem'],
      ['voice', 'Speech to text was slow: 12.3 s', 'notice'],
      ['server', 'Chat turn: boom', 'problem'],
      ['web', 'Page crashed: Failed to fetch dynamically imported module: /assets/Model3dViewer-abc.js', 'problem'],
      ['server', 'Something about GPU priority: in the middle', 'problem'],
    ];
    for (const [s, m] of rows) add.run(s, m);
    d.exec(all[at]);
    const got = d.prepare('SELECT message, level FROM error_log ORDER BY id').all() as { message: string; level: string }[];
    expect(got.map((r) => r.level)).toEqual(rows.map((r) => r[2]));
    // A new row without a level is a problem.
    add.run('server', 'GPU priority: new');
    expect((d.prepare('SELECT level FROM error_log ORDER BY id DESC LIMIT 1').get() as { level: string }).level).toBe('problem');
  });
});

describe('R219: problem or notice', () => {
  it('logError stores the level (default problem); the list filters; only problems count as unseen', async () => {
    db.prepare('DELETE FROM error_log').run();
    const p = errors.logError({ source: 'server', message: 'Chat turn: it broke' })!;
    const n1 = errors.logError({ source: 'provider', level: 'notice', message: 'GPU priority: Moved a to the T4' })!;
    const n2 = errors.logError({ source: 'provider', level: 'notice', message: 'GPU priority: Moved a to the T4' })!;
    const list = (await call('u1', 'GET', '/api/problems')).json() as Problem[];
    expect(list.map((r) => [r.id, r.level])).toEqual([
      [n2, 'notice'],
      [n1, 'notice'],
      [p, 'problem'],
    ]);
    expect(((await call('u1', 'GET', '/api/problems?level=notice')).json() as Problem[]).map((r) => r.id)).toEqual([n2, n1]);
    expect(((await call('u1', 'GET', '/api/problems?level=problem')).json() as Problem[]).map((r) => r.id)).toEqual([p]);
    expect((await call('u1', 'GET', '/api/problems/unseen')).json()).toEqual({ unseen: 1 });
    // Ten more notices never raise the badge.
    for (let i = 0; i < 10; i++) errors.logError({ source: 'server', level: 'notice', message: `Nightly model test: ${i} models tested — x` });
    expect((await call('u1', 'GET', '/api/problems/unseen')).json()).toEqual({ unseen: 1 });
    await call('u1', 'POST', '/api/problems/seen');
    expect((await call('u1', 'GET', '/api/problems/unseen')).json()).toEqual({ unseen: 0 });
    errors.logError({ source: 'server', message: 'Nightly model test: 1 model failed — a: timed out' });
    expect((await call('u1', 'GET', '/api/problems/unseen')).json()).toEqual({ unseen: 1 });
  });

  it('the page may report a notice (it reloaded itself), anything else is a problem', async () => {
    db.prepare('DELETE FROM error_log').run();
    await call('x1', 'POST', '/api/problems/report', { message: 'Page reloaded itself after a HiveMind update', level: 'notice' });
    await call('x1', 'POST', '/api/problems/report', { message: 'Page error: x', level: 'whatever' });
    await call('x1', 'POST', '/api/problems/report', { message: 'Page crashed: y' });
    const got = (await call('x1', 'GET', '/api/problems')).json() as Problem[];
    expect(got.map((r) => r.level)).toEqual(['problem', 'problem', 'notice']);
    expect((await call('x1', 'GET', '/api/problems/unseen')).json()).toEqual({ unseen: 2 });
  });

  it('Clear follows the filter and says how many went', async () => {
    db.prepare('DELETE FROM error_log').run();
    errors.logError({ source: 'server', message: 'broke' });
    errors.logError({ source: 'server', level: 'notice', message: 'fine' });
    errors.logError({ source: 'server', level: 'notice', message: 'fine' });
    expect((await call('u1', 'DELETE', '/api/problems?level=notice')).json()).toEqual({ ok: true, changed: 2 });
    expect(((await call('u1', 'GET', '/api/problems')).json() as Problem[]).map((r) => r.message)).toEqual(['broke']);
    expect((await call('u1', 'DELETE', '/api/problems')).json()).toEqual({ ok: true, changed: 1 });
  });
});
