// R195: approved pictures -> four sides -> 3D -> print ready. The side prompts and the reading of the vision answers are
// pure and tested here; make_3d_from_picture is run with a fake picture tool, a fake vision model, a fake mesh run and a
// fake print step (no GPU, no ComfyUI). runPrintReady is run against a stand-in Blender (a Node script through
// BLENDER_BIN) and, when a real Blender is found (BLENDER_BIN or the usual Windows places), against the real thing.
import type { Chat, Model3dCard } from '@hivemind/shared';
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { testApp } from './helpers.js';

let ta: typeof import('../src/services/turnaround.js');
let tool: typeof import('../src/agent/mesh3dTool.js');
let pr: typeof import('../src/services/printReady.js');
let glbm: typeof import('../src/services/mesh3dGlb.js');
let store: typeof import('../src/services/chatStore.js');
let folder: typeof import('../src/services/chatFolder.js');
let sandbox: typeof import('../src/services/sandbox.js');

beforeAll(async () => {
  await testApp('r195', [['m1', 'user']]);
  ta = await import('../src/services/turnaround.js');
  tool = await import('../src/agent/mesh3dTool.js');
  pr = await import('../src/services/printReady.js');
  glbm = await import('../src/services/mesh3dGlb.js');
  store = await import('../src/services/chatStore.js');
  folder = await import('../src/services/chatFolder.js');
  sandbox = await import('../src/services/sandbox.js');
});

/** A closed box as a GLB (Y-up), 1 × 2 × 1. */
function cubeGlb(): Buffer {
  const p = new Float32Array([-0.5, 0, -0.5, 0.5, 0, -0.5, 0.5, 0, 0.5, -0.5, 0, 0.5, -0.5, 2, -0.5, 0.5, 2, -0.5, 0.5, 2, 0.5, -0.5, 2, 0.5]);
  const FACES = [0, 1, 2, 0, 2, 3, 4, 6, 5, 4, 7, 6, 0, 4, 5, 0, 5, 1, 3, 2, 6, 3, 6, 7, 0, 3, 7, 0, 7, 4, 1, 5, 6, 1, 6, 2];
  const pb = Buffer.from(p.buffer);
  const ib = Buffer.from(new Uint16Array(FACES).buffer);
  const bin = Buffer.concat([pb, ib, Buffer.alloc((4 - (ib.length % 4)) % 4)]);
  const json = Buffer.from(
    JSON.stringify({
      asset: { version: '2.0' },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
      accessors: [
        { bufferView: 0, componentType: 5126, count: 8, type: 'VEC3' },
        { bufferView: 1, componentType: 5123, count: 36, type: 'SCALAR' },
      ],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: pb.length },
        { buffer: 0, byteOffset: pb.length, byteLength: ib.length },
      ],
      buffers: [{ byteLength: bin.length }],
    }),
  );
  const jpad = Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4, 0x20)]);
  const ch = (len: number, type: number) => {
    const b = Buffer.alloc(8);
    b.writeUInt32LE(len, 0);
    b.writeUInt32LE(type, 4);
    return b;
  };
  const head = Buffer.alloc(12);
  head.writeUInt32LE(0x46546c67, 0);
  head.writeUInt32LE(2, 4);
  head.writeUInt32LE(12 + 8 + jpad.length + 8 + bin.length, 8);
  return Buffer.concat([head, ch(jpad.length, 0x4e4f534a), jpad, ch(bin.length, 0x004e4942), bin]);
}
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const sig = () => new AbortController().signal;

