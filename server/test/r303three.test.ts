// R303 D: the 3D tests. The maths and the scoring always; the real builds and pictures only where Blender is (BLENDER_BIN).
import { describe, expect, it } from 'vitest';
import { build3dItems, scriptOf, target3d, TASKS3D } from '../src/agent/bench3dBuild.js';
import { ASK3D, brindle, check3dItems, FAULTS3D, PAIRS3D, saidFault, sideBySide } from '../src/agent/bench3dCheck.js';
import { closed, piecesOf, readStl, sixSides, skinDistance, symmetryOf, togetherOf, volumeOf, type Tris } from '../src/agent/bench3dMeasure.js';
import { candidatesOf, pickWork, rowsFor } from '@hivemind/shared';
import { Canvas } from '../src/agent/benchPictures.js';
import { decodePng } from '../src/agent/pictureDetails.js';
import { NotRun, type BenchItem } from '../src/agent/benchItems.js';
import { runModel } from '../src/agent/benchRun.js';
import { benchmarksFor, nightKinds, type BenchResult } from '../src/agent/modelBench.js';
import { MODEL_3D } from '../src/agent/chatModelSettings.js';
import { blenderAvailable } from '../src/services/blender.js';

type R = [number, number];
/** A closed box as triangles, outward. */
const box = (x: R, y: R, z: R): number[] => {
  const p = (i: number) => [x[i & 1], y[(i >> 1) & 1], z[(i >> 2) & 1]];
  return [[0, 2, 3, 1], [4, 5, 7, 6], [0, 1, 5, 4], [2, 6, 7, 3], [0, 4, 6, 2], [1, 3, 7, 5]].flatMap(([a, b, c, d]) => [a, b, c, a, c, d].flatMap(p));
};
const tris = (...l: number[][]): Tris => Float32Array.from(l.flat());
const stl = (t: Tris) => {
  const b = Buffer.alloc(84 + (t.length / 9) * 50);
  b.writeUInt32LE(t.length / 9, 80);
  for (let i = 0; i < t.length / 9; i++) for (let k = 0; k < 9; k++) b.writeFloatLE(t[i * 9 + k], 84 + i * 50 + 12 + k * 4);
  return b;
};
const built = (t: Tris) => async () => ({ ok: true, parts: [], warnings: [], unit: 'mm', size: [1, 1, 1], files: { stl: stl(t) }, ms: 1 }) as never;
const say = (text: string) => async () => ({ text, calls: [] });
const legs = (z: R) => [[-40, -25], [34, -25], [-40, 19], [34, 19]].map(([x, y]) => box([x, x + 6], [y, y + 6], z));
const top = box([-40, 40], [-25, 25], [40, 45]);

describe('R303: measuring a model', () => {
  it('reads the file, the volume, closed and open skins', () => {
    const t = readStl(stl(tris(box([0, 10], [0, 20], [0, 5]))));
    expect(volumeOf(t)).toBeCloseTo(1000, 2);
    expect(closed(t)).toBe(true);
    expect(closed(t.slice(9))).toBe(false);
  });
  it('knows joined, loose and buried parts', () => {
    const g = (...l: number[][]) => togetherOf(piecesOf(tris(...l)));
    expect(g(top, ...legs([0, 41]))).toEqual({ groups: 1, buried: 0 });
    expect(g(top, ...legs([0, 38])).groups).toBe(5);
    expect(g(top, box([-5, 5], [-5, 5], [41, 44])).buried).toBe(1);
  });
  it('compares shapes: the same, wider, not symmetric', () => {
    const a = tris(top, ...legs([0, 41]));
    const wide = a.map((v, i) => (i % 3 ? v : v * 1.3));
    expect(sixSides(a, a).every((s) => s.same === 1)).toBe(true);
    expect(sixSides(a, wide)[0].same).toBeLessThan(0.9);
    expect(skinDistance(a, a)).toBe(0);
    expect(skinDistance(a, wide)).toBeGreaterThan(1);
    expect(symmetryOf(a)).toBeGreaterThan(0.98);
    expect(symmetryOf(tris(top, legs([0, 41])[0]))).toBeLessThan(0.98);
  });
});

