import type { Chat, ChatEvent } from '@hivemind/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { bearer, testApp } from './helpers.js';

/** A busy guest is cut off when the owner stops or deletes the link: an answer that only ends when it is aborted. */
vi.mock('../src/agent/chatAgent.js', () => ({
  async *chatAgentTurn(input: { signal?: AbortSignal }): AsyncGenerator<ChatEvent> {
    yield { type: 'token', text: 'working on it' };
    await new Promise<void>((done) => (input.signal?.aborted ? done() : input.signal?.addEventListener('abort', () => done())));
  },
}));

let app: FastifyInstance;

beforeAll(async () => {
  ({ app } = await testApp('sharecut', [['a', 'user']]));
});
afterAll(() => app?.close());

const until = async (ok: () => boolean) => {
  for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
};

describe('shared link cut-off', () => {
  for (const how of ['turn off', 'delete'] as const) {
    it(`ends a running guest answer when the link is ${how === 'turn off' ? 'turned off' : 'deleted'}`, async () => {
      const c = (await app.inject({ method: 'POST', url: '/api/chats', headers: bearer('a'), payload: { preset: 'chat' } })).json() as Chat;
      const s = (await app.inject({ method: 'POST', url: `/api/chats/${c.id}/shares`, headers: bearer('a'), payload: { kind: 'prompt' } })).json() as { id: string; token: string };
      const { turnRunning } = await import('../src/api/chats.js');
      const turn = app.inject({ method: 'POST', url: `/api/share/${s.token}/turn`, payload: { text: 'go' } });
      await until(() => turnRunning(c.id));
      expect(turnRunning(c.id)).toBe(true);
      // A second guest prompt waits for the running one.
      expect((await app.inject({ method: 'POST', url: `/api/share/${s.token}/turn`, payload: { text: 'me too' } })).statusCode).toBe(409);

      if (how === 'turn off') await app.inject({ method: 'PATCH', url: `/api/shares/${s.id}`, headers: bearer('a'), payload: { active: false } });
      else await app.inject({ method: 'DELETE', url: `/api/shares/${s.id}`, headers: bearer('a') });

      const res = await turn; // resolves only because the stream was ended
      expect(res.body).toContain('working on it');
      expect(res.body).toContain('This shared link was stopped');
      await until(() => !turnRunning(c.id));
      expect(turnRunning(c.id)).toBe(false);
    });
  }
});
