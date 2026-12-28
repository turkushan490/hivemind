// R160: small models build a 3D model from simple blocks; code writes the Sculta script. Parts with x / y / z as
// [start, end] in mm, holes, cuts, mirror; checks by code before running (one concrete line per problem); messy
// arguments from weak models; consumed helpers without "_" are renamed by code and run once more; after five failed
// tries a further call ends the offer; the viewer names a part and the agent gets its own blocks back. The fake Sculta
// (a Node script through SCULTA_BIN) logs every script it gets, takes the size from the script's "About W x D x H mm"
// comment, and says the consumed-helper NOTE on stderr like 0.4.7 does.
import type { Chat, ChatEvent, ChatModelSettings, ChatTurnMessage, Model3dCard } from '@hivemind/shared';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { ChatRequest, StreamChunk } from '../src/providers/types.js';
import { testApp } from './helpers.js';

const FAKE = (log: string) => `
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const script = readFileSync(0, 'utf8');
appendFileSync(${JSON.stringify(log)}, script + '\\n@@@\\n');
if (script.includes('PIPEBAD')) {
  console.log(JSON.stringify({ error: 'pipe requires 0 < r_in (1.6) < r_out (1.5)', ok: false }));
  process.exit(1);
}
const about = /About ([\\d.]+) x ([\\d.]+) x ([\\d.]+) mm/.exec(script);
const size = about ? about.slice(1).map(Number) : [30, 20, 80];
// Top-level names (not _) that another line uses: consumed helpers, which 0.4.7 exports too and names in a NOTE.
const lines = script.split('\\n').filter((l) => !l.startsWith('#'));
const tops = lines.map((l) => (/^([A-Za-z]\\w*)\\s*=/.exec(l) || [])[1]).filter((n) => n && n !== 'units');
const consumed = tops.filter((n) => lines.some((l) => !l.startsWith(n + ' ') && new RegExp('(?<![\\\\w.])' + n + '(?!\\\\w)').test(l.replace(/^\\w+\\s*=/, ''))));
if (consumed.length) console.error("NOTE: --scene includes " + consumed.length + " consumed helper part(s) [" + consumed.join(', ') + "]; prefix helpers with '_'");
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--out') writeFileSync(args[i + 1], 'fake ' + args[i + 1].split('.').pop());
  if (args[i] === '--render') writeFileSync(args[i + 1], Buffer.from('89504e470d0a1a0a', 'hex'));
}
const parts = {};
for (const n of tops.length ? tops : ['part']) parts[n] = { verts: 8, faces: 12, watertight: true, volume: 1000, bbox_min: [-size[0] / 2, -size[1] / 2, 0], bbox_max: [size[0] / 2, size[1] / 2, size[2]], size };
console.log(JSON.stringify({ ok: true, boolean_approximate: false, parts, warnings: [] }));
`;

let b3: typeof import('../src/agent/blocks3d.js');
let m: typeof import('../src/agent/measurements.js');
let tool: typeof import('../src/agent/model3dTool.js');
let svc: typeof import('../src/services/model3d.js');
let agent: typeof import('../src/agent/chatAgent.js');
let store: typeof import('../src/services/chatStore.js');
let log = '';

beforeAll(async () => {
  await testApp('r160', [['n1', 'user']]);
  const dir = mkdtempSync(join(tmpdir(), 'hm-sculta160-'));
  log = join(dir, 'scripts.log');
  writeFileSync(join(dir, 'sculta.mjs'), FAKE(log));
  process.env.SCULTA_BIN = join(dir, 'sculta.mjs');
  b3 = await import('../src/agent/blocks3d.js');
  m = await import('../src/agent/measurements.js');
  tool = await import('../src/agent/model3dTool.js');
  svc = await import('../src/services/model3d.js');
  agent = await import('../src/agent/chatAgent.js');
  store = await import('../src/services/chatStore.js');
});

type Measure = import('../src/agent/measurements.js').Measure;
const sig = () => new AbortController().signal;
const chatOf = () => store.createChat('n1', { title: 'R160 chat', lock: 'locked' }) as Chat;
const runs = () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n@@@\n').filter((s) => s.trim()) : []);
const script = (a: Record<string, unknown>, name = 'model', measures?: Measure[]) => {
  const r = b3.blocksToScript(a, { name, ...(measures && { measures }) });
  if (!r.ok) throw new Error(r.text);
  return r;
};
const problems = (a: Record<string, unknown>, ask = '') => {
  const r = b3.blocksToScript(a, { name: 'm', measures: m.readMeasurements(ask) });
  return r.ok ? '' : r.text;
};

