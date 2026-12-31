// R312: changes never make a 3D model worse. A stand-in for Blender writes real STLs of an own block creature, so the measures
// are real: the numbers in the script (# SHAPE horn=30 ears=1 plates=4 fat=0) say what is built.
import type { Chat, Model3dCard } from '@hivemind/shared';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { testApp } from './helpers.js';
import { readStl } from '../src/agent/bench3dMeasure.js';
import { compareTarget, lostParts } from '../src/agent/target3d.js';

const SHAPES = `
const boxTris = ([x0, y0, z0], [x1, y1, z1]) => { const c = [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0], [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]]; return [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]].map((f) => f.map((i) => c[i])); };
const hornTris = ([x, y, z], r, h) => { const p = (i) => [x + r * Math.cos((i * Math.PI) / 3), y + r * Math.sin((i * Math.PI) / 3), z]; return Array.from({ length: 6 }, (_, i) => [[p(i), p(i + 1), [x, y, z + h]], [[x, y, z], p(i + 1), p(i)]]).flat(); };
export const stl = (t) => { const b = Buffer.alloc(84 + t.length * 50); b.writeUInt32LE(t.length, 80); t.forEach((x, i) => x.flat().forEach((v, k) => b.writeFloatLE(v, 84 + i * 50 + 12 + k * 4))); return b; };
export const partsOf = ({ horn = 30, ears = 1, plates = 4, fat = 0 }) => ({
  body: [[-20 - fat, -15, 0], [20 + fat, 15, 50]], head: [[-14, -22, 50], [14, 6, 76]],
  ...(horn && { horn: [[-6, -14, 76], [6, -2, 76 + horn]] }), ...(ears && { ear: [[-14, -11, 76], [-8, -5, 88]], 'ear.001': [[8, -11, 76], [14, -5, 88]] }),
  ...Object.fromEntries(Array.from({ length: plates }, (_, i) => ['plate_' + (i + 1), [[-1.5, 15, 4 + i * 12], [1.5, 27, 13 + i * 12]]])),
});
export const tris = (o) => Object.entries(partsOf(o)).flatMap(([n, [a, b]]) => /horn|ear/.test(n) ? hornTris([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, a[2]], (b[0] - a[0]) / 2, b[2] - a[2]) : boxTris(a, b));
`;
const FAKE = `
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { partsOf, stl, tris } from './shapes.mjs';
const job = process.argv[process.argv.length - 1];
const dir = dirname(job);
const j = JSON.parse(readFileSync(job, 'utf8'));
const o = Object.fromEntries([...(/# SHAPE (.*)/.exec(j.script) || ['', ''])[1].matchAll(/(\\w+)=(\\d+)/g)].map((m) => [m[1], Number(m[2])]));
for (const f of j.formats) writeFileSync(join(dir, 'model.' + f), f === 'stl' ? stl(tris(o)) : 'fake ' + f);
writeFileSync(join(dir, 'preview.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
const part = ([name, [a, b]]) => ({ name, watertight: true, verts: 8, faces: 12, volume: 1000, bbox_min: a, bbox_max: b, size: b.map((v, i) => v - a[i]) });
writeFileSync(join(dir, 'result.json'), JSON.stringify({ ok: true, notes: [], parts: Object.entries(partsOf(o)).map(part), faults: /# OPEN/.test(j.script) ? [{ kind: 'far', part: 'ear', text: 'ear stands 3 mm off the head' }] : [] }));
`;
interface Shape { horn?: number; ears?: number; plates?: number; fat?: number }
let shapes: { stl: (t: unknown) => Buffer; tris: (o: Shape) => unknown; partsOf: (o: Shape) => Record<string, [number[], number[]]> };
let tool: typeof import('../src/agent/model3dTool.js');
const signal = new AbortController().signal;
const mesh = (o: Shape) => readStl(shapes.stl(shapes.tris(o)));
const boxes = (o: Shape) => Object.entries(shapes.partsOf(o)).map(([name, [min, max]]) => ({ name, min, max }));

beforeAll(async () => {
  await testApp('r312', [['m1', 'user']]);
  const dir = mkdtempSync(join(tmpdir(), 'hm-blender312-'));
  writeFileSync(join(dir, 'shapes.mjs'), SHAPES);
  writeFileSync(join(dir, 'blender.mjs'), FAKE);
  process.env.BLENDER_BIN = join(dir, 'blender.mjs');
  shapes = new Function('Buffer', `${SHAPES.replace(/export /g, '')}; return { stl, tris, partsOf };`)(Buffer) as typeof shapes;
  tool = await import('../src/agent/model3dTool.js');
});

