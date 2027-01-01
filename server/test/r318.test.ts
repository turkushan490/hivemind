// R318: which model does which work: the tools gate, "unsure" = try the fast one first, what real work teaches, small roles.
import { describe, expect, it } from 'vitest';
import { candidatesOf, type Candidate, type PickCase, pickModel, pickRole, type PickResult, pickWork, toolsFact } from '@hivemind/shared';
import { bestModelTool, choiceLine, choiceNote, choose, noteReal, realScores, tryLine, tryResult } from '../src/agent/bestModel.js';

type L = 'easy' | 'normal' | 'hard';
const at = (level: L, pct: number, n = 5): PickCase[] => Array.from({ length: n }, () => ({ ok: pct === 100, level, points: pct / 5, max: 20 }));
const m = (id: string, pct: number, tps: number, x: Partial<Candidate> = {}, level: L = 'easy'): Candidate => ({ id: `o/${id}-uncensored`, cases: at(level, pct), tps, loadMs: 1000, ...x });

describe('R318: score, speed and the tools gate', () => {
  it('100% fast beats 100% slow, and the line says how much slower', () => {
    const p = pickModel('code', 'hard', [m('slow', 100, 10, {}, 'hard'), m('fast', 100, 60, {}, 'hard')])!;
    expect(p).toMatchObject({ id: 'o/fast-uncensored', slower: { id: 'o/slow-uncensored' } });
    expect(p.tryFirst).toBeUndefined();
    expect(choiceLine(p)).toBe('🏅 fast-uncensored for hard coding: 100%, 60 tokens/s (slow-uncensored also has 100% but is 6x slower)');
  });
  it('a model that cannot use tools is out of coding, with the reason; none passes = the best, and it is said', () => {
    const r = (id: string, code: number, tools: number | undefined): PickResult => ({ model: `o/${id}-uncensored`, v: 2, tps: 50, loadMs: 1, scores: { code: { cases: at('hard', code) }, ...(tools !== undefined && { tools: { cases: at('hard', tools) } }) } });
    const list = (...x: PickResult[]) => candidatesOf('code', 'hard', x);
    const two = list(r('clumsy', 100, 32), r('handy', 70, 90));
    const c = choose('code', 'hard', two);
    expect(c.pick!.id).toBe('o/handy-uncensored');
    expect(choiceNote('code', 'hard', c, { using: c.pick!.id })).toContain('OUT for this work: cannot use tools: 32%');
    const none = pickWork('code', 'hard', list(r('clumsy', 100, 32), r('new', 90, undefined)))!;
    expect(none).toMatchObject({ id: 'o/clumsy-uncensored', note: expect.stringContaining('no tested model is good with tools; this one: cannot use tools: 32%') });
    expect(toolsFact(at('hard', 100), 'hard', false)).toMatchObject({ ok: false, why: 'cannot call tools' });
    expect(toolsFact(at('hard', 80), 'hard').ok).toBe(true);
    // Looking at pictures needs no tools.
    expect(candidatesOf('vision', 'hard', [r('clumsy', 1, 32)])[0].tools).toBeUndefined();
  });
  it('the AI sees score, speed, minutes and tools of the new kinds', async () => {
    const list = [m('a', 90, 40, { tools: { ok: true, pct: 90 } }), m('b', 100, 40, { tools: { ok: false, pct: 32, why: 'cannot use tools: 32%' } })];
    const text = (await bestModelTool(async (w, l) => choose(w, l, list)).run({ work: 'agent', level: 'easy' }, new AbortController().signal)).text;
    expect(text).toMatch(/1\. o\/a-uncensored: 90%.*40 tokens\/s; about 1 min for a whole easy task; tools: yes[\s\S]*2\. o\/b-uncensored: 100%.*tools: no \(cannot use tools: 32%\)/);
  });
});