describe('R195 the side prompts and the vision answers (pure)', () => {
  it('a side prompt asks for a true 90 degree profile, the camera moving, never a three-quarter view', () => {
    const left = ta.sidePrompt('left', 'a green dragon');
    expect(left).toMatch(/LEFT side, a true 90 degree side profile/);
    expect(left).toMatch(/only one eye is visible/);
    expect(left).toMatch(/near arm.*toward the camera/);
    expect(left).toMatch(/Not a three-quarter view/);
    expect(left).toMatch(/camera moves around the figure, the figure itself does not change/);
    expect(left).toMatch(/whole body from head to feet.*same scale.*plain light grey background/);
    expect(ta.sidePrompt('right')).toMatch(/faces the right edge/);
    expect(ta.sidePrompt('back')).toMatch(/no face visible/);
    expect(ta.figurePicturePrompt('a robot')).toMatch(/straight from the front, neutral standing pose/);
  });

  it('reads only the three answer lines; a missing line is not a pass', () => {
    expect(ta.readSideCheck('Looks fine.\nVIEW: Left\nSAME: yes\nWHOLE: yes')).toEqual({ view: 'left', same: true, whole: true });
    expect(ta.readSideCheck('VIEW: **three-quarter**\nSAME: yes\nWHOLE: no')).toEqual({ view: 'three-quarter', same: true, whole: false });
    expect(ta.sideVerdict('left', ta.readSideCheck('VIEW: left\nSAME: yes\nWHOLE: yes'))).toEqual({ ok: true, why: '' });
    expect(ta.sideVerdict('left', ta.readSideCheck('VIEW: three-quarter\nSAME: yes\nWHOLE: yes')).why).toMatch(/three-quarter view, not the left/);
    expect(ta.sideVerdict('back', ta.readSideCheck('it is the back of the same figure')).ok).toBe(false);
    expect(ta.sideVerdict('front', ta.readSideCheck('VIEW: front\nSAME: no\nWHOLE: yes')).why).toMatch(/not the same character/);
  });

  it('Pixal3D gets the sides only with a good front and at least two good sides', () => {
    expect(ta.usableSides({ front: { ok: true, pic: 'f' }, left: { ok: true, pic: 'l' }, back: { ok: false, pic: 'b' } })).toEqual({ views: { front: 'f', left: 'l' }, good: ['front', 'left'], left_out: ['back'] });
    expect(ta.usableSides({ front: { ok: false, pic: 'f' }, left: { ok: true, pic: 'l' }, right: { ok: true, pic: 'r' } }).views).toBeUndefined();
    expect(ta.usableSides({ front: { ok: true, pic: 'f' } }).views).toBeUndefined();
  });

  it('the per-side comparison names every side and the worst one', () => {
    const r = ta.readSideCompare('FRONT: good\nLEFT: bad - the tail is missing\nBACK: fair - wings too small\nWORST: left', ['front', 'left', 'back']);
    expect(r.scores.left).toEqual({ score: 'bad', why: 'the tail is missing' });
    expect(r.worst).toBe('left');
    expect(ta.sideCompareLine(r, ['front', 'left', 'back'])).toBe('front good · left bad (the tail is missing) · back fair (wings too small) · worst: left');
    expect(ta.sideCompareQuestion(['front', 'left'])).toMatch(/pictures 1-2 = FRONT, pictures 3-4 = LEFT[\s\S]*WORST: <side>/);
  });
});

/** A vision model that answers each question by what it asks; `sideShows` says what a side picture shows. */
function eyes(o: { sideShows?: (side: string, n: number) => string; compare?: string; better?: string } = {}) {
  const asked: string[] = [];
  const count: Record<string, number> = {};
  const lookAt = async (_images: unknown[], q: string) => {
    asked.push(q);
    if (q.includes('should show the SAME character')) {
      const side = /straight from the front/.test(q) ? 'front' : /LEFT side/.test(q) ? 'left' : /from behind/.test(q) ? 'back' : 'right';
      count[side] = (count[side] ?? 0) + 1;
      return o.sideShows?.(side, count[side]) ?? `VIEW: ${side}\nSAME: yes\nWHOLE: yes`;
    }
    if (q.startsWith('These pictures come in pairs')) return o.compare ?? 'FRONT: good\nLEFT: good\nRIGHT: fair - arm thin\nWORST: right';
    if (q.startsWith('Picture 1 is the picture a 3D model must look like')) return o.better ?? 'BETTER: OLD';
    return 'yes';
  };
  return { lookAt, asked };
}

