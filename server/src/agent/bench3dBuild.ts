// R303: "3D building": a text model makes a part with HiveMind's own Blender blocks (easy) or helpers (normal, hard);
// Blender really runs, and code measures the finished model. No Blender here = not run. The subjects are our own.
import { runBlender, blenderAvailable, blenderGuide, blenderHint, type BlenderResult } from '../services/blender.js';
import { BLOCKS_GUIDE, blocksToScript } from './blocks3d.js';
import { compareTarget, type PartBox } from './target3d.js';
import { boxOf, closed, crossings, grounded, inside, piecesOf, reach, readStl, samplesOf, sixSides, sizeOf3, skinDistance, symmetryOf, togetherOf, volumeOf, type Tris } from './bench3dMeasure.js';
import { NotRun, type BenchItem, type Verdict } from './benchItems.js';
import type { Level } from './benchScore.js';

export interface Check3d {
  what: string;
  ok: boolean;
}
interface Task3d {
  id: string;
  level: Level;
  asked: string;
  /** What the model is told to make. */
  text: string;
  /** Blocks (JSON) or a script with the helpers. */
  way: 'blocks' | 'script';
  /** How many measures there are (a script that never ran misses them all). */
  max: number;
  judge(t: Tris): Check3d[] | Promise<Check3d[]>;
  /** R301 G4: what each part hears after a build: where it is and where it must be, in mm (as in the chat). */
  guide?(t: Tris, parts: PartBox[]): Promise<string[]>;
  /** A right answer. */
  answer: string;
}
const close = (a: number, b: number, by: number) => Math.abs(a - b) <= by;
const ok = (what: string, v: boolean): Check3d => ({ what, ok: v });
const sized = (t: Tris, want: number[], by: number) => sizeOf3(t).every((v, i) => close(v, want[i], by));
/** Stands on its foot, whole, closed: it can be printed. */
function basics(t: Tris): Check3d[] {
  const pieces = piecesOf(t);
  const g = togetherOf(pieces);
  return [ok('one joined piece', g.groups === 1), ok('no part hidden inside another', g.buried === 0), ok('closed skin, so it prints', pieces.length > 0 && pieces.every(closed))];
}
/** Gaps along a line: what is open between the first and the last wall. */
const gaps = (z: number[]) => z.slice(1, -1).reduce<number[]>((a, _, i) => (i % 2 ? a : [...a, z[i + 2] - z[i + 1]]), []);

