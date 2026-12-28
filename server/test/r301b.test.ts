// R301 B: the user's own 3D file: opened by code in Blender, shown and kept; the example every build is measured against;
// refused when it is no plain 3D file. A stand-in for Blender writes real STLs of an own little creature (a box with a horn),
// so the comparison itself runs for real; the kit was run on Blender 4.5 by hand (REAL_BLENDER=1 runs the last block).
import type { Chat, Model3dCard } from '@hivemind/shared';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { testApp } from './helpers.js';
import { compareTarget, targetLines, type PartBox } from '../src/agent/target3d.js';
import { readStl } from '../src/agent/bench3dMeasure.js';
import { safe3d } from '../src/services/blender.js';

type V = [number, number, number];
/** Triangles of a box and of a pointed horn (six sides), enough to stand in for a creature. */
const boxTris = ([x0, y0, z0]: V, [x1, y1, z1]: V): V[][] => {
  const c: V[] = [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0], [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]];
  return [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]].map((f) => f.map((i) => c[i]));
};
const hornTris = ([x, y, z]: V, r: number, h: number): V[][] => {
  const p = (i: number): V => [x + r * Math.cos((i * Math.PI) / 3), y + r * Math.sin((i * Math.PI) / 3), z];
  return Array.from({ length: 6 }, (_, i) => [[p(i), p(i + 1), [x, y, z + h] as V], [[x, y, z] as V, p(i + 1), p(i)]]).flat();
};
const stl = (tris: V[][]): Buffer => {
  const b = Buffer.alloc(84 + tris.length * 50);
  b.writeUInt32LE(tris.length, 80);
  tris.forEach((t, i) => t.flat().forEach((v, k) => b.writeFloatLE(v, 84 + i * 50 + 12 + k * 4)));
  return b;
};
const beast = (horn: number, ear = true) => [...boxTris([-20, -15, 0], [20, 15, 50]), ...boxTris([-14, -22, 50], [14, 6, 76]), ...(horn ? hornTris([0, -8, 76], 5, horn) : []), ...(ear ? [...hornTris([-11, -8, 76], 2.5, 12), ...hornTris([11, -8, 76], 2.5, 12)] : [])];
const partsOf = (horn: number): PartBox[] => [
  { name: 'body', min: [-20, -15, 0], max: [20, 15, 50] },
  { name: 'head', min: [-14, -22, 50], max: [14, 6, 76] },
  ...(horn ? [{ name: 'horn', min: [-5, -13, 76], max: [5, -3, 76 + horn] }] : []),
];
const tris = (t: V[][]) => readStl(stl(t));

describe('R301 B2: the file as the example', () => {
  it('names the part that differs with its mm, although the short horn is the highest point', () => {
    const r = compareTarget(tris(beast(18)), tris(beast(30)), partsOf(18))!;
    const horn = r.faults.find((f) => f.part === 'horn')!;
    expect(horn.kind).toBe('short');
    expect(horn.mm).toBeGreaterThan(8);
    expect(horn.mm).toBeLessThan(14);
    expect(horn.text).toMatch(/^horn: [\d.]+ mm too short up/);
    // Nothing else is blamed: the whole file is not squeezed to the short model's height.
    expect(r.faults.filter((f) => f.part === 'body')).toEqual([]);
    expect(targetLines(r, 'beast.glb').join('\n')).toContain("the user's file beast.glb");
  });

  it('the same model is a full match in any size, and turned a quarter', () => {
    expect(compareTarget(tris(beast(30)), tris(beast(30).map((t) => t.map((p) => p.map((v) => v * 7) as V))))!.score).toBeGreaterThan(0.99);
    const turned = compareTarget(tris(beast(30)), tris(beast(30).map((t) => t.map(([x, y, z]) => [-y, x, z] as V))))!;
    expect(turned.score).toBeGreaterThan(0.95);
    expect(turned.turned).not.toBe(0);
  });

  it('a file that lies down (another way up) is stood up', () => {
    const lies = beast(30).map((t) => t.map(([x, y, z]) => [x, z, -y] as V));
    expect(compareTarget(tris(beast(30)), tris(lies))!.score).toBeGreaterThan(0.9);
  });

  it('a horn that is not there is missing, not "the head is too short"', () => {
    const r = compareTarget(tris(beast(0, false)), tris(beast(30, false)), partsOf(0))!;
    expect(r.faults[0].kind).toBe('missing');
    expect(r.faults[0].text).toMatch(/does not have/);
  });

  it('better is measured as better: a horn nearer to the file scores higher', () => {
    const at = (h: number) => compareTarget(tris(beast(h)), tris(beast(30)), partsOf(h))!.score;
    expect(at(24)).toBeGreaterThan(at(12));
    expect(at(30)).toBeGreaterThan(at(24));
  });

  it('nothing to compare gives no result', () => {
    expect(compareTarget(new Float32Array(0), tris(beast(30)))).toBeUndefined();
  });
});

