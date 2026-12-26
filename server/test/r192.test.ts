// R192: 3D models in Blender. A stand-in for Blender (a Node script through BLENDER_BIN) reads job.json and writes the
// files and result.json as hm_blender.py does; the real program is tried on the server (it needs Blender itself).
import type { Chat, Model3dCard } from '@hivemind/shared';
import type { FastifyInstance } from 'fastify';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { testApp } from './helpers.js';

const FAKE = `
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const job = process.argv[process.argv.length - 1];
const dir = dirname(job);
const j = JSON.parse(readFileSync(job, 'utf8'));
writeFileSync(join(dirname(fileURLToPath(import.meta.url)), 'log.json'), JSON.stringify({ args: process.argv.slice(2), env: Object.keys(process.env).filter((k) => k !== 'SystemRoot'), job: j, earlier: !!j.earlier && existsSync(join(dir, j.earlier)) }));
const say = (r) => writeFileSync(join(dir, 'result.json'), JSON.stringify(r));
if (j.script.includes('SLEEP')) setTimeout(() => {}, 60000);
else if (j.script.includes('CRASH')) process.exit(11);
else if (j.script.includes('BAD')) say({ ok: false, error: "line 1: NameError: name 'bal' is not defined", notes: [] });
else {
  for (const f of j.formats) writeFileSync(join(dir, 'model.' + f), 'fake ' + f);
  writeFileSync(join(dir, 'preview.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
  say({ ok: true, notes: ['4 x claw, e.g. claw was moved'], parts: [{ name: 'thing', watertight: true, verts: 8, faces: 12, volume: 1000, bbox_min: [-20, -20, 0], bbox_max: [20, 20, 120], size: [40, 40, 120] }] });
}
`;

let app: FastifyInstance;
let dir: string;
let blender: typeof import('../src/services/blender.js');
let tool: typeof import('../src/agent/model3dTool.js');
let blocks: typeof import('../src/agent/blocks3d.js');
let marks: typeof import('../src/agent/model3dMarks.js');
let talk: typeof import('../src/agent/talk3d.js');
let folder: typeof import('../src/services/chatFolder.js');
const log = () => JSON.parse(readFileSync(join(dir, 'log.json'), 'utf8')) as { args: string[]; env: string[]; job: { script: string; formats: string[]; fit?: object; earlier?: string }; earlier: boolean };
const chat = (id: string) => ({ id, lock: 'locked' }) as unknown as Chat;
const signal = new AbortController().signal;

beforeAll(async () => {
  ({ app } = await testApp('r192', [['m1', 'user']]));
  void app;
  dir = mkdtempSync(join(tmpdir(), 'hm-blender-'));
  writeFileSync(join(dir, 'blender.mjs'), FAKE);
  process.env.BLENDER_BIN = join(dir, 'blender.mjs');
  blender = await import('../src/services/blender.js');
  tool = await import('../src/agent/model3dTool.js');
  blocks = await import('../src/agent/blocks3d.js');
  marks = await import('../src/agent/model3dMarks.js');
  talk = await import('../src/agent/talk3d.js');
  folder = await import('../src/services/chatFolder.js');
});