// ---- the hard ones: our own creatures against a finished model ----------------------------------------------------------
const GRUBBIK = `body = ball("body", (0,0,40), (46,38,48), "#7a5c9e")
head = ball("head", (0,-6,76), (36,34,30), "#7a5c9e")
muzzle = ball("muzzle", (0,-24,71), (20,14,14), "cream")
horn = limb("horn", [(10,-4,86),(18,-2,98),(18,-6,110)], [5,3.5,0.6], "cream")
arm = limb("arm", [(18,-4,50),(32,-12,42),(34,-24,38)], [7,6,5.5], "#7a5c9e")
claw = [limb("claw", [(34+dx,-28,38),(34+dx*1.4,-37,35)], [2.2,0.5], "white") for dx in (-4,0,4)]
leg = limb("leg", [(13,0,26),(15,-2,8)], [10,8], "#7a5c9e")
foot = ball("foot", (15,-8,5), (17,26,10), "#7a5c9e")
tail = limb("tail", [(0,14,26),(0,32,14),(0,50,12),(0,64,22)], [10,8,5.5,1.5], "#7a5c9e")
eye = ball("eye", (9,-21,81), 6, "black")
grubbik = blend("grubbik", body, head, muzzle, horn, mirror(horn), arm, mirror(arm), claw, [mirror(c) for c in claw], leg, mirror(leg), foot, mirror(foot), tail, eye, mirror(eye), soft=1.5)`;
const TOLVAR = `body = loft("body", [(-34,30,32,0,42),(-14,38,40,0,42),(12,36,38,0,41),(34,22,24,0,40)], "#4f7f78", axis="y")
neck = limb("neck", [(0,-28,46),(0,-42,58)], [14,12], "#4f7f78")
head = ball("head", (0,-52,64), (28,34,24), "#4f7f78")
nose = limb("nose_horn", [(0,-64,70),(0,-72,80),(0,-72,92)], [5,3.5,0.6], "cream")
horn = limb("horn", [(8,-46,72),(15,-36,82),(17,-24,88)], [4.5,3,0.6], "cream")
front = limb("front_leg", [(14,-24,34),(16,-26,8)], [9,7.5], "#4f7f78", both=True)
back = limb("back_leg", [(14,26,34),(16,28,8)], [10,8], "#4f7f78", both=True)
paws = [ball("paw", (16,y-3,5), (17,20,10), "#4f7f78") for y in (-26,28)]
claw = [limb("claw", [(16+dx,y-11,4),(16+dx,y-19,2)], [2,0.5], "white") for dx in (-5,0,5) for y in (-26,28)]
tail = limb("tail", [(0,32,42),(0,52,36),(0,72,40)], [9,6,4], "#4f7f78")
club = ball("club", (0,78,42), (20,20,18), "cream")
tolvar = blend("tolvar", body, neck, head, nose, horn, mirror(horn), front, back, paws, [mirror(p) for p in paws], claw, [mirror(c) for c in claw], tail, club, soft=1.5)`;