/** The wall hook of the prototype: plate, arm sticking out to the front, an upright tip, two holes through the plate. */
const HOOK = {
  parts: [
    { name: 'plate', shape: 'box', x: [-15, 15], y: [0, 5], z: [0, 80] },
    { name: 'hook arm', shape: 'cylinder', axis: 'y', x: [-4, 4], y: [-36, 0], z: [10, 18] },
    { name: 'tip', shape: 'cylinder', axis: 'z', x: [-4, 4], y: [-36, -28], z: [10, 34] },
  ],
  holes: [
    { axis: 'y', x: 0, y: 2.5, z: 70, diameter: 5 },
    { axis: 'y', x: 0, y: 2.5, z: 50, diameter: 5 },
  ],
};
const HOOK_ASK = 'a wall hook 8 cm high and 3 cm wide, plate 5 mm thick, holes 5 mm';

describe('R160: the script code writes from blocks', () => {
  it('the wall hook: clear part names, centres and sizes, holes along y right through, one finished object', () => {
    const r = script(HOOK, 'wall hook', m.readMeasurements(HOOK_ASK));
    expect(r.script.startsWith('units("mm")\n')).toBe(true);
    expect(r.script).toContain('_plate = box(30, 5, 80) | move(0, 2.5, 40)');
    // The arm only touched the plate (y 0): code grew it 0.2 mm into it.
    expect(r.script).toContain('_hook_arm = cyl(4, 36.2, segs=48) | rot(-90, 0, 0) | move(0, -17.9, 14)');
    expect(r.script).toContain('_tip = cyl(4, 24, segs=48) | move(0, -32, 22)');
    expect(r.script).toContain('_hole_1 = cyl(2.5, 43, segs=32) | rot(-90, 0, 0) | move(0, -15.5, 70)');
    expect(r.script).toContain('wall_hook = _plate\n  | add(_hook_arm)\n  | add(_tip)\n  | cut(_hole_1)\n  | cut(_hole_2)');
    expect(r.script).toContain('About 30 x 41 x 80 mm');
    expect(r.notes.join(' ')).toContain('1 joint that only touched got 0.2 mm overlap');
    expect(r.partNames).toEqual(['plate', 'hook_arm', 'tip']);
    // The saved blocks are the model's own numbers (not the closed ones).
    expect(JSON.parse(b3.blocksJson(r.blocks)).parts[1]).toMatchObject({ name: 'hook_arm', y: [-36, 0], axis: 'y' });
  });

  it('every shape along every axis', () => {
    const one = (p: Record<string, unknown>) => script({ parts: [{ name: 'p', ...p }] }).script.split('\n').find((l) => l.startsWith('_p = '))!;
    expect(one({ shape: 'box', x: [0, 10], y: [0, 20], z: [0, 30] })).toBe('_p = box(10, 20, 30) | move(5, 10, 15)');
    expect(one({ shape: 'rounded_box', radius: 3, x: [-20, 20], y: [-10, 10], z: [0, 10] })).toBe('_p = box(40, 20, 10) | bevel(all, 3, segs=3) | move(0, 0, 5)');
    // A radius too big for the box is clamped.
    expect(one({ shape: 'rounded_box', radius: 30, x: [0, 10], y: [0, 10], z: [0, 4] })).toContain('bevel(all, 1.95, segs=3)');
    expect(one({ shape: 'cylinder', axis: 'z', x: [-5, 5], y: [-5, 5], z: [0, 40] })).toBe('_p = cyl(5, 40, segs=48) | move(0, 0, 20)');
    expect(one({ shape: 'cylinder', axis: 'y', x: [-5, 5], y: [0, 40], z: [0, 10] })).toBe('_p = cyl(5, 40, segs=48) | rot(-90, 0, 0) | move(0, 20, 5)');
    expect(one({ shape: 'cylinder', axis: 'x', x: [0, 40], y: [-5, 5], z: [0, 10] })).toBe('_p = cyl(5, 40, segs=48) | rot(0, 90, 0) | move(20, 0, 5)');
    // No axis: the side with a round cross-section.
    expect(one({ shape: 'cylinder', x: [0, 40], y: [-5, 5], z: [0, 10] })).toContain('rot(0, 90, 0)');
    // An oval cross-section is stretched in world directions after the turn.
    expect(one({ shape: 'cylinder', axis: 'y', x: [-5, 5], y: [0, 40], z: [0, 20] })).toBe('_p = cyl(5, 40, segs=48) | rot(-90, 0, 0) | scale(1, 1, 2) | move(0, 20, 10)');
    expect(one({ shape: 'cone', axis: 'z', x: [-10, 10], y: [-10, 10], z: [0, 30] })).toBe('_p = cone(10, 0.05, 30, segs=48) | move(0, 0, 15)');
    expect(one({ shape: 'cone', axis: 'z', tip_diameter: 4, tip: 'start', x: [-10, 10], y: [-10, 10], z: [0, 30] })).toBe('_p = cone(10, 2, 30, segs=48) | rot(180, 0, 0) | move(0, 0, 15)');
    expect(one({ shape: 'cone', axis: 'y', x: [-10, 10], y: [0, 30], z: [0, 20] })).toContain('cone(10, 0.05, 30, segs=48) | rot(-90, 0, 0)');
    expect(one({ shape: 'cone', axis: 'x', tip: 'start', x: [0, 30], y: [-10, 10], z: [0, 20] })).toContain('| rot(0, -90, 0)');
    expect(one({ shape: 'sphere', x: [-10, 10], y: [-10, 10], z: [0, 20] })).toBe('_p = sphere(10, segs=48) | move(0, 0, 10)');
    expect(one({ shape: 'sphere', x: [-10, 10], y: [-5, 5], z: [0, 40] })).toBe('_p = sphere(10, segs=48) | scale(1, 0.5, 2) | move(0, 0, 20)');
    expect(one({ shape: 'tube', axis: 'z', wall: 2, x: [-20, 20], y: [-20, 20], z: [0, 50] })).toBe('_p = pipe(20, 18, 50) | move(0, 0, 25)');
    expect(one({ shape: 'tube', axis: 'x', x: [0, 50], y: [-10, 10], z: [0, 20] })).toBe('_p = pipe(10, 8, 50) | rot(0, 90, 0) | move(25, 0, 10)');
    expect(one({ shape: 'box', slant: { axis: 'x', deg: 20 }, color: 'red', x: [0, 10], y: [0, 10], z: [0, 10] })).toBe('_p = box(10, 10, 10) | rot(20, 0, 0) | move(5, 5, 5) | color(0.8, 0.1, 0.1)');
  });

  it('holes: blind from the nearest face, countersinks, z and x holes; cuts; a separate object; mirror', () => {
    const plate = { name: 'plate', shape: 'box', x: [-30, 30], y: [-20, 20], z: [0, 6] };
    const s = script({ parts: [plate], holes: [{ axis: 'z', x: 10, y: 0, z: 6, diameter: 4, depth: 3 }, { axis: 'z', x: -10, y: 0, z: 3, diameter: 4, countersink: 8 }, { axis: 'x', x: 0, y: 0, z: 3, diameter: 2 }] }).script;
    expect(s).toContain('# hole_1: Ø4 3 deep from the high z side');
    expect(s).toContain('_hole_1 = cyl(2, 4, segs=32) | move(10, 0, 5)');
    // A point in the middle of the plate: the countersink is on top.
    expect(s).toContain('_hole_2_countersink = cone(2, 4.5, 2.5, segs=32) | move(-10, 0, 5.25)');
    expect(s).toContain('_hole_3 = cyl(1, 62, segs=32) | rot(0, 90, 0) | move(0, 0, 3)');
    const lid = script(
      {
        parts: [{ name: 'tray', shape: 'box', x: [-40, 40], y: [-30, 30], z: [0, 40] }, { name: 'lid', shape: 'box', x: [-40, 40], y: [-30, 30], z: [50, 54], separate: true }],
        cuts: [{ name: 'inside', shape: 'box', x: [-38, 38], y: [-28, 28], z: [2, 41] }],
      },
      'box',
    ).script;
    expect(lid).toContain('_inside = box(76, 56, 39) | move(0, 0, 21.5)');
    expect(lid).toContain('box = _tray\n  | cut(_inside)');
    expect(lid).toContain('lid = box(80, 60, 4) | move(0, 0, 52)');
    const mir = script({ parts: [{ name: 'body', shape: 'box', x: [-10, 10], y: [0, 10], z: [0, 20] }, { name: 'ear', shape: 'box', x: [9, 20], y: [0, 4], z: [10, 16] }], holes: [{ axis: 'y', x: 15, y: 2, z: 13, diameter: 3 }], mirror: 'x' });
    expect(mir.script).toContain('_ear_mirror = box(11, 4, 6) | move(-14.5, 2, 13)');
    expect(mir.script).toContain('_hole_1_mirror = cyl(1.5, 12, segs=32) | rot(-90, 0, 0) | move(-15, 5, 13)');
    expect(mir.script).not.toContain('_body_mirror');
    expect(mir.notes.join(' ')).toContain('mirror x: 1 copy');
    // The saved blocks keep the mirror, not the copies.
    expect(JSON.parse(b3.blocksJson(mir.blocks))).toMatchObject({ mirror: 'x', parts: [{ name: 'body' }, { name: 'ear' }] });
  });
});