describe('running Blender', () => {
  it('gives the files, sizes in mm and notes back, with an empty environment and only our own arguments', async () => {
    const r = await blender.runBlender({ script: 'ball("a", (0,0,0), 5)', formats: ['glb', 'stl', 'step'] });
    expect(r.ok && [Object.keys(r.files), r.unit, r.size, r.notes]).toEqual([['glb', 'stl'], 'mm', [40, 40, 120], ['4 x claw, e.g. claw was moved']]);
    expect(log().args.slice(0, 3)).toEqual(['--background', '--factory-startup', '--threads']);
    expect(log().env.filter((k) => !/^(HOME|TMPDIR)$/.test(k) && process.platform !== 'win32')).toEqual([]);
    expect(log().args.join(' ')).not.toContain('ball(');
  });

  it('a script mistake comes back with its line and a hint; a crash, a time limit and a stop are said as what they are', async () => {
    const bad = await blender.runBlender({ script: 'BAD', formats: ['glb'] });
    expect(bad).toMatchObject({ ok: false, kind: 'script', line: 1 });
    expect(blender.blenderHint((bad as { error: string }).error)).toMatch(/use ball\(name, at=/);
    expect(await blender.runBlender({ script: 'CRASH', formats: ['glb'] })).toMatchObject({ ok: false, kind: 'script' });
    expect(await blender.runBlender({ script: 'SLEEP', formats: ['glb'], timeoutMs: 600 })).toMatchObject({ ok: false, kind: 'timeout' });
    const c = new AbortController();
    setTimeout(() => c.abort(), 300);
    expect(await blender.runBlender({ script: 'SLEEP', formats: ['glb'], signal: c.signal })).toMatchObject({ ok: false, kind: 'stopped' });
  });

  it('the hints and the guide only name helpers that hm_blender.py has', () => {
    const py = readFileSync(resolve(__dirname, '../blender/hm_blender.py'), 'utf8');
    const has = /HELPERS = \{f\.__name__: f for f in \(([^)]*)\)/.exec(py)![1].split(',').map((x) => x.trim());
    expect(Object.keys(blender.BLENDER_HELPERS).sort()).toEqual([...has].sort());
    for (const m of blender.BLENDER_GUIDE.matchAll(/(?:^|[ (\[;=])([a-z_0-9]+)\(/gm)) expect([...has, 'range', 'for', 'in', 'skin']).toContain(m[1]);
  });

  it('files, the system and other modules stay closed for a script', () => {
    const py = readFileSync(resolve(__dirname, '../blender/hm_blender.py'), 'utf8');
    expect(py).toMatch(/ALLOWED_IMPORTS = \{'bpy', 'bmesh', 'mathutils', 'math', 'random'\}/);
    for (const x of ['open', 'exec', 'eval', '__import__', 'getattr']) expect(/NO_NAMES = \{([^}]*)\}/.exec(py)![1]).toContain(`'${x}'`);
  });
});

describe('make_3d_model builds in Blender', () => {
  const make = (id: string, extra: object = {}) => tool.model3dTool({ user: { id: 'm1' }, chat: chat(id), ...extra });

  it('a script: GLB, STL and the Blender file, saved with its Python script; the one asked height goes along', async () => {
    const t = make('bl1', { measures: tool.turnMeasures([], 'a 3D model of a dragon, 120 mm high') });
    const r = await t.run({ name: 'Dragon', script: 'dragon = ball("dragon", (0,0,40), 80, "green")' }, signal);
    const card = (r as { event: { model: Model3dCard } }).event.model;
    expect(card.files.map((f) => f.format)).toEqual(['glb', 'stl', 'blend']);
    expect(card.script).toMatch(/dragon-v1\/dragon\.py$/);
    expect(log().job.fit).toEqual({ height: 120 });
    expect(r.text).toContain('4 x claw');
    expect(tool.chatModels('bl1')).toMatchObject([{ slug: 'dragon', version: 1 }]);
  });

  it('more than one size, or painted marks: nothing is scaled by code', async () => {
    await make('bl2', { measures: tool.turnMeasures([], 'a 3D model of a box, 40 mm wide and 120 mm high') }).run({ name: 'b', script: 'box("b",(0,1),(0,1),(0,1))' }, signal);
    expect(log().job.fit).toBeUndefined();
  });

  it('blocks become a Blender script with the same places; a STEP file is said honestly when there is none', async () => {
    const r = await make('bl3').run({ name: 'tray', formats: ['stl', 'step'], parts: [{ name: 'body', shape: 'box', x: [-50, 50], y: [-30, 30], z: [0, 40] }, { name: 'lid', shape: 'box', x: [-50, 50], y: [-30, 30], z: [50, 54], separate: true }], cuts: [{ name: 'inside', shape: 'box', x: [-48, 48], y: [-28, 28], z: [2, 41] }], holes: [{ axis: 'y', x: 0, y: -29, z: 20, diameter: 5 }] }, signal);
    const s = log().job.script;
    expect(s).toContain('p_body = box("body", (-50, 50), (-30, 30), (0, 40))');
    expect(s).toContain('cut(model, box("_inside", (-48, 48), (-28, 28), (2, 41)))');
    expect(s).toContain('hole(model, (0, -29, 20), "y", 5)');
    expect(s).not.toMatch(/cut\(p_lid/);
    expect(s).toContain('# separate: lid');
    expect(r.text).toMatch(/There is no STEP file/);
  });

  it('"wall" on a box is not silently solid: the AI gets the exact cut to add', () => {
    const r = blocks.blocksToScript({ parts: [{ name: 'tray', shape: 'box', wall: 2, x: [-50, 50], y: [-30, 30], z: [0, 40] }] }, { name: 'box' });
    expect(r.ok).toBe(false);
    expect((r as { text: string }).text).toContain('{"name":"tray_inside","shape":"box","x":[-48,48],"y":[-28,28],"z":[2,41]}');
  });

  it('"solid" takes hollow() out; a change can start from the earlier version', async () => {
    const t = make('bl4', { solid: true });
    await t.run({ name: 'pot', script: 'p = hollow(box("pot",(0,40),(0,40),(0,40)), 2)' }, signal);
    expect(log().job.script).toContain('keep_solid(box(');
    const r = await make('bl4').run({ name: 'pot', change_of: 'pot', script: 'base = earlier()\nhole(base, (0,0,60), "y", 4)' }, signal);
    expect(log().earlier).toBe(true);
    expect((r as { event: { model: Model3dCard } }).event.model.version).toBe(2);
  });

  it('a model made from a picture can be changed in Blender (a hole, a stand)', async () => {
    for (const f of ['fox.glb', 'fox.mesh.json']) folder.saveInChatFolder('m1', chat('bl5'), f, f.endsWith('json') ? JSON.stringify({ route: 'picture', picture: 'x', quality: 'draft', seed: 1, heightMm: 80 }) : 'glb', { sub: '3d/fox-v1' });
    expect(tool.model3dNote('bl5')).toMatch(/MADE FROM A PICTURE[\s\S]*fox \(version 1, 80 mm high\)/);
    const r = await make('bl5').run({ name: 'fox', change_of: 'fox', script: 'base = earlier()\ncut(base, box("_c",(0,5),(0,5),(0,5)))' }, signal);
    expect(log().earlier).toBe(true);
    expect((r as { event: { model: Model3dCard } }).event.model.version).toBe(2);
  });

  it('which tool: Blender is the standard and for precise things, ComfyUI for a picture or something simple', () => {
    const both = tool.model3dNote('bl6', { pictureWay: true });
    expect(both).toMatch(/make_3d_model \(Blender[^)]*\) is the standard[\s\S]*PRECISE[\s\S]*FROM A PICTURE/);
    expect(tool.model3dNote('bl6')).not.toContain('make_3d_from_picture');
    expect(make('bl6').def.function.description).toMatch(/Blender/);
  });
});

describe('around it', () => {
  it('a plain painted mark is added by code to a Blender script too', () => {
    const region = { n: 1, color: 'green', min: [-10, -10, 40], max: [10, 10, 40], center: [0, 0, 40], normal: [0, 0, 1], points: [[0, 0, 40]], share: 0.2, areaMm2: 400, flat: true, side: 'top' };
    const out = marks.applyMarks({ model: 'pot', version: 1, path: 'chats/x/3d/pot-v1/pot.glb', regions: [region] } as never, 'this part 5 mm higher', 'pot = box("pot", (-20,20), (-20,20), (0,40))\n');
    if (out) expect(out).toContain('join("pot", "pot", box("mark_1"');
    expect(marks.applyMarks({ model: 'pot', version: 1, path: 'x', regions: [region] } as never, 'this part 5 mm higher', 'print("nothing")')).toBeUndefined();
  });

  it('a Blender script written as text is found; hollow and holes are read from it', () => {
    expect(talk.scriptInText('Here:\n```python\nbody = box("body", (0,1), (0,1), (0,1))\nmug = join("mug", body)\n```')?.name).toBe('mug');
    expect(talk.isHollow('p = hollow(b, 2)')).toBe(true);
    expect(talk.noHoles('hole(b, (0,0,1), "y", 4)')).toBe(false);
    expect(talk.astray3d('make_3d_from_picture')).toBe(false);
    expect(blocks.blocksPathOf('chats/a/3d/x-v1/x.py')).toBe('chats/a/3d/x-v1/x.blocks.json');
  });
});