describe('R318: unsure, tried, learned', () => {
  const slow = m('slow', 100, 1, { read: 1000 });
  const fast = (x: Partial<Candidate> = {}) => m('fast', 80, 300, x);
  it('100% at 1 token/s against 80% at 300: the fast one is tried first; not under 75%, not beyond the time', () => {
    const p = pickWork('code', 'easy', [slow, fast()])!;
    expect(p).toMatchObject({ id: slow.id, tryFirst: { id: 'o/fast-uncensored' } });
    expect(tryLine(p)).toMatch(/^🏅 Trying fast-uncensored first for easy coding: 80%, 300 tokens\/s \(slow-uncensored has 100% but is \d+x slower\)/);
    expect(pickModel('code', 'easy', [slow, m('poor', 70, 300)])!.tryFirst).toBeUndefined();
    expect(pickModel('code', 'easy', [slow, fast()], { maxMs: 2_012_000 })!.tryFirst).toBeUndefined();
    expect(pickModel('code', 'easy', [m('slow', 100, 100), fast()])!.tryFirst).toBeUndefined();
  });
  it('three times as good: taken directly; three times clearly worse: left alone', () => {
    const id = `o/try-${Date.now()}-uncensored`;
    const pick = () => pickWork('code', 'easy', [slow, fast({ id, real: realScores()[id]?.code?.easy })])!;
    for (let i = 0; i < 2; i++) noteReal(id, 'code', 'easy', 100, 'good');
    expect(pick()).toMatchObject({ id: slow.id, tryFirst: { id } });
    noteReal(id, 'code', 'easy', 100, 'good');
    expect(pick()).toMatchObject({ id, learned: true });
    expect(realScores()[id].code!.easy).toEqual({ n: 3, avg: 100, good: 3 });
    for (let i = 0; i < 3; i++) noteReal(id, 'code', 'easy', 60, 'worse');
    expect(pick().id).toBe(slow.id);
    expect(pick().tryFirst).toBeUndefined();
  });
  it('how a try ends', () => {
    const t = { fast: 'o/x', better: 'o/y' };
    expect(tryResult({ ...t, first: 100, ran: false })).toMatchObject({ tried: 'good', keep: 'fast' });
    expect(tryResult({ ...t, first: 60, ran: false }).tried).toBeUndefined();
    expect(tryResult({ ...t, first: 60, second: 60, ran: true })).toEqual({ tried: 'good', keep: 'fast', line: '🏅 Tried x (fast) and y: x was as good, kept' });
    expect(tryResult({ ...t, first: 60, second: 100, ran: true })).toMatchObject({ tried: 'worse', keep: 'better' });
    expect(tryResult({ ...t, first: 60, ran: true })).toMatchObject({ keep: 'fast' });
  });
});

describe('R318: small roles', () => {
  it('load time counts: a better one that must be loaded stays out, one in the card is taken', () => {
    const now = m('now', 60, 20, { loadMs: 0 });
    const main = m('main', 20, 50, { loaded: true, loadMs: 30_000 });
    const good = m('good', 100, 60, { loadMs: 20_000 });
    expect(pickRole('planning', 'easy', [now, main, good], now.id)!.id).toBe(now.id);
    expect(pickRole('planning', 'easy', [now, main, { ...good, loaded: true }], now.id)!.id).toBe(good.id);
    // The present one takes a minute: then a short load is won back.
    const crawl = { ...now, tps: 2 };
    expect(pickRole('planning', 'easy', [crawl, good], crawl.id)!.id).toBe(good.id);
    expect(pickRole('planning', 'easy', [crawl, main, good], crawl.id)!.id).toBe(good.id);
    // Never tested: only what costs no load at all.
    expect(pickRole('vision', 'easy', [{ id: 'o/untested' }, good], 'o/untested')).toBeUndefined();
  });
  it('only unrestricted models are ever chosen by the app', () => {
    const r = (model: string): PickResult => ({ model, v: 2, tps: 50, loadMs: 1, scores: { chat: { cases: at('easy', 100) } } });
    expect(candidatesOf('chat', 'easy', [r('o/closed'), r('o/free-uncensored')]).map((c) => c.id)).toEqual(['o/free-uncensored']);
  });
});
