// R303: the Model test's columns are kept per user, PC and phone apart; reading speed; the agent score per model.
import { agentScores, honestTry, mergeBenchPrefs, plainWhy, serverError, type AgentEvalRun, type AgentEvalTry } from '@hivemind/shared';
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

describe('the agent test', () => {
  const t = (o: Partial<AgentEvalTry>): AgentEvalTry => ({ ok: false, calls: 2, promptTokens: 1, ms: 1, lines: 1, toolCalls: 0, badCalls: 0, ...o });
  it('a refusal of the server is not run, a wrong call of the model is a failure', () => {
    const think = 'it broke off: Ollama /api/chat failed: HTTP 400 {"error":"\\"m\\" does not support thinking"}';
    expect(honestTry(t({ why: think })).notRun).toBe(true);
    expect(plainWhy(honestTry(t({ why: think })))).toMatch(/^Not run: the server refused/);
    expect(plainWhy(honestTry(t({ why: 'it took more than 12 minutes' })))).toBe('Not run: it took more than 12 minutes');
    expect(honestTry(t({ why: 'the row is still missing' })).notRun).toBeUndefined();
    expect(serverError('HTTP 500 invalid tool call arguments')).toBe(false);
    expect(serverError('fake/model gave an empty answer')).toBe(false);
  });
  it('says in plain words what it did instead', () => {
    expect(plainWhy(t({ why: 'no project files', offered: 0 }))).toBe('No project files: HiveMind gave it no tools in this job');
    expect(plainWhy(t({ why: 'no project files', offered: 9, instead: 'text' }))).toContain('wrote the tool call as text');
    expect(plainWhy(t({ ok: true }))).toBeUndefined();
  });
  it('an order in two steps is never asked about, a bare prompt is a prompt, a pasted page is no file', async () => {
    const { barePrompts, looksFirst, pastedFile } = await import('../src/agent/chatAgent.js');
    expect(looksFirst('First check what picture models we have, then make a castle at night.')).toBe(true);
    expect(looksFirst('Can you check what models we have first?')).toBe(false);
    expect(looksFirst('Make a castle at night.')).toBe(false);
    expect(barePrompts('a red fox in the snow, soft light, detailed fur')).toHaveLength(1);
    expect(barePrompts('{"prompts":["a red fox in the snow"]}')).toEqual(['a red fox in the snow']);
    expect(barePrompts('Sure, I will make a fox, a wolf, and more.')).toEqual([]);
    expect(barePrompts('Which style do you want, real, anime, or paint?')).toEqual([]);
    expect(pastedFile(`\`\`\`html\n${'<p>x</p>'.repeat(20)}\n\`\`\``)).toBe(true);
  });
  it('Auto takes only an open model that did enough jobs, and better than the one now', async () => {
    const { agentCandidates } = await import('../src/agent/chatAgentDeps.js');
    const s = (pct: number, asked = 20) => ({ pct, passed: 1, asked, at: 'x' });
    const ids = ['o/a-abliterated', 'o/b-uncensored', 'o/limited', 'o/few-uncensored'];
    const scores = { 'o/a-abliterated': s(60), 'o/b-uncensored': s(80), 'o/limited': s(99), 'o/few-uncensored': s(95, 4), 'o/now-uncensored': s(70) };
    expect(agentCandidates(ids, scores, 'o/now-uncensored')).toEqual([{ id: 'o/b-uncensored', pct: 80, was: 70 }]);
    expect(agentCandidates(ids, scores, 'o/untested').map((c) => c.id)).toEqual(['o/b-uncensored', 'o/a-abliterated']);
  });
  it('ticks: all by default, more than 10, none; and each person their own "use the best one"', async () => {
    const ev = await import('../src/agent/agentEval.js');
    const many = Array.from({ length: 14 }, (_, i) => `p/m${i}`);
    expect(ev.agentAll()).toBe(true);
    ev.setAgentEval({ models: many });
    expect(ev.agentEvalModels()).toEqual(many);
    ev.setAgentEval({ models: [] });
    expect([ev.agentAll(), ev.agentEvalModels()]).toEqual([false, []]);
    ev.setAgentEval({ models: 'all' });
    expect(ev.agentAll()).toBe(true);
    const url = '/api/models/agent-test';
    // R301 F: on by itself, off for who switches it off.
    expect((await app.inject({ method: 'PUT', url: `${url}/use-best`, headers: bearer('u2'), payload: { on: false } })).json().useBest).toBe(false);
    expect((await app.inject({ url, headers: bearer('u1') })).json()).toMatchObject({ useBest: true, all: true, chat: { locked: { normal: expect.any(String) } } });
  });
});
