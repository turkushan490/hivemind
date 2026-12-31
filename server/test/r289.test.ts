// R289: "look up the size of an iPhone 16 and make a stand it fits in" gave eight versions of a stand with the size of the
// PHONE, tilted sideways and without a slot, each "fit for 3D printing". Whose size is whose, and does it really go in.
import { describe, expect, it } from 'vitest';
import { checkFit, leanOf } from '../src/agent/fit3d.js';
import { applyRoles, askRoles, fitAsk, type Held3d, heldFrom, heldOfCard, readHolds, readRoles } from '../src/agent/holds3d.js';
import { checkSizes, measurementsOf } from '../src/agent/measurements.js';

type P = [number, number, number];
/** A closed box, its corners moved by turn(). */
function box(a: P, b: P, turn: (p: P) => P = (p) => p): number[] {
  const c = Array.from({ length: 8 }, (_, i) => turn([i & 1 ? b[0] : a[0], i & 2 ? b[1] : a[1], i & 4 ? b[2] : a[2]]));
  const quads = [[0, 2, 3, 1], [4, 5, 7, 6], [0, 1, 5, 4], [2, 6, 7, 3], [0, 4, 6, 2], [1, 3, 7, 5]];
  return quads.flatMap(([p, q, r, s]) => [c[p], c[q], c[r], c[p], c[r], c[s]].flat());
}
const mesh = (...b: number[][]) => Float32Array.from(b.flat());
const deg = Math.PI / 180;
/** The top to the back (+y), turned about the foot at y, z. */
const back = (d: number, y: number, z: number) => (p: P): P => [p[0], y + (p[1] - y) * Math.cos(d * deg) + (p[2] - z) * Math.sin(d * deg), z - (p[1] - y) * Math.sin(d * deg) + (p[2] - z) * Math.cos(d * deg)];
const side = (d: number) => (p: P): P => [p[0] * Math.cos(d * deg) + p[2] * Math.sin(d * deg), p[1], -p[0] * Math.sin(d * deg) + p[2] * Math.cos(d * deg)];
const iphone = { name: 'iPhone 16', size: [71.6, 7.8, 147.6] as P };

/** A stand: base, lip in front, a plate that leans back; the slot is `slot` deep. */
const stand = (slot: number, high = 100, lean = 15) =>
  mesh(box([-40, -40, 0], [40, 50, 5]), box([-40, -slot - 4, 4], [40, -slot, 16], back(lean, 0, 5)), box([-40, 0, 2], [40, 5, high], back(lean, 0, 5)));

