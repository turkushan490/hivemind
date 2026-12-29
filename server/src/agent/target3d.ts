// R301: the user's own 3D file as the example: the AI's model and the file are put at the same height, their outlines from
// six sides and their skins are compared by code, and every part that differs is named with a number ("horn: 12 mm too short").
import { boxOf, grounded, samplesOf, sixSides, type Tris } from './bench3dMeasure.js';

export interface PartBox {
  name: string;
  min: readonly number[];
  max: readonly number[];
}
export interface TargetFault {
  part: string;
  /** too short / too long / too thin / too thick / missing. */
  kind: 'short' | 'long' | 'thin' | 'thick' | 'missing' | 'extra';
  mm: number;
  text: string;
  /** R301 G4: where the part is and where it must be, in mm of the model's own places. */
  is?: Place3d;
  must?: Place3d;
}
export interface Place3d {
  min: number[];
  max: number[];
}
export interface TargetResult {
  /** 0 to 1: outlines from six sides and the distance between the skins together. */
  score: number;
  sides: { side: string; same: number }[];
  /** The middle distance between the skins, in mm of the model. */
  apart: number;
  /** Degrees the file was turned to look the same way (0 = as it is). */
  turned: number;
  /** The file's height next to the model, in mm: other than the model's own when a part on top (a horn) differs. */
  high: number;
  own: number;
  faults: TargetFault[];
}

const AX = ['x', 'y', 'z'];
/** "is at z 76 to 94, must be at z 76 to 106": only the directions that differ clearly. */
export function placeText(is: Place3d, must: Place3d, tol = 1): string {
  const n = (v: number) => String(Math.round(v * 10) / 10);
  const off = [0, 1, 2].filter((a) => Math.abs(is.min[a] - must.min[a]) > tol || Math.abs(is.max[a] - must.max[a]) > tol);
  const say = (p: Place3d) => off.map((a) => `${AX[a]} ${n(p.min[a])} to ${n(p.max[a])}`).join(', ');
  return off.length ? `is at ${say(is)}, must be at ${say(must)}` : '';
}

const POINTS = 5000;
const r1 = (v: number) => Math.round(v * 10) / 10;

const turnZ = (t: Tris, quarter: number): Tris => {
  if (!quarter) return t;
  const [c, s] = [[1, 0], [0, 1], [-1, 0], [0, -1]][quarter];
  const out = new Float32Array(t.length);
  for (let i = 0; i < t.length; i += 3) {
    out[i] = t[i] * c - t[i + 1] * s;
    out[i + 1] = t[i] * s + t[i + 1] * c;
    out[i + 2] = t[i + 2];
  }
  return out;
};

/** Lying on its back or its front (some programs call another way "up"): stood up. */
const tilt = (t: Tris, way: 1 | -1): Tris => {
  const out = new Float32Array(t.length);
  for (let i = 0; i < t.length; i += 3) {
    out[i] = t[i];
    out[i + 1] = -way * t[i + 2];
    out[i + 2] = way * t[i + 1];
  }
  return out;
};