const targets = new Map<string, Promise<Tris>>();
/** Our own finished model of a hard task (made once for all models of a run). */
export function target3d(script: string): Promise<Tris> {
  let p = targets.get(script);
  if (!p) {
    p = runBlender({ script, formats: ['stl'], preview: false }).then((r) => {
      if (!r.ok || !r.files.stl) throw new NotRun(`our own example could not be made: ${r.ok ? 'no file' : r.error}`);
      return readStl(r.files.stl);
    });
    p.catch(() => targets.delete(script));
    targets.set(script, p);
  }
  return p;
}
/** Points out of 12: whole (3), size, left = right, every special part there (3), the outline (2) and the skin (2). */
export function likeTarget(model: Tris, target: Tris, spots: { what: string; at: number[][] }[]): Check3d[] {
  const b = boxOf(target);
  const off = [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, b.min[2]];
  const m = grounded(model);
  const t = grounded(target);
  const size = sizeOf3(t);
  const big = Math.max(...size);
  const cloud = samplesOf(m, 8000);
  // A part is there when the skin comes to within 6% of the size of each of its tips.
  const there = (tip: number[]) => reach(cloud, tip.map((v, i) => v - off[i])) <= big * 0.06;
  const sides = sixSides(m, t);
  const same = sides.reduce((a, s) => a + s.same, 0) / sides.length;
  const d = skinDistance(m, t) / big;
  const pct = `${Math.round(same * 100)}% the same from six sides`;
  const mm = `skin ${Math.round(d * 1000) / 10}% of the size away`;
  return [...basics(model), ok('size within 10%', sizeOf3(m).every((v, i) => close(v, size[i], size[i] * 0.1))), ok('left and right the same', symmetryOf(model) >= 0.93), ...spots.map((s) => ok(`${s.what} in its place`, s.at.every(there))), ok(`outline roughly right (${pct})`, same >= 0.6), ok(`outline right (${pct})`, same >= 0.8), ok(`shape roughly right (${mm})`, d <= 0.045), ok(`shape right (${mm})`, d <= 0.02)];
}
const both = (p: number[]) => [p, [-p[0], p[1], p[2]]];
type Spot = { what: string; at: number[][] };
const n1 = (v: number) => String(Math.round(v * 10) / 10);
/** R301 G4: every model missed the size and the place of claws and tail, and only heard "not right". Now per part, in mm. */
export function placeLines(model: Tris, target: Tris, spots: readonly Spot[], parts: readonly PartBox[] = []): string[] {
  const m = boxOf(model);
  const t = boxOf(target);
  const big = Math.max(...t.max.map((v, i) => v - t.min[i]));
  const out: string[] = [];
  const [ms, ts] = [m, t].map((b) => b.max.map((v, i) => v - b.min[i]));
  if (ms.some((v, i) => Math.abs(v - ts[i]) > ts[i] * 0.03)) out.push(`the whole figure: is ${ms.map(n1).join(' x ')} mm (x, y, z), must be ${ts.map(n1).join(' x ')} mm: ${['x', 'y', 'z'].flatMap((a, i) => (Math.abs(m.min[i] - t.min[i]) > 1 || Math.abs(m.max[i] - t.max[i]) > 1 ? [`${a} ${n1(m.min[i])} to ${n1(m.max[i])} must be ${n1(t.min[i])} to ${n1(t.max[i])}`] : [])).join('; ')}`);
  const cloud = samplesOf(model, 8000);
  for (const s of spots)
    for (const tip of s.at) {
      let d2 = Infinity;
      let near = [0, 0, 0];
      for (let i = 0; i < cloud.length; i += 3) {
        const e = (cloud[i] - tip[0]) ** 2 + (cloud[i + 1] - tip[1]) ** 2 + (cloud[i + 2] - tip[2]) ** 2;
        if (e < d2) [d2, near] = [e, [cloud[i], cloud[i + 1], cloud[i + 2]]];
      }
      if (Math.sqrt(d2) > big * 0.03) out.push(`${s.what}: must reach (${tip.map(n1).join(', ')}), your nearest skin is at (${near.map(n1).join(', ')}): ${tip.map((v, i) => ({ a: 'xyz'[i], d: v - near[i] })).filter((x) => Math.abs(x.d) > 1).map((x) => `${x.a} ${x.d > 0 ? '+' : ''}${n1(x.d)} mm`).join(', ')}`);
    }
  for (const f of compareTarget(model, target, parts, 5)?.faults ?? []) out.push(f.text);
  return out;
}
const guided = (example: string, spots: Spot[]) => ({
  judge: async (t: Tris) => likeTarget(t, await target3d(example), spots),
  guide: async (t: Tris, parts: PartBox[]) => placeLines(t, await target3d(example), spots, parts),
});

