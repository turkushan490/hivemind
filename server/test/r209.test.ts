// R209: a creature() has a real skeleton in its Blender file and bend() poses it. The bones named to the AI are the ones
// hm_blender.py makes. (The real program was run in Blender: 19 bones, turning one arm moves only that arm.)
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { BLENDER_HELPERS, blenderGuide } from '../src/services/blender.js';

const py = readFileSync(resolve(__dirname, '../blender/hm_blender.py'), 'utf8');

it('bend() has the same options in the hint and in Blender', () => {
  const real = /^def bend\(([^)]*)\)/m.exec(py)![1];
  expect(real).toBe(BLENDER_HELPERS.bend);
});

it('the guide names the bones that are made', () => {
  const line = /SKELETON AND POSE:[^\n]*/.exec(blenderGuide())![0];
  const named = /\((hips[^)]*)\)/.exec(line)![1].replace('left_/right_ ', '').split(',').map((x) => x.trim());
  expect(named).toHaveLength(13);
  for (const b of named) expect(py).toMatch(new RegExp(`\\('${b}'|\\(f'\\{sd\\}_${b}'|'${b}'`));
});
