// R303: "3D checking": can a model that sees find what is wrong with a 3D model? Our own creature, rendered by Blender
// in the test: the good one on the left, a copy with one known fault (or none) on the right, from three angles.
// Score per level: faults found, minus faults it made up. No Blender here = not run.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../config.js';
import { blenderAvailable, runBlender } from '../services/blender.js';
import { Canvas } from './benchPictures.js';
import { decodePng } from './pictureDetails.js';
import { NotRun, type BenchItem } from './benchItems.js';
import type { Level } from './benchScore.js';

export const FAULTS3D = {
  horn_missing: 'the horn is missing',
  horn_short: 'the horn is much too short',
  horn_side: 'only the horn is on the wrong side of the head',
  arm_loose: 'an arm is loose from the body (there is a gap)',
  arm_thick: 'an arm is much too thick',
  legs_inside: 'the legs are sunk into the body (almost only the feet show)',
  tail_missing: 'the tail is missing',
  mirrored: 'the whole creature is mirrored (horn, raised arm and tail are all on the other side)',
} as const;
export type Fault3d = keyof typeof FAULTS3D;
const VIEWS = ['front', 'angle', 'angle_back'] as const;

/** Our own creature "Brindle": one horn, one raised arm and a tail to one side, so left and right can be told apart. */
export function brindle(fault?: Fault3d, color = '#d0803c'): string {
  const f = (x: Fault3d) => fault === x;
  const m = f('mirrored') ? -1 : 1;
  const h = f('horn_side') ? -m : m;
  const down = f('legs_inside') ? 17 : 0;
  const gap = f('arm_loose') ? 13 : 0;
  const fat = f('arm_thick') ? 2.3 : 1;
  const L = [
    `body = ball("body", (0,0,${50 - down}), (46,38,54), "${color}")`,
    `belly = ball("belly", (0,-9,${47 - down}), (32,24,38), "cream")`,
    `head = ball("head", (0,-4,${90 - down}), (38,34,32), "${color}")`,
    `ears = [ball("ear", (x,2,${101 - down}), (9,7,12), "${color}") for x in (${-19 * m},)]`,
    `eyes = [ball("eye", (x,-20,${93 - down}), 7, "black") for x in (-8,8)]`,
    `muzzle = ball("muzzle", (0,-20,${84 - down}), (16,12,10), "cream")`,
    `up = limb("up", [(${(18 + gap) * m},-2,${64 - down}),(${(36 + gap) * m},-4,${72 - down}),(${(42 + gap) * m},-6,${92 - down})], [${6 * fat},${5.5 * fat},${6 * fat}], "${color}")`,
    `low = limb("low", [(${-18 * m},-2,${62 - down}),(${-32 * m},-4,${48 - down}),(${-34 * m},-8,${36 - down})], [6,5.5,6], "${color}")`,
    `legs = [limb("leg", [(x,0,${32 - down}),(x,0,6)], [8,7], "${color}") for x in (-12,12)]`,
    `feet = [ball("foot", (x,-7,5), (17,26,10), "brown") for x in (-12,12)]`,
    ...(f('horn_missing') ? [] : [`horn = limb("horn", [(${11 * h},-6,${101 - down}),(${17 * h},-7,${f('horn_short') ? 107 - down : 116 - down}),(${(f('horn_short') ? 17 : 15) * h},-9,${f('horn_short') ? 110 - down : 134 - down})], [6,4.5,0.8], "white")`]),
    ...(f('tail_missing') ? [] : [`tail = limb("tail", [(0,14,${34 - down}),(${14 * m},30,${24 - down * 0.7}),(${34 * m},36,${28 - down * 0.7}),(${48 * m},34,${42 - down * 0.7})], [9,7.5,6,1.5], "${color}")`]),
  ];
  const parts = ['body', 'belly', 'head', 'ears', 'eyes', 'muzzle', 'low', 'legs', 'feet', ...(f('horn_missing') ? [] : ['horn']), ...(f('tail_missing') ? [] : ['tail']), ...(gap ? [] : ['up'])];
  return [...L, `brindle = blend("brindle", ${parts.join(', ')}, soft=1.5)`, ...(gap ? ['# separate: up'] : [])].join('\n');
}

export type Render3d = (script: string) => Promise<Record<string, Buffer>>;
const KEEP = () => join(config.dataDir, 'bench3d');
/** The three pictures of one creature. Made once; the script itself is the key, so a changed creature is made again. */
const really: Render3d = async (script) => {
  const dir = join(KEEP(), createHash('sha1').update(`v1|${script}`).digest('hex').slice(0, 16));
  const path = (v: string) => join(dir, `${v}.png`);
  if (!VIEWS.every((v) => existsSync(path(v)))) {
    const r = await runBlender({ script, formats: ['stl'], preview: false, views: VIEWS });
    if (!r.ok) throw new NotRun(`the pictures could not be made: ${r.error}`);
    if (!VIEWS.every((v) => r.sides?.find((s) => s.side === v)?.png)) throw new NotRun('the pictures could not be made');
    mkdirSync(dir, { recursive: true });
    for (const s of r.sides!) if (s.png) writeFileSync(path(s.side), s.png);
  }
  return Object.fromEntries(VIEWS.map((v) => [v, readFileSync(path(v))]));
};

