import { afterAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { testApp } from './helpers.js';

let app: FastifyInstance | undefined;
afterAll(() => app?.close());

describe('/api/health busy', () => {
  it('says how many chat answers are being written (the updater waits for 0)', async () => {
    ({ app } = await testApp('healthbusy'));
    const busy = (await app.inject({ method: 'GET', url: '/api/health' })).json().busy;
    expect(busy.chats).toBe(0);
    // The updater also needs a quiet spell (seconds since chat work last ended), not one "0" reading.
    expect(typeof busy.idleSeconds).toBe('number');
    expect(busy.idleSeconds).toBeGreaterThanOrEqual(0);
  });
});
