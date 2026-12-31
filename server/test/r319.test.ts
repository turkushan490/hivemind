// R319: a character that looks like it: a checklist, counted and measured by code, small repairs, an honest end.
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('a creature() gets the asked height on its finished skin, before a joint is cut, with its bones going along', () => {
  const py = readFileSync(new URL('../blender/hm_blender.py', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const blend = py.slice(py.indexOf('\ndef blend('), py.indexOf('\ndef height_step('));
  expect(blend).toMatch(/remember_grip\(o, grip\)\n {4}exact_height\(o, used\)\n {4}return o/);
  expect(py).toMatch(/JOINTS\[who\[0\]\] = \[\(n, parent, at\(a\), at\(b\), t \* k\)/);
  expect(py).toContain("OPTS['fit'] = job.get('fit')");
});