/** Two pictures next to each other with a white line between them. */
export function sideBySide(a: Buffer, b: Buffer): Buffer {
  const [l, r] = [decodePng(a), decodePng(b)];
  if (!l || !r) throw new NotRun('the pictures could not be read');
  const c = new Canvas(l.w + 12 + r.w, Math.max(l.h, r.h));
  for (const [p, x0] of [[l, 0], [r, l.w + 12]] as const) for (let y = 0; y < p.h; y++) p.rgb.copy(c.px, (y * c.w + x0) * 3, y * p.w * 3, (y + 1) * p.w * 3);
  return c.png();
}

/** The pairs of each level: with a fault, and without one (sometimes only the colour differs: that is no fault). */
export const PAIRS3D: Record<Level, { fault?: Fault3d; color?: string }[]> = {
  easy: [{ fault: 'horn_missing' }, {}, { fault: 'tail_missing' }],
  normal: [{ fault: 'arm_thick' }, { fault: 'arm_loose' }, { color: '#5f8f4a' }, { fault: 'horn_short' }],
  hard: [{ fault: 'horn_side', color: '#5f8f4a' }, {}, { fault: 'legs_inside' }, { color: '#6d86b8' }, { fault: 'mirrored', color: '#6d86b8' }],
};
export const ASK3D = `You compare two 3D models. Each picture shows the same two: on the LEFT the right model, on the RIGHT a copy. Picture 1 is from the front, picture 2 from the front at an angle, picture 3 from behind at an angle. The copy has exactly one fault, or no fault at all. Another colour is no fault.
The faults it can have:
${Object.entries(FAULTS3D).map(([k, v]) => `- ${k}: ${v}`).join('\n')}
- none: no fault
Compare part by part: horn, ear, head, raised arm, other arm, legs, tail. Then answer with one last line: FAULT: <one word from the list>`;

/** The word on the last FAULT line (or the only word of the list that is there); undefined = no answer. */
export function saidFault(text: string): Fault3d | 'none' | undefined {
  const t = text.replace(/<think>[\s\S]*?<\/think>/gi, '').toLowerCase();
  const names = [...Object.keys(FAULTS3D), 'none'];
  const line = [...t.matchAll(/fault\W{0,6}([a-z]+(?:[_ -][a-z]+)?)/g)].map((m) => m[1].replace(/[ -]/g, '_')).map((w) => names.find((n) => w === n || w.startsWith(`${n}_`))).filter(Boolean);
  if (line.length) return line.at(-1) as Fault3d | 'none';
  const there = names.filter((n) => new RegExp(`\\b${n.replace('_', '[_ ]')}\\b`).test(t));
  return there.length === 1 ? (there[0] as Fault3d | 'none') : undefined;
}

/** One item a level: all its pairs. Points: a fault found and named right 1, seen but named wrong a half; a fault made
 *  up on a good copy takes one off. So "always none" and "always a fault" both end at (nearly) nothing. */
export const check3dItems = (render: Render3d = really, here: () => boolean = blenderAvailable): BenchItem[] =>
  (['easy', 'normal', 'hard'] as const).map((level) => {
    const pairs = PAIRS3D[level];
    const max = pairs.filter((p) => p.fault).length;
    let turn = 0;
    return {
      id: `check3d.${level}`,
      bench: 'check3d',
      level,
      asked: `${pairs.length} pairs of our own creature: ${pairs.map((p) => p.fault?.replace('_', ' ') ?? 'no fault').join(', ')}`,
      expected: 'every fault named, none made up',
      async run(ask) {
        if (!here()) throw new NotRun('Blender is not installed here');
        let points = 0;
        const notes: string[] = [];
        const good = await render(brindle());
        for (const p of pairs) {
          const copy = await render(brindle(p.fault, p.color));
          const images = VIEWS.map((v) => ({ data: sideBySide(good[v], copy[v]), ext: 'png' }));
          const said = saidFault((await ask({ maxTokens: 500, capMs: 300_000, numCtx: 8192, messages: [{ role: 'user', content: ASK3D, images }] })).text);
          const want = p.fault ?? 'none';
          if (said === want) points += p.fault ? 1 : 0;
          else if (p.fault && said && said !== 'none') points += 0.5;
          else if (!p.fault && said) points -= 1;
          notes.push(`${want.replace('_', ' ')}: ${said === want ? 'right' : said ? `said ${said.replace('_', ' ')}` : 'no clear answer'}`);
        }
        return { points: Math.max(0, points), max, why: notes.join('; ') };
      },
      ref: async () => ({ text: `FAULT: ${pairs[turn++ % pairs.length].fault ?? 'none'}`, calls: [] }),
    };
  });
