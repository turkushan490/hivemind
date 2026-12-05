import { afterAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { testApp } from './helpers.js';

let app: FastifyInstance | undefined;
afterAll(() => app?.close());

describe('/api/health busy', () => {
  it('says how many chat answers are being written (the updater waits for 0)', async () => {
    ({ app } = await testApp('healthbusy'));
    expect((await app.inject({ method: 'GET', url: '/api/health' })).json().busy).toEqual({ chats: 0 });
  });
});