describe('R160: checks before running, one concrete line per problem', () => {
  it('start > end is swapped silently; faces that only touch get 0.2 mm overlap', () => {
    const r = script({ parts: [{ name: 'a', shape: 'box', x: [10, -10], y: [5, 0], z: [20, 0] }, { name: 'b', shape: 'box', x: [-2, 2], y: [1, 3], z: [20, 30] }] });
    expect(r.blocks.parts[0]).toMatchObject({ x: [-10, 10], y: [0, 5], z: [0, 20] });
    expect(r.script).toContain('_b = box(4, 2, 10.2) | move(0, 2, 24.9)');
  });

  it('a part that touches nothing: which part is nearest and how far, in which direction', () => {
    const t = problems({ parts: [{ name: 'plate', shape: 'box', x: [-15, 15], y: [0, 5], z: [0, 80] }, { name: 'hook arm', shape: 'box', x: [-4, 4], y: [-40, -12], z: [10, 18] }] });
    expect(t).toContain('hook_arm floats: nearest part plate is 12 mm away in y');
    // A separate object is never "floating".
    expect(problems({ parts: [{ name: 'tray', shape: 'box', x: [0, 10], y: [0, 10], z: [0, 10] }, { name: 'lid', shape: 'box', x: [0, 10], y: [0, 10], z: [20, 22], separate: true }] })).toBe('');
  });

  it('a hole through no part says which axis would hit; a hole lengthwise through a thin plate would split it', () => {
    const plate = { name: 'plate', shape: 'box', x: [-15, 15], y: [0, 5], z: [0, 80] };
    expect(problems({ parts: [plate], holes: [{ axis: 'x', x: 0, y: 2.5, z: 120, diameter: 5 }] })).toContain('hole_1 along x at y=2.5, z=120 goes through no part');
    expect(problems({ parts: [plate], holes: [{ axis: 'z', x: 40, y: 2.5, z: 70, diameter: 5 }] })).toContain('goes through no part. Along x (left to right) it would go through plate');
    // The prototype failure: a hole "up" through the upright plate instead of through it.
    expect(problems({ parts: [plate], holes: [{ axis: 'z', x: 0, y: 2.5, z: 70, diameter: 5 }] })).toContain(
      'hole_1 along z runs lengthwise through plate (80 mm long) and would cut it in two: plate is only 5 mm thick in y. A hole through it goes along y (front to back).',
    );
  });

  it('a unit slip (everything 10× too small), one side off by a clear factor names the part, a part inside another, a cut removing nothing, more than 60 parts', () => {
    const tiny = problems({ parts: [{ name: 'plate', shape: 'box', x: [-1.5, 1.5], y: [0, 0.5], z: [0, 8] }] }, HOOK_ASK);
    expect(tiny).toContain('Everything is 10× too small for the asked size: the height is 8 mm but 80 mm was asked. All numbers are millimetres (8 cm = 80): multiply every number by 10.');
    const tall = problems({ parts: [{ name: 'plate', shape: 'box', x: [-15, 15], y: [0, 5], z: [0, 80] }, { name: 'mast', shape: 'box', x: [-2, 2], y: [0, 4], z: [70, 160] }] }, HOOK_ASK);
    expect(tall).toContain('The height (z) is 160 mm but 80 mm was asked (2× too big): that side is set by mast (z up to 160).');
    const wide = problems({ parts: [{ name: 'plate', shape: 'box', x: [-15, 15], y: [0, 5], z: [0, 80] }, { name: 'wing', shape: 'box', x: [10, 45], y: [0, 5], z: [0, 10] }] }, HOOK_ASK);
    expect(wide).toContain('The width (x) is 60 mm but 30 mm was asked (2× too big): that side is set by plate (x from -15) and wing (x up to 45).');
    const inner = problems({ parts: [{ name: 'body', shape: 'box', x: [0, 40], y: [0, 40], z: [0, 40] }, { name: 'knob', shape: 'cylinder', x: [10, 20], y: [10, 20], z: [5, 15] }] });
    expect(inner).toContain('knob is wholly inside body: it adds nothing');
    const cut = problems({ parts: [{ name: 'body', shape: 'box', x: [0, 40], y: [0, 40], z: [0, 40] }], cuts: [{ name: 'slot', shape: 'box', x: [50, 60], y: [0, 4], z: [0, 4] }] });
    expect(cut).toContain('cut slot touches no part: it removes nothing');
    const many = problems({ parts: Array.from({ length: 61 }, (_, i) => ({ name: `p${i}`, shape: 'box', x: [i, i + 1.5], y: [0, 1], z: [0, 1] })) });
    expect(many).toContain('61 parts: at most 60');
    // The asked size met: no problem at all.
    expect(problems(HOOK, HOOK_ASK)).toBe('');
  });
});