/** Points over a skin with the way the skin looks there. */
function cloudOf(t: Tris, n = POINTS): { p: Float32Array; look: Float32Array } {
  // samplesOf takes the place only: three points of one triangle side give no direction, so the triangles are walked the same way here.
  const p = samplesOf(t, n);
  const look = new Float32Array(p.length);
  const area = new Float64Array(t.length / 9);
  let all = 0;
  const nor = (i: number): [number, number, number] => {
    const [ux, uy, uz, vx, vy, vz] = [t[i + 3] - t[i], t[i + 4] - t[i + 1], t[i + 5] - t[i + 2], t[i + 6] - t[i], t[i + 7] - t[i + 1], t[i + 8] - t[i + 2]];
    return [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
  };
  for (let i = 0; i < area.length; i++) {
    all += Math.hypot(...nor(i * 9)) / 2;
    area[i] = all;
  }
  let i = 0;
  for (let k = 0; k < n; k++) {
    const want = ((k + 0.5) / n) * all;
    while (i < area.length - 1 && area[i] < want) i++;
    const v = nor(i * 9);
    const l = Math.hypot(...v) || 1;
    for (let a = 0; a < 3; a++) look[k * 3 + a] = v[a] / l;
  }
  return { p, look };
}

/** Finds the nearest point of a cloud through a grid (a plain search takes seconds with thousands of points). */
function finder(cloud: Float32Array, cell: number, rings = 40): (x: number, y: number, z: number) => { at: number; d: number } {
  const key = (x: number, y: number, z: number) => `${x},${y},${z}`;
  const grid = new Map<string, number[]>();
  const at = (v: number) => Math.floor(v / cell);
  for (let i = 0; i < cloud.length; i += 3) {
    const k = key(at(cloud[i]), at(cloud[i + 1]), at(cloud[i + 2]));
    const l = grid.get(k);
    if (l) l.push(i);
    else grid.set(k, [i]);
  }
  return (x, y, z) => {
    let best = -1;
    let d2 = Infinity;
    const [cx, cy, cz] = [at(x), at(y), at(z)];
    for (let r = 0; r < rings; r++) {
      if (best >= 0 && (r - 1) * cell > Math.sqrt(d2)) break;
      for (let i = -r; i <= r; i++)
        for (let j = -r; j <= r; j++)
          for (let k = -r; k <= r; k++) {
            if (Math.max(Math.abs(i), Math.abs(j), Math.abs(k)) !== r) continue;
            for (const n of grid.get(key(cx + i, cy + j, cz + k)) ?? []) {
              const e = (cloud[n] - x) ** 2 + (cloud[n + 1] - y) ** 2 + (cloud[n + 2] - z) ** 2;
              if (e < d2) [d2, best] = [e, n];
            }
          }
    }
    return { at: best, d: Math.sqrt(d2) };
  };
}

/** The points of `a` that lie outside `b` by more than `tol`, in groups that hang together; and the middle distance. */
function outsideOf(a: { p: Float32Array; look: Float32Array }, b: { p: Float32Array; look: Float32Array }, tol: number, cell: number): { groups: number[][][]; mean: number } {
  const find = finder(b.p, cell);
  const far: number[][] = [];
  let sum = 0;
  for (let i = 0; i < a.p.length; i += 3) {
    const [x, y, z] = [a.p[i], a.p[i + 1], a.p[i + 2]];
    const n = find(x, y, z);
    if (n.at < 0) continue;
    sum += Math.min(n.d, tol * 10);
    const out = (x - b.p[n.at]) * b.look[n.at] + (y - b.p[n.at + 1]) * b.look[n.at + 1] + (z - b.p[n.at + 2]) * b.look[n.at + 2];
    if (n.d > tol && out > 0) far.push([x, y, z, n.d]);
  }
  const groups: number[][][] = [];
  const left = new Set(far.map((_, i) => i));
  const join2 = (tol * 1.6) ** 2;
  for (const s of far.keys()) {
    if (!left.delete(s)) continue;
    const g = [s];
    for (let k = 0; k < g.length; k++) {
      const p = far[g[k]];
      for (const j of left) {
        const q = far[j];
        if ((p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2 + (p[2] - q[2]) ** 2 <= join2) {
          left.delete(j);
          g.push(j);
        }
      }
    }
    if (g.length >= 4) groups.push(g.map((i) => far[i]));
  }
  return { groups, mean: sum / Math.max(1, a.p.length / 3) };
}

const WAY = [['to the left', 'to the right'], ['to the front', 'to the back'], ['down', 'up']] as const;

const box = (g: readonly number[][]) => ({ min: [0, 1, 2].map((a) => Math.min(...g.map((p) => p[a]))), max: [0, 1, 2].map((a) => Math.max(...g.map((p) => p[a]))) });
const gap = (a: { min: readonly number[]; max: readonly number[] }, b: { min: readonly number[]; max: readonly number[] }) => Math.hypot(...[0, 1, 2].map((k) => Math.max(0, a.min[k] - b.max[k], b.min[k] - a.max[k])));
const vol = (b: { min: readonly number[]; max: readonly number[] }) => [0, 1, 2].reduce((s, k) => s * Math.max(0.1, b.max[k] - b.min[k]), 1);

/**
 * Same height alone goes wrong when the highest part is the one that differs: a short horn made the whole file smaller, and
 * then everything "was" too thick. So the file is moved and sized a little until most of both skins lie on each other; a part
 * that sticks out counts no more than a small gap (the distances are capped).
 */
function lineUp(m: Tris, t: Tris, high: number): Tris {
  const cap = high * 0.05;
  const [mp, tp] = [samplesOf(m, 4000), samplesOf(t, 4000)];
  const [fm, ft] = [finder(mp, cap, 2), finder(tp, cap, 2)];
  const cost = ([s, x, y, z]: readonly number[]) => {
    let sum = 0;
    for (let i = 0; i < tp.length; i += 24) sum += Math.min(cap, fm(tp[i] * s + x, tp[i + 1] * s + y, tp[i + 2] * s + z).d);
    for (let i = 0; i < mp.length; i += 24) sum += Math.min(cap, ft((mp[i] - x) / s, (mp[i + 1] - y) / s, (mp[i + 2] - z) / s).d * s);
    return sum;
  };
  const [a, b] = [boxOf(m), boxOf(t)];
  const sizes = [0, 1, 2].map((k) => (a.max[k] - a.min[k]) / Math.max(1e-6, b.max[k] - b.min[k])).filter((s) => s > 0.6 && s < 1.6);
  let best = [1, 0, 0, 0];
  let least = cost(best);
  const tryAt = (p: number[]) => {
    if (p[0] < 0.6 || p[0] > 1.6) return false;
    const c = cost(p);
    if (c >= least) return false;
    [best, least] = [p, c];
    return true;
  };
  for (const s of new Set([1, ...sizes])) for (const y of [0, a.min[1] - b.min[1] * s, a.max[1] - b.max[1] * s]) for (const x of [0, a.min[0] - b.min[0] * s, a.max[0] - b.max[0] * s]) tryAt([s, x, y, 0]);
  for (let step = 0.04; step > 0.002; step /= 2)
    for (let again = 0; again < 6; again++) {
      let moved = false;
      for (const k of [0, 1, 2, 3])
        for (const way of [step, -step]) {
          const p = [...best];
          p[k] += k ? way * high : way;
          moved = tryAt(p) || moved;
        }
      if (!moved) break;
    }
  return t.map((v, i) => v * best[0] + best[1 + (i % 3)]);
}

/** Whose place this is: the smallest named part it touches (a horn before the head it stands on). */
function partAt(g: ReturnType<typeof box>, parts: readonly PartBox[], tol: number): PartBox | undefined {
  const size = (p: PartBox) => vol(p);
  const touching = parts.filter((p) => gap(g, p) <= tol).sort((a, b) => size(a) - size(b));
  // R304: a wide head around a small nose horn is not "the horn must be 77 mm wide": not a part it dwarfs in two directions.
  const fits = touching.filter((p) => [0, 1, 2].filter((a) => g.max[a] - g.min[a] > (p.max[a] - p.min[a]) * 2.5).length < 2);
  return fits[0] ?? touching.at(-1) ?? [...parts].sort((a, b) => gap(g, a) - gap(g, b))[0];
}

/** Where on the model, in words: "at 80% of the height, at the front, left". */
function where(g: ReturnType<typeof box>, whole: ReturnType<typeof boxOf>): string {
  const mid = (a: number) => (g.min[a] + g.max[a]) / 2;
  const share = (a: number) => (mid(a) - whole.min[a]) / Math.max(1e-6, whole.max[a] - whole.min[a]);
  const y = share(1) < 0.33 ? ', at the front' : share(1) > 0.67 ? ', at the back' : '';
  const x = share(0) < 0.38 ? ', on the left (-x)' : share(0) > 0.62 ? ', on the right (+x)' : ', in the middle';
  return `at ${Math.round(share(2) * 100)}% of the height${y}${x}`;
}

/** Compares a model (its STL in mm) with the user's file. `parts` = the named parts of the model with their boxes, in the same mm. */
export function compareTarget(model: Tris, target: Tris, parts: readonly PartBox[] = [], max = 8): TargetResult | undefined {
  if (model.length < 36 || target.length < 36) return undefined;
  const mb = boxOf(model);
  const m = grounded(model);
  const high = mb.max[2] - mb.min[2];
  const t0 = grounded(target);
  const th = boxOf(t0).max[2];
  if (!(high > 0) || !(th > 0)) return undefined;
  const scaled = t0.map((v) => (v * high) / th);
  const mean = (l: { same: number }[]) => l.reduce((s, x) => s + x.same, 0) / l.length;
  // A file may look another way: turned only when that is clearly better, or a round blockout would spin around.
  let turned = 0;
  let t: Tris = scaled;
  let sides = sixSides(m, scaled);
  for (const q of [1, 2, 3]) {
    const other = grounded(turnZ(scaled, q));
    const s = sixSides(m, other);
    if (mean(s) > mean(sides) + 0.04) [turned, t, sides] = [q * 90, other, s];
  }
  // An .obj says nowhere which way is up: a file that lies down is stood up, only when that is far better.
  for (const way of [1, -1] as const) {
    const up = grounded(tilt(target, way));
    const h = boxOf(up).max[2];
    if (!(h > 0)) continue;
    const other = up.map((v) => (v * high) / h);
    const s = sixSides(m, other);
    if (mean(s) > mean(sides) + 0.12) [turned, t, sides] = [0, other, s];
  }
  const lined = lineUp(m, t, high);
  const after = sixSides(m, lined);
  if (mean(after) > mean(sides) + 0.01) [t, sides] = [lined, after];
  const shift = [(mb.min[0] + mb.max[0]) / 2, (mb.min[1] + mb.max[1]) / 2, mb.min[2]];
  const named = parts.map((p) => ({ name: p.name, min: p.min.map((v, i) => v - shift[i]), max: p.max.map((v, i) => v - shift[i]) }));
  const tol = Math.max(high * 0.03, 0.5);
  const cell = Math.max(high * 0.04, 0.5);
  const [mc, tc] = [cloudOf(m), cloudOf(t)];
  const lacks = outsideOf(tc, mc, tol, cell);
  const extra = outsideOf(mc, tc, tol, cell);
  const apart = (lacks.mean + extra.mean) / 2;
  const whole = boxOf(m);
  const faults: TargetFault[] = [];
  /** Is the group much narrower than the end of the part on that side? Measured on the model's own points. */
  const growsOn = (b: ReturnType<typeof box>, part: PartBox, way: string): boolean => {
    const a = WAY.findIndex((w) => (w as readonly string[]).includes(way));
    if (a < 0) return false;
    const up = WAY[a][1] === way;
    const deep = (part.max[a] - part.min[a]) * 0.2;
    const end: number[][] = [];
    for (let i = 0; i < mc.p.length; i += 3) {
      const p = [mc.p[i], mc.p[i + 1], mc.p[i + 2]];
      if (p.every((v, k) => v >= part.min[k] - 0.01 && v <= part.max[k] + 0.01) && (up ? p[a] >= part.max[a] - deep : p[a] <= part.min[a] + deep)) end.push(p);
    }
    if (end.length < 3) return false;
    const e = box(end);
    return [0, 1, 2].filter((k) => k !== a).every((k) => b.max[k] - b.min[k] < (e.max[k] - e.min[k]) * 0.6);
  };
  const add = (g: number[][], more: boolean) => {
    const b = box(g);
    const part = partAt(b, named, tol);
    const far = Math.max(...g.map((p) => p[3]));
    // How much further this goes than the part itself (file has more), or than the file goes there (the model has more).
    let mm = 0;
    let way = '';
    if (part)
      for (const a of [0, 1, 2])
        for (const s of [0, 1]) {
          const over = more ? (s ? b.max[a] - part.max[a] : part.min[a] - b.min[a]) : (s ? b.max[a] >= part.max[a] - tol * 0.5 : b.min[a] <= part.min[a] + tol * 0.5) ? far : 0;
          // A model that has more: the way it sticks out is the way its points lie from the middle of the part.
          const lean = more ? over : over * Math.abs((s ? 1 : -1) * ((b.min[a] + b.max[a]) / 2 - (part.min[a] + part.max[a]) / 2) > 0 ? ((b.min[a] + b.max[a]) / 2 - (part.min[a] + part.max[a]) / 2) / Math.max(1, part.max[a] - part.min[a]) : 0);
          const val = more ? over : lean > 0.15 * far ? far + lean * 1e-3 : 0;
          if (val > mm) [mm, way] = [val, WAY[a][s]];
        }
    // All around the part: it is too thin there, not too short.
    const around = more && !!part && [0, 1, 2].some((a) => part.min[a] - b.min[a] > tol * 0.5 && b.max[a] - part.max[a] > tol * 0.5);
    // Much narrower than the end it stands on: another thing that is not there (an ear on a head), not a longer head.
    const grows = more && !!part && mm > tol && !around && growsOn(b, part, way);
    const at = where(b, whole);
    const back = (p: { min: readonly number[]; max: readonly number[] }): Place3d => ({ min: p.min.map((v, i) => r1(v + shift[i])), max: p.max.map((v, i) => r1(v + shift[i])) });
    const is = part && back(part);
    // Only points further than tol count, so what grows on from a thin end starts a bit after it.
    const own = !grows && part && gap(b, part) <= tol * 2.8;
    if (more && !own) faults.push({ part: part?.name ?? 'model', kind: 'missing', mm: r1(far), text: `the file has something ${at} that your model does not have (${b.max.map((v, i) => r1(v - b.min[i])).join(' x ')} mm)${part ? `; the nearest part of yours is ${part.name}` : ''}. It must be at ${[0, 1, 2].map((a) => `${AX[a]} ${back(b).min[a]} to ${back(b).max[a]}`).join(', ')}`, must: back(b) });
    else {
      // The file has more: the part grows to what is there. The model has more: that side goes back.
      let must: Place3d | undefined;
      if (is && more) must = { min: is.min.map((v, a) => r1(Math.min(v, back(b).min[a]))), max: is.max.map((v, a) => r1(Math.max(v, back(b).max[a]))) };
      else if (is && way) {
        const a = WAY.findIndex((w) => (w as readonly string[]).includes(way));
        must = { min: [...is.min], max: [...is.max] };
        if (WAY[a][1] === way) must.max[a] = r1(must.max[a] - mm);
        else must.min[a] = r1(must.min[a] + mm);
      }
      const place = is && must ? placeText(is, must, tol * 0.5) : '';
      const more2 = { ...(is && { is }), ...(must && { must }) };
      const tail = `(${at})${place ? `: ${place}` : ''}`;
      if (mm > tol && !around) faults.push({ part: part?.name ?? 'model', kind: more ? 'short' : 'long', mm: r1(mm), text: `${part?.name ?? 'the model'}: ${r1(mm)} mm too ${more ? 'short' : 'long'} ${way} ${tail}`, ...more2 });
      else faults.push({ part: part?.name ?? 'model', kind: more ? 'thin' : 'thick', mm: r1(far), text: `${part?.name ?? 'the model'}: up to ${r1(far)} mm too ${more ? 'thin' : 'thick'} ${tail}`, ...more2 });
    }
  };
  for (const g of lacks.groups) add(g, true);
  for (const g of extra.groups) add(g, false);
  faults.sort((a, b) => b.mm - a.mm);
  const seen = new Set<string>();
  const list = faults.filter((f) => {
    const k = `${f.part}|${f.kind}|${f.kind === 'missing' ? f.text : ''}`;
    return !seen.has(k) && !!seen.add(k);
  });
  const score = 0.65 * mean(sides) + 0.35 * Math.max(0, 1 - apart / (high * 0.1));
  const tb = boxOf(t);
  return { score, sides, apart: r1(apart), turned, high: r1(tb.max[2] - tb.min[2]), own: r1(high), faults: list.slice(0, max) };
}

/** What the AI hears after every build. */
export const targetLines = (r: TargetResult, file: string): string[] => [
  `Compared by code with the user's file ${file} (${Math.abs(r.high - r.own) > r.own * 0.02 ? `lined up on most of the body: on that scale the file is ${r.high} mm high, your model ${r.own} mm` : 'same height'}): ${Math.round(r.score * 100)}% alike, the skins are ${r.apart} mm apart on average; outline per side: ${r.sides.map((s) => `${s.side} ${Math.round(s.same * 100)}%`).join(', ')}.${r.turned ? ` The file was turned ${r.turned} degrees to look the same way.` : ''}`,
  ...(r.faults.length ? [`What differs from the file, the biggest first (certain, in mm of your model):\n${r.faults.map((f) => `- ${f.text}`).join('\n')}`] : ['No part differs clearly from the file any more.']),
];
