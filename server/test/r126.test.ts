// R126 (2026-12-19): "ask at the end how it went; after 4-5 bad ones take the model that did well, and keep a datasheet".
import type { ChatEvent } from '@hivemind/shared';
import { ratingOf } from '@hivemind/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bearer, testApp } from './helpers.js';

let app: FastifyInstance;
let store: typeof import('../src/services/chatStore.js');
let sheets: typeof import('../src/agent/modelSheets.js');
beforeAll(async () => {
  ({ app } = await testApp('r126', [['u1', 'user'], ['u2', 'user']]));
  store = await import('../src/services/chatStore.js');
  sheets = await import('../src/agent/modelSheets.js');
});
afterAll(() => app?.close());

const A = 'ollama/a-uncensored';
const B = 'ollama/b-abliterated';
const C = 'ollama/c-heretic';
const post = (url: string, payload: unknown, who = 'u1') => app.inject({ method: 'POST', url, headers: bearer(who), payload: payload as Record<string, unknown> });
const model = (m: string, kind?: 'chat' | 'code', reason = 'Auto'): ChatEvent => ({ type: 'model', model: m, level: 'normal', reason, ...(kind && { kind }) });

/** One question with an answer by `m` in a new chat. */
function answer(m: string, lock: 'locked' | 'unlocked' = 'locked') {
  const chat = store.createChat('u1', { title: 't', lock } as never);
  const q = store.appendMessage('u1', chat.id, { role: 'user', text: 'a question' });
  const a = store.appendMessage('u1', chat.id, { role: 'assistant', text: 'an answer', meta: { model: m }, events: [model(m, 'chat')] });
  return { chat, q, a, url: `/api/chats/${chat.id}/messages/${a.id}/rate` };
}

describe('R126: which model Auto takes after ratings', () => {
  const pick = (tally: [string, number, number][], failed: string[] = [], pool = [A, B, C]) =>
    sheets.chooseRated({ base: A, pool, tally: new Map(tally.map(([m, good, bad]) => [m, { good, bad }])), failed: new Set(failed) });
  it('keeps the model until it fails', () => {
    expect(pick([])).toEqual({ model: A });
    expect(pick([[A, 0, 3]]).model).toBe(A);
  });
  it('a bad answer: another model for this question, each failed one is skipped', () => {
    expect(pick([[A, 0, 1]], [A]).model).toBe(B);
    expect(pick([[A, 0, 1], [B, 0, 1]], [A, B]).model).toBe(C);
    expect(pick([], [A, B, C]).model).toBe(A);
  });
  it('after 4 bad ones the model that did well takes over, with the reason', () => {
    const p = pick([[A, 0, 4], [C, 2, 0]]);
    expect(p.model).toBe(C);
    expect(p.why).toMatch(/a-uncensored went wrong 4 of 4 times, c-heretic went well 2 of 2 times/);
    expect(pick([[A, 3, 4], [C, 2, 0]]).model).toBe(A); // mostly mixed: not avoided
  });
});

describe('R126: rating an answer', () => {
  it('judges the model that did the work, not the small step helper', () => {
    expect(sheets.ratedModel([model(A, 'code'), model(B, undefined, 'fast model for the steps; a writes the code')])).toEqual({ model: A, kind: 'code' });
    expect(sheets.ratedModel([], B)).toEqual({ model: B, kind: 'chat' });
    expect(sheets.ratedModel([])).toBeUndefined();
  });
  it('saves it on the answer and in the datasheet, replaces it, takes it back', async () => {
    const x = answer(A);
    expect((await post(x.url, { vote: 'bad', why: 'refused' })).json()).toMatchObject({ ok: true, model: A });
    expect([...sheets.failedOn('u1', x.q.id)]).toEqual([A]);
    const saved = () => ratingOf(store.listMessages('u1', x.chat.id).find((m) => m.id === x.a.id)!.events);
    expect(saved()).toEqual({ vote: 'bad', why: 'refused' });
    const rec = sheets.records('u1').get(A)!;
    expect(sheets.recordLine(rec)).toBe('chat: 0 good, 1 bad · failed on: refused to answer (1×)');
    await post(x.url, { vote: 'good' });
    expect(sheets.tallies('u1', 'chat').get(A)).toEqual({ good: 1, bad: 0 });
    await post(x.url, { vote: 'none' });
    expect(saved()).toBeUndefined();
    expect(sheets.records('u1').has(A)).toBe(false);
  });
  it('four bad ones: avoided; "forget" gives it a fresh start; another user has their own', async () => {
    for (let i = 0; i < 4; i++) await post(answer(B).url, { vote: 'bad', why: 'wrong' });
    expect(sheets.avoided(sheets.tallies('u1', 'chat').get(B))).toBe(true);
    expect(sheets.tallies('u2', 'chat').size).toBe(0);
    const list = (await app.inject({ method: 'GET', url: '/api/models/sheets', headers: bearer('u1') })).json() as { model: string }[];
    expect(list.find((s) => s.model === B)).toMatchObject({ where: 'gone', record: { kinds: [{ kind: 'chat', good: 0, bad: 4, avoided: true }] } });
    expect((await post('/api/models/sheets/forget', { model: B })).json()).toEqual({ ok: true, removed: 4 });
    expect(sheets.records('u1').has(B)).toBe(false);
  });
  it('refuses a wrong vote, an unknown reason and someone else', async () => {
    const x = answer(A);
    expect((await post(x.url, { vote: 'meh' })).statusCode).toBe(400);
    expect((await post(x.url, { vote: 'bad', why: 'free text of the chat' })).statusCode).toBe(400);
    expect((await post(x.url, { vote: 'good' }, 'u2')).statusCode).toBeGreaterThanOrEqual(400);
    expect(sheets.records('u1').has(A)).toBe(false);
  });
});
