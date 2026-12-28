// R172: a figure of closed shapes with parts hanging in the air was called "closed, fit for 3D printing". Code now
// measures the made STL (blocks AND scripts): touching / crossing / nested shells are one piece, what hangs in the air
// is told to the AI to fix, and the card says so. The fake Sculta makes a real STL from "# BOX name x0 x1 y0 y1 z0 z1".
import type { Chat, Model3dCard } from '@hivemind/shared';
import { model3dPrintState } from '@hivemind/shared';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { testApp } from './helpers.js';

type B = [number, number, number, number, number, number];
/** A closed box as 12 triangles (flip: a hollow inside another). */
const box = ([x0, x1, y0, y1, z0, z1]: B, flip = false): number[] => {
  const p = [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0], [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]];
  const f = [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]];
  return f.flatMap(([a, b, c]) => (flip ? [a, c, b] : [a, b, c]).flatMap((i) => p[i]));
};
/** A ball (for shapes whose boxes overlap while the surfaces do not). */
const ball = (c: number[], r: number, n = 24): number[] => {
  const at = (i: number, j: number) => {
    const u = (Math.PI * i) / n;
    const v = (2 * Math.PI * (j % (2 * n))) / (2 * n);
    return i === 0 ? [c[0], c[1], c[2] + r] : i === n ? [c[0], c[1], c[2] - r] : [c[0] + r * Math.sin(u) * Math.cos(v), c[1] + r * Math.sin(u) * Math.sin(v), c[2] + r * Math.cos(u)];
  };
  const out: number[] = [];
  for (let i = 0; i < n; i++)
    for (let j = 0; j < 2 * n; j++) {
      if (i > 0) out.push(...at(i, j), ...at(i + 1, j), ...at(i, j + 1));
      if (i < n - 1) out.push(...at(i, j + 1), ...at(i + 1, j), ...at(i + 1, j + 1));
    }
  return out;
};
const mesh = (...l: number[][]) => Float32Array.from(l.flat());

const FAKE = `
import { readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const script = readFileSync(0, 'utf8');
const F = [[0,2,1],[0,3,2],[4,5,6],[4,6,7],[0,1,5],[0,5,4],[1,2,6],[1,6,5],[2,3,7],[2,7,6],[3,0,4],[3,4,7]];
const parts = {}, tris = [];
for (const m of script.matchAll(/# BOX (\\w+) (.+)/g)) {
  const [x0,x1,y0,y1,z0,z1] = m[2].trim().split(/\\s+/).map(Number);
  const p = [[x0,y0,z0],[x1,y0,z0],[x1,y1,z0],[x0,y1,z0],[x0,y0,z1],[x1,y0,z1],[x1,y1,z1],[x0,y1,z1]];
  for (const f of F) tris.push(f.map((i) => p[i]));
  const q = parts[m[1]];
  const lo = [x0,y0,z0].map((v, i) => Math.min(v, q ? q.bbox_min[i] : v)), hi = [x1,y1,z1].map((v, i) => Math.max(v, q ? q.bbox_max[i] : v));
  parts[m[1]] = { verts: 8, faces: 12, watertight: true, volume: 1, bbox_min: lo, bbox_max: hi, size: hi.map((v, i) => v - lo[i]) };
}
const stl = Buffer.alloc(84 + 50 * tris.length);
stl.writeUInt32LE(tris.length, 80);
tris.forEach((t, i) => t.forEach((v, j) => v.forEach((c, n) => stl.writeFloatLE(c, 84 + i * 50 + 12 + j * 12 + n * 4))));
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--out') writeFileSync(args[i + 1], args[i + 1].endsWith('.stl') ? stl : 'fake');
  if (args[i] === '--render') writeFileSync(args[i + 1], Buffer.from('89504e470d0a1a0a', 'hex'));
}
console.log(JSON.stringify({ ok: true, boolean_approximate: false, parts, warnings: [] }));
`;