describe('does it fit', () => {
  it('R304: no lip: the box it asks for makes it right', () => {
    const plain = [box([-50, -50, 0], [50, 50, 5]), box([-38, -3, 5], [38, 3, 155], back(15, 0, 5)), box([-40, -50, 5], [-36.3, 50, 150]), box([36.3, -50, 5], [40, 50, 150])];
    const ask = { name: 'phone', size: [71.6, 7.8, 147.6] as P, tilt: 15, at: [[0, -8, 5]] as P[] };
    const fix = checkFit(mesh(...plain), ask)!.faults.find((f) => f.user.includes('no edge in front'))!.fix;
    const [y0, y1, z0, z1] = /y (-?[\d.]+) to (-?[\d.]+) and z (-?[\d.]+) to (-?[\d.]+)/.exec(fix)!.slice(1).map(Number);
    expect(checkFit(mesh(...plain, box([-37, y0, z0], [37, y1, z1])), ask)!.faults).toEqual([]);
  });
  it('R304: a charging plug under it: a solid bottom is not right, a high ledge with an opening is', () => {
    const ask = { ...iphone, tilt: 15, plug: true };
    const shut = checkFit(stand(9.4), { ...ask, at: [[0, -5, 5]] })!;
    expect(shut.faults.map((f) => f.user).join()).toContain('charging plug does not fit');
    // The same stand 30 higher on two legs, a ledge left and right of an opening of 16.
    const up = 30;
    const t = back(15, 0, up);
    const side = (a: number, b: number) => [box([a, -13.4, up - 5], [b, 5, up], t), box([a, -13.4, up - 1], [b, -9.4, up + 11], t), box([a, -40, 0], [b, 50, 5]), box([a, -8, 4], [b, 4, up - 1])];
    const open = checkFit(mesh(...side(-40, -8), ...side(8, 40), box([-40, 0, up - 1], [40, 5, 125], t)), { ...ask, at: [[0, -5, up]] })!;
    expect(open.faults).toEqual([]);
    expect(open.line).toContain('free under the iPhone 16 for the plug');
  });
  it('R312: the plug is 12 x 7 and 25 straight: a narrow opening or a low foot is not right; on its long side the port is at an end', () => {
    const ask = { ...iphone, plug: true, tilt: 15 };
    const high = (gap: number, up: number) => {
      const t = back(15, 0, up);
      const side = (a: number, b: number) => [box([a, -13.4, up - 5], [b, 5, up], t), box([a, -13.4, up - 1], [b, -9.4, up + 11], t), box([a, -40, 0], [b, 50, 5]), box([a, -8, 4], [b, 4, up - 1])];
      return checkFit(mesh(...side(-40, -gap / 2), ...side(gap / 2, 40), box([-40, 0, up - 1], [40, 5, up + 95], t)), { ...ask, at: [[0, -5, up]] })!;
    };
    expect(high(14, 32).faults).toEqual([]);
    expect(high(10, 32).faults.map((f) => f.fix).join()).toMatch(/cannot be plugged in.*12 x 7, 25 straight.*14 wide and 9 deep/);
    expect(high(14, 20).faults.map((f) => f.user).join()).toMatch(/does not fit under the iPhone 16: \d+\.\d mm is free and it needs 25 mm/);
    // Lying on its long side in a trough with end walls: shut, then an opening in the right wall only.
    const trough = (...right: number[][]) => mesh(box([-78, -10, 0], [78, 10, 5]), box([-78, -10, 4], [78, -4.9, 30]), box([-78, 4.9, 4], [78, 10, 60]), box([-78, -10, 4], [-74.5, 10, 60]), ...right);
    const lies = { name: 'iPhone 16', size: [147.6, 7.8, 71.6] as P, plug: true, at: [[0, 0, 5]] as P[] };
    const shut = checkFit(trough(box([74.5, -10, 4], [78, 10, 60])), lies)!;
    expect(shut.faults.map((f) => f.user).join()).toMatch(/plug does not fit at the (left|right) end/);
    const open = checkFit(trough(box([74.5, -10, 4], [78, 10, 33])), lies)!;
    expect(open.faults).toEqual([]);
    expect(open.line).toContain('open at the right end of the iPhone 16 for the plug');
  });
  it('a phone stand with a slot of 9.4: fits, with the numbers', () => {
    const r = checkFit(stand(9.4), { ...iphone, tilt: 15, at: [[0, -5, 5]] })!;
    expect(r.faults).toEqual([]);
    expect(r.line).toMatch(/iPhone 16 71\.6 x 7\.8: slot is 9\.\d deep.*leans back 15 degrees.*stays standing.*fits/);
  });
  it('a slot that is too narrow, far too wide, or a back that is too low is named with the number to use', () => {
    const say = (m: Float32Array) => checkFit(m, { ...iphone, tilt: 15, at: [[0, -4, 5]] })!.faults.map((f) => f.fix).join('\n');
    expect(say(stand(7))).toMatch(/8\.8 to 9\.8/);
    expect(say(stand(30))).toMatch(/of only 7\.8: it falls over in it\. Make it 8\.8 to 9\.8/);
    expect(say(stand(9.4, 30))).toMatch(/back support reaches only \d+ %/);
    // R323: the block it hands over makes it right.
    const bare = [box([-40, -40, 0], [40, 50, 5]), box([-40, -13.4, 4], [40, -9.4, 16], back(15, 0, 5))];
    const ask = { ...iphone, tilt: 15, at: [[0, -4.8, 5]] as P[] };
    const b = JSON.parse(/\{"name":"backrest".*?\}/.exec(checkFit(mesh(...bare), ask)!.faults.map((f) => f.fix).join())![0]) as { x: P; y: P; z: P; lean_back: number };
    const plate = box([b.x[0], b.y[0], b.z[0]], [b.x[1], b.y[1], b.z[1]], back(b.lean_back, (b.y[0] + b.y[1]) / 2, b.z[0]));
    expect(checkFit(mesh(...bare, plate), ask)!.faults).toEqual([]);
  });
  it('the example the model reads really fits', async () => {
    const { HOLD_GUIDE, BLOCKS_GUIDE } = await import('../src/agent/blocks3d.js');
    expect(BLOCKS_GUIDE).not.toContain('tablet-stand');
    const ex = JSON.parse(HOLD_GUIDE.slice(HOLD_GUIDE.indexOf('{"name":"tablet-stand"'))) as { parts: { x: P; y: P; z: P; lean_back?: number }[]; holds: unknown };
    const m = mesh(...ex.parts.map((p) => box([p.x[0], p.y[0], p.z[0]], [p.x[1], p.y[1], p.z[1]], p.lean_back ? back(p.lean_back, (p.y[0] + p.y[1]) / 2, p.z[0]) : undefined)));
    expect(checkFit(m, fitAsk(readHolds(ex.holds), undefined)!)!.faults).toEqual([]);
  });
  it('the live failure: a plate that leans sideways is never right, and says how to lean it back', () => {
    const m = mesh(box([-40, -40, 0], [40, 40, 5]), box([-36, 0, 4], [36, 5, 150], side(15)));
    expect(leanOf(m)).toMatchObject({ side: expect.closeTo(15, 0) });
    expect(leanOf(m).back).toBeUndefined();
    const r = checkFit(m, { ...iphone, tilt: 15, at: [[0, -5, 5]] })!;
    expect(r.ok).toBe(false);
    expect(r.faults[0].fix).toMatch(/SIDEWAYS.*lean_back/);
  });
  it('the phone itself drawn as a part is found', () => {
    const phone = { name: 'phone', min: [-35.8, -8, 5], max: [35.8, -0.2, 152.6] };
    const m = mesh(box([-40, -40, 0], [40, 40, 5]), box(phone.min as P, phone.max as P));
    expect(checkFit(m, { ...iphone, at: [[0, -4, 5]] }, [phone])!.faults[0].fix).toMatch(/phone is the iPhone 16 itself/);
  });
  it('a battery box: four AA cells in it, and one that is too short of room', () => {
    const tray = (w: number) => mesh(box([-w / 2 - 2, -28, 0], [w / 2 + 2, 28, 2]), box([-w / 2 - 2, -28, 1], [-w / 2, 28, 14]), box([w / 2, -28, 1], [w / 2 + 2, 28, 14]), box([-w / 2 - 2, -28, 1], [w / 2 + 2, -26, 14]), box([-w / 2 - 2, 26, 1], [w / 2 + 2, 28, 14]));
    const cells = (step: number) => ({ name: 'AA battery', size: [14.5, 50.5, 14.5] as P, round: true, at: [-1.5, -0.5, 0.5, 1.5].map((k): P => [k * step, 0, 2]) });
    expect(checkFit(tray(62.5), cells(15.5))!.faults).toEqual([]);
    expect(checkFit(tray(50), cells(15.5))!.ok).toBe(false);
    expect(checkFit(tray(62.5), cells(10))!.faults.map((f) => f.user).join()).toMatch(/not enough room between the places/);
  });
  it('a bottle holder on the wall: an open bottom lets it fall through', () => {
    const wall = (floor: boolean) => mesh(...(floor ? [box([-40, -40, 0], [40, 40, 4])] : []), box([-40, -40, 3], [-36.5, 40, 80]), box([36.5, -40, 3], [40, 40, 80]), box([-40, -40, 3], [40, -36.5, 80]), box([-40, 36.5, 3], [40, 40, 80]));
    const bottle = { name: 'bottle', size: [72, 72, 230] as P, round: true, fixed: true, at: [[0, 0, 4]] as P[] };
    expect(checkFit(wall(true), bottle)!.faults).toEqual([]);
    expect(checkFit(wall(false), bottle)!.faults.map((f) => f.user).join()).toMatch(/falls through/);
  });
  it('a cable clip: held on both sides, or not', () => {
    const clip = (gap: number) => mesh(box([-10, -5, 0], [10, 5, 3]), box([-10, -5, 2], [-gap / 2, 5, 12]), box([gap / 2, -5, 2], [10, 5, 12]));
    const cable = { name: 'cable', size: [6, 0, 6] as P, round: true, fixed: true, at: [[0, 0, 3]] as P[] };
    expect(checkFit(clip(6.4), cable)!.faults).toEqual([]);
    expect(checkFit(clip(14), cable)!.ok).toBe(false);
  });
  it('without a size or a mesh nothing is claimed', () => {
    expect(checkFit(undefined, iphone)).toBeUndefined();
    expect(checkFit(stand(9), { name: 'x', size: [70, 0, 0] })).toBeUndefined();
  });
});