export const TASKS3D: Task3d[] = [
  {
    id: 'build3d.easy.plate',
    level: 'easy',
    asked: 'a plate of 60 x 40 x 5 mm with a hole of 10 mm through the middle',
    text: 'A flat plate, 60 mm wide (x), 40 mm deep (y) and 5 mm thick (z), lying on the ground, with one round hole of 10 mm right through its middle from top to bottom.',
    way: 'blocks',
    max: 6,
    judge: (t0) => {
      const t = grounded(t0);
      return [...basics(t), ok('60 x 40 x 5 mm', sized(t, [60, 40, 5], 0.3)), ok('a hole through the middle', crossings(t, 2, 0, 0).length === 0), ok('the hole is 10 mm', [4.7, -4.7].every((x) => !crossings(t, 2, x, 0).length && !crossings(t, 2, 0, x).length) && [5.4, -5.4].every((x) => crossings(t, 2, x, 0).length === 2 && crossings(t, 2, 0, x).length === 2))];
    },
    answer: '{"name":"plate","parts":[{"name":"plate","shape":"box","x":[-30,30],"y":[-20,20],"z":[0,5]}],"holes":[{"axis":"z","x":0,"y":0,"z":2.5,"diameter":10}]}',
  },
  {
    id: 'build3d.easy.table',
    level: 'easy',
    asked: 'a small table of 80 x 50 x 45 mm on four legs',
    text: 'A small table as one joined piece: the top is 80 mm wide (x), 50 mm deep (y) and 5 mm thick; four square legs of 6 x 6 mm stand exactly in its four corners; the whole table is 45 mm high.',
    way: 'blocks',
    max: 8,
    judge: (t0) => {
      const t = grounded(t0);
      const legs = [-37, 37].flatMap((x) => [-22, 22].map((y) => inside(t, [x, y, 20])));
      return [...basics(t), ok('80 x 50 x 45 mm', sized(t, [80, 50, 45], 0.3)), ok('four legs in the corners', legs.every(Boolean)), ok('open between the legs', [[0, 0], [30, 0], [0, 15], [31, 22]].every(([x, y]) => !inside(t, [x, y, 20]))), ok('the top is 5 mm thick', (() => { const z = crossings(t, 2, 0, 0); return z.length === 2 && close(z[1] - z[0], 5, 0.3); })()), ok('left and right the same', symmetryOf(t) >= 0.98)];
    },
    answer: `{"name":"table","parts":[{"name":"top","shape":"box","x":[-40,40],"y":[-25,25],"z":[40,45]},${[[-40, -25], [34, -25], [-40, 19], [34, 19]].map(([x, y], i) => `{"name":"leg${i}","shape":"box","x":[${x},${x + 6}],"y":[${y},${y + 6}],"z":[0,41]}`).join(',')}]}`,
  },
  {
    id: 'build3d.normal.bracket',
    level: 'normal',
    asked: 'a wall bracket: plate, arm, brace and two screw holes',
    text: 'A wall bracket as one joined piece. An upright wall plate: 40 mm wide (x from -20 to 20), 5 mm thick (y from 0 to 5) and 80 mm high (z from 0 to 80). A flat arm of 40 mm wide and 5 mm thick (z from 60 to 65) sticks out of the front of the plate, 50 mm far (y from -50 to 0). Under the arm, in the middle, one brace of 6 mm wide goes at a slant from the front of the plate (at height 25) to the underside of the arm (at y = -35). Two round screw holes of 4 mm go through the wall plate from front to back at x = 0: one at height 12, one at height 72.',
    way: 'script',
    max: 8,
    judge: (t0) => {
      const b = boxOf(t0);
      const t = t0.map((v, i) => v - [(b.min[0] + b.max[0]) / 2, b.max[1] - 5, b.min[2]][i % 3]);
      const hole = (z: number) => crossings(t, 1, 0, z).length === 0 && crossings(t, 1, 1.6, z).length === 0 && crossings(t, 1, 2.6, z).length === 2;
      return [...basics(t), ok('40 x 55 x 80 mm', sized(t, [40, 55, 80], 0.5)), ok('the arm at 60 to 65 mm', inside(t, [12, -45, 62.5]) && !inside(t, [12, -45, 58]) && !inside(t, [12, -45, 67])), ok('a slanting brace', inside(t, [0, -14, 43]) && !inside(t, [0, -30, 30]) && !inside(t, [8, -14, 43])), ok('two screw holes of 4 mm', hole(12) && hole(72)), ok('left and right the same', symmetryOf(t) >= 0.98)];
    },
    answer: `plate = box("plate", (-20,20), (0,5), (0,80), "grey")
arm = box("arm", (-20,20), (-50,1), (60,65), "grey")
brace = limb("brace", [(0,2,24),(0,-35,61)], 3, "grey")
bracket = join("bracket", plate, arm, brace)
for z in (12, 72): hole(bracket, (0,2,z), "y", 4)`,
  },
  {
    id: 'build3d.normal.jar',
    level: 'normal',
    asked: 'a round jar with a loose lid that lies next to it',
    text: 'A round jar and its lid, two objects that belong apart. The jar stands at x = 0, y = 0: 50 mm across on the outside, 60 mm high, walls and bottom 3 mm thick, open at the top. The lid lies on the ground next to it with its middle at x = 70, y = 0: a round plate of 50 mm across and 4 mm thick (z from 0 to 4), with a round ring or plug of 43 mm across on top of it, 6 mm high (z from 4 to 10), which fits in the jar.',
    way: 'script',
    max: 8,
    judge: (t0) => {
      const b = boxOf(t0);
      const t = t0.map((v, i) => v - [b.min[0] + 25, (b.min[1] + b.max[1]) / 2, b.min[2]][i % 3]);
      const pieces = piecesOf(t);
      const g = togetherOf(pieces);
      const jar = pieces.find((p) => boxOf(p).max[2] > 40);
      const lid = pieces.filter((p) => boxOf(p).max[2] < 40);
      const lt = lid.length ? boxOf(Float32Array.from(lid.flatMap((p) => [...p]))) : undefined;
      const floor = jar ? crossings(jar, 2, 0, 0) : [];
      const wall = jar ? crossings(jar, 0, 0, 30) : [];
      const plug = lid.length ? crossings(Float32Array.from(lid.flatMap((p) => [...p])), 0, 0, 7) : [];
      return [ok('two loose objects', g.groups === 2), ok('no part hidden inside another', g.buried === 0), ok('closed skin, so it prints', pieces.length > 0 && pieces.every(closed)), ok('the jar is 50 x 50 x 60 mm', !!jar && sized(jar, [50, 50, 60], 0.6)), ok('hollow, 3 mm bottom, open top', floor.length === 2 && close(floor[1] - floor[0], 3, 0.4)), ok('3 mm walls', wall.length === 4 && gaps(wall).every((x) => close(x, 44, 0.8))), ok('the lid is 50 mm across and 10 mm high, on the ground', !!lt && close(lt.max[0] - lt.min[0], 50, 0.6) && close(lt.max[2] - lt.min[2], 10, 0.4) && close(lt.min[2], 0, 0.3)), ok('its plug fits in the jar', plug.length >= 2 && close(plug.at(-1)! - plug[0], 43, 0.6))];
    },
    answer: `jar = lathe("jar", [(0,0),(25,0),(25,60),(22,60),(22,3),(0,3)], color="orange")
lid = lathe("lid", [(0,0),(25,0),(25,4),(21.5,4),(21.5,10),(0,10)], at=(70,0,0), color="brown")
# separate: lid`,
  },
  {
    id: 'build3d.hard.grubbik',
    level: 'hard',
    asked: 'our own creature Grubbik: two horns, three claws a hand, a tail; against our finished model',
    text: `Our own creature "Grubbik", 110 mm high, standing on two legs, left and right the same, one joined figure (give every part exactly these places; a place is (x, y, z), the face looks to -y):
- a round body: middle (0, 0, 40), 46 wide, 38 deep, 48 high; a round head: middle (0, -6, 76), 36 wide, 34 deep, 30 high; a muzzle: middle (0, -24, 71), 20 wide, 14 deep, 14 high; two small black eyes of 6 mm at (9, -21, 81) and mirrored.
- two horns that bend: from (10, -4, 86) by (18, -2, 98) to a sharp point at (18, -6, 110), 10 mm thick at the foot; mirrored.
- two arms: from the shoulder (18, -4, 50) by the elbow (32, -12, 42) to the hand (34, -24, 38), about 12 to 14 mm thick; three sharp claws on each hand, from y = -28 to a point at about (34, -37, 35), next to each other with 5 mm between their points.
- two legs from (13, 0, 26) to (15, -2, 8), 16 to 20 mm thick, with flat feet: middle (15, -8, 5), 17 wide, 26 long, 10 high.
- a tail to the back: from (0, 14, 26) by (0, 32, 14) and (0, 50, 12), curling up to a point at (0, 64, 22), 20 mm thick at the body.`,
    way: 'script',
    max: 12,
    ...guided(GRUBBIK, [{ what: 'both horns', at: both([18, -6, 109]) }, { what: 'the claws', at: both([34, -36, 35]) }, { what: 'the tail', at: [[0, 50, 7], [0, 64, 22]] }]),
    answer: GRUBBIK,
  },
  {
    id: 'build3d.hard.tolvar',
    level: 'hard',
    asked: 'our own creature Tolvar: four legs, three horns, claws, a tail with a club; against our finished model',
    text: `Our own creature "Tolvar" on four legs, one joined figure, left and right the same (a place is (x, y, z); the head is at the front, to -y):
- a lying body along y from y = -34 to y = 34, its middle at z = 42, thickest near y = -14: 38 wide and 40 high, at the back end 22 wide and 24 high.
- a neck from (0, -28, 46) to (0, -42, 58), 26 mm thick; a head: middle (0, -52, 64), 28 wide, 34 long, 24 high.
- one horn on the nose: from (0, -64, 70) by (0, -72, 80) to a sharp point at (0, -72, 92); two horns on the head swept to the back: from (8, -46, 72) by (15, -36, 82) to a point at (17, -24, 88), and mirrored. They are 9 to 10 mm thick at the foot.
- four legs, about 16 to 20 mm thick: the front ones from (14, -24, 34) down to (16, -26, 8), the back ones from (14, 26, 34) down to (16, 28, 8), and mirrored; flat paws of 17 wide, 20 long, 10 high under them (middles (16, -29, 5) and (16, 25, 5)); three claws at the front of every paw that stick out 8 mm.
- a tail from (0, 32, 42) by (0, 52, 36) to (0, 72, 40), 18 mm thick at the body and 8 mm at the end, with a round club on it: middle (0, 78, 42), 20 wide, 20 long, 18 high.`,
    way: 'script',
    max: 12,
    ...guided(TOLVAR, [{ what: 'the three horns', at: [[0, -72, 91], ...both([17, -24, 87])] }, { what: 'the claws', at: both([16, -44, 2]) }, { what: 'the tail with its club', at: [[0, 88, 42], [0, 52, 30]] }]),
    answer: TOLVAR,
  },
];