describe('R160: messy arguments from weak models', () => {
  it('numbers as strings, "80 mm", "8 cm", {min,max}, "0-80", one number as a centred size, parts as a JSON string', () => {
    expect(b3.toMm('80 mm')).toBe(80);
    expect(b3.toMm('8 cm')).toBe(80);
    expect(b3.toMm('-12,5mm')).toBe(-12.5);
    expect(b3.toMm('eighty')).toBeUndefined();
    expect(b3.toRange({ min: 0, max: '80' }, 'x')).toEqual({ range: [0, 80] });
    expect(b3.toRange({ start: '5 cm', end: 0 }, 'x')).toEqual({ range: [0, 50] });
    expect(b3.toRange('0-80', 'z')).toEqual({ range: [0, 80] });
    expect(b3.toRange('-30 to 30', 'x')).toEqual({ range: [-30, 30] });
    expect(b3.toRange('[-15, 15]', 'x')).toEqual({ range: [-15, 15] });
    expect(b3.toRange('30', 'part plate x')).toEqual({ range: [-15, 15], note: 'part plate x was one number (30): taken as a size centred at 0, [-15, 15]' });
    const r = b3.readBlocks({ parts: JSON.stringify([{ name: 'Plate!', shape: 'Cube', x: '30', y: ['0', '5 mm'], z: { from: 0, to: '8 cm' } }]), holes: "[{'x': 0, 'z': 70, 'diameter': 'M4'}]" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.blocks.parts[0]).toMatchObject({ name: 'plate', shape: 'box', x: [-15, 15], y: [0, 5], z: [0, 80] });
    // No axis, y left out: the hole goes along y; M4 gets clearance.
    expect(r.blocks.holes[0]).toMatchObject({ axis: 'y', x: 0, z: 70, diameter: 4.4 });
    expect(r.notes.join(' ')).toContain('one number (30)');
  });

  it('size + centre, a "blocks" wrapper, a whole blocks object as the parts string, named entries, a hole shape inside parts', () => {
    const s = b3.readBlocks({ parts: [{ name: 'a', shape: 'box', size: [10, 20, 30], center: [0, 0, 15] }] });
    expect(s.ok && s.blocks.parts[0]).toMatchObject({ x: [-5, 5], y: [-10, 10], z: [0, 30] });
    const w = b3.readBlocks({ blocks: JSON.stringify({ parts: [{ name: 'a', shape: 'box', x: [0, 1], y: [0, 1], z: [0, 1] }], mirror: 'X' }) });
    expect(w.ok && w.blocks).toMatchObject({ parts: [{ name: 'a' }], mirror: 'x' });
    const whole = b3.readBlocks({ parts: JSON.stringify({ parts: [{ name: 'a', shape: 'box', x: [0, 1], y: [0, 1], z: [0, 1] }], holes: [{ axis: 'z', x: 0.5, y: 0.5, z: 0, diameter: 0.2 }] }) });
    expect(whole.ok && whole.blocks.holes.length).toBe(1);
    const named = b3.readBlocks({ parts: { base: { shape: 'box', x: [0, 1], y: [0, 1], z: [0, 1] }, peg: { shape: 'rod', x: [0, 1], y: [0, 1], z: [1, 3] } } });
    expect(named.ok && named.blocks.parts.map((p) => `${p.name}:${p.shape}`)).toEqual(['base:box', 'peg:cylinder']);
    const hole = b3.readBlocks({ parts: [{ name: 'a', shape: 'box', x: [0, 10], y: [0, 10], z: [0, 10] }, { name: 'bore', shape: 'hole', x: [4, 6], y: [4, 6], z: [-1, 11] }] });
    expect(hole.ok && hole.blocks.cuts.map((c) => `${c.name}:${c.shape}:${c.axis}`)).toEqual(['bore:cylinder:z']);
  });

  it('never throws: a clear text for garbage', () => {
    const bad: unknown[] = [null, 5, 'nonsense', '[{"name":', [1, 2], [{ name: 'a' }], [{ name: 'a', shape: 'blob', x: [0, 1], y: [0, 1], z: [0, 1] }], [{ name: 'a', shape: 'box', x: [1, 1], y: [0, 0], z: [0, 0] }], [{ name: 'a', shape: 'box', x: ['a', 'b'], y: [0, 1], z: [0, 1] }]];
    const texts = bad.map((parts) => {
      const r = b3.blocksToScript({ parts }, { name: 'x' });
      expect(r.ok).toBe(false);
      return r.ok ? '' : r.text;
    });
    expect(texts[3]).toContain('could not read it as JSON');
    expect(texts[5]).toContain('part a x is missing');
    expect(texts[6]).toContain('shape "blob" is not known; use one of box, rounded_box, cylinder, cone, sphere, tube');
    expect(texts[7]).toContain('starts and ends at 1');
    expect(b3.blocksToScript({ parts: [{ name: 'a', shape: 'box', x: [0, 1], y: [0, 1], z: [0, 1] }], holes: [{ axis: 'q', diameter: 3 }] }, { name: 'x' })).toMatchObject({ ok: false });
    const noD = b3.blocksToScript({ parts: [{ name: 'a', shape: 'box', x: [0, 1], y: [0, 1], z: [0, 1] }], holes: [{ axis: 'z', x: 0.5, y: 0.5, z: 0 }] }, { name: 'x' });
    expect(!noD.ok && noD.text).toContain('give its diameter in mm');
  });
});

describe('R160: consumed helpers without "_" are renamed by code and run once more', () => {
  it('the NOTE is read; names change outside strings, comments and keyword arguments', () => {
    expect(b3.consumedHelpers("NOTE: --scene includes 2 consumed helper part(s) [hook, plate]; prefix helpers with '_'")).toEqual(['hook', 'plate']);
    expect(b3.consumedHelpers('no note')).toEqual([]);
    const s = 'units("mm")\nplate = box(30, 5, 80) # the plate\nhook = cyl(4, 30) | move(0, -15, 14)\nr = 2\nmodel = plate | add(hook) | mat("plate", color=(1,0,0))\nx = sphere(r=r)';
    const out = b3.prefixHelpers(s, ['plate', 'hook', 'r'])!;
    expect(out).toContain('_plate = box(30, 5, 80) # the plate');
    expect(out).toContain('_hook = cyl(4, 30)');
    expect(out).toContain('model = _plate | add(_hook) | mat("plate"');
    expect(out).toContain('x = sphere(r=_r)');
    expect(b3.prefixHelpers(s, ['nothere'])).toBeUndefined();
  });

  it('the tool runs the fixed script once more and keeps it (the STL is no longer doubled)', async () => {
    const before = runs().length;
    const t = tool.model3dTool({ user: { id: 'n1' }, chat: chatOf() });
    const r = await t.run({ script: 'units("mm")\nplate = box(30, 5, 80)\nhook = cyl(4, 30)\nwall_hook = plate | add(hook)\n', name: 'hook' }, sig());
    const got = runs().slice(before);
    expect(got.length).toBe(2);
    expect(got[1]).toContain('wall_hook = _plate | add(_hook)');
    expect(r.text).toContain('Code made plate, hook helpers (_plate, _hook)');
    expect((r.event as { model: Model3dCard }).model.parts.map((p) => p.name)).toEqual(['wall_hook']);
  });
});

describe('R160: the tool with blocks', () => {
  it('runs the written script, saves the blocks next to it, says so; a change sends the blocks back; one number changes', async () => {
    const c = chatOf();
    const t = tool.model3dTool({ user: { id: 'n1' }, chat: c, measures: m.readMeasurements(HOOK_ASK) });
    const r = await t.run({ name: 'wall hook', ...HOOK }, sig());
    expect(r.failed).toBeUndefined();
    expect(r.text).toContain('Made from blocks (code wrote the script); code: 1 joint that only touched got 0.2 mm overlap');
    expect(r.text).toContain('they have the files already');
    expect(r.text).toContain('80 mm high → 80 mm (Z) ✓');
    const card = (r.event as { model: Model3dCard }).model;
    const blocksFile = join(process.env.DATA_DIR!, 'files', card.script.replace(/\.sculta$/, '.blocks.json'));
    expect(JSON.parse(readFileSync(blocksFile, 'utf8')).parts.map((p: { name: string }) => p.name)).toEqual(['plate', 'hook_arm', 'tip']);
    // The note shows the blocks (not the script) to change.
    const note = tool.model3dNote(c.id);
    expect(note).toContain('wall-hook (version 1), made from blocks:');
    expect(note).toContain('"name":"hook_arm"');
    // A change without blocks: the blocks come back.
    const back = await t.run({ name: 'wall hook', change_of: 'wall hook' }, sig());
    expect(back.text).toContain('Here are the blocks of wall-hook version 1');
    // "Make the arm longer": one number.
    const longer = JSON.parse(JSON.stringify(HOOK)) as typeof HOOK;
    longer.parts[1].y = [-50, 0];
    longer.parts[2].y = [-50, -42];
    const v2 = await t.run({ name: 'wall hook', change_of: 'wall hook', ...longer }, sig());
    expect(v2.text).toContain('✓ Made wall-hook version 2 (a change of version 1, which stays)');
    expect(runs().at(-1)).toContain('_hook_arm = cyl(4, 50.2, segs=48)');
  });

  it('problems are refused before running and cost no try (R301); script and blocks together are refused', async () => {
    const t = tool.model3dTool({ user: { id: 'n1' }, chat: chatOf() });
    const before = runs().length;
    const r = await t.run({ name: 'hook', parts: [HOOK.parts[0], { ...HOOK.parts[1], y: [-40, -12] }] }, sig());
    expect(r.failed).toBe(true);
    expect(r.text).toContain('✕ The blocks were not run (nothing was built, this costs no try)');
    expect(r.text).toContain('- hook_arm floats: nearest part plate is 12 mm away in y');
    expect(runs().length).toBe(before);
    const both = await t.run({ name: 'hook', script: 'units("mm")\nx = box(1,1,1)', parts: HOOK.parts }, sig());
    expect(both.text).toContain('Give EITHER "script" OR "parts"');
  });

  it('the viewer names a part and the agent gets its own blocks back to change', async () => {
    const asked: string[] = [];
    const t = tool.model3dTool({
      user: { id: 'n1' },
      chat: chatOf(),
      request: () => 'a wall hook',
      lookAt: async (_i, q) => {
        asked.push(q);
        return 'No, the tip of the hook is missing: the hook arm ends flat.';
      },
    });
    const r = await t.run({ name: 'hook', ...HOOK }, sig());
    expect(asked[0]).toContain('The model is built from these parts: plate, hook_arm, tip; name the wrong one by that name');
    expect(r.text).toContain('change the part it names (keep the rest)');
    expect(r.text).toContain('Your blocks:\n{"parts":[{"name":"plate"');
  });

  it('after failed scripts the hint offers blocks; after five tries a further call marks the tool spent', async () => {
    const t = tool.model3dTool({ user: { id: 'n1' }, chat: chatOf() });
    const bad = { name: 'mug', script: 'units("mm")\n_b = pipe(1.5, 1.6, 9) # PIPEBAD\nmug = _b' };
    const first = await t.run(bad, sig());
    expect(first.text).not.toContain('build it from blocks instead');
    const second = await t.run(bad, sig());
    expect(second.text).toContain('Scripts keep failing: build it from blocks instead');
    for (let i = 0; i < 3; i++) await t.run(bad, sig());
    expect(t.spent()).toBe(false);
    const after = await t.run(bad, sig());
    expect(after.text).toContain('STOP: do not call make_3d_model again');
    expect(t.spent()).toBe(true);
  });
});

describe('R160: the texts', () => {
  it('the block way comes first and recommended, the Sculta reference after it and shorter; the prompt grows at most ~15%', () => {
    const note = tool.model3dNote(chatOf().id);
    expect(note).toContain('BEST WAY: give "parts"');
    expect(note.indexOf('BEST WAY')).toBeLessThan(note.indexOf('SCULTA 3D'));
    expect(note).toContain('A picture from an angle makes front parts look shifted');
    expect(note).toContain('"name":"bracket"');
    expect(note).toContain('"separate":true');
    expect(b3.SCULTA_SHORT.length).toBeLessThan(svc.SCULTA_REFERENCE.length * 0.6);
    // Before R160 the note held the full reference where it now holds the guide + the short reference.
    const old = note.length - b3.BLOCKS_GUIDE.length - b3.SCULTA_SHORT.length - 1 + svc.SCULTA_REFERENCE.length;
    expect(note.length).toBeLessThanOrEqual(old * 1.15);
  });

  it('the photo question asks per part: shape, side, start/end as a fraction of the height; unsure things stay unsure', () => {
    const q = tool.PHOTO_QUESTION('make this 3D, 8 cm high');
    expect(q.startsWith('Someone will build a simple 3D model')).toBe(true);
    expect(q).toContain('where it starts and ends as a fraction of the height');
    expect(q).toContain('arm: cylinder, front, from 0.12 to 0.2 of the height, sticks out 0.45, ends in an upright tip up to 0.42');
    expect(q).toContain('A hole or part you are not sure of goes HERE, never above as certain');
  });
});

describe('R160: in a real chat turn', () => {
  const now = new Date().toISOString();
  const SETTINGS = async () => {
    const { DEFAULT_CHAT_MODEL_SETTINGS } = await import('../src/agent/chatModelSettings.js');
    return { ...DEFAULT_CHAT_MODEL_SETTINGS, locked: { easy: 'p/easy', normal: 'p/normal', hard: 'p/hard' }, unlocked: { easy: 'p/easy', normal: 'p/normal', hard: 'p/hard' }, planner: { locked: 'p/plan', unlocked: 'p/plan' } } as ChatModelSettings;
  };
  const turn = async (o: { text: string; calls: Record<string, unknown>[]; final: string; history?: unknown[]; chat?: Chat }) => {
    const settings = await SETTINGS();
    const systems: string[] = [];
    let toolTexts: string[] = [];
    const offered: boolean[] = [];
    let n = 0;
    const stream = async function* (_o: string, _model: string, req: ChatRequest): AsyncGenerator<StreamChunk> {
      const system = req.messages.filter((x) => x.role === 'system').map((x) => String(x.content)).join('\n');
      if (system.startsWith('You plan ONE turn')) yield { type: 'token', text: '{"level":"easy","action":"answer","intents":[],"count":1,"why":"a model"}' };
      else if (req.json) yield { type: 'token', text: '{"ok":true,"problems":[]}' };
      else {
        systems.push(system);
        toolTexts = req.messages.filter((x) => x.role === 'tool').map((x) => String(x.content));
        const has = !!req.tools?.some((t) => t.function.name === 'make_3d_model');
        offered.push(has);
        if (has && n < o.calls.length) yield { type: 'tool_call', index: 0, id: `c${n}`, name: 'make_3d_model', arguments: JSON.stringify(o.calls[n++]) };
        else yield { type: 'token', text: o.final };
      }
      yield { type: 'done', inputTokens: 5, outputTokens: 5, genMs: 10 };
    };
    const deps = { settings: () => settings, stream, tools: () => [], pictures: () => [], canSee: async () => false } as unknown as import('../src/agent/chatAgent.js').ChatAgentDeps;
    const msg: ChatTurnMessage = { id: `m-${Math.random()}`, role: 'user', text: o.text, createdAt: now };
    const out: ChatEvent[] = [];
    for await (const ev of agent.chatAgentTurn({ ownerId: 'n1', chat: o.chat ?? chatOf(), history: (o.history ?? []) as never, message: msg, attachments: [], signal: sig() }, deps)) out.push(ev);
    return { out, systems, toolTexts: () => toolTexts, offered };
  };

  it('a 3D turn with blocks: the guide in the instructions, the model made from blocks, then "make the arm longer" changes one block', async () => {
    const c = chatOf();
    const r = await turn({ text: `Make a 3D model of ${HOOK_ASK}`, calls: [{ name: 'wall hook', ...HOOK, parts: JSON.stringify(HOOK.parts) }], final: 'Here is the hook.', chat: c });
    expect(r.systems[0]).toContain('BEST WAY: give "parts"');
    expect(r.toolTexts().join('\n')).toContain('Made from blocks');
    const ev = r.out.find((e) => e.type === 'model3d') as Extract<ChatEvent, { type: 'model3d' }>;
    expect(ev.model).toMatchObject({ name: 'wall-hook', version: 1 });
    const history = [
      { id: 'u1', role: 'user', text: `Make a 3D model of ${HOOK_ASK}`, createdAt: now },
      { id: 'a1', role: 'assistant', text: 'Here is the hook.', createdAt: now, events: [ev] },
    ];
    const longer = JSON.parse(JSON.stringify(HOOK)) as typeof HOOK;
    longer.parts[1].y = [-50, 0];
    longer.parts[2].y = [-50, -42];
    const r2 = await turn({ text: 'make the hook arm longer', calls: [{ name: 'wall hook', change_of: 'wall-hook', ...longer }], final: 'Longer now.', history, chat: c });
    // The earlier blocks are in the instructions, so one number can change.
    expect(r2.systems[0]).toContain('wall-hook (version 1), made from blocks:');
    expect((r2.out.find((e) => e.type === 'model3d') as Extract<ChatEvent, { type: 'model3d' }>).model.version).toBe(2);
  });

  it('after five failed tries and one more call, the next step no longer offers make_3d_model', async () => {
    // Each call a little different (the same call three times is stopped by the loop guard before the tool runs).
    const bad = (i: number) => ({ name: 'mug', script: `units("mm")\n_b = pipe(1.5, 1.6, ${9 + i}) # PIPEBAD\nmug = _b` });
    const r = await turn({ text: 'Make a 3D model of a mug', calls: Array.from({ length: 9 }, (_, i) => bad(i)), final: 'Sorry, it did not work.' });
    // Five fails, the sixth call is refused and marks it spent: the step after it has no tool.
    expect(r.offered.slice(0, 6).every(Boolean)).toBe(true);
    expect(r.offered[6]).toBe(false);
    expect(r.out.filter((e) => e.type === 'model3d').length).toBe(0);
  });
});