describe('whose size is it', () => {
  const ask = 'Look up online the exact measurements of an iPhone 16 and make a 3D model of a simple phone stand that it fits in, for printing.';
  const good = { made: 'phone stand', held: 'iPhone 16', round: false, count: 1, fixed: false, sizes: [], looked_up: 'held' };
  it('the looked-up size going to the stand is sent back once, with why', async () => {
    const answers = [{ ...good, looked_up: 'made' }, good];
    const heard: string[] = [];
    const r = await askRoles(async (q) => (heard.push(q.user), JSON.stringify(answers.shift())), ask, [], true);
    expect(r).toMatchObject({ made: 'phone stand', held: 'iPhone 16', lookedUp: 'held' });
    expect(heard[1]).toMatch(/WRONG: it holds "iPhone 16"/);
  });
  it('a thing the user never named is not held; a mug holds nothing', () => {
    expect(readRoles(JSON.stringify({ ...good, held: 'umbrella' }), ask, 0, true).roles?.held).toBe('');
    expect(readRoles(JSON.stringify({ ...good, made: 'mug', held: 'none', looked_up: 'made' }), 'make a mug', 0, false)).toMatchObject({ roles: { held: '' }, faults: [] });
    expect(readRoles('sorry', ask, 0, true).faults).toHaveLength(1);
  });
  it('the size of the held thing is never asked of the model: 60 x 90 for the stand is no fault', () => {
    const ms = measurementsOf(['make a stand for my tablet of 250 x 170 x 8 mm']);
    expect(ms.length).toBeGreaterThan(0);
    const held = applyRoles({ made: 'stand', held: 'tablet', round: false, count: 1, fixed: false, sizes: ['held'], lookedUp: 'held' }, ms)!;
    expect(held.known.sort((a, b) => a - b)).toEqual([8, 170, 250]);
    expect(checkSizes(ms, [90, 80, 60]).checks).toEqual([]);
  });
  it('looked up: the phone as it stands; the numbers of the AI do not replace it, only which side goes where', () => {
    const h: Held3d = { name: 'iPhone 16', made: 'phone stand', round: false, count: 1, fixed: false, known: [] };
    heldFrom(h, { width: 71.6, height: 147.6, depth: 7.8 } as never);
    expect(h.size).toEqual([71.6, 7.8, 147.6]);
    expect(fitAsk(readHolds({ size: [150, 8, 70], at: [0, 0, 5], tilt: 20 }), h)).toMatchObject({ size: [147.6, 7.8, 71.6], at: [[0, 0, 5]], tilt: 20 });
  });
  it('reads "holds" however it is written, and a later change is about the same phone', () => {
    expect(readHolds('{"size":"71.6 x 7.8 x 147.6 mm","at":[0,1,5]}')).toMatchObject({ size: [71.6, 7.8, 147.6], at: [[0, 1, 5]] });
    expect(readHolds([{ size: [14, 50, 14], at: [0, 0, 2] }, { at: [15, 0, 2] }])!.at).toEqual([[0, 0, 2], [15, 0, 2]]);
    expect(readHolds('no')).toBeUndefined();
    expect(heldOfCard({ name: 'iPhone 16', size: [71.6, 7.8, 147.6], ok: true, text: '', at: [[0, 0, 5]], tilt: 15 }, 'stand')).toMatchObject({ name: 'iPhone 16', sits: { tilt: 15 } });
  });
});