let p3: typeof import('../src/agent/pieces3d.js');
let tool: typeof import('../src/agent/model3dTool.js');
let store: typeof import('../src/services/chatStore.js');
beforeAll(async () => {
  await testApp('r172', [['n1', 'user']]);
  const dir = mkdtempSync(join(tmpdir(), 'hm-sculta172-'));
  writeFileSync(join(dir, 'sculta.mjs'), FAKE);
  process.env.SCULTA_BIN = join(dir, 'sculta.mjs');
  p3 = await import('../src/agent/pieces3d.js');
  tool = await import('../src/agent/model3dTool.js');
  store = await import('../src/services/chatStore.js');
});

const BODY: B = [-20, 20, -10, 10, 0, 60];

describe('R172: the pieces of a mesh', () => {
  it('crossing, touching, nested and hollow shells are one piece', () => {
    expect(p3.modelPieces(mesh(box(BODY), box([15, 40, -5, 5, 40, 50])))).toEqual({ count: 1, floating: [], apart: 0 });
    expect(p3.modelPieces(mesh(box(BODY), box([20.05, 40, -5, 5, 40, 50])))!.count).toBe(1);
    expect(p3.modelPieces(mesh(box(BODY), box([-5, 5, -5, 5, 20, 30])))!.count).toBe(1);
    expect(p3.modelPieces(mesh(box(BODY), box([-15, 15, -8, 8, 5, 55], true)))!.count).toBe(1);
  });

  it('a part in the air floats, with the distance and the way back', () => {
    const r = p3.modelPieces(mesh(box(BODY), box([32, 50, -5, 5, 40, 50])), { parts: [{ name: 'arm', min: [32, -5, 40], max: [50, 5, 50] }] })!;
    expect(r).toMatchObject({ count: 2, floating: [{ name: 'arm' }] });
    expect(r.floating[0].gap).toBeCloseTo(12, 3);
    expect(r.floating[0].move!.map(Math.round)).toEqual([-12, 0, 0].map((x) => expect.closeTo(x, 5)));
    expect(p3.floatLines(r.floating, 'cm', 10)[0]).toContain('about 1.2 cm from the nearest piece');
  });

  it('boxes that overlap while the shapes do not touch: still floating', () => {
    const r = p3.modelPieces(mesh(ball([0, 0, 20], 20), ball([26, 26, 46], 20)))!;
    expect(r).toMatchObject({ count: 2, floating: [{ name: 'a piece' }] });
    expect(r.floating[0].gap).toBeGreaterThan(4);
    expect(r.floating[0].gap).toBeLessThan(6.5);
    expect(p3.modelPieces(mesh(ball([0, 0, 20], 20), ball([20, 20, 40], 20)))!.count).toBe(1);
  });

  it('a ball loose in a hollow floats; pieces that stand on the ground do not; a body over loose legs does', () => {
    expect(p3.modelPieces(mesh(box(BODY), box([-15, 15, -8, 8, 5, 55], true), box([-3, 3, -3, 3, 20, 26])))).toMatchObject({ count: 2, floating: [{}] });
    expect(p3.modelPieces(mesh(box(BODY), box([40, 60, -5, 5, 0, 30])))).toEqual({ count: 2, floating: [], apart: 0 });
    const r = p3.modelPieces(mesh(box([-20, 20, -10, 10, 25, 60]), box([-15, -5, -5, 5, 0, 20])))!;
    expect(r.floating).toHaveLength(1);
    expect(r.floating[0].min[2]).toBe(25);
  });

  it('a declared object stands alone, but only as one piece', () => {
    const lid = { name: 'lid', min: [-20, -10, 70], max: [20, 10, 90] };
    expect(p3.modelPieces(mesh(box(BODY), box([-20, 20, -10, 10, 70, 74])), { parts: [lid], separate: ['lid'] })).toEqual({ count: 2, floating: [], apart: 1 });
    expect(p3.modelPieces(mesh(box(BODY), box([-20, 20, -10, 10, 70, 74]), box([-2, 2, -2, 2, 80, 90])), { parts: [lid], separate: ['lid'] })).toMatchObject({ count: 3, floating: [{ name: 'a piece of lid' }], apart: 1 });
    expect(p3.separateIn('units("mm")\n# separate: lid, base\nlid = box(1,1,1) # Separate: cap')).toEqual(['lid', 'base', 'cap']);
  });

  it('nothing to measure: no claim; a big mesh stays fast', () => {
    expect(p3.modelPieces(undefined)).toBeUndefined();
    expect(p3.modelPieces(new Float32Array())).toBeUndefined();
    const t = Date.now();
    expect(p3.modelPieces(mesh(ball([0, 0, 50], 50, 110), ball([0, 0, 130], 40, 110)))!.count).toBe(1);
    expect(p3.modelPieces(mesh(ball([0, 0, 50], 50, 110), ball([0, 0, 145], 40, 110)))!.floating).toHaveLength(1);
    expect(Date.now() - t).toBeLessThan(8000);
  });
});