const fenced = (text: string) => {
  const t = text.replace(/<think>[\s\S]*?<\/think>/gi, '');
  return [...t.matchAll(/```[a-z]*\s*\n([\s\S]*?)```/gi)].map((m) => m[1]).sort((a, b) => b.length - a.length)[0] ?? t;
};
/** The model's answer as a Blender script, or what is wrong with it. */
export function scriptOf(way: Task3d['way'], text: string): { script: string } | { error: string } {
  const body = fenced(text).trim();
  if (way === 'script') return body ? { script: body } : { error: 'there is no script in the answer' };
  const json = body.slice(body.indexOf('{'), body.lastIndexOf('}') + 1);
  try {
    const r = blocksToScript(JSON.parse(json) as Record<string, unknown>, { name: 'model' });
    return r.ok ? { script: r.blender } : { error: r.text };
  } catch {
    return { error: 'the answer is not valid JSON' };
  }
}
export type Build3d = (script: string) => Promise<BlenderResult>;
const really: Build3d = (script) => runBlender({ script, formats: ['stl'], preview: false });

/** Repairs of a script that does not run, and builds after the first one that hear where every part must be. */
export const REPAIRS = 2;
export const GUIDED = 1;
/** One task: ask, build, measure. A script that does not run may be repaired twice; a creature gets one more build with its
 *  places in mm, and the best one counts: the same help as in the chat. */
