// R301 F: the chat uses the Model test by itself. The rules (one shared function), what the AI is told, real work.
import { describe, expect, it } from 'vitest';
import { candidatesOf, type Candidate, mayPick, type PickCase, pickModel, pickPair, type PickResult, pickWork, WORK_KINDS, WORKS } from '@hivemind/shared';
import { bestModelTool, checkLine, choiceLine, choiceNote, choose, noteReal, realScores } from '../src/agent/bestModel.js';

type L = 'easy' | 'normal' | 'hard';
/** `right` of `n` jobs right at a level; `ran` of them really ran. */
const jobs = (level: L, right: number, n: number, ran = n): PickCase[] => Array.from({ length: n }, (_, i) => ({ ok: i < right, level, ...(i >= ran && { notRun: true }) }));
/** One 3D job with many measures. */
const measured = (level: L, pct: number, n = 2): PickCase[] => Array.from({ length: n }, () => ({ ok: pct === 100, level, points: pct / 5, max: 20 }));
const m = (id: string, cases: PickCase[], tps = 30, x: Partial<Candidate> = {}): Candidate => ({ id: `o/${id}-uncensored`, cases, tps, loadMs: 10_000, ...x });

describe('R301 F2: quality first, then speed, at the level of the task', () => {
  it('100 with the hard jobs not run loses from a complete 75', () => {
    const half = m('half', [...jobs('easy', 4, 4), ...jobs('normal', 4, 4), ...jobs('hard', 0, 4, 0)], 90);
    const part = m('part', jobs('hard', 2, 4, 2), 90);
    const p = pickModel('build3d', 'hard', [half, part, m('whole', jobs('hard', 3, 4), 20)])!;
    expect(p).toMatchObject({ id: 'o/whole-uncensored', known: true });
    expect(p.why).toBe('whole-uncensored for this hard 3D model: 3 of 4 hard jobs right, 20 tokens/s');
  });
  for (const work of WORK_KINDS)
    it(`${WORKS[work].label}: equal and faster wins, clearly better wins although slower, an easy task gets the fast one`, () => {
      const three = (pct: number) => (['easy', 'normal', 'hard'] as const).flatMap((l) => measured(l, l === 'easy' ? 100 : pct, 5));
      const pick = (l: L, ...c: Candidate[]) => pickModel(work, l, c)!.id;
      expect(pick('hard', m('slow', three(80), 9), m('fast', three(80), 50))).toBe('o/fast-uncensored');
      expect(pick('hard', m('two-better', three(82), 10), m('fast', three(80), 50))).toBe('o/fast-uncensored');
      expect(pick('hard', m('much-better', three(90), 10), m('fast', three(60), 50))).toBe('o/much-better-uncensored');
      // R326: two easy 3D jobs right say little: a builder that fails one level up (100% easy, 75% normal) put the hole in the edge.
      expect(pick('easy', m('much-better', three(90), 10), m('fast', three(60), 50))).toBe(work === 'build3d' ? 'o/much-better-uncensored' : 'o/fast-uncensored');
      // Other scores: another model.
      expect(pick('hard', m('much-better', three(50), 10), m('fast', three(85), 50))).toBe('o/fast-uncensored');
    });
  it('one job more or less right is no difference; a model in the card saves its load time', () => {
    expect(pickModel('code', 'hard', [m('a', jobs('hard', 7, 8), 9), m('b', jobs('hard', 6, 8), 50)])!.id).toBe('o/b-uncensored');
    const same = jobs('hard', 4, 5);
    expect(pickModel('tools', 'easy', [m('a', jobs('easy', 5, 5), 40, { loadMs: 60_000 }), m('b', jobs('easy', 5, 5), 30, { loadMs: 60_000, loaded: true })])!.id).toBe('o/b-uncensored');
    expect(pickModel('code', 'hard', [m('small', same, 90, { ctx: 4096 }), m('b', same, 30)], { ctx: 16_384 })!.id).toBe('o/b-uncensored');
  });
  it('better but too slow for the time there is: named and offered, not taken', () => {
    const p = pickModel('build3d', 'hard', [m('best', measured('hard', 95), 2), m('ok', measured('hard', 60), 50)], { maxMs: 3_600_000 })!;
    expect(p.id).toBe('o/ok-uncensored');
    expect(p.offer).toMatchObject({ id: 'o/best-uncensored', why: expect.stringMatching(/is better .* but needs about 275 min/) });
  });
  it('no score at this level is said, then the present choice; never 100', () => {
    const a = m('a', jobs('normal', 4, 4));
    const p = pickModel('check3d', 'hard', [a, m('now', [])], { current: 'o/now-uncensored' })!;
    expect(p).toMatchObject({ id: 'o/now-uncensored', known: false, note: 'no model has a complete hard score for 3D checking' });
    expect(pickModel('check3d', 'hard', [a])).toMatchObject({ known: false, why: expect.stringContaining('not tested at this level, 100% at normal') });
    // Unknown wins only when nobody known is good enough.
    expect(pickModel('check3d', 'hard', [a, m('known', jobs('hard', 3, 4)), m('now', [])], { current: 'o/now-uncensored' })!.id).toBe('o/known-uncensored');
    expect(pickModel('check3d', 'hard', [m('bad', jobs('hard', 1, 4)), m('now', [])], { current: 'o/now-uncensored' })!.note).toContain('no model that was tested is good enough');
    expect(pickModel('code', 'hard', [])).toBeUndefined();
  });
  it('restricted and desk models are never chosen; qwen3.6 only to build', () => {
    const r = (model: string): PickResult => ({ model, v: 2, tps: 90, loadMs: 1, scores: { build3d: { cases: jobs('hard', 4, 4) }, check3d: { cases: jobs('hard', 4, 4) } } });
    const list = [r('o/closed:9b'), r('o/hivemind-desk-uncensored'), r('ollama/qwen3.6:35b-a3b-coding')];
    expect(candidatesOf('build3d', 'hard', list).map((c) => c.id)).toEqual(['ollama/qwen3.6:35b-a3b-coding']);
    expect(candidatesOf('check3d', 'hard', list)).toEqual([]);
    expect(mayPick('code', 'o/closed:9b')).toBe(false);
    // Results of the old test never count.
    expect(candidatesOf('build3d', 'hard', [{ ...r('o/x-uncensored'), v: 1 }])).toEqual([]);
  });
  it('builder and checker: apart when that is better, one model when swapping costs more', () => {
    const load = { loadMs: 60_000 };
    const both = m('both', measured('hard', 80), 40, load);
    const fast = m('fast', measured('hard', 80), 60, load);
    const eyes = m('eyes', measured('hard', 80), 45, load);
    const bothSee = { ...both };
    expect(pickPair('hard', [both, fast], [bothSee, eyes])).toMatchObject({ build: { id: both.id }, check: { id: both.id } });
    expect(pickPair('hard', [both, fast], [bothSee, eyes], { together: () => true })).toMatchObject({ build: { id: fast.id }, check: { id: eyes.id } });
    // A clearly better checker is worth the swaps.
    expect(pickPair('hard', [both, fast], [{ ...bothSee, cases: measured('hard', 55) }, { ...eyes, cases: measured('hard', 95) }]).check!.id).toBe(eyes.id);
  });
});