const LOOSE = 'units("mm")\n# BOX nido -20 20 -10 10 0 60\n# BOX arm 32 50 -5 5 40 50\nnido = box(40,20,60)\narm = box(18,10,10)\n';
const card = (r: { event?: unknown }) => (r.event as { model: Model3dCard }).model;

describe('R172: make_3d_model', () => {
  const make = () => tool.model3dTool({ user: { id: 'n1' }, chat: store.createChat('n1', { title: 'R172', lock: 'locked' }) as Chat });
  const sig = () => new AbortController().signal;

  it('a script with a loose part is not finished, twice told to fix, and never called fit for printing', async () => {
    const t = make();
    const r = await t.run({ name: 'nido', script: LOOSE }, sig());
    expect(r.text).toContain('NOT one piece: 1 piece hangs loose in the air');
    expect(r.text).toContain('arm, from (32, -5, 40) to (50, 5, 50)');
    expect(r.text).toContain('NOT ready for 3D printing');
    expect(r.text).not.toContain('fit for 3D printing');
    expect(card(r).pieces).toEqual({ count: 2, floating: ['arm'] });
    expect(model3dPrintState(card(r))).toBe('floating');
    expect(t.open()!.fix).toContain('arm, from');
    expect(t.open()!.user[0]).toBe('1 loose piece in the air (arm), not ready for 3D printing');
    // Attached: right, and nothing is open any more.
    const ok = await t.run({ name: 'nido', change_of: 'nido', script: LOOSE.replace('arm 32', 'arm 18').replace('box(18', 'box(32') }, sig());
    expect(ok.text).toContain('nothing hangs in the air (one piece): fit for 3D printing');
    expect(t.open()).toBeUndefined();
    expect(model3dPrintState(card(ok))).toBe('ready');
  });

  it('only declaring it as its own object is a real change', async () => {
    const t = make();
    await t.run({ name: 'nido', script: LOOSE }, sig());
    const r = await t.run({ name: 'nido', change_of: 'nido', script: `${LOOSE}# separate: arm\n` }, sig());
    expect(r.text).toContain('✓ Made nido version 2');
    expect(r.text).toContain('1 separate object is drawn above the ground');
    expect(t.open()).toBeUndefined();
    expect(model3dPrintState(card(r))).toBe('closed');
  });

  it('after two rounds it stops asking and says it honestly', async () => {
    const t = make();
    await t.run({ name: 'nido', script: LOOSE }, sig());
    await t.run({ name: 'nido', change_of: 'nido', script: LOOSE.replace('arm 32', 'arm 31') + 'x' }, sig());
    const r = await t.run({ name: 'nido', change_of: 'nido', script: LOOSE.replace('arm 32', 'arm 30') + 'y' }, sig());
    expect(r.text).toContain('NOT one piece: arm');
    // R289: one stop for every kind of fault that code measures.
    expect(r.text).toMatch(/STOP: 3 versions.*Do not call make_3d_model again.*arm hangs loose in the air/s);
  });
});