async function runTask(t: Task3d, ask: Parameters<BenchItem['run']>[0], build: Build3d, here: () => boolean): Promise<Verdict> {
  if (!here()) throw new NotRun('Blender is not installed here');
  const how = t.way === 'blocks' ? `${BLOCKS_GUIDE}\n\nAnswer with ONLY the JSON of the blocks ({"name":…,"parts":[…],"holes":[…]}) in one \`\`\`json block.` : `${blenderGuide()}\n\nHere you have no tools and no examples to read: answer with ONLY the whole script in one \`\`\`python block.`;
  // The task and the last try only: with every try in it a window of 16K is full after three.
  let last: Parameters<typeof ask>[0]['messages'] = [];
  const first: Parameters<typeof ask>[0]['messages'] = [
    { role: 'system', content: `You make 3D models for printing.\n${how}` },
    { role: 'user', content: `Make this:\n${t.text}` },
  ];
  let why = '';
  let got = '';
  let repairs = 0;
  let guidedNow = 0;
  let best: Verdict | undefined;
  for (;;) {
    let said: Awaited<ReturnType<typeof ask>>;
    try {
      said = await ask({ maxTokens: t.level === 'hard' ? 4000 : 2000, capMs: 600_000, numCtx: 16_384, messages: [...first, ...last] });
    } catch (e) {
      // The model that stands counts; only its better version was not reached.
      if (best && e instanceof NotRun) return best;
      throw e;
    }
    got = said.text;
    const s = scriptOf(t.way, said.text);
    let error: string;
    if ('error' in s) error = s.error;
    else {
      const r = await build(s.script);
      if (r.ok && r.files.stl) {
        const tris = readStl(r.files.stl);
        const checks = volumeOf(tris) > 0 ? await t.judge(tris) : Array.from({ length: t.max }, () => ok('a solid model', false));
        const wrong = checks.filter((c) => !c.ok).map((c) => c.what);
        const after = [repairs && `${repairs} repair${repairs > 1 ? 's' : ''}`, guidedNow && 'hearing where its parts must be'].filter(Boolean).join(' and ');
        const v: Verdict = { points: checks.length - wrong.length, max: checks.length, why: `${wrong.length ? `not right: ${[...new Set(wrong)].join('; ')}` : 'all measures right'}${after ? ` (after ${after})` : ''}`, got: sizeOf3(tris).map((x) => Math.round(x * 10) / 10).join(' x ') + ' mm' };
        if (!best || v.points! > best.points!) best = v;
        const lines = wrong.length && t.guide && guidedNow < GUIDED && volumeOf(tris) > 0 ? await t.guide(tris, (r.shown ?? []).flatMap((p) => (p.min && p.max ? [{ name: p.name, min: p.min, max: p.max }] : []))) : [];
        if (!lines.length) return best;
        guidedNow++;
        last = [{ role: 'assistant', content: said.text }, { role: 'user', content: `It was built and measured. Not right yet: ${[...new Set(wrong)].join('; ')}.\nWhere the parts are and where they must be, in mm (measured, certain):\n${lines.map((l) => `- ${l}`).join('\n')}\nSend the whole script again with these places put right. Keep what is right.` }];
        continue;
      }
      if (!r.ok && (r.kind === 'failed' || r.kind === 'stopped')) throw new NotRun(r.error);
      error = r.ok ? 'no model came out' : `${r.error}. ${blenderHint(r.error, s.script)}`;
    }
    why = error;
    if (best) return best;
    if (repairs++ >= REPAIRS) break;
    last = [{ role: 'assistant', content: said.text }, { role: 'user', content: `That did not work: ${error}\nSend the whole answer again, repaired.` }];
  }
  return { points: 0, max: t.max, why: `no model: ${why.slice(0, 200)}`, got };
}

/** The items of "3D building". `build` and `here` are for the tests. */
export const build3dItems = (build: Build3d = really, here: () => boolean = blenderAvailable): BenchItem[] =>
  TASKS3D.map((t) => ({
    id: t.id,
    bench: 'build3d',
    level: t.level,
    asked: t.asked,
    expected: 'Blender builds it and every measure is right',
    run: (ask) => runTask(t, ask, build, here),
    ref: async () => ({ text: `\`\`\`${t.way === 'blocks' ? 'json' : 'python'}\n${t.answer}\n\`\`\``, calls: [] }),
  }));