describe('R303: 3D building', () => {
  const table = (t: Tris) => build3dItems(built(t), () => true).find((i) => i.id === 'build3d.easy.table')!;
  it('measures what was built: all right, or which measure is not', async () => {
    const i = table(tris(top, ...legs([0, 41])));
    expect(await i.run(i.ref)).toMatchObject({ points: 8, max: 8 });
    const short = await table(tris(top, ...legs([0, 38]))).run(i.ref);
    expect(short.points).toBeLessThan(8);
    expect(short.why).toMatch(/one joined piece/);
  });
  it('a script that fails is repaired twice, then all its points are lost', async () => {
    let asked = 0;
    const i = build3dItems(async () => ({ ok: false, kind: 'script', error: 'line 1: no' }) as never, () => true).find((x) => x.level === 'hard')!;
    const v = await i.run(async (q) => (asked++, asked === 2 && expect(JSON.stringify(q.messages)).toContain('line 1: no'), { text: '```python\nx = 1\n```', calls: [] }));
    expect(asked).toBe(3);
    expect(v).toMatchObject({ points: 0, max: 12 });
  });
  it('no Blender, or a Blender that breaks, is not run', async () => {
    await expect(build3dItems(built(tris(top)), () => false)[0].run(say(''))).rejects.toThrow(NotRun);
    const broken = build3dItems(async () => ({ ok: false, kind: 'failed', error: 'could not start' }) as never, () => true)[0];
    await expect(broken.run(broken.ref)).rejects.toThrow(/could not start/);
  });
  it('reads blocks and scripts out of an answer', () => {
    expect(scriptOf('blocks', `<think>{"a"}</think>Here:\n\`\`\`json\n${TASKS3D[0].answer}\n\`\`\``)).toHaveProperty('script');
    expect(scriptOf('blocks', 'I cannot do that')).toHaveProperty('error');
    expect(scriptOf('script', 'Sure!\n```python\na = 1\n```\nDone.')).toEqual({ script: 'a = 1' });
  });
});

describe('R303: 3D checking', () => {
  const pic = new Canvas(8, 8).png();
  const items = () => check3dItems(async () => ({ front: pic, angle: pic, angle_back: pic }), () => true);
  it('all right = full; always "none" and always one fault = nothing', async () => {
    for (const i of items()) {
      const full = await i.run(i.ref);
      expect(full.points).toBe(full.max);
      expect((await i.run(say('FAULT: none'))).points).toBe(0);
    }
    const hard = items()[2];
    expect((await hard.run(say('FAULT: arm_loose'))).points).toBeLessThanOrEqual(0.5);
  });
  it('covers every fault once and has pairs without one at every level', () => {
    const all = Object.values(PAIRS3D).flat();
    expect(all.flatMap((p) => p.fault ?? []).sort()).toEqual(Object.keys(FAULTS3D).sort());
    for (const l of Object.values(PAIRS3D)) expect(l.some((p) => !p.fault)).toBe(true);
    for (const f of Object.keys(FAULTS3D)) expect(brindle(f as never), f).not.toBe(brindle());
    expect(ASK3D).toContain('no fault at all');
  });
  it('reads the answer in the ways models write it', () => {
    expect(saidFault('The horn is gone.\nFAULT: horn_missing')).toBe('horn_missing');
    expect(saidFault('**Fault:** Tail missing.')).toBe('tail_missing');
    expect(saidFault('<think>FAULT: mirrored</think>\nFAULT: none')).toBe('none');
    expect(saidFault('horn_missing')).toBe('horn_missing');
    expect(saidFault('It looks nice')).toBeUndefined();
  });
  it('puts the two next to each other', () => {
    const p = decodePng(sideBySide(new Canvas(8, 8, [255, 0, 0]).png(), new Canvas(8, 8, [0, 0, 255]).png()))!;
    expect([p.w, p.h]).toEqual([28, 8]);
    expect([...p.rgb.subarray(0, 3), ...p.rgb.subarray(27 * 3, 28 * 3)]).toEqual([255, 0, 0, 0, 0, 255]);
  });
});