describe('R195 make_3d_from_picture with sides', () => {
  const chatOf = () => store.createChat('m1', { title: 'R195 chat', lock: 'locked' }) as Chat;
  const runFake = (log: { views?: string[]; seed?: number }[]) => async (o: { views?: Record<string, unknown>; seed?: number }) => {
    log.push({ ...(o.views && { views: Object.keys(o.views) }), ...(o.seed && { seed: o.seed }) });
    return { glb: cubeGlb(), views: { front: PNG, side: PNG, back: PNG, other_side: PNG, three_quarter: PNG }, seed: o.seed ?? 11, quality: 'draft' as const, multi: !!o.views, ms: 1000 };
  };
  const picTool = (chat: Chat, prompts: string[]) => {
    let n = 0;
    return async (o: { prompt: string; reference?: unknown }) => {
      prompts.push(`${o.reference ? 'REF ' : ''}${o.prompt}`);
      return { path: folder.saveInChatFolder('m1', chat, `picture-${++n}.png`, PNG) };
    };
  };

  it('a figure: four sides made from the one picture, each checked; a wrong side is made once more, then left out', async () => {
    const chat = chatOf();
    const src = folder.saveInChatFolder('m1', chat, 'source.png', PNG);
    const prompts: string[] = [];
    const runs: { views?: string[] }[] = [];
    const status: string[] = [];
    // The source is a three-quarter view (front is made); left passes on the second try; back never passes.
    const e = eyes({
      sideShows: (side, n) =>
        (side === 'front' || side === 'left') && n === 1 ? 'VIEW: three-quarter\nSAME: yes\nWHOLE: yes' : side === 'back' ? 'VIEW: back\nSAME: no\nWHOLE: yes' : `VIEW: ${side}\nSAME: yes\nWHOLE: yes`,
    });
    const t = tool.mesh3dTool({ user: { id: 'm1' }, chat, chatPictures: () => [{ n: 1, path: src }], run: runFake(runs), makePicture: picTool(chat, prompts), lookAt: e.lookAt, onStatus: (s) => status.push(s) });
    const r = await t.run({ name: 'knight', picture: 1, figure: true, prompt: 'a small knight' }, sig());
    expect(r.failed).toBeFalsy();
    // front once, left twice, back twice, right once: all with the source as reference.
    expect(prompts.filter((p) => p.startsWith('REF '))).toHaveLength(6);
    expect(prompts.filter((p) => /LEFT side/.test(p))).toHaveLength(2);
    expect(runs[0].views).toEqual(['front', 'left', 'right']);
    expect(status.join('\n')).toMatch(/Sides 2 of 4: making the left again/);
    expect(status.join('\n')).toMatch(/Shape: 3 sides/);
    const card = (r.event as { model: Model3dCard }).model;
    expect(card.mesh?.sides?.map((s) => s.side)).toEqual(['front', 'left', 'right']);
    expect(card.mesh?.sidesLeftOut).toMatch(/back: it is not the same character/);
    expect(card.mesh?.sideCompare).toMatch(/worst: right/);
    expect(card.mesh?.print).toMatchObject({ ok: false, text: expect.stringMatching(/did not run/) });
    expect(r.text).toMatch(/Sides: 3 of 4 passed the check/);
    expect(r.text).toMatch(/Print finishing in Blender did not run/);
    expect(r.text).toMatch(/Name the worst side/);
  });

  it('show_sides_first stops after the sides; use_sides builds from them later', async () => {
    const chat = chatOf();
    const prompts: string[] = [];
    const runs: { views?: string[] }[] = [];
    const e = eyes();
    const make = () => tool.mesh3dTool({ user: { id: 'm1' }, chat, chatPictures: () => [], run: runFake(runs), makePicture: picTool(chat, prompts), lookAt: e.lookAt });
    const first = await make().run({ name: 'Gnome', prompt: 'a garden gnome with a red hat', figure: true, show_sides_first: true }, sig());
    expect(first.event).toBeUndefined();
    expect(first.text).toMatch(/STOP here: ask the user.*use_sides: true/);
    expect(runs).toHaveLength(0);
    expect(prompts[0]).toMatch(/straight from the front, neutral standing pose/);
    expect(tool.sidesOf(chat.id, 'gnome')?.record.sides).toMatchObject({ front: expect.stringMatching(/3d\/gnome-sides\/front\.png$/), back: expect.any(String) });
    // The Blender builder measures against these same pictures.
    expect(tool.sidePictures(chat.id, 'gnome').map((x) => x.side)).toEqual(expect.arrayContaining(['front', 'back']));
    expect(tool.sidePictures(chat.id, 'other')).toEqual([]);
    expect(tool.mesh3dNote(chat.id)).toMatch(/SIDES WAITING FOR THE USER'S YES.*gnome/);
    const built = await make().run({ name: 'gnome', use_sides: true }, sig());
    expect(runs[0].views).toEqual(['front', 'left', 'back', 'right']);
    expect((built.event as { model: Model3dCard }).model.mesh?.sides).toHaveLength(4);
    expect(tool.mesh3dNote(chat.id)).not.toMatch(/SIDES WAITING/);
    expect((await make().run({ name: 'nobody', use_sides: true }, sig())).failed).toBe(true);
  });

  it('pictures given as sides are checked: a loose pose is left out, never passed on', async () => {
    const chat = chatOf();
    const pics = [1, 2, 3].map((n) => ({ n, path: folder.saveInChatFolder('m1', chat, `p${n}.png`, PNG) }));
    const runs: { views?: string[] }[] = [];
    const e = eyes({ sideShows: (side) => (side === 'back' ? 'VIEW: three-quarter\nSAME: yes\nWHOLE: yes' : `VIEW: ${side}\nSAME: yes\nWHOLE: yes`) });
    const t = tool.mesh3dTool({ user: { id: 'm1' }, chat, chatPictures: () => pics, run: runFake(runs), lookAt: e.lookAt });
    const r = await t.run({ name: 'cat', views: { front: 1, left: 2, back: 3 } }, sig());
    expect(runs[0].views).toEqual(['front', 'left']);
    expect(r.text).toMatch(/Left out as sides: back \(picture 3: it shows a three-quarter view, not the back\)/);
  });

  it('a bad side gets one second try with another seed; the better one is kept', async () => {
    const chat = chatOf();
    const src = folder.saveInChatFolder('m1', chat, 'source.png', PNG);
    const runs: { views?: string[]; seed?: number }[] = [];
    const e = eyes({ compare: 'FRONT: good\nLEFT: bad - no tail\nBACK: good\nRIGHT: good\nWORST: left', better: '1. NEW\nBETTER: NEW' });
    const t = tool.mesh3dTool({ user: { id: 'm1' }, chat, chatPictures: () => [{ n: 1, path: src }], run: runFake(runs), makePicture: picTool(chat, []), lookAt: e.lookAt });
    const r = await t.run({ name: 'fox', picture: 1, figure: true }, sig());
    expect(runs).toHaveLength(2);
    expect(runs[1].seed).toBeGreaterThan(0);
    const card = (r.event as { model: Model3dCard }).model;
    expect(card.mesh?.seed).toBe(runs[1].seed);
    expect(r.text).toMatch(/second try with another seed was made; a vision model found it better/);
  });

  it('print ready: the finished STL parts and the 3MF replace the raw STL; the card says what was done', async () => {
    const chat = chatOf();
    const src = folder.saveInChatFolder('m1', chat, 'source.png', PNG);
    const stl = glbm.meshFacts(cubeGlb(), 80).stl;
    const asked: number[] = [];
    const done = (parts: number): import('../src/services/printReady.js').PrintReady => ({
      ok: true,
      parts: Array.from({ length: parts }, (_, i) => ({ name: `part-${i + 1}.stl`, data: stl, size: [40, 40, 80 / parts] as [number, number, number], openEdges: 0 })),
      threemf: Buffer.from('PK fake 3mf'),
      before: { triangles: 12, openEdges: 4, pieces: 3, size: [40, 40, 80], volumeMm3: 1, baseMm2: 0 },
      after: { triangles: 12, openEdges: 0, pieces: 1, size: [40, 40, 80], volumeMm3: 1, baseMm2: 1600 },
      base: 'cut',
      thin: { minWall: 1.2, share: 0.002, where: '80-95% of the height' },
      bed: [220, 220, 250],
      steps: ['removed 2 loose crumbs', 'flat base added: 1 mm cut off the bottom'],
      notes: ['still thinner than 1.2 mm: about 0.2% of the surface, mostly at 80-95% of the height'],
      ms: 4000,
    });
    let parts = 1;
    const make = () =>
      tool.mesh3dTool({
        user: { id: 'm1' },
        chat,
        chatPictures: () => [{ n: 1, path: src }],
        run: runFake([]),
        printReady: async (o) => {
          asked.push(o.heightMm);
          return done(parts);
        },
      });
    const r = await make().run({ name: 'owl', picture: 1, height_mm: 80 }, sig());
    const card = (r.event as { model: Model3dCard }).model;
    expect(asked).toEqual([80]);
    expect(card.files.map((f) => f.format)).toEqual(['glb', 'stl', '3mf']);
    expect(card.mesh?.print).toMatchObject({ ok: true, text: 'print ready: flat base added, some parts still thin', parts: 1 });
    expect(card.parts[0].watertight).toBe(true);
    expect(card.sizes?.[0]).toMatchObject({ asked: 80, made: 80, ok: true });
    expect(r.text).toMatch(/Print ready \(Blender, 4 s\): removed 2 loose crumbs; flat base added/);
    expect(r.text).toMatch(/Before: 3 pieces, 4 open edges.*After: 1 piece, 0 open edges/);
    expect(r.text).toMatch(/Still: still thinner than 1\.2 mm/);
    parts = 2;
    const split = (await make().run({ name: 'tower', picture: 1, height_mm: 400 }, sig())).event as { model: Model3dCard };
    expect(split.model.files.filter((f) => f.format === 'stl').map((f) => f.path.split('/').pop())).toEqual(['tower-part-1.stl', 'tower-part-2.stl']);
  });

  it('a failed print step keeps the unfixed model and says so', async () => {
    const chat = chatOf();
    const src = folder.saveInChatFolder('m1', chat, 'source.png', PNG);
    const t = tool.mesh3dTool({ user: { id: 'm1' }, chat, chatPictures: () => [{ n: 1, path: src }], run: runFake([]), printReady: async () => ({ ok: false, kind: 'timeout', error: 'Blender did not finish the print preparation within 300 seconds' }) });
    const r = await t.run({ name: 'bear', picture: 1 }, sig());
    const card = (r.event as { model: Model3dCard }).model;
    expect(card.files.map((f) => f.format)).toEqual(['glb', 'stl']);
    expect(card.mesh?.print).toMatchObject({ ok: false, text: expect.stringMatching(/^not print ready: Blender did not finish/) });
    expect(r.text).toMatch(/Print finishing in Blender failed .*NOT finished for printing/);
  });

  it('the tool tells the AI when to use it, and that sizes and technical things are make_3d_model', () => {
    const t = tool.mesh3dTool({ user: { id: 'm1' }, chat: chatOf(), chatPictures: () => [], run: runFake([]) });
    const d = t.def.function.description;
    expect(d).toMatch(/figure, animal or character that must look like pictures: give figure: true/);
    expect(d).toMatch(/make_3d_model \(Blender script\) instead for sizes/);
    expect(d).toMatch(/names Blender or ComfyUI, that decides/);
    expect(tool.mesh3dNote(chatOf().id)).toMatch(/show_sides_first/);
  });
});

/** A stand-in Blender: reads job.json, writes two parts and result.json like print_ready.py (one with an evil name). */
const FAKE = `
const fs = require('fs'); const path = require('path');
const job = process.argv[process.argv.indexOf('--') + 1];
const dir = path.dirname(job); const j = JSON.parse(fs.readFileSync(job, 'utf8'));
if (j.height === 13) { fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify({ ok: false, error: 'the file has no shape' })); process.exit(0); }
if (j.height === 14) { setTimeout(() => {}, 60000); return; }
const stl = Buffer.alloc(84 + 50); stl.writeUInt32LE(1, 80);
fs.writeFileSync(path.join(dir, 'part-1.stl'), stl); fs.writeFileSync(path.join(dir, 'part-2.stl'), stl);
fs.writeFileSync(path.join(dir, 'print.3mf'), 'PK');
fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify({ ok: true, before: { pieces: 4, openEdges: 9 }, after: { pieces: 1, openEdges: 0, size: [100, 80, j.height], baseMm2: 900 }, base: 'plinth',
  thin: { minWall: j.minWall, share: 0 }, parts: [{ file: '../../evil.stl', size: [100, 80, 200] }, { file: 'part-2.stl', size: [100, 80, 100] }], steps: ['input ' + j.input + ' bed ' + j.bed.join('x') + ' play ' + j.play], notes: [] }));
`;

describe('R195 runPrintReady (its own program, its own folder)', () => {
  it('runs print_ready.py with the job, chooses the output names itself, and always removes its folder', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'r195-'));
    writeFileSync(join(dir, 'blender.cjs'), FAKE);
    const old = process.env.BLENDER_BIN;
    process.env.BLENDER_BIN = join(dir, 'blender.cjs');
    try {
      expect(pr.printReadyAvailable()).toBe(true);
      const r = await pr.runPrintReady({ model: { data: cubeGlb(), ext: 'glb' }, heightMm: 300 });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.parts.map((p) => p.name)).toEqual(['part-1.stl', 'part-2.stl']);
      expect(r.threemf?.toString()).toBe('PK');
      expect(r.base).toBe('plinth');
      expect(r.steps[0]).toBe('input model.glb bed 220x220x250 play 0.2');
      expect(pr.printReadyShort(r)).toBe('print ready: plinth added, split into 2 parts');
      expect(pr.printReadyLines(r).join('\n')).toMatch(/split into 2 parts for a 220 × 220 × 250 mm bed/);
      const failed = await pr.runPrintReady({ model: { data: cubeGlb(), ext: 'glb' }, heightMm: 13 });
      expect(failed).toMatchObject({ ok: false, kind: 'failed', error: 'the file has no shape' });
      const slow = await pr.runPrintReady({ model: { data: cubeGlb(), ext: 'glb' }, heightMm: 14, timeoutMs: 600 });
      expect(slow).toMatchObject({ ok: false, kind: 'timeout' });
      const ctl = new AbortController();
      const stop = pr.runPrintReady({ model: { data: cubeGlb(), ext: 'glb' }, heightMm: 14, signal: ctl.signal });
      setTimeout(() => ctl.abort(), 200);
      expect(await stop).toMatchObject({ ok: false, kind: 'stopped' });
      expect(await pr.runPrintReady({ model: { data: cubeGlb(), ext: 'glb' }, heightMm: 0.2 })).toMatchObject({ ok: false, kind: 'refused' });
      expect(existsSync(sandbox.sandboxDir) ? readdirSync(sandbox.sandboxDir).filter((n) => n.startsWith('blender-print-')) : []).toEqual([]);
    } finally {
      if (old === undefined) delete process.env.BLENDER_BIN;
      else process.env.BLENDER_BIN = old;
    }
  });

  it('without Blender it says so and does nothing', async () => {
    const old = process.env.BLENDER_BIN;
    process.env.BLENDER_BIN = join(tmpdir(), 'no-blender-here-r195');
    try {
      expect(await pr.runPrintReady({ model: { data: cubeGlb(), ext: 'glb' }, heightMm: 100 })).toMatchObject({ ok: false, kind: 'missing' });
    } finally {
      if (old === undefined) delete process.env.BLENDER_BIN;
      else process.env.BLENDER_BIN = old;
    }
  });

  // A real Blender (BLENDER_BIN pointing at blender itself, or an install in the usual Windows place): the whole script.
  const realBlender = (() => {
    const env = process.env.BLENDER_BIN?.trim();
    if (env && !/\.[cm]?js$/i.test(env) && existsSync(env)) return env;
    const base = 'C:/Program Files/Blender Foundation';
    try {
      for (const d of readdirSync(base).sort().reverse()) if (existsSync(join(base, d, 'blender.exe'))) return join(base, d, 'blender.exe');
    } catch {
      /* not installed */
    }
    return undefined;
  })();
  it.skipIf(!realBlender)('real Blender: a box becomes a closed solid on the bed at the exact height, split when too tall', async () => {
    const old = process.env.BLENDER_BIN;
    process.env.BLENDER_BIN = realBlender!;
    try {
      const r = await pr.runPrintReady({ model: { data: cubeGlb(), ext: 'glb' }, heightMm: 300 });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.parts.length).toBe(2);
      expect(r.parts.every((p) => p.openEdges === 0)).toBe(true);
      expect(Math.round(r.after.size[2])).toBe(300);
    } finally {
      if (old === undefined) delete process.env.BLENDER_BIN;
      else process.env.BLENDER_BIN = old;
    }
  }, 300_000);
});
