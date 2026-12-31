// R301 G: the first real run of the 3D model test. A half test never shows 100, a model that can write is asked to build,
// what is clear in a script is repaired, slow models get their time, and after each build every part hears in mm where it
// is and where it must be. The Python runs for real with test/blender-stub in the place of Blender.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { candidatesOf, pickWork } from '@hivemind/shared';
import { answerMs, runModel, slowness } from '../src/agent/benchRun.js';
import { build3dItems, placeLines, TASKS3D } from '../src/agent/bench3dBuild.js';
import { readStl } from '../src/agent/bench3dMeasure.js';
import { NotRun, type BenchItem } from '../src/agent/benchItems.js';
import { doneOf, isComplete } from '../src/agent/benchScore.js';
import { benchmarksFor, newerTest, scoresOf, type BenchCase, type BenchResult } from '../src/agent/modelBench.js';
import { runBlender } from '../src/services/blender.js';

const python = ['python3', 'python'].find((p) => spawnSync(p, ['-c', 'import numpy']).status === 0);
type Out = { ok: boolean; error?: string; notes: string[]; parts: { name: string; size: number[]; bbox_min: number[]; bbox_max: number[] }[] };
function build(script: string): Promise<Out> {
  const dir = mkdtempSync(join(tmpdir(), 'hm-r301g-'));
  writeFileSync(join(dir, 'job.json'), JSON.stringify({ script, formats: ['stl'], preview: false }));
  return new Promise((res, rej) => {
    const c = spawn(python!, [resolve(__dirname, '../blender/hm_blender.py'), '--', join(dir, 'job.json')], { env: { ...process.env, PYTHONPATH: resolve(__dirname, 'blender-stub'), PYTHONDONTWRITEBYTECODE: '1' } });
    let err = '';
    c.stderr.on('data', (d) => (err += d));
    c.on('error', rej);
    c.on('close', () => {
      try {
        res(JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8')) as Out);
      } catch {
        rej(new Error(err.slice(-2000)));
      }
    });
  });
}
const near = (a: number[], b: number[], by = 1.5) => a.forEach((v, i) => expect(Math.abs(v - b[i]), `${a} against ${b}`).toBeLessThan(by));

describe.skipIf(!python)('R301 G3: what is clear is repaired', { timeout: 120_000 }, () => {
  it('limb: 3 radii for 2 points, and 3 radii for 5 points', async () => {
    const [a, b] = await Promise.all([build('arm = limb("arm", [(0,0,0),(0,0,40)], [4, 8, 2], "green")'), build('arm = limb("arm", [(0,0,0),(0,0,10),(0,0,20),(0,0,30),(0,0,40)], [4, 8, 2], "green")')]);
    for (const r of [a, b]) {
      expect(r.error).toBeUndefined();
      expect(r.notes.join(' ')).toContain('spread evenly');
      // The thick middle is still there.
      expect(r.parts[0].size[0]).toBeGreaterThan(14.5);
    }
  });
  it('loft: a place as a point, a size as a pair, one width', async () => {
    const plain = await build('b = loft("b", [(0,30,24,0,4),(20,40,30,0,4),(45,22,18,0,4)], "green")');
    for (const s of ['((0,4,0),30,24),((0,4,20),40,30),((0,4,45),22,18)', '((0,4,0),(30,24)),((0,4,20),(40,30)),((0,4,45),(22,18))', '(0,(30,24),(0,4)),(20,(40,30),(0,4)),(45,(22,18),(0,4))']) {
      const r = await build(`b = loft("b", [${s}], "green")`);
      expect(r.error).toBeUndefined();
      near(r.parts[0].size, plain.parts[0].size, 0.1);
      near(r.parts[0].bbox_min, plain.parts[0].bbox_min, 0.1);
    }
    expect((await build('b = loft("b", [(0,20),(30,26)], "green")')).ok).toBe(true);
    expect((await build('b = loft("b", [(0,),(30,)], "green", axis="y")')).error).toContain('(y, width, height, dx, dz)');
  });
  it('a value after a named option gets the next open option', async () => {
    const r = await build('b = ball("b", at=(0, 0, 20), (30, 20, 40), "red")\na = limb("a", points=[(0,0,40), (0,0,60)], [5, 2], "red")');
    expect(r.error).toBeUndefined();
    near(r.parts.find((p) => p.name === 'b')!.size, [30, 20, 40]);
    expect(r.notes.join(' ')).toContain('read as size, color');
    const no = await build('def f(a, b):\n    return a\nx = f(a=1, 2)');
    expect(no.error).toContain('put the values without a name first');
    // Other mistakes keep their own words.
    expect((await build('b = ball("b", (0,0,20), 5')).error).toMatch(/never closed|EOF/);
  });
});

describe('R301 G1: a half test shows as half', () => {
  const c = (level: string, ok: boolean, notRun = false) => ({ name: 'x', ok, why: '', level, points: ok ? 1 : 0, max: 1, ...(notRun && { notRun }) }) as BenchCase;
  const half = scoresOf({ build3d: [c('easy', true), c('easy', true), c('normal', true), c('normal', true), c('hard', false, true), c('hard', false, true)] });
  const res = (model: string, scores: BenchResult['scores']) => ({ model, at: 'x', v: 2, scores, rating: 80, sure: 'medium' }) as unknown as BenchResult;
  it('says 4 of 6, and is not picked over a lower but complete one', () => {
    expect(half.build3d).toMatchObject({ pct: 100, done: 4, asked: 6 });
    expect(doneOf(half.build3d!.cases, 'hard')).toEqual({ done: 0, asked: 2 });
    expect(isComplete(half.build3d!.cases)).toBe(false);
    const whole = scoresOf({ build3d: [c('easy', true), c('normal', true), c('hard', true), c('hard', false)] });
    const list = candidatesOf('build3d', 'hard', [res('o/half-uncensored', half), res('o/whole-uncensored', whole)]);
    expect(pickWork('build3d', 'hard', list)?.id).toBe('o/whole-uncensored');
  });
  it('an old result that was cut short says a newer test is there, a new one does not', () => {
    const old = { ...half.build3d!, done: undefined, asked: undefined };
    const at = (s: object) => newerTest({ 'o/a:9b': '1|x' }, [res('o/a:9b', { build3d: s as never })]).map((x) => x.model);
    expect(at(old)).toEqual(['o/a:9b']);
    expect(at(half.build3d!)).toEqual([]);
  });
  it('slow models get more time, by what was measured', async () => {
    expect([slowness(), slowness(60), slowness(15), slowness(2)]).toEqual([1, 1, 2, 4]);
    expect(answerMs(6500, 300_000, 60)).toBe(300_000);
    expect(answerMs(6500, 300_000, 9)).toBeGreaterThan(900_000);
    expect(answerMs(6500, 300_000, 0.5)).toBe(30 * 60_000);
    let now = 0;
    const item = (i: number): BenchItem => ({ id: `b${i}`, bench: 'build3d', level: 'hard', asked: '', expected: '', run: async () => ((now += 20 * 60_000), { points: 1, max: 1, why: '' }), ref: async () => ({ text: '', calls: [] }) });
    const run = async (tps?: number) => ((now = 0), scoresOf((await runModel([1, 2, 3, 4].map(item), { ask: async () => ({ text: '', calls: [] }), now: () => now, stop: () => false, tps: () => tps })).byBench).build3d!);
    expect((await run(40)).done).toBeLessThan(4);
    expect((await run(9)).done).toBe(4);
  });
  it('G1: 3D uses the time that was asked for, and checking never takes it from building', async () => {
    let now = 0;
    const item = (bench: 'build3d' | 'check3d', i: number): BenchItem => ({ id: `${bench}${i}`, bench, level: 'hard', asked: '', expected: '', run: async () => ((now += 20 * 60_000), { points: 1, max: 1, why: '' }), ref: async () => ({ text: '', calls: [] }) });
    const items = [1, 2, 3, 4].flatMap((i) => [item('check3d', i), item('build3d', i)]);
    const done = async (budget3dMs?: number) => {
      now = 0;
      const { byBench } = await runModel(items, { ask: async () => ({ text: '', calls: [] }), now: () => now, stop: () => false }, { budget3dMs });
      return (['build3d', 'check3d'] as const).map((b) => byBench[b]!.filter((c) => !c.notRun).length);
    };
    expect(await done()).toEqual([2, 2]);
    expect(await done(180 * 60_000)).toEqual([4, 4]);
  });
  it('G2: a "-vl" model that writes is asked to build', () => {
    expect(benchmarksFor('o/jev-27b-vl', ['build3d', 'check3d', 'code'], true, true)).toEqual(['build3d', 'check3d', 'code']);
    expect(benchmarksFor('o/moondream:2b', ['build3d', 'check3d', 'code'], true, false)).toEqual(['check3d']);
  });
});

describe.skipIf(!python)('R301 G4: is at, must be at', { timeout: 120_000 }, () => {
  const grub = TASKS3D.find((t) => t.id === 'build3d.hard.grubbik')!;
  const low = grub.answer.replace('(18,-6,110)', '(18,-6,102)').replace('(0,50,12),(0,64,22)', '(0,42,12),(0,50,14)');
  beforeAll(() => {
    const dir = mkdtempSync(join(tmpdir(), 'hm-r301g-bin-'));
    writeFileSync(join(dir, 'blender.mjs'), `import { spawnSync } from 'node:child_process';\nconst a = process.argv;\nconst i = a.indexOf('--python');\nconst r = spawnSync(${JSON.stringify(python)}, [a[i + 1], '--', a.at(-1)], { env: { ...process.env, PYTHONPATH: ${JSON.stringify(resolve(__dirname, 'blender-stub'))}, PYTHONDONTWRITEBYTECODE: '1', PATH: ${JSON.stringify(process.env.PATH ?? '')}, APPDATA: ${JSON.stringify(process.env.APPDATA ?? '')}, HOME: ${JSON.stringify(process.env.HOME ?? '')} }, stdio: 'inherit' });\nprocess.exit(r.status ?? 1);\n`);
    process.env.BLENDER_BIN = join(dir, 'blender.mjs');
  });
  it('names the part and the mm', async () => {
    const [a, b] = await Promise.all([low, grub.answer].map((script) => runBlender({ script, formats: ['stl'], preview: false })));
    if (!a.ok || !b.ok) throw new Error(JSON.stringify([a, b].map((r) => !r.ok && r.error)));
    const lines = placeLines(readStl(a.files.stl!), readStl(b.files.stl!), [{ what: 'the horn', at: [[18, -6, 109]] }]);
    expect(lines[0]).toMatch(/^the whole figure: is .* must be /);
    expect(lines.find((l) => l.startsWith('the horn'))).toMatch(/must reach \(18, -6, 109\), your nearest skin is at .* z \+[5-9]/);
    expect(placeLines(readStl(b.files.stl!), readStl(b.files.stl!), [{ what: 'the horn', at: [[18, -6, 109]] }])).toEqual([]);
  });
  it('the test tells it once, the better build counts, and a cut-off second try loses nothing', async () => {
    const item = build3dItems(undefined, () => true).find((i) => i.id === grub.id)!;
    const heard: string[] = [];
    const say = (texts: (string | Error)[]) => async (q: { messages: { content: unknown }[] }) => {
      heard.push(String(q.messages.at(-1)!.content));
      const t = texts.shift()!;
      if (t instanceof Error) throw t;
      return { text: `\`\`\`python\n${t}\n\`\`\``, calls: [] };
    };
    const good = await item.run(say([low, grub.answer]) as never);
    expect(good.points).toBe(good.max);
    expect(good.why).toContain('hearing where its parts must be');
    expect(heard[1]).toMatch(/measured, certain[\s\S]*both horns: must reach/);
    const first = await item.run(say([low, new NotRun('timed out')]) as never);
    expect(first.points).toBeGreaterThan(0);
    expect(first.points).toBeLessThan(first.max);
    expect((await item.run(say([low, 'x = 1']) as never)).points).toBe(first.points);
  });
});
