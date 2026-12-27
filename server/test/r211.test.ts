// R211: the AI checks its own 3D model: blind, against the request, twice for each fault. Stand-in Blender, made-up monster.
import type { Chat } from '@hivemind/shared';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, expect, it } from 'vitest';
import { testApp } from './helpers.js';

const FAKE = `
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const job = process.argv[process.argv.length - 1], dir = dirname(job), j = JSON.parse(readFileSync(job, 'utf8'));
writeFileSync(join(dirname(fileURLToPath(import.meta.url)), 'log.json'), JSON.stringify(j));
for (const f of j.formats) writeFileSync(join(dir, 'model.' + f), 'fake ' + f);
const sides = (j.views || []).map((v) => { writeFileSync(join(dir, 'side-' + v + '.png'), 'side ' + v); return { side: v, file: 'side-' + v + '.png' }; });
writeFileSync(join(dir, 'result.json'), JSON.stringify({ ok: true, notes: [], sides, parts: [{ name: 'g', watertight: true, verts: 8, faces: 12, volume: 1000, bbox_min: [0, 0, 0], bbox_max: [10, 10, 100], size: [10, 10, 100] }] }));
`;
let dir = '';
const signal = new AbortController().signal;
beforeAll(async () => {
  await testApp('r211', [['m1', 'user']]);
  dir = mkdtempSync(join(tmpdir(), 'hm-blender211-'));
  writeFileSync(join(dir, 'blender.mjs'), FAKE);
  process.env.BLENDER_BIN = join(dir, 'blender.mjs');
});

it('looks from every side, blind first, and keeps only the faults that hold up', async () => {
  const { model3dTool } = await import('../src/agent/model3dTool.js');
  const { check3dTool, BLIND_QUESTION } = await import('../src/agent/check3dTool.js');
  const t3d = model3dTool({ user: { id: 'm1' }, chat: { id: 'c211', lock: 'locked' } as unknown as Chat, lookAt: async () => 'yes' });
  await t3d.run({ name: 'grumbor', script: 'body = creature("grumbor", height=100)' }, signal);
  expect(t3d.faults()).toBeUndefined();
  const asked: string[] = [];
  const said = ['A teapot with legs\n- one arm floats', '- tail: too short\n- teeth: missing', '1: true\n2: false\n3: true'];
  const c = check3dTool({ chatId: 'c211', request: () => 'my monster Grumbor', made: () => t3d.made(), found: (l) => t3d.found(l), lookAt: async (images, q) => (asked.push(`${images.length} ${q}`), said.shift()!) });
  expect(c.checked(t3d.made()[0])).toBe(false);
  const r = await c.run({ name: 'grumbor' }, signal);
  expect(asked[0]).toBe(`4 ${BLIND_QUESTION}`);
  expect(asked[0]).not.toContain('Grumbor');
  expect(r.text).toContain('A teapot with legs');
  expect(r.text).toContain('- tail: too short');
  expect(r.text).not.toContain('teeth');
  expect(t3d.faults()).toMatchObject({ version: 1, list: ['tail: too short', 'one arm floats'], more: true });
  expect(c.checked(t3d.made()[0])).toBe(true);
});
it('a line that says a part is right is no fault', async () => {
  const { realFaults } = await import('../src/agent/check3dTool.js');
  expect(realFaults(['**Body**: large and rounded. It is correctly shaped', '**Arms**: both arms are present and end in claws', 'tail: too short', 'a red ball floats next to the head', 'Head: correctly placed. However, the horn is too small'])).toEqual(['tail: too short', 'a red ball floats next to the head', 'Head: correctly placed. However, the horn is too small']);
});
it('zooms in, and a blind viewer is never called a check', async () => {
  const { readFileSync } = await import('node:fs');
  const { check3dTool } = await import('../src/agent/check3dTool.js');
  const c = check3dTool({ chatId: 'c211', request: () => 'x', made: () => [], found: () => {}, lookAt: async () => '' });
  const r = await c.run({ name: 'grumbor', part: 'head', question: 'are there teeth?' }, signal);
  expect(r.failed).toBe(true);
  expect(JSON.parse(readFileSync(join(dir, 'log.json'), 'utf8'))).toMatchObject({ zoom: [0.62, 1], views: ['front', 'angle'] });
  expect((await c.run({ name: 'nothing-here' }, signal)).failed).toBe(true);
});
