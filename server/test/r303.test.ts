// R303: the Model test's columns are kept per user, PC and phone apart; reading speed; the agent score per model.
import { agentScores, mergeBenchPrefs, type AgentEvalRun, type AgentEvalTry } from '@hivemind/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bearer, testApp } from './helpers.js';

let app: FastifyInstance;
beforeAll(async () => {
  ({ app } = await testApp('r303', [['u1', 'admin'], ['u2', 'user']]));
});
afterAll(() => app.close());

describe('columns', () => {
  it('keeps PC, phone and own sets apart, and drops what it does not know', () => {
    const one = mergeBenchPrefs({}, { pc: { cols: ['code', 'nope', 'code', 'load'], level: 'hard' } });
    expect(one).toEqual({ pc: { cols: ['code', 'load'], level: 'hard' }, sets: [] });
    const two = mergeBenchPrefs(one, { phone: { cols: ['speed'], level: 'x' }, sets: [{ name: ' Mine ', cols: ['size'] }, { name: '', cols: ['size'] }, { name: 'Empty', cols: [] }, null] });
    expect(two).toEqual({ pc: { cols: ['code', 'load'], level: 'hard' }, phone: { cols: ['speed'], level: 'all' }, sets: [{ name: 'Mine', cols: ['size'] }] });
    expect(mergeBenchPrefs(two, { sets: [] }).sets).toEqual([]);
    expect(mergeBenchPrefs(two, 'rubbish')).toEqual(two);
  });

  it('saves them on the server, per user', async () => {
    const url = '/api/models/bench/columns';
    const get = async (who = 'u1') => (await app.inject({ url, headers: bearer(who) })).json() as unknown;
    expect(await get()).toEqual({ sets: [] });
    await app.inject({ method: 'PUT', url, headers: bearer(), payload: { pc: { cols: ['load', 'speed'], level: 'easy' } } });
    await app.inject({ method: 'PUT', url, headers: bearer(), payload: { phone: { cols: ['score'], level: 'all' } } });
    expect(await get()).toEqual({ pc: { cols: ['load', 'speed'], level: 'easy' }, phone: { cols: ['score'], level: 'all' }, sets: [] });
    expect(await get('u2')).toEqual({ sets: [] });
    expect((await app.inject({ url })).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/models/bench', headers: bearer() })).json().agent).toEqual({});
  });
});

describe('numbers', () => {
  it('measures reading speed on long prompts only', async () => {
    const { readSpeed } = await import('../src/agent/modelBench.js');
    expect(readSpeed([{ inputTokens: 50, readMs: 40 }, { inputTokens: 2000, readMs: 1000 }, { inputTokens: 4000, readMs: 1000 }, { inputTokens: 9000, readMs: 1000 }])).toBe(4000);
    expect(readSpeed([{ inputTokens: 50, readMs: 40 }, { inputTokens: 5000 }])).toBeUndefined();
  });

  it('gives the agent score of the newest run in which something ran', () => {
    const t = (ok: boolean, notRun?: true): AgentEvalTry => ({ ok, ...(notRun && { notRun }), calls: 1, promptTokens: 1, ms: 1, lines: 1, toolCalls: 0, badCalls: 0 });
    const run = (at: string, tasks: AgentEvalRun['tasks']): AgentEvalRun => ({ model: 'o/a', version: '1', startedAt: at, finishedAt: at, tasks });
    const s = agentScores([run('2026-12-03', { 1: [t(false, true)] }), run('2026-12-02', { 1: [t(true), t(true)], 2: [t(true), t(false)], 3: [t(false, true)] }), run('2026-12-01', { 1: [t(false)] })]);
    expect(s).toEqual({ 'o/a': { pct: 75, passed: 1, asked: 2, at: '2026-12-02' } });
  });
});