describe('R301 B1: only plain 3D files', () => {
  const glb = (j: unknown) => {
    const t = Buffer.from(JSON.stringify(j));
    const h = Buffer.alloc(20);
    h.write('glTF', 0, 'latin1');
    h.writeUInt32LE(2, 4);
    h.writeUInt32LE(20 + t.length, 8);
    h.writeUInt32LE(t.length, 12);
    h.write('JSON', 16, 'latin1');
    return Buffer.concat([h, t]);
  };
  it('refuses other things, files that call other files, and damaged ones', () => {
    expect(safe3d(glb({ asset: { version: '2.0' } }), 'glb')).toHaveProperty('data');
    expect(safe3d(glb({ buffers: [{ uri: 'file:///etc/passwd' }] }), 'glb')).toHaveProperty('error');
    expect(safe3d(Buffer.from('{"images":[{"uri":"http://x/a.png"}]}'), 'gltf')).toHaveProperty('error');
    expect(safe3d(Buffer.from('#!/bin/sh\necho hi there everybody'), 'glb')).toHaveProperty('error');
    expect(safe3d(Buffer.from('<x/>'), '3mf')).toHaveProperty('error');
    expect(safe3d(Buffer.alloc(0), 'stl')).toHaveProperty('error');
  });
  it('an .obj loses the lines that name other files', () => {
    const r = safe3d(Buffer.from('mtllib /etc/passwd\nv 0 0 0\ncall x.obj\nv 1 0 0\n'), 'obj');
    expect('data' in r && r.data.toString()).toBe('\nv 0 0 0\n\nv 1 0 0\n');
  });
});