describe('R301 F: what the chat says and keeps', () => {
  const list = [m('qwen4', jobs('hard', 1, 2), 35), m('jev-27b', jobs('hard', 0, 2, 0), 20)];
  it('the line is short, the facts are complete, a choice by hand stays', () => {
    const c = choose('build3d', 'hard', list);
    expect(choiceLine(c.pick!)).toBe('🏅 qwen4-uncensored for hard 3D building: 50%, 35 tokens/s');
    expect(choiceLine(c.pick!).length).toBeLessThan(110);
    expect(checkLine(choose('check3d', 'hard', [m('jev', jobs('hard', 2, 2))]).pick!)).toBe('🏅 jev-uncensored checks: 2 of 2 hard jobs right in 3D checking');
    const guess = choose('build3d', 'hard', [m('new', jobs('normal', 2, 2))]);
    expect(choiceLine(guess.pick!, 'o/mine')).toBe('🏅 mine for this hard 3D model: your present choice (no model has a complete hard score for 3D building)');
    expect(choiceNote('build3d', 'hard', guess, { using: 'o/mine' })).toContain('o/mine does it, the present choice. Honest: no model has a complete hard score');
    const note = choiceNote('build3d', 'hard', c, { using: 'o/qwen4-uncensored', why: 'an original creature' });
    expect(note).toMatch(/this task is hard: an original creature[\s\S]*50% at hard, 1 right, 2 of 2 jobs done; 35 tokens\/s; loads in 10 s[\s\S]*not tested at hard[\s\S]*pick_model/);
    expect(choiceNote('build3d', 'hard', c, { using: 'o/mine', hand: true })).toContain('chose it by hand, so it stays');
  });
  it('best_model_for gives the ranking with scores, speed and date: all levels, or the one that is named', async () => {
    const asked: string[] = [];
    const tool = bestModelTool(async (w, l) => (asked.push(`${w} ${l}`), choose(w, l, list.map((c) => ({ ...c, at: '2026-12-28T03:00:00Z' })))));
    const r = await tool.run({ work: 'build3d' }, new AbortController().signal);
    expect(r.text).toMatch(/1\. o\/qwen4-uncensored: 50%.*35 tokens\/s.*tested 2026-12-28[\s\S]*The best is number 1, o\/qwen4-uncensored/);
    await tool.run({ work: 'code', level: 'easy' }, new AbortController().signal);
    expect(asked).toEqual(['build3d easy', 'build3d normal', 'build3d hard', 'code easy']);
    await expect(tool.run({ work: 'cooking' }, new AbortController().signal)).rejects.toThrow('work must be one of');
  });
  it('R312: 75% slow and 73% fast: the same order every time, whatever the order they come in', async () => {
    const two = [m('fast', measured('hard', 73), 90), m('slow', measured('hard', 75), 12), m('half', [...measured('hard', 99), { name: 'x', ok: false, why: 'not run', level: 'hard', skipped: true } as unknown as PickCase], 50)];
    const ask = async (l: Candidate[], a: Record<string, unknown> = {}) => (await bestModelTool(async (w, lv) => choose(w, lv, l)).run({ work: 'build3d', ...a }, new AbortController().signal)).text;
    const said = await ask(two.slice(0, 2));
    expect(said).toMatch(/1\. o\/slow-uncensored: 75%.*12 tokens\/s.*\n2\. o\/fast-uncensored: 73%.*90 tokens\/s.*\nThe best is number 1, o\/slow-uncensored/);
    expect(await ask([two[1], two[0]])).toBe(said);
    expect((await ask(two.slice(0, 2), { level: 'hard' })).split('\n')[1]).toMatch(/^1\. o\/slow/);
  });
  it('real work is kept next to the test and counts a little, never for a level that was not tested', () => {
    const id = `o/real-${Date.now()}-uncensored`;
    for (const s of [90, 100, 80]) noteReal(id, 'build3d', 'hard', s);
    expect(realScores()[id].build3d!.hard).toEqual({ n: 3, avg: 90 });
    const r = (cases: PickCase[]): PickResult => ({ model: id, v: 2, tps: 30, loadMs: 1, scores: { build3d: { cases } } });
    const at = (cases: PickCase[]) => choose('build3d', 'hard', candidatesOf('build3d', 'hard', [r(cases)], realScores())).rows[0];
    expect(at(measured('hard', 60)).score).toBe(65); // 15% of it is the real work
    expect(at([])).toMatchObject({ known: false });
    // A new test counts at once: nothing is remembered between two picks.
    expect(pickWork('build3d', 'hard', candidatesOf('build3d', 'hard', [r(measured('hard', 20))]))!.why).toContain('only 0 of 2');
  });
});
