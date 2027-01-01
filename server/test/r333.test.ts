// R333: "No night work today": one click sends every night job away until noon, also after a restart.
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { bearer, testApp } from './helpers.js';

let app: FastifyInstance;
let db: Awaited<ReturnType<typeof testApp>>['db'];
let setClock: typeof import('../src/clock.js').setClock;
let setSetting: typeof import('../src/db/index.js').setSetting;
let n: typeof import('../src/services/nightOff.js');
let p: typeof import('../src/services/personFirst.js');
beforeAll(async () => {
  ({ app, db } = await testApp('r333', [['u1', 'admin'], ['u2', 'user']]));
  ({ setClock } = await import('../src/clock.js'));
  ({ setSetting } = await import('../src/db/index.js'));
  n = await import('../src/services/nightOff.js');
  p = await import('../src/services/personFirst.js');
});
afterAll(() => app?.close());

const at = (h: number, m = 0) => {
  const d = new Date();
  d.setHours(h, m, 0, 0);
  setClock(() => d);
};
beforeEach(() => {
  p.resetPerson();
  db.exec("DELETE FROM settings WHERE key LIKE 'models.bench%' OR key = 'night.offUntil'");
});
afterEach(() => {
  setClock();
  p.resetPerson();
});

it('the button shows only when night work is on or near', () => {
  at(1);
  expect(n.nightNow()).toEqual({ show: false });
  at(3, 30); // the Model test is 05:00-09:00
  expect(n.nightNow()).toEqual({ show: true, job: 'Model test', startsAt: '05:00' });
  at(6);
  expect(n.nightNow()).toEqual({ show: true, job: 'Model test' });
  at(14);
  expect(n.nightNow().show).toBe(false);
});

it('a click stops what runs and keeps the rest away, also after a restart; a second click undoes it', () => {
  const piece = p.personStops(new AbortController().signal);
  expect(p.personHere()).toBe(false);
  expect(n.setNightOff(true)).toEqual({ show: true, off: '12:00' });
  expect(piece.yielded()).toBe(true);
  expect(p.personHere()).toBe(true);
  expect(p.personWhy()).toContain('No night work today');
  expect(p.personWhy(true)).toBeUndefined(); // a test started by hand still runs
  p.setNightOffUntil(0);
  n.loadNightOff();
  expect(p.nightOffUntil()).toBeGreaterThan(Date.now());
  n.setNightOff(false);
  expect(p.personHere()).toBe(false);
});

it('it ends by itself at noon', () => {
  setSetting('night.offUntil', String(Date.now() - 1000));
  n.loadNightOff();
  expect(p.personHere()).toBe(false);
});

it('only an admin can use it', async () => {
  const put = (who: string) => app.inject({ method: 'PUT', url: '/api/night', headers: bearer(who), payload: { off: true } });
  expect((await put('u1')).json().off).toBe('12:00');
  expect((await put('u2')).statusCode).toBe(403);
});