const make = (id: string, o: object = {}) => tool.model3dTool({ user: { id: 'm1' }, chat: { id } as Chat, request: () => 'a creature like my file', target: async () => ({ name: 'beast.stl', stl: shapes.stl(shapes.tris({})) }), ...o });
let n = 0;
const build = (t: ReturnType<typeof make>, s: Shape, more: object = {}, extra = '') => t.run({ name: 'creature', ...(n++ && t.made().length && { change_of: 'creature' }), script: `body = box("body", 0, 0, 0)\nr${n} = ${n}\n# SHAPE ${Object.entries(s).map(([k, v]) => `${k}=${v}`).join(' ')}\n${extra}`, ...more }, signal);

describe('R312: per part against the file', () => {
  const lost = (was: Shape, now: Shape) => lostParts([{ version: 1, seen: compareTarget(mesh(was), mesh({}), boxes(was))!.seen }], compareTarget(mesh(now), mesh({}), boxes(now))!.seen).map((x) => x.part);
  it('names the part that got lost, and nothing when a part only changed a little', () => {
    expect(lost({ horn: 26 }, { horn: 0 })).toEqual(['horn']);
    expect(lost({}, { ears: 0 }).sort()).toEqual(['ear', 'ear.001']);
    expect(lost({}, { plates: 2 }).sort()).toEqual(['plate_3', 'plate_4']);
    expect(lost({ horn: 26 }, { horn: 22 })).toEqual([]);
    expect(lost({ fat: 1 }, { fat: 2, horn: 28 })).toEqual([]);
  });
});

describe('R312: in the tool', () => {
  it('a round that is better all in all but lost the plates is put back, with the reason; the user asked for it: kept', async () => {
    const t = make('w1');
    expect((await build(t, { horn: 14, fat: 4 })).failed).toBeFalsy();
    const r = await build(t, { horn: 30, plates: 1 });
    expect(r.failed).toBe(true);
    expect(r.text).toMatch(/Not kept: parts that were right are lost[\s\S]*plate_\d: \d+% of it matched the file on version 1, now \d+%[\s\S]*version 1 stands/);
    expect(t.made()).toHaveLength(1);
    expect(t.rounds().at(-1)).toMatchObject({ verdict: 'worse' });
    expect((await build(t, { horn: 30, plates: 1 }, { gone: ['plate_2', 'plate_3', 'plate_4'] })).failed).toBeFalsy();
  });

  it('clearly lower against the file goes back, also when it repaired a small fault', async () => {
    const t = make('w2');
    await build(t, { horn: 28 }, {}, '# OPEN');
    const r = await build(t, { horn: 28, fat: 2 });
    expect(r.text).toMatch(/Not kept: this one measures worse than creature version 1/);
  });

  it('without a file: a part whose name and shape are both gone puts it back', async () => {
    const t = make('w3', { target: undefined });
    await build(t, {});
    expect((await build(t, { ears: 0 })).text).toMatch(/Not kept: parts[\s\S]*ear: \d+% of it matched version 1, now \d+%/);
    expect((await build(t, { horn: 20 })).failed).toBeFalsy();
  });

  it('the next turn starts from the version that stands: "go on" never ends lower than it', async () => {
    const first = make('w4');
    const card = ((await build(first, { horn: 28 })) as { event: { model: Model3dCard } }).event.model;
    const next = make('w4', { keep: true, cards: [card] });
    const r = await next.run({ name: 'creature', change_of: 'creature', script: 'body = 1\n# SHAPE horn=8' }, signal);
    expect(r.text).toMatch(/Not kept[\s\S]*version 1/);
    expect(next.champion()).toBeUndefined();
  });

  it('an opened file that is named as the example is measured in every round', async () => {
    const { saveInChatFolder } = await import('../src/services/chatFolder.js');
    saveInChatFolder('m1', { id: 'w5', lock: 'locked' } as Chat, 'beast.stl', shapes.stl(shapes.tris({})), { sub: 'files' });
    const t = make('w5');
    const open = 'x = open_file("beast.stl")\n';
    expect((await build(t, {}, { target: 'beast.stl' }, open)).text).toContain("Compared by code with the user's file beast.stl");
    expect((await build(t, { plates: 0 }, { target: 'beast.stl' }, open)).text).toMatch(/Not kept: parts/);
  });

  it('new starts that bring nothing end it honestly, and the best version is the end result', async () => {
    const t = make('w6', { keep: true });
    await build(t, { horn: 26 });
    let last = '';
    for (let i = 0; i < 40 && !/^STOP|STOP\. /m.test(last); i++) last = (await build(t, { horn: 6, fat: 6, plates: 0 })).text;
    expect(last).toMatch(/STOP\. 3 whole new ways[\s\S]*creature version 1 [\s\S]*Say honestly what is still wrong/);
    expect(t.stale()).toMatchObject({ version: 1 });
    const back = t.putBack()!;
    expect(back.from).toBe(1);
    expect(t.made().at(-1)).toEqual({ name: 'creature', version: back.card.version });
    expect(back.card.version).toBeGreaterThan(back.last);
    const file = back.card.files.find((f) => f.format === 'stl')!.path;
    const { safePath } = await import('../src/services/files.js');
    expect(compareTarget(readStl(readFileSync(safePath(file))), mesh({ horn: 26 }))!.score).toBeGreaterThan(0.99);
    expect(tool.modelVersions('w6', 'creature').at(-1)!.version).toBe(back.card.version);
    expect(t.putBack()).toBeUndefined();
  }, 60_000);
});

