// R196: the AI builds well in Blender: outlines measured against the user's pictures, a worse version thrown back,
// edits of one part, proven examples by name, the new helpers named the same in TypeScript and in hm_blender.py.
// A stand-in for Blender (a Node script through BLENDER_BIN) writes the side pictures, outlines and picture pixels as
// hm_blender.py does; the real program was run on Blender itself (pictures in cli-jobs/r196-renders).
import type { Chat, Model3dCard } from '@hivemind/shared';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { testApp } from './helpers.js';
import { compareOutline, cutOut, maskFromHex, outlineReport, profileLine, type Mask } from '../src/services/outline3d.js';

/** A w × h mask with a filled rectangle [x0, x1) × [y0, y1). */
const rect = (w: number, h: number, x0: number, x1: number, y0: number, y1: number, mm?: number): Mask => {
  const bits = new Uint8Array(w * h);
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) bits[y * w + x] = 1;
  return { w, h, bits, ...(mm && { mm }) };
};
const hexRows = (m: Mask) =>
  Array.from({ length: m.h }, (_, y) => {
    const bytes: number[] = [];
    for (let x = 0; x < m.w; x += 8) {
      let b = 0;
      for (let k = 0; k < 8; k++) b |= (x + k < m.w ? m.bits[y * m.w + x + k] : 0) << (7 - k);
      bytes.push(b);
    }
    return bytes.map((b) => b.toString(16).padStart(2, '0')).join('');
  });

