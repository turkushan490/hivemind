// R301 D4: the honest compare of the three ways, with made-up answers and a stand-in for Blender that gives real shapes.
import { describe, expect, it } from 'vitest';
import { compareText, compareWays } from '../src/agent/compare3dWays.js';
import { readStl, stlOf, type Tris } from '../src/agent/bench3dMeasure.js';

const box = (a: number[], b: number[]): number[] => {
  const c = [[a[0], a[1], a[2]], [b[0], a[1], a[2]], [b[0], b[1], a[2]], [a[0], b[1], a[2]], [a[0], a[1], b[2]], [b[0], a[1], b[2]], [b[0], b[1], b[2]], [a[0], b[1], b[2]]];
  return [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]].flatMap((f) => f.flatMap((i) => c[i]));
};
/** A body with a horn of `h` mm. */
const beast = (h: number): Tris => new Float32Array([...box([-20, -15, 0], [20, 15, 60]), ...box([-4, -4, 60], [4, 4, 60 + h])]);

describe('R301 D4: own way, with the target, with the helper', () => {
  it('the same rounds and the same measure for each; only the ways with a target hear the mm; the helper gets its file', async () => {
    const heard: string[] = [];
    const files: (string | undefined)[] = [];
    let n = 0;
    const heights = [10, 10, 10, 30, 28, 30];
    const rows = await compareWays(
      {
        ask: async (m) => (heard.push(m.at(-1)!.content), `\`\`\`python\nh = ${heights[n++]}\n\`\`\``),
        build: async (o) => (files.push(o.files?.[0].name), { ok: true, files: { stl: stlOf(beast(Number(/h = (\d+)/.exec(o.script)![1]))) } }) as never,
        target: async () => beast(30),
        draft: async () => ({ glb: Buffer.from('x'), program: 'horn = cone(30)' }),
      },
      { rounds: 2, tasks: ['build3d.hard.grubbik'] },
    );
    expect(rows.map((r) => r.way)).toEqual(['own', 'target', 'helper']);
    expect(rows.every((r) => r.rounds.length === 2)).toBe(true);
    expect(rows[0].best!).toBeLessThan(rows[1].best!);
    expect(rows[1].best).toBeCloseTo(100, 0);
    expect(heard[1]).not.toMatch(/ mm|measured/);
    expect(heard[3]).toMatch(/measured against the finished model[\s\S]*mm/);
    expect(heard[4]).toContain('open_file("draft.glb", height=90)');
    expect(files).toEqual([undefined, undefined, undefined, undefined, 'draft.glb', 'draft.glb']);
    expect(compareText(rows)).toMatch(/grubbik \| own way \| [\d.]+% \| [\d.]+% [\d.]+%[\s\S]*with Code-Any-Shape/);
  });
  it('no helper here and broken scripts are said, never a score', async () => {
    const rows = await compareWays({ ask: async () => '```python\nx\n```', build: async () => ({ ok: false, kind: 'script', error: 'NameError: x' }) as never, target: async () => beast(30) }, { rounds: 1, ways: ['own', 'helper'], tasks: ['build3d.hard.grubbik'] });
    expect(rows).toEqual([expect.objectContaining({ way: 'own', best: null, why: 'NameError: x' }), expect.objectContaining({ way: 'helper', best: null, why: expect.stringContaining('not installed') })]);
  });
  it('an STL written is read back the same', () => {
    expect(readStl(stlOf(beast(12)))).toEqual(beast(12));
  });
});