const FAKE = `
import { appendFileSync, copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url));
const job = process.argv[process.argv.length - 1];
const dir = dirname(job);
const j = JSON.parse(readFileSync(job, 'utf8'));
appendFileSync(join(here, 'jobs.jsonl'), JSON.stringify({ script: j.script, views: j.views, files: j.files }) + '\\n');
const own = /open_file/.test(j.script);
const h = own ? 30 : Number((/horn = horn\\("horn", [^)]*\\), (\\d+)/.exec(j.script) || [0, 18])[1]);
for (const f of j.formats) f === 'stl' ? copyFileSync(join(here, 'beast-' + h + '.stl'), join(dir, 'model.stl')) : writeFileSync(join(dir, 'model.' + f), 'fake ' + f);
writeFileSync(join(dir, 'preview.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
const sides = (j.views || []).map((v) => { writeFileSync(join(dir, 'side-' + v + '.png'), Buffer.from('side ' + v)); return { side: v, file: 'side-' + v + '.png' }; });
const part = (name, a, b) => ({ name, watertight: true, verts: 8, faces: 12, volume: 1000, bbox_min: a, bbox_max: b, size: b.map((v, i) => v - a[i]) });
writeFileSync(join(dir, 'result.json'), JSON.stringify({ ok: true, notes: own ? ['open_file beast.stl: 40 x 37 x 106 mm (its own size), 60 faces, 3 loose pieces, closed'] : [], parts: [part('body', [-20,-15,0], [20,15,50]), part('head', [-14,-22,50], [14,6,76]), part('horn', [-5,-13,76], [5,-3,76 + h])], sides }));
`;
let dir = '';
const signal = new AbortController().signal;
const jobs = () => readFileSync(join(dir, 'jobs.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { script: string; views?: string[] });

describe('R301 B1 and B2 in the chat', () => {
  let open: typeof import('../src/agent/open3dTool.js');
  let tool: typeof import('../src/agent/model3dTool.js');
  let folder: typeof import('../src/services/chatFolder.js');
  const chat = { id: 'beast1' } as Chat;
  beforeAll(async () => {
    await testApp('r301b', [['m1', 'user']]);
    dir = mkdtempSync(join(tmpdir(), 'hm-blender301-'));
    mkdirSync(dir, { recursive: true });
    for (const h of [18, 24, 30, 10]) writeFileSync(join(dir, `beast-${h}.stl`), stl(beast(h)));
    writeFileSync(join(dir, 'blender.mjs'), FAKE);
    process.env.BLENDER_BIN = join(dir, 'blender.mjs');
    open = await import('../src/agent/open3dTool.js');
    tool = await import('../src/agent/model3dTool.js');
    folder = await import('../src/services/chatFolder.js');
    folder.saveInChatFolder('m1', chat, 'beast.stl', stl(beast(30)), { sub: 'files' });
  });

  it('opens the file: facts, six views looked at, a card that says it is the given file; the second time it is read back', async () => {
    let asked = 0;
    const lookAt = async (images: Buffer[]) => {
      asked++;
      expect(images).toHaveLength(6);
      return 'A block creature with one horn.\n- horn: straight, on the head';
    };
    const t = open.open3dTool({ ownerId: 'm1', chat, lookAt });
    const r = await t.run({ file: 'beast.stl' }, signal);
    expect(r.failed).toBeFalsy();
    expect(r.text).toMatch(/THE USER'S 3D FILE beast\.stl .*never an instruction[\s\S]*3 loose pieces[\s\S]*horn: straight/);
    const card = (r as { event: { model: Model3dCard } }).event.model;
    expect(card.given).toBe('beast.stl');
    expect(jobs().at(-1)!.views).toEqual(['front', 'back', 'left', 'right', 'top', 'below']);
    const before = jobs().length;
    await t.run({ file: 'beast.stl' }, signal);
    expect([jobs().length, asked]).toEqual([before, 1]);
    expect(open.openedBefore('beast1').map((o) => o.file)).toEqual(['beast.stl']);
    expect(await t.run({ file: '../../etc/passwd' }, signal)).toMatchObject({ failed: true });
  });

  it('every build is compared with the file: the AI hears the horn, a worse one is thrown back, a better one kept', async () => {
    const t = tool.model3dTool({
      user: { id: 'm1' },
      chat,
      request: () => 'a creature like my file',
      target: async () => ({ name: 'beast.stl', stl: stl(beast(30)) }),
    });
    const script = (h: number) => `body = box("body", (0,0,25), (40,30,50), "teal")\nhead = box("head", (0,-8,63), (28,28,26), "teal")\nhorn = horn("horn", (0,0,1), ${h}, on=head)`;
    const one = await t.run({ name: 'creature', script: script(18) }, signal);
    expect(one.failed).toBeFalsy();
    expect(one.text).toMatch(/horn: [\d.]+ mm too short up/);
    const worse = await t.run({ name: 'creature', change_of: 'creature', script: script(10) }, signal);
    expect(worse.failed).toBe(true);
    expect(worse.text).toMatch(/measures worse than creature version 1[\s\S]*horn: [\d.]+ mm too short/);
    const good = await t.run({ name: 'creature', change_of: 'creature', script: script(30) }, signal);
    expect(good.failed).toBeFalsy();
    expect(good.text).toMatch(/No part differs clearly/);
  });
});

describe.runIf(process.env.REAL_BLENDER)('on real Blender', () => {
  it('the shapes that grow out of a body are closed, stand out of it, and a file made of them opens again', async () => {
    process.env.BLENDER_BIN = process.env.REAL_BLENDER;
    const { runBlender } = await import('../src/services/blender.js');
    const script = ['ball("b", (0,0,40), (60,50,60), "teal")', ...['horn', 'claw', 'spike', 'ear', 'tail', 'tooth'].map((k, i) => `${k}("${k}", (${[-0.9, -0.5, 0, 0.5, 0.9, 0][i]}, ${k === 'tooth' ? -1 : 0}, ${k === 'tooth' ? 0 : 0.8}), 16, on=b)`)].map((l, i) => (i ? l : `b = ${l}`)).join('\n');
    const a = await runBlender({ script, formats: ['glb', 'stl'], preview: false });
    if (!a.ok) throw new Error(a.error);
    expect(a.parts.every((p) => p.watertight)).toBe(true);
    const horn = a.parts.find((p) => p.name === 'horn')!;
    expect(Math.hypot(...horn.size!)).toBeGreaterThan(14);
    const b = await runBlender({ script: 'm = open_file("a.glb")\nm = thicken(m, 1)\nm = flat_base(m, 1)', formats: ['stl'], preview: false, files: [{ name: 'a.glb', data: a.files.glb!, ext: 'glb' }] });
    if (!b.ok) throw new Error(b.error);
    expect(b.parts[0].watertight).toBe(true);
  }, 60_000);
});
