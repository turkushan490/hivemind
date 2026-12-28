// R292: the pace, the words and the scenes of Blender's work.
import { describe, expect, it } from 'vitest';
import { newestBuild } from './Build3dLive';
import { angleAt, boxOf, clockOf, liveStep, readLines, scenesOf, stepText, type Step, whereAt } from './buildSteps';

const shape = { lo: [0, 0, 0], hi: [10, 10, 10], p: '', i: '', c: [] };
const step = (n: number, o: Partial<Step> = {}): Step => ({ n, op: 'ball', line: n, t: 0, ...o });
const many = (n: number) => Array.from({ length: n }, (_, i) => step(i + 1));

describe('R292 the film', () => {
  it('takes 10 to 25 seconds for 1, 3, 40, 200 and 600 steps, and ends with a full turn', () => {
    for (const n of [1, 3, 40, 200, 600]) {
      const c = clockOf(many(n));
      expect(c.total).toBeGreaterThanOrEqual(10);
      expect(c.total).toBeLessThanOrEqual(25);
      expect(whereAt(c, 0).k).toBe(-1);
      expect(whereAt(c, c.total)).toEqual({ k: n - 1, u: 1 });
      expect(angleAt(c, c.total) - angleAt(c, c.built)).toBeCloseTo(360, 5);
    }
  });
  it('live keeps an easy pace and hurries when Blender is ahead', () => {
    expect(liveStep(1)).toBeCloseTo(0.62, 2);
    expect(liveStep(12)).toBeLessThan(0.3);
    expect(liveStep(500)).toBe(0.05);
  });
  it('reads lines, leaves a broken one out, keeps the error', () => {
    const a = readLines({ steps: [] }, ['{"head":1,"name":"frog","script":"x"}', '{"n":1,"op":"ball","line":1,"t":0}', '{"n":2,"op":', '{"end":1,"error":"line 3: bad","line":3}']);
    expect(a).toMatchObject({ name: 'frog', script: 'x', error: 'line 3: bad', errorLine: 3 });
    expect(a.steps).toHaveLength(1);
  });
  it('says each step in plain words', () => {
    const p = (id: number, name: string) => ({ id, name, ...shape });
    expect(stepText(step(1, { op: 'ball', new: [p(1, 'left_eye')] }))).toBe('Adds a round shape: left eye');
    expect(stepText(step(1, { op: 'mirror', new: [p(1, 'arm.001')] }))).toBe('Mirrors to the other side: arm');
    expect(stepText(step(1, { op: 'cut', using: ['body', 'slot'], gone: [{ id: 2, name: 'slot' }], change: [p(1, 'body')] }))).toBe('Cuts slot out of body');
    expect(stepText(step(1, { op: 'blend', new: [p(3, 'frog')], gone: [{ id: 1, name: 'a' }, { id: 2, name: 'b' }] }))).toBe('Melts 2 parts into one: frog');
    expect(stepText(step(1, { op: 'move', move: [{ id: 1, name: 'arm', m: [] }] }))).toBe('Moves arm');
    expect(stepText(step(1, { op: 'finish', last: 1 }))).toBe('Finished');
  });
  it('knows what shows after every step, also when steps come in later', () => {
    const steps = [
      step(1, { new: [{ id: 1, name: 'a', ...shape }] }),
      step(2, { op: 'move', move: [{ id: 1, name: 'a', m: [[1, 0, 0, 5], [0, 1, 0, 0], [0, 0, 1, 0]] }] }),
      step(3, { op: 'join', gone: [{ id: 1, name: 'a' }], new: [{ id: 2, name: 'b', ...shape }] }),
    ];
    const first = scenesOf(steps.slice(0, 1));
    const all = scenesOf(steps, first);
    expect(all[0]).toBe(first[0]);
    expect(boxOf(all[1])).toEqual({ lo: [5, 0, 0], hi: [15, 10, 10] });
    expect([...all[2].keys()]).toEqual([2]);
  });
  it('the live view follows the newest build', () => {
    expect(newestBuild([])).toBeUndefined();
    expect(newestBuild([{ type: 'build3d', id: 'a', chat: 'c', name: 'x', state: 'done' }, { type: 'build3d', id: 'b', chat: 'c', name: 'x', state: 'running' }, { type: 'status', text: '' }])?.id).toBe('b');
  });
});
