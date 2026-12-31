// R319: a character that looks like it: a checklist, counted and measured by code, small repairs, an honest end.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { madeOf } from '../src/agent/checklist3d.js';

it('a creature() gets the asked height on its finished skin, before a joint is cut, with its bones going along', () => {
  const py = readFileSync(new URL('../blender/hm_blender.py', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const blend = py.slice(py.indexOf('\ndef blend('), py.indexOf('\ndef height_step('));
  expect(blend).toMatch(/remember_grip\(o, grip\)\n {4}exact_height\(o, used\)\n {4}return o/);
  expect(py).toMatch(/JOINTS\[who\[0\]\] = \[\(n, parent, at\(a\), at\(b\), t \* k\)/);
  expect(py).toContain("OPTS['fit'] = job.get('fit')");
});

const python = ['python3', 'python'].find((p) => spawnSync(p, ['-c', 'import numpy']).status === 0);
it.skipIf(!python)('measured: horns, ears and long legs leave it 160 mm high on z = 0, and every horn, claw and toe is counted', { timeout: 120_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'hm-r319-'));
  try {
    writeFileSync(join(dir, 'job.json'), JSON.stringify({ script: 'body = creature("m", height=160, color="green", legs=0.34, snout=0.12, horns=0.15, ears=0.1, claws=3, toes=3)\nm = blend("m", body)', formats: ['stl'], preview: false }));
    spawnSync(python!, [resolve(__dirname, '../blender/hm_blender.py'), '--', join(dir, 'job.json')], { env: { ...process.env, PYTHONPATH: resolve(__dirname, 'blender-stub'), PYTHONDONTWRITEBYTECODE: '1' } });
    const r = JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8'));
    expect(r.error).toBeUndefined();
    expect(Math.min(...r.parts.map((p: { bbox_min: number[] }) => p.bbox_min[2]))).toBeCloseTo(0, 1);
    expect(Math.max(...r.parts.map((p: { bbox_max: number[] }) => p.bbox_max[2]))).toBeCloseTo(160, 1);
    expect(madeOf('horn', r.shown)?.n).toBe(2);
    expect(madeOf('claw', r.shown)?.n).toBe(6);
    expect(madeOf('toe', r.shown)?.n).toBe(6);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