describe('outline measuring', () => {
  it('reads the hex rows hm_blender.py writes, bit for bit', () => {
    const m = rect(20, 6, 3, 17, 1, 5, 0.5);
    const back = maskFromHex({ w: 20, h: 6, mm: 0.5, rows: hexRows(m) });
    expect([...back.bits]).toEqual([...m.bits]);
    expect(back.mm).toBe(0.5);
  });

  it('cuts the subject out of a plain background: the largest piece, its holes filled, a speck left out', () => {
    const w = 30;
    const h = 30;
    const px = new Uint8Array(w * h * 4).fill(240);
    const paint = (x: number, y: number, c: number[]) => px.set([...c, 255], (y * w + x) * 4);
    for (let i = 0; i < w * h; i++) px[i * 4 + 3] = 255;
    for (let y = 5; y < 25; y++) for (let x = 8; x < 22; x++) paint(x, y, [200, 30, 30]);
    for (let y = 12; y < 15; y++) for (let x = 13; x < 16; x++) paint(x, y, [240, 240, 240]); // an "eye" the colour of the wall
    paint(2, 2, [0, 0, 0]); // dust
    const m = cutOut(px, w, h);
    expect(m.bits.reduce((s, b) => s + b, 0)).toBe(20 * 14);
    expect(m.bits[13 * w + 14]).toBe(1);
    expect(m.bits[2 * w + 2]).toBe(0);
  });

  it('a picture that is already cut out (transparent) uses its alpha', () => {
    const px = new Uint8Array(10 * 10 * 4);
    for (let y = 2; y < 8; y++) for (let x = 3; x < 7; x++) px.set([10, 10, 10, 255], (y * 10 + x) * 4);
    expect(cutOut(px, 10, 10).bits.reduce((s, b) => s + b, 0)).toBe(24);
  });

  it('the same shape at another scale is a full match: the picture is scaled to the model', () => {
    const r = compareOutline(rect(40, 80, 10, 30, 0, 80, 1), rect(100, 200, 30, 70, 20, 180), 'front')!;
    expect(r.iou).toBeGreaterThan(0.97);
    expect(r.lines).toEqual([]);
  });

  it('says WHERE it differs, in mm and on which side: a model too narrow at the top on the left', () => {
    // The picture: a 20 wide column. The model: the same, but its top quarter starts 6 cells further right.
    const pic = rect(40, 80, 10, 30, 0, 80);
    const model = rect(40, 80, 10, 30, 0, 80, 2);
    for (let y = 0; y < 20; y++) for (let x = 10; x < 16; x++) model.bits[y * 40 + x] = 0;
    const r = compareOutline(model, pic, 'front')!;
    expect(r.iou).toBeLessThan(0.97);
    expect(r.lines.join(' ')).toMatch(/at (75-88|88-100)% of the height the model is \d+ mm too narrow on the picture's left \(-x\)/);
    expect(outlineReport([r])[0]).toMatch(/MEASURED .*front 0\.\d\d/);
  });

  it('a model much wider than the picture for its height is said as a whole', () => {
    const wide = compareOutline(rect(80, 80, 0, 80, 0, 80, 1), rect(40, 80, 10, 30, 0, 80), 'left')!;
    expect(wide.lines[0]).toMatch(/whole model is \d+% too wide for its height/);
    expect(wide.iou).toBeLessThan(0.5);
  });

  it('the model profile becomes one line of width x depth per slice', () => {
    expect(profileLine([{ from: 0, to: 0.5, x: [-10, 10], y: [-5, 5] }, { from: 0.5, to: 1, x: [-4, 4], y: [-3, 3] }])).toBe('Width x depth per slice of the height, from the ground up (mm): 0-50%: 20 x 10; 50-100%: 8 x 6.');
  });
});

let dir: string;
let blender: typeof import('../src/services/blender.js');
let tool: typeof import('../src/agent/model3dTool.js');
const chat = (id: string) => ({ id, lock: 'locked' }) as unknown as Chat;
const signal = new AbortController().signal;

// The stand-in: a narrow column (normal) or a wide block (WIDE) as the front outline; the picture is the narrow column.
const FAKE = `
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const job = process.argv[process.argv.length - 1];
const dir = dirname(job);
const j = JSON.parse(readFileSync(job, 'utf8'));
writeFileSync(join(dirname(fileURLToPath(import.meta.url)), 'log.json'), JSON.stringify({ job: j }));
for (const f of j.formats) writeFileSync(join(dir, 'model.' + f), 'fake ' + f);
writeFileSync(join(dir, 'preview.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
const hex = (w, on) => { const b = []; for (let x = 0; x < w; x += 8) { let v = 0; for (let k = 0; k < 8; k++) v |= (x + k < w && on(x + k) ? 1 : 0) << (7 - k); b.push(v.toString(16).padStart(2, '0')); } return b.join(''); };
const wide = j.script.includes('WIDE');
const sides = (j.views || []).map((v) => { writeFileSync(join(dir, 'side-' + v + '.png'), Buffer.from('side ' + v)); return v === 'angle' ? { side: v, file: 'side-angle.png' } : { side: v, file: 'side-' + v + '.png', mask: { w: 40, h: 80, mm: 1.5, rows: Array.from({ length: 80 }, () => hex(40, (x) => wide ? true : x >= 10 && x < 30)) } }; });
const refs = (j.refs || []).map((r) => { const w = 60, h = 100, px = Buffer.alloc(w * h * 4, 245); for (let i = 0; i < w * h; i++) px[i * 4 + 3] = 255; for (let y = 10; y < 90; y++) for (let x = 20; x < 40; x++) px.set([30, 120, 30, 255], (y * w + x) * 4); return { side: r.side, w, h, rgba: px.toString('base64') }; });
writeFileSync(join(dir, 'result.json'), JSON.stringify({ ok: true, notes: [], parts: [{ name: 'dragon', watertight: true, verts: 8, faces: 12, volume: 1000, bbox_min: [-15, -10, 0], bbox_max: [15, 10, 120], size: [30, 20, 120] }], profile: [{ from: 0, to: 1, x: [-15, 15], y: [-10, 10] }], sides, refs }));
`;
const log = () => JSON.parse(readFileSync(join(dir, 'log.json'), 'utf8')) as { job: { script: string; views?: string[]; refs?: { side: string; file: string }[] } };

beforeAll(async () => {
  await testApp('r196', [['m1', 'user']]);
  dir = mkdtempSync(join(tmpdir(), 'hm-blender196-'));
  writeFileSync(join(dir, 'blender.mjs'), FAKE);
  process.env.BLENDER_BIN = join(dir, 'blender.mjs');
  blender = await import('../src/services/blender.js');
  tool = await import('../src/agent/model3dTool.js');
});

describe('helpers, examples and edits', () => {
  it('every new helper is named the same in TypeScript and in hm_blender.py, and the guide names only real helpers', () => {
    const py = readFileSync(resolve(__dirname, '../blender/hm_blender.py'), 'utf8');
    const has = /HELPERS = \{f\.__name__: f for f in \(([^)]*)\)/.exec(py)![1].split(',').map((x) => x.trim());
    for (const h of ['loft', 'profile', 'on', 'plates', 'spikes', 'claws', 'eye', 'mouth', 'cloth', 'hair', 'smooth', 'bend']) {
      expect(has).toContain(h);
      expect(blender.BLENDER_HELPERS[h]).toBeTruthy();
      expect(py).toMatch(new RegExp(`^def ${h}\\(`, 'm'));
    }
    for (const m of blender.blenderGuide().matchAll(/(?:^|[ (\[;=])([a-z_0-9]+)\(/gm)) expect([...has, 'range', 'for', 'in', 'skin']).toContain(m[1]);
  });

  it('the proven examples are listed by name with what they are; only a listed name is read, never a path', () => {
    const names = blender.blenderExamples().map((e) => e.name);
    expect(names).toEqual(expect.arrayContaining(['animal', 'building', 'car', 'chibi', 'creature', 'mechanical', 'plant', 'vase']));
    expect(blender.blenderExamples().find((e) => e.name === 'car')!.about).toMatch(/car/);
    expect(blender.blenderExample('creature')).toMatch(/blend\("creature"/);
    expect(blender.blenderExample('../hm_blender')).toBeUndefined();
    expect(blender.blenderGuide()).toMatch(/creature \(standing horned monster/);
    // Every example only uses helpers (and plain Python): no import, no bpy.
    for (const n of names) expect(blender.blenderExample(n)).not.toMatch(/\bimport\b|\bbpy\b/);
  });

  it('an edit replaces only the named part, a statement over more lines as a whole, and puts a new part before the blend', () => {
    const s = 'body = ball("body", (0,0,40), 40, "green")\narm = limb("arm",\n  [(1,0,0),(2,0,0)],\n  [3,2], "green")\nfox = blend("fox", body, arm)';
    const e = tool.applyEdits(s, [{ part: 'arm', code: 'arm = limb("arm", [(1,0,0),(4,0,0)], [3,2], "green")' }, { part: 'tail', code: 'tail = limb("tail", [(0,9,9),(0,20,9)], [3,1])' }]);
    expect(e.ok && e.script).toBe('body = ball("body", (0,0,40), 40, "green")\narm = limb("arm", [(1,0,0),(4,0,0)], [3,2], "green")\ntail = limb("tail", [(0,9,9),(0,20,9)], [3,1])\nfox = blend("fox", body, arm)');
    expect(e.ok && [e.changed, e.added]).toEqual([['arm'], ['tail']]);
    expect(tool.applyEdits(s, [{ part: 'arm', code: '' }])).toMatchObject({ ok: true, script: 'body = ball("body", (0,0,40), 40, "green")\nfox = blend("fox", body, arm)' });
    expect(tool.applyEdits(s, [{ part: 'x; import os', code: 'a' }])).toMatchObject({ ok: false });
    expect(tool.applyEdits(s, [{ part: 'wing', code: '' }])).toMatchObject({ ok: false });
    expect(tool.applyEdits(s, 'arm')).toMatchObject({ ok: false });
  });

  it('R203: a hex colour is no comment: an edit never eats the parts after it', () => {
    const s = ['hips = ball("hips", (0,0,400), (180,160,140), "#6B4C8A") # Deep Purple', 'torso = loft("torso", [', '    (400, 300, 280, 0, 0),   # Base (at hips', '    (750, 160, 140, 0, 0),', '], color="#7B5C9A") # don\'t cut here', 'head = ball("head", (0,-30,1000), 120, "#6B4C8A")', 'tail = limb("tail", [(0,1,2),(0,9,2)], [5,1], \'#6B4C8A\')', 'king = blend("king", hips, torso, head, tail)'].join('\n');
    const e = tool.applyEdits(s, [{ part: 'hips', code: 'hips = ball("hips", (0,0,400), 200, "#5A3C7A")' }, { part: 'torso', code: 'torso = ball("torso", (0,0,600), 300, "#7B5C9A")' }]);
    expect(e.ok && e.script.split('\n')).toEqual(['hips = ball("hips", (0,0,400), 200, "#5A3C7A")', 'torso = ball("torso", (0,0,600), 300, "#7B5C9A")', ...s.split('\n').slice(5)]);
  });

  it("a viewer's answer becomes at most 3 faults, and a yes none", () => {
    expect(tool.faultsOf('yes, it matches')).toEqual([]);
    expect(tool.faultsOf('No.\n- arm: too short\n- tail: missing\n2) head: too round\n- legs: too thin')).toEqual(['arm: too short', 'tail: missing', 'head: too round']);
    expect(tool.faultsOf('no, the neck is too long')).toEqual(['the neck is too long']);
  });
});

describe('make_3d_model works in stages on a figure', () => {
  it('reading an example builds nothing and costs no try', async () => {
    const t = tool.model3dTool({ user: { id: 'm1' }, chat: chat('ex1') });
    const r = await t.run({ name: 'x', example: 'car' }, signal);
    expect(r.failed).toBeFalsy();
    expect(r.text).toMatch(/Nothing was built[\s\S]*loft\("body"/);
    expect((await t.run({ name: 'x', example: 'spaceship' }, signal)).text).toMatch(/There is no example "spaceship". There are: animal/);
    expect(t.tried()).toBe(false);
  });

  it('measures against the picture, throws a worse version back, and an edit keeps the rest of the script', async () => {
    const asked: string[] = [];
    const t = tool.model3dTool({
      user: { id: 'm1' },
      chat: chat('fig1'),
      photo: { data: Buffer.from('picture'), ext: 'png' },
      request: () => 'a dragon like my picture',
      lookAt: async (images, q) => {
        asked.push(q);
        expect(images).toHaveLength(2);
        return 'yes';
      },
    });
    const one = await t.run({ name: 'dragon', stage: 'blockout', script: 'body = ball("body", (0,0,40), 40, "green")\ndragon = blend("dragon", body)' }, signal);
    expect(log().job.views).toEqual(['front', 'angle']);
    expect(log().job.refs).toEqual([{ side: 'front', file: 'ref-front.png' }]);
    expect(one.text).toMatch(/MEASURED against the user's picture .*front 1\.00/);
    expect(one.text).toContain('Width x depth per slice');
    expect(asked[0]).toMatch(/seen from the front\. Picture 2 is the user's picture [\s\S]* body, dragon/);
    expect((one as { event: { model: Model3dCard } }).event.model.version).toBe(1);

    const worse = await t.run({ name: 'dragon', change_of: 'dragon', script: '# WIDE\nbody = ball("body", (0,0,40), 90, "green")\ndragon = blend("dragon", body)' }, signal);
    expect(worse.failed).toBe(true);
    expect(worse.text).toMatch(/Not kept: .*dragon version 1, which stays \(outline overlap 0\.\d+ against outline overlap 1\.000\)/);
    // A model that is too wide everywhere is said once, not once per slice.
    expect(worse.text.match(/too wide/g)).toHaveLength(1);
    expect(tool.chatModels('fig1')).toMatchObject([{ slug: 'dragon', version: 1 }]);

    const edited = await t.run({ name: 'dragon', change_of: 'dragon', edit: [{ part: 'body', code: 'body = ball("body", (0,0,42), 40, "green")' }] }, signal);
    expect(edited.text).toMatch(/Made dragon version 2/);
    expect(edited.text).toContain('body changed');
    expect(log().job.script).toBe('body = ball("body", (0,0,42), 40, "green")\ndragon = blend("dragon", body)');
  });

  // R301: measured against the user's picture it goes on longer: 6 builds without a better number, then it asks.
  it('after six rounds without improvement it says to stop and present the best version', async () => {
    const t = tool.model3dTool({ user: { id: 'm1' }, chat: chat('fig2'), photo: { data: Buffer.from('p'), ext: 'png' }, lookAt: async () => 'yes' });
    await t.run({ name: 'cat', script: 'cat = ball("cat", (0,0,40), 40)' }, signal);
    let last = { text: '' };
    for (let i = 1; i <= 6; i++) {
      expect(last.text).not.toContain('STOP');
      last = await t.run({ name: 'cat', change_of: 'cat', script: `# WIDE ${i}\ncat = ball("cat", (0,0,40), ${80 + i})` }, signal);
    }
    expect(last.text).toMatch(/6 rounds without improvement: STOP.*present version 1/);
    expect(t.stale()).toMatchObject({ name: 'cat', version: 1, builds: 6 });
  });

  it('a picture from an angle is not measured; technical blocks get no side pictures', async () => {
    const t = tool.model3dTool({ user: { id: 'm1' }, chat: chat('fig3'), photo: { data: Buffer.from('p'), ext: 'jpg' } });
    const r = await t.run({ name: 'owl', picture_side: 'angle', script: 'owl = ball("owl", (0,0,40), 40)' }, signal);
    expect(log().job.refs).toBeUndefined();
    expect(r.text).toContain('from an angle, so the outline was not measured');
    await tool.model3dTool({ user: { id: 'm1' }, chat: chat('fig4'), photo: { data: Buffer.from('p'), ext: 'png' } }).run({ name: 'tray', parts: [{ name: 'body', shape: 'box', x: [-50, 50], y: [-30, 30], z: [0, 40] }] }, signal);
    expect(log().job.views).toBeUndefined();
  });
});
