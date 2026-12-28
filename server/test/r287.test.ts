// R287: a frog wizard took over ten minutes and three versions: its star and buckle lay inside the hat, horns came through
// it, a ring hung on a hair-thin pin, version 2 was not closed any more, and a weak viewer named the same faults again.
// The Python runs for real here with test/blender-stub in the place of Blender (needs python with numpy, else skipped):
// places, sizes and measuring are real, what a boolean or a remesh does to a skin is not. The tool uses a stand-in.
import type { Chat } from '@hivemind/shared';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { testApp } from './helpers.js';

const program = resolve(__dirname, '../blender/hm_blender.py');
const py = readFileSync(program, 'utf8').replace(/\r\n/g, '\n');
const python = ['python3', 'python'].find((p) => spawnSync(p, ['-c', 'import numpy']).status === 0);

type Out = { ok: boolean; error?: string; notes: string[]; faults: { kind: string; part: string; text: string }[]; shown: { name: string; any: number; front: number }[]; parts: { name: string; watertight: boolean; size: number[] }[] };
/** One script through the real hm_blender.py. */
function build(script: string, fit?: Record<string, number>): Promise<Out> {
  const dir = mkdtempSync(join(tmpdir(), 'hm-r287-'));
  writeFileSync(join(dir, 'job.json'), JSON.stringify({ script, formats: ['stl'], preview: false, ...(fit && { fit }) }));
  return new Promise((res, rej) => {
    const c = spawn(python!, [program, '--', join(dir, 'job.json')], { env: { ...process.env, PYTHONPATH: resolve(__dirname, 'blender-stub'), PYTHONDONTWRITEBYTECODE: '1' } });
    let err = '';
    c.stderr.on('data', (d) => (err += d));
    c.on('error', rej);
    c.on('close', () => {
      try {
        res(JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8')));
      } catch {
        rej(new Error(err.slice(-2000)));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
}

const FROG = 'body = creature("frog", height=80, color="green", head=0.4, head_width=1.3, belly=0.6, legs=0.16, eyes=0.09';
describe.skipIf(!python)('the measuring in hm_blender.py', { timeout: 280_000 }, () => {
  let live: Out, kit: Out, bad: Out, thin: Out, horns: Out;
  beforeAll(async () => {
    [live, kit, bad, thin, horns] = await Promise.all([
      // As in the live test: star and buckle inside the cone, horns on the head, a ring on a 0.6 mm pin.
      build(`${FROG}, horns=0.15)
hat_cone = cone("hat_cone", (0,0,0), (0,0,30), 14, 0, "purple")
hat_brim = cylinder("hat_brim", (0,0,0), (0,0,2), 20, color="purple")
hat_star = ball("hat_star", (0,-4,12), (5,3,5), "gold")
hat_buckle = box("hat_buckle", (-3,3), (-9,-6), (4,8), "gold")
hat_ = join("hat", hat_cone, hat_brim, hat_star, hat_buckle)
staff_shaft = limb("staff_shaft", [(0,0,0),(0,0,60)], 2, "brown")
wire = cylinder("wire", (1,0,55), (6,0,55), 0.3, color="brown")
staff_ring = ring("staff_ring", (9.5,0,55), 3, 1.6, "gold", turn=(90,0,0))
staff_ = join("staff", staff_shaft, wire, staff_ring)
frog = blend("frog", body)
wear(frog, hat_)
hold(frog, staff_)`, { height: 80 }),
      build(`body = creature("frog", height=80, color="#5aa03c", belly_color="cream", head=0.42, head_width=1.3, shoulders=0.36, belly=0.58, legs=0.15, eyes=0.08, eyes_up=1, mouth_width=1, smile=0.6)
base = cylinder("base", (0,0,-4), (0,0,1), 26, color="grey")
frog = blend("frog", body, base)
hat(frog, color="purple", buckle="gold", stars=3)
cape(frog, color="#7a2fa0")
staff(frog, top="crystal")`, { height: 80 }),
      build(`${FROG})
visor = box("visor", (-22, 22), (-26, 0), (66, 71), "purple")
wire = cylinder("wire", (0,14,20), (0,34,20), 0.3, color="brown")
bell = ball("bell", (0,37,20), 7, "gold")
frog = blend("frog", body, visor, wire, bell)`),
      build(`${FROG})
crown = cylinder("crown", (0,0,0), (0,0,25), 15, color="purple")
badge = disc("badge", (0,-14.7,10), 2.5, 0.4, "gold")
gem = ball("gem", (0,0,15), 5, "red")
hat_ = join("hat", crown, badge, gem)
frog = blend("frog", body)
wear(frog, hat_)`),
      build(`${FROG})
horn = cone("spike_horn", (8, 2, 68), (14, 2, 98), 3, 0, "white")
frog = blend("frog", body, horn, mirror(horn))
hat_cone = cone("hat_cone", (0,0,0), (0,0,30), 15, 0, "purple")
hat_brim = cylinder("hat_brim", (0,0,0), (0,0,2), 21, color="purple")
hat_ = join("hat", hat_cone, hat_brim)
wear(frog, hat_)`),
    ]);
  }, 280_000);
  const sees = (o: Out, name: string) => o.shown.find((s) => s.name === name)!;

  it('1: a star and a buckle inside the hat come out in front by code, and can be seen afterwards', () => {
    expect(live.error).toBeUndefined();
    const notes = live.notes.join('\n');
    expect(notes).toMatch(/hat_star lay \d\.\d mm inside hat_cone: code moved it \d\.\d mm to the front/);
    expect(notes).toMatch(/hat_buckle lay \d\.\d mm inside hat_cone: code moved it \d\.\d mm to the front/);
    for (const n of ['hat_star', 'hat_buckle']) expect(sees(live, n).front, n).toBeGreaterThan(0.3);
    expect(live.faults).toEqual([]);
  });

  it('1: what code can not put right is said with its number', () => {
    const text = thin.faults.map((f) => f.text).join('\n');
    expect(text).toMatch(/badge stood only 0\.\d mm out of crown and is only 0\.\d mm thick: make it at least 1\.5 mm/);
    expect(text).toMatch(/gem lay 1\d\.\d mm inside crown: move it 1\d\.\d mm to the front \(-y\)/);
    expect(sees(thin, 'gem').any).toBe(0);
  });

  it('2: no horns through a hat: those of creature() stay away, those of the script are drawn in', () => {
    expect(live.notes.join('\n')).toMatch(/horns of creature\(\) were left out/);
    expect(live.shown.some((s) => /horn/.test(s.name))).toBe(false);
    expect(horns.notes.join('\n')).toMatch(/spike_horn came through hat: code took away what stuck out/);
    expect(horns.parts.every((p) => p.watertight)).toBe(true);
  });

  it('2: a ring on a hair-thin pin goes against its staff; too far away it is named with the numbers', () => {
    expect(live.notes.join('\n')).toMatch(/staff_ring hung on a link of only 0\.\d mm: code moved it \d\.\d mm to the left \(-x\), against staff_shaft/);
    expect(bad.faults.find((f) => f.kind === 'link')?.text).toMatch(/bell hangs on a link only 0\.\d mm thick .*move it 1\d\.\d mm to the front .*at least 1\.2 mm/);
  });

  it('3: what hangs in front of the eyes is named with how far up it has to go; a worn hat leaves them free', () => {
    expect(bad.faults.find((f) => f.kind === 'eyes')?.text).toMatch(/seen from the front visor covers \d\d% of the eyes: lift visor \d+\.\d mm/);
    for (const o of [live, kit, horns]) expect(o.faults.filter((f) => f.kind === 'eyes')).toEqual([]);
  });

  it('6: hat, cape and staff fit a round frog: one line each, closed, all seen from the front', () => {
    expect(kit.error).toBeUndefined();
    expect(kit.faults).toEqual([]);
    expect(kit.parts).toHaveLength(1);
    expect(kit.parts[0].watertight).toBe(true);
    expect(kit.parts[0].size[2]).toBeCloseTo(80, 0);
    for (const n of ['hat', 'hat_buckle', 'hat_star', 'cape', 'cape_clasp', 'staff', 'staff_crystal', 'frog_eye']) expect(sees(kit, n).front, n).toBeGreaterThan(0.15);
  });
});

describe('the kit and its names', () => {
  it('the new helpers have the same arguments in the hints, and the guide names them', async () => {
    const { BLENDER_HELPERS, blenderGuide } = await import('../src/services/blender.js');
    for (const h of ['hat', 'cape', 'staff', 'star']) {
      const real = [...new RegExp(`^def ${h}\\((.*)\\):$`, 'm').exec(py)![1].matchAll(/(\w+)(?==|,|$)/g)].map((m) => m[1]);
      for (const a of BLENDER_HELPERS[h].replace(/\([^)]*\)|"[^"]*"/g, '').split(',').map((x) => x.trim().split('=')[0])) expect([h, real.includes(a), a]).toEqual([h, true, a]);
      expect(blenderGuide()).toContain(`${h}(`);
    }
    expect(blenderGuide()).toMatch(/must stand 1 mm or more OUT/);
  });

  it('4: a part that is not closed is repaired before it is written, and two closed shells are never welded open', () => {
    const def = (n: string) => new RegExp(`^def ${n}\\([\\s\\S]*?(?=\\n\\n\\n)`, 'm').exec(py)![0];
    expect(def('finish')).toMatch(/tidy\(o\)[\s\S]*holes_fill[\s\S]*heal\(o/);
    expect(def('finish')).not.toContain('weld(');
    expect(def('heal')).toMatch(/remesh\(x, voxel\)[\s\S]*fault\('open'/);
    expect(def('tidy')).toMatch(/if open_edges\(o\.data\) > before/);
  });
});

// ---- The tool -------------------------------------------------------------------------------------------------------

const FAKE = `
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const job = process.argv[process.argv.length - 1], dir = dirname(job), j = JSON.parse(readFileSync(job, 'utf8'));
appendFileSync(join(dirname(fileURLToPath(import.meta.url)), 'runs.txt'), 'x');
for (const f of j.formats) writeFileSync(join(dir, 'model.' + f), 'fake ' + f);
const sides = (j.views || []).map((v) => { writeFileSync(join(dir, 'side-' + v + '.png'), 'side ' + v); return { side: v }; });
const open = j.script.includes('OPEN');
const faults = [...j.script.matchAll(/FAULT_(\\w+)/g)].map((m) => ({ kind: 'hidden', part: m[1], text: m[1] + ' lies 1.8 mm inside hat_cone: move it 2.8 mm to the front (-y)' }));
if (open) faults.push({ kind: 'open', part: 'hat_brim', text: 'the skin is not closed: 12 open edges, the first at (3, 4, 50) near hat_brim' });
writeFileSync(join(dir, 'result.json'), JSON.stringify({ ok: true, notes: [], sides, faults, shown: [{ name: 'hat_star', any: 0.5, front: 0.4 }, { name: 'cape', any: 0.5, front: 0.02 }], parts: [{ name: 'frog', watertight: !open, verts: 8, faces: 12, volume: 1000, bbox_min: [0, 0, 0], bbox_max: [40, 40, 80], size: [40, 40, 80] }] }));
`;
const signal = new AbortController().signal;

describe('versions of a figure', () => {
  let tool: typeof import('../src/agent/model3dTool.js');
  let dir = '';
  beforeAll(async () => {
    await testApp('r287', [['m1', 'user']]);
    dir = mkdtempSync(join(tmpdir(), 'hm-blender287-'));
    writeFileSync(join(dir, 'blender.mjs'), FAKE);
    process.env.BLENDER_BIN = join(dir, 'blender.mjs');
    tool = await import('../src/agent/model3dTool.js');
  });
  const runs = () => readFileSync(join(dir, 'runs.txt'), 'utf8').length;
  const start = (id: string, looks: string[], more: Record<string, unknown> = {}) => {
    const t = tool.model3dTool({ user: { id: 'm1' }, chat: { id, lock: 'locked' } as unknown as Chat, request: () => 'a round frog wizard', lookAt: async (_i, q) => (/named these faults|saw only one side/.test(q) ? '1: true' : (looks.shift() ?? 'yes')), ...more });
    let n = 0;
    return { t, build: (extra = '') => t.run({ name: 'frog', ...(n++ && { change_of: 'frog' }), script: `body = creature("frog", height=80, belly=0.${50 + n})${extra && ` # ${extra}`}` }, signal) };
  };

  it('4: a version that is not closed never takes the place of a closed one, and the AI hears what broke it', async () => {
    const { t, build: make } = start('c1', []);
    expect((await make()).event).toBeTruthy();
    const two = await make('OPEN');
    expect(two.failed).toBe(true);
    expect(two.event).toBeUndefined();
    expect(two.text).toContain('12 open edges, the first at (3, 4, 50) near hat_brim');
    expect(two.text).toContain('frog version 1 is closed and stands');
    expect(t.made()).toEqual([{ name: 'frog', version: 1 }]);
    expect(t.open()).toBeUndefined();
    expect((await make('OPEN')).text).toMatch(/STOP.*present version 1/);
  });

  it('4: a first version that is not closed is shown, but sent back until it is', async () => {
    const { t, build: make } = start('c2', ['no\n- hat: too short', 'no\n- hat: too short']);
    expect((await make('OPEN')).text).toMatch(/not closed: 12 open edges[^\n]*Fix this first/);
    expect(t.open()?.user.join()).toContain('not ready for 3D printing');
    const two = await make();
    expect(two.text).toMatch(/Made frog version 2/);
    expect(t.open()).toBeUndefined();
  });

  it('4: more measured faults than the version before: thrown back; fewer: better, whatever the viewer says', async () => {
    const { t, build: make } = start('c3', ['no\n- hat: too short', 'no\n- hat: too short', 'no\n- hat: too short\n- arms: too thin']);
    const one = await make('FAULT_buckle');
    expect(one.text).toContain('buckle lies 1.8 mm inside hat_cone: move it 2.8 mm to the front (-y) (measured by code)');
    expect(t.faults()?.list[0]).toMatch(/^buckle lies/);
    const two = await make('FAULT_buckle FAULT_badge');
    expect(two.failed).toBe(true);
    expect(two.text).toContain('more faults than on frog version 1 (2 against 1)');
    expect((await make()).text).toMatch(/Made frog version 2/);
  });

  it('5: the same faults of the viewer twice are no reason for a third version: the next call builds nothing', async () => {
    const { t, build: make } = start('c4', ['no\n- hat_cone: too short\n- staff: too plain', 'no\n- hat cone: too small\n- staff: lacks detail and too plain']);
    await make();
    expect(t.faults()?.more).toBe(true);
    const two = await make();
    expect(two.text).toContain('STOP improving (the same faults as before, nothing new)');
    expect(t.faults()?.more).toBe(false);
    const before = runs();
    const three = await make();
    expect(three.text).toMatch(/^NOT BUILT[\s\S]*Present version 2/);
    expect(runs()).toBe(before);
  });

  it('5: with "keep going until it is right" nothing stops it', async () => {
    const { t, build: make } = start('c5', ['no\n- hat: too short', 'no\n- hat: too short', 'no\n- hat: too short'], { keep: true });
    for (let i = 0; i < 3; i++) expect((await make()).text).toMatch(/Made frog version/);
    expect(t.faults()?.more).toBe(true);
  });

  it('5: "missing" about a part that code sees on the shape is no fault', async () => {
    const { t, build: make } = start('c6', ['no\n- hat_star: missing\n- cape: missing\n- tongue: missing']);
    await make();
    expect(t.faults()?.list).toEqual(['tongue: missing']);
    const shown = [{ name: 'cape', any: 0.5, front: 0.02 }, { name: 'gem', any: 0, front: 0 }];
    expect(tool.codeSees('cape: cannot be seen from the front', shown)).toBe(false);
    expect(tool.codeSees('gem: missing', shown)).toBe(false);
    expect(tool.codeSees('cape: too short', shown)).toBe(false);
    expect(tool.codeSees('cape: missing a clasp', shown)).toBe(false);
    expect(tool.codeSees('The cape is missing.', shown)).toBe(true);
  });

  it('5: the closing check with only old faults does not ask for another version', async () => {
    const { check3dTool } = await import('../src/agent/check3dTool.js');
    const { t, build: make } = start('c7', ['no\n- hat: too short', 'yes']);
    await make();
    await make();
    const said = ['A frog.', 'no\n- hat: too small', '1: true'];
    const c = check3dTool({ chatId: 'c7', request: () => 'a frog', made: () => t.made(), found: (l, w, of) => t.found(l, w, of), more: () => t.faults()?.more ?? true, lookAt: async () => said.shift()! });
    expect((await c.run({ name: 'frog' }, signal)).text).toContain('Do NOT call make_3d_model again');
    expect(t.faults()).toMatchObject({ more: false, list: ['hat: too small'] });
  });

  it('the same fault in other words has one key; gone and wrong are two', () => {
    expect(tool.faultKey('hat_cone: too short')).toBe(tool.faultKey('**Hat cone**: too plain'));
    expect(tool.faultKey('The horn is missing')).not.toBe(tool.faultKey('horn: too small'));
  });

  it('closed or not is read from the triangles of an earlier version', async () => {
    const { closedMesh } = await import('../src/agent/pieces3d.js');
    const p = [[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1]];
    const tris = [[0, 2, 1], [0, 1, 3], [1, 2, 3], [0, 3, 2]].map((t) => t.flatMap((i) => p[i]));
    expect(closedMesh(new Float32Array(tris.flat()))).toBe(true);
    expect(closedMesh(new Float32Array(tris.slice(1).flat()))).toBe(false);
  });
});