describe('R303: the 3D tests in a run', () => {
  const item = (bench: BenchItem['bench'], points: number): BenchItem => ({ id: `${bench}.x`, bench, level: 'easy', asked: '', expected: '', run: async () => ({ points, max: 1, why: '' }), ref: say('') });
  it('come last, with their own time, and never count in the rating', async () => {
    const deps = { ask: say(''), now: () => 0, stop: () => false };
    const plain = await runModel([item('code', 1)], deps);
    const with3d = await runModel([item('build3d', 0), item('code', 1)], deps);
    expect(with3d.rating).toBe(plain.rating);
    expect(with3d.byBench.build3d?.[0].ok).toBe(false);
  });
  it('only models that see are asked to check', () => {
    expect(benchmarksFor('o/plain:8b', ['build3d', 'check3d'], false)).toEqual(['build3d']);
    expect(benchmarksFor('o/some-vl:8b', ['build3d', 'check3d', 'code'], true)).toEqual(['check3d']);
  });
  const res = (model: string, scores: object, x: object = {}) => ({ model, at: '2026-12-27T01:00:00Z', v: 2, scores, ...x }) as BenchResult;
  const s = (pct: number, n = 3) => ({ pct, ms: 1, note: '', sample: '', cases: Array.from({ length: n }, () => ({ name: 'q', ok: true, why: '' })) });
  it('the night asks a tested model only the 3D part it misses, and not without Blender', () => {
    const l = [res('o/a', { code: s(80) }), res('o/b', { code: s(80), build3d: s(50) }), res('o/c', {}, { v: 1 })];
    const in3d = (i: number, blender: boolean) => (nightKinds(l[i].model, l[i], blender) as string[]).filter((b) => b.endsWith('3d'));
    expect([in3d(0, true), in3d(1, true), in3d(2, true), in3d(0, false)]).toEqual([['build3d'], [], [], []]);
  });
  it('the best for 3D work: open ones; qwen3.6 may build but not look', () => {
    const q = (pct: number): BenchResult['scores'][string & keyof BenchResult['scores']] => ({ pct, ms: 1, note: '', sample: '', cases: Array.from({ length: 5 }, () => ({ name: 'q', ok: pct === 100, why: '', points: pct, max: 100 })) });
    const m = ([['o/a-uncensored', 70], ['o/closed', 99], [MODEL_3D, 80], ['o/few-uncensored', 95], ['o/weak-abliterated', 40]] as const).map(([id, p]) => res(id, { build3d: q(p), check3d: q(p) }, { tps: 30, loadMs: 1000 }));
    const best = (work: 'build3d' | 'check3d') => rowsFor(work, 'normal', candidatesOf(work, 'normal', m)).map((r) => r.id);
    expect(best('build3d')).toEqual(['o/few-uncensored', MODEL_3D, 'o/a-uncensored', 'o/weak-abliterated']);
    expect(best('check3d')).toEqual(['o/few-uncensored', 'o/a-uncensored', 'o/weak-abliterated']);
    expect(pickWork('build3d', 'normal', candidatesOf('build3d', 'normal', m.filter((r) => r.model !== 'o/few-uncensored')))?.id).toBe(MODEL_3D);
  });
});

describe.skipIf(!blenderAvailable())('R303: with the real Blender', () => {
  it.each(build3dItems().map((i) => [i.id, i] as const))('%s: the right answer passes every measure', async (_id, i) => {
    const v = await i.run(i.ref);
    expect(v.why).toBe('all measures right');
    expect(v.max).toBe(TASKS3D.find((t) => t.id === i.id)!.max);
  }, 120_000);
  it('a creature without horns loses points', async () => {
    const i = build3dItems().find((x) => x.id === 'build3d.hard.grubbik')!;
    const v = await i.run(say(`\`\`\`python\n${TASKS3D.find((t) => t.id === i.id)!.answer.replace('horn, mirror(horn), ', '').replace(/^horn = .*\n/m, '')}\n\`\`\``));
    expect(v.why).toMatch(/both horns/);
    expect(volumeOf(await target3d(TASKS3D[4].answer))).toBeGreaterThan(50_000);
  }, 120_000);
});