describe('R312: limbs that move', () => {
  it('knows when a print has to move, when posing on the screen is enough, and when not', async () => {
    const { wantsMoves } = await import('../src/agent/talk3d.js');
    expect(wantsMoves(['Make a posable dragon to 3D print'])).toBe('print');
    expect(wantsMoves(['Maak een poppetje waarvan de armen kunnen bewegen'])).toBe('pose');
    expect(wantsMoves(['Print a knight', 'the arms must move'])).toBe('print');
    expect(wantsMoves(['Print a posable knight', 'no joints please'])).toBeUndefined();
    expect(wantsMoves(['Make a phone stand for 3D printing'])).toBeUndefined();
  });

  it('a limb cut loose by joint() is no piece that hangs in the air', async () => {
    const { separateIn } = await import('../src/agent/pieces3d.js');
    expect(separateIn('body, arm = joint(body, "arm left", at=(1,2,3), toward=(1,0,0))\n# joint(body, "old", at=1)\n# separate: lid')).toEqual(['arm_left', 'arm_left_pin', 'lid']);
  });

  it('the guide tells of joint() and its limits', async () => {
    const { blenderGuide } = await import('../src/services/blender.js');
    expect(blenderGuide()).toMatch(/JOINTS THAT MOVE AFTER PRINTING[\s\S]*LAST in the script[\s\S]*joint\(body, "jaw"\)/);
  });
});

it('R312: a joint that cannot be made never costs the figure, and a bone word finds its bone', () => {
  const src = readFileSync(new URL('../blender/hm_blender.py', import.meta.url), 'utf8');
  expect(src).toContain("check_joints(objs) + LEFT_OUT");
  expect(src).toMatch(/def joint\([\s\S]*?except ModelError as e:[\s\S]*?LEFT_OUT\.append/);
});

it('R314: melting after joint() keeps the joints, and a stopped build ends in an answer with the model kept loaded', () => {
  const py = readFileSync(new URL('../blender/hm_blender.py', import.meta.url), 'utf8');
  const agent = readFileSync(new URL('../src/agent/chatAgent.ts', import.meta.url), 'utf8');
  for (const f of ['blend', 'join']) expect(py).toMatch(new RegExp(`def ${f}\\(name, \\*parts[^\\n]*\\s+"""[^\\n]*"""\\s+held = loose_already\\(name, parts\\)`));
  expect(agent).toMatch(/t3d\?\.halted\(\) && \+\+halted3d >= 3/);
  expect(agent).toContain("keepAlive: '10m'");
});

it('R315: a saved STL is never missing; joints stay honest when one spoils another or a name comes twice', async () => {
  const { with3dMade } = await import('../src/agent/supervisor.js');
  expect(with3dMade({ missing: ['STL file export', 'working make_3d_model tool'], done: false, next: '', askUser: 'no file was created' })).toMatchObject({ done: true, missing: [], askUser: undefined });
  expect(with3dMade({ missing: ['STL file', 'a second horn'], done: false, next: '' })).toMatchObject({ done: false, missing: ['a second horn'] });
  const py = readFileSync(new URL('../blender/hm_blender.py', import.meta.url), 'utf8');
  expect(py).toContain("while any(other == j['b'] for j in MOVES):");
  expect(py).toMatch(/MOVES\[:\] = before/);
});

it('R317: a creature gets limbs its joints fit in, horns=2 is a number of horns, an unreadable tool call is tried again', () => {
  const py = readFileSync(new URL('../blender/hm_blender.py', import.meta.url), 'utf8');
  expect(py).toContain("OPTS['jointed']");
  expect(py).toContain("use['horns'] >= 2");
  const err = 'Ollama: llama-server chat error: The model produced output that does not match the expected peg-native format';
  for (const f of ['chatAgent', 'rawTools']) {
    const re = /(?:BROKEN_CALL|OLLAMA_CALL_ERROR) = \/(.+)\/i;/.exec(readFileSync(new URL(`../src/agent/${f}.ts`, import.meta.url), 'utf8'))!;
    expect(new RegExp(re[1], 'i').test(err)).toBe(true);
  }
});
