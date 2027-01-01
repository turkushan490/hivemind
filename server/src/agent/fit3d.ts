// R289: does the phone really go in the phone stand? A stand of two tall walls with a plate that leaned SIDEWAYS and no slot
// was "closed, fit for 3D printing" eight times over. Code now puts the held thing (a plain box or cylinder of its size) in
// the finished model, on the made STL itself, so it works for blocks and for scripts: it lets it drop until it rests, pushes
// it against the back when it leans, and measures the slot, what is under it, how far the back reaches, whether it can be
// put in at all, and whether the whole thing stays standing. The numbers go to the AI, the card and the answer.
//
// Everything is measured in the frame of the held thing: x = left-right, y = front-back through its thickness, z = up along
// it. Leaning back by N degrees turns that frame about the x axis, the top to the back (+y).
import { bounds, type V3 } from '@hivemind/shared';

export interface FitAsk {
  name: string;
  /** As it sits in the holder: along x, y and z, in mm. 0 = it runs on (a cable, a pipe). */
  size: V3;
  round?: boolean;
  /** The middle of its underside, for every piece that is held; empty: code looks for the place. */
  at?: V3[];
  /** Degrees it leans back. */
  tilt?: number;
  /** Screwed, glued or clamped to something: it cannot fall over. */
  fixed?: boolean;
  /** R304: a cable is plugged into it while it sits there: into the middle of its short end. */
  plug?: boolean;
}
export interface FitFault {
  /** For the AI: the measure, and the number to use. */
  fix: string;
  /** For the user, in plain words. */
  user: string;
}
export interface FitResult {
  name: string;
  size: V3;
  ok: boolean;
  at: V3;
  tilt: number;
  /** "iPhone 16 71.6 x 7.8: slot is 12.0 deep, 90.0 wide; back support reaches 40 % of its height: fits". */
  line: string;
  faults: FitFault[];
  /** R331: how far up the back support reaches, in % of the height of the thing (only when it leans). */
  back?: number;
}

/** R331: a repair that measures worse than the version that stands: more faults, or as many and the thing is held much lower. */
export const worseFit = (was: { faults: number; back?: number }, now: { faults: number; back?: number }) => now.faults > was.faults || (now.faults === was.faults && was.back !== undefined && (now.back ?? 0) < was.back - 20);

/** Play on every side of what goes in. */
export const PLAY = 0.5;
/** Wider than this and it rattles or falls over in the slot. */
export const looseFrom = (d: number) => d + Math.max(3, Math.min(6, d * 0.6), d * 0.15);
const MIN_BACK = 0.3;
const MIN_LIP = 2;
const MIN_HOLD = 0.1;
/** A USB-C plug with its grip: the part that stays straight. */
export const PLUG = { wide: 12, thick: 7, long: 25 };
const MAX_TRIS = 400_000;
const BUDGET_MS = 4000;

const n1 = (x: number) => (Math.round(x * 10) / 10).toFixed(1);
const n0 = (x: number) => String(Math.round(x * 10) / 10 || 0);
const rad = (deg: number) => (deg * Math.PI) / 180;
const point = (p: readonly number[]) => `(${p.map(n0).join(', ')})`;

// ---- Which way it leans ----------------------------------------------------------------------------------------------

export interface Lean {
  /** Degrees of the largest flat steep face that leans that way (undefined: none). */
  back?: number;
  front?: number;
  side?: number;
}
/** The way plates lean, from the faces: back = the top to +y; side = turned about y, the mistake of a small model. */
export function leanOf(tris: Float32Array): Lean {
  const bins = { back: new Float64Array(91), front: new Float64Array(91), side: new Float64Array(91) };
  let whole = 0;
  for (let i = 0; i + 8 < tris.length; i += 9) {
    const a = [tris[i + 3] - tris[i], tris[i + 4] - tris[i + 1], tris[i + 5] - tris[i + 2]];
    const b = [tris[i + 6] - tris[i], tris[i + 7] - tris[i + 1], tris[i + 8] - tris[i + 2]];
    const n = [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    const l = Math.hypot(n[0], n[1], n[2]);
    if (l < 1e-9) continue;
    const area = l / 2;
    whole += area;
    const [x, y, z] = n.map((v) => v / l);
    // Steep faces only: the end faces of a leaning plate lie the other way.
    const way = Math.abs(x) < 0.05 && Math.abs(y) > Math.abs(z) ? (y * z < 0 ? 'back' : 'front') : Math.abs(y) < 0.05 && Math.abs(x) > Math.abs(z) ? 'side' : undefined;
    if (!way) continue;
    const deg = (Math.atan2(Math.abs(z), Math.abs(way === 'side' ? x : y)) * 180) / Math.PI;
    if (deg >= 3) bins[way][Math.round(deg)] += area;
  }
  const out: Lean = {};
  for (const way of ['back', 'front', 'side'] as const) {
    const b = bins[way];
    const all = b.reduce((s, v) => s + v, 0);
    let top = 0;
    let at = 0;
    for (let d = 1; d < 90; d++) {
      const near = b[d - 1] + b[d] + b[d + 1];
      if (near > top) [top, at] = [near, (b[d - 1] * (d - 1) + b[d] * d + b[d + 1] * (d + 1)) / near];
    }
    // A round shape has faces in every direction, a leaning plate in one.
    if (top > all * 0.3 && top > whole * 0.01) out[way] = Math.round(at * 10) / 10;
  }
  return out;
}

// ---- Where there is material -----------------------------------------------------------------------------------------

/** Along one axis, for a grid of lines: from where to where the model is solid ([from, to, from, to, …]). */
interface Lines {
  u0: number;
  v0: number;
  du: number;
  dv: number;
  nu: number;
  nv: number;
  at: (number[] | undefined)[];
}

/** Winding numbers, so shells that lie in each other count as one solid. */
function linesOf(t: Float32Array, axis: 0 | 1 | 2, u: 0 | 1 | 2, v: 0 | 1 | 2, min: V3, max: V3, du: number, dv: number): Lines {
  const nu = Math.max(1, Math.ceil((max[u] - min[u]) / du));
  const nv = Math.max(1, Math.ceil((max[v] - min[v]) / dv));
  // A little beside the middle: a line never runs exactly along an edge of round numbers.
  const u0 = min[u] + du * 0.4931;
  const v0 = min[v] + dv * 0.5077;
  const hits: ([number, number][] | undefined)[] = new Array(nu * nv).fill(undefined);
  for (let i = 0; i + 8 < t.length; i += 9) {
    const [au, av, bu, bv, cu, cv] = [t[i + u], t[i + v], t[i + 3 + u], t[i + 3 + v], t[i + 6 + u], t[i + 6 + v]];
    const area = (bu - au) * (cv - av) - (bv - av) * (cu - au);
    if (Math.abs(area) < 1e-10) continue;
    const i0 = Math.max(0, Math.ceil((Math.min(au, bu, cu) - u0) / du));
    const i1 = Math.min(nu - 1, Math.floor((Math.max(au, bu, cu) - u0) / du));
    const j0 = Math.max(0, Math.ceil((Math.min(av, bv, cv) - v0) / dv));
    const j1 = Math.min(nv - 1, Math.floor((Math.max(av, bv, cv) - v0) / dv));
    for (let q = i0; q <= i1; q++)
      for (let r = j0; r <= j1; r++) {
        const [pu, pv] = [u0 + q * du, v0 + r * dv];
        const w0 = ((bu - pu) * (cv - pv) - (bv - pv) * (cu - pu)) / area;
        const w1 = ((cu - pu) * (av - pv) - (cv - pv) * (au - pu)) / area;
        const w2 = 1 - w0 - w1;
        if (w0 < 0 || w1 < 0 || w2 < 0) continue;
        (hits[r * nu + q] ??= []).push([w0 * t[i + axis] + w1 * t[i + 3 + axis] + w2 * t[i + 6 + axis], area > 0 ? -1 : 1]);
      }
  }
  // (u, v, axis) must be right-handed for the sign; else it is the other way round.
  const flip = (u + 1) % 3 === v ? 1 : -1;
  const at = hits.map((h) => {
    if (!h) return undefined;
    h.sort((a, b) => a[0] - b[0]);
    const out: number[] = [];
    let depth = 0;
    for (const [z, s] of h) {
      const was = depth;
      depth += s * flip;
      if (was <= 0 && depth > 0) {
        // Two shells that touch: one solid.
        if (out.length && z - out[out.length - 1] < 0.01) out.pop();
        else out.push(z);
      } else if (was > 0 && depth <= 0) out.push(z);
    }
    if (out.length % 2) out.push(h[h.length - 1][0]);
    return out;
  });
  return { u0, v0, du, dv, nu, nv, at };
}

const volumeOf = (t: Float32Array): { volume: number; middle: V3 } => {
  let volume = 0;
  const m: V3 = [0, 0, 0];
  for (let i = 0; i + 8 < t.length; i += 9) {
    const [ax, ay, az, bx, by, bz, cx, cy, cz] = t.subarray(i, i + 9);
    const v = (ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx)) / 6;
    volume += v;
    m[0] += (v * (ax + bx + cx)) / 4;
    m[1] += (v * (ay + by + cy)) / 4;
    m[2] += (v * (az + bz + cz)) / 4;
  }
  return { volume, middle: volume ? (m.map((x) => x / volume) as V3) : m };
};

/** The hull of the points the model stands on, counter-clockwise. */
function footprint(t: Float32Array, ground: number): [number, number][] {
  const seen = new Map<string, [number, number]>();
  for (let i = 0; i + 2 < t.length; i += 3) if (t[i + 2] < ground + 0.3) seen.set(`${n0(t[i])},${n0(t[i + 1])}`, [t[i], t[i + 1]]);
  const p = [...seen.values()].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const half = (list: [number, number][]) => {
    const h: [number, number][] = [];
    for (const q of list) {
      while (h.length > 1 && (h[h.length - 1][0] - h[h.length - 2][0]) * (q[1] - h[h.length - 2][1]) - (h[h.length - 1][1] - h[h.length - 2][1]) * (q[0] - h[h.length - 2][0]) <= 0) h.pop();
      h.push(q);
    }
    return h.slice(0, -1);
  };
  return p.length < 3 ? p : [...half(p), ...half([...p].reverse())];
}
/** How far a point lies inside the hull (negative: outside). */
function insideBy(hull: readonly [number, number][], x: number, y: number): number {
  if (hull.length < 3) return -1;
  return Math.min(...hull.map((a, i) => {
    const b = hull[(i + 1) % hull.length];
    return ((b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0])) / (Math.hypot(b[0] - a[0], b[1] - a[1]) || 1);
  }));
}

// ---- The held thing in the model -------------------------------------------------------------------------------------

interface Seat {
  x: number;
  y: number;
  z: number;
}
interface Look {
  /** Share of the thing that is in the material, how deep, and where (in its own frame). */
  cut: number;
  deep: number;
  where: V3;
  /** Free room in front, behind, left and right (Infinity: open). */
  front: number;
  behind: number;
  left: number;
  right: number;
  /** How high up it is touched in front / behind / at both sides (mm from its underside). */
  lip: number;
  back: number;
  sides: number;
  under: boolean;
  /** The underside is carried on both sides of its middle. */
  level: boolean;
  goesIn: boolean;
}

interface Frame {
  t: Float32Array;
  min: V3;
  max: V3;
  /** Lines along x, y and z of the held thing. */
  X: Lines;
  Y: Lines;
  Z: Lines;
  size: V3;
  runs: [boolean, boolean, boolean];
  round?: 0 | 1 | 2;
  tilt: number;
  /** Its underside is on the table itself. */
  table?: number;
  /** The lowest point of the model: what it stands on. */
  ground: number;
}

const toLocal = (p: readonly number[], deg: number): V3 => [p[0], p[1] * Math.cos(rad(deg)) - p[2] * Math.sin(rad(deg)), p[1] * Math.sin(rad(deg)) + p[2] * Math.cos(rad(deg))];
const toWorld = (p: readonly number[], deg: number): V3 => [p[0], p[1] * Math.cos(rad(deg)) + p[2] * Math.sin(rad(deg)), -p[1] * Math.sin(rad(deg)) + p[2] * Math.cos(rad(deg))];

/** Round: the two sides that are alike are the diameter, the third is its length. */
const roundAxis = (s: V3): 0 | 1 | 2 => {
  const d = [Math.abs(s[1] - s[2]), Math.abs(s[0] - s[2]), Math.abs(s[0] - s[1])];
  return d[2] <= d[0] + 1e-6 && d[2] <= d[1] + 1e-6 ? 2 : d[0] <= d[1] ? 0 : 1;
};

function frameOf(tris: Float32Array, ask: FitAsk, tilt: number, table: boolean): Frame {
  const t = new Float32Array(tris.length);
  const [c, s] = [Math.cos(rad(tilt)), Math.sin(rad(tilt))];
  for (let i = 0; i + 2 < tris.length; i += 3) {
    t[i] = tris[i];
    t[i + 1] = tris[i + 1] * c - tris[i + 2] * s;
    t[i + 2] = tris[i + 1] * s + tris[i + 2] * c;
  }
  const { min, max } = bounds(t);
  const runs = ask.size.map((v) => v <= 0) as Frame['runs'];
  const size = ask.size.map((v, k) => (v > 0 ? v : max[k] - min[k] + 20)) as V3;
  const step = (k: 0 | 1 | 2) => Math.max(Math.min(2.5, Math.max(0.4, Math.min(size[k], max[k] - min[k]) / 45)), (max[k] - min[k]) / 260);
  const d = [step(0), step(1), step(2)];
  return {
    t, min, max, size, runs, tilt, ground: bounds(tris).min[2],
    X: linesOf(t, 0, 1, 2, min, max, d[1], d[2]),
    Y: linesOf(t, 1, 0, 2, min, max, d[0], d[2]),
    Z: linesOf(t, 2, 0, 1, min, max, d[0], d[1]),
    ...(ask.round && { round: runs[0] ? 0 : runs[1] ? 1 : runs[2] ? 2 : roundAxis(size) }),
    ...(table && { table: bounds(tris).min[2] }),
  };
}

/** Half its size along axis k, at the offsets p from its middle on the two other axes (undefined: beside it). */
function halfAt(f: Frame, k: 0 | 1 | 2, p: V3, less = 0): number | undefined {
  const h = f.size.map((v) => v / 2 - less);
  for (let a = 0; a < 3; a++) if (a !== k && Math.abs(p[a]) > h[a]) return undefined;
  if (f.round === undefined || f.round === k) {
    if (f.round === undefined) return h[k];
    const r = Math.hypot(...[0, 1, 2].filter((a) => a !== k).map((a) => p[a] / h[a]));
    return r <= 1 ? h[k] : undefined;
  }
  const other = ([0, 1, 2] as const).find((a) => a !== k && a !== f.round)!;
  const q = p[other] / h[other];
  return h[k] * Math.sqrt(Math.max(0, 1 - q * q));
}

/** The lines of one direction that go through the thing at this seat. */
function* through(f: Frame, k: 0 | 1 | 2, s: Seat, less: number): Generator<{ solid: number[]; half: number; p: V3 }> {
  const L = k === 0 ? f.X : k === 1 ? f.Y : f.Z;
  const u = k === 0 ? 1 : 0;
  const v = k === 2 ? 1 : 2;
  const mid = [s.x, s.y, s.z + f.size[2] / 2];
  const lo = (c: number, h: number, a0: number, d: number) => Math.max(0, Math.ceil((c - h - a0) / d));
  const hi = (c: number, h: number, a0: number, d: number, n: number) => Math.min(n - 1, Math.floor((c + h - a0) / d));
  for (let j = lo(mid[v], f.size[v] / 2, L.v0, L.dv); j <= hi(mid[v], f.size[v] / 2, L.v0, L.dv, L.nv); j++)
    for (let i = lo(mid[u], f.size[u] / 2, L.u0, L.du); i <= hi(mid[u], f.size[u] / 2, L.u0, L.du, L.nu); i++) {
      const solid = L.at[j * L.nu + i];
      if (!solid?.length) continue;
      const p: V3 = [0, 0, 0];
      p[u] = L.u0 + i * L.du - mid[u];
      p[v] = L.v0 + j * L.dv - mid[v];
      const half = halfAt(f, k, p, less);
      if (half !== undefined) yield { solid, half, p };
    }
}

const tableAt = (f: Frame, y: number) => (f.table === undefined ? -Infinity : (f.table + y * Math.sin(rad(f.tilt))) / Math.cos(rad(f.tilt)));

/** Let it down from this height until something carries it (undefined: nothing does). */
function drop(f: Frame, s: Seat): number | undefined {
  if (f.runs[2]) return f.min[2] - 10;
  let best = f.table === undefined ? -Infinity : tableAt(f, s.y + (f.size[1] / 2) * Math.sign(f.tilt || 1));
  if (best > s.z + 0.01) best = -Infinity;
  for (const { solid, half } of through(f, 2, { ...s, z: 0 }, 0.15)) {
    const low = f.size[2] / 2 - half;
    for (let i = 1; i < solid.length; i += 2) if (solid[i] - low <= s.z + 0.01 && solid[i] - low > best) best = solid[i] - low;
  }
  return Number.isFinite(best) ? best : undefined;
}

export type PlugSide = 'bottom' | 'left' | 'right' | 'front' | 'back';
/**
 * R312: the real plug (12 x 7, 25 straight) put against the end of the thing where its port is: the middle of its short end.
 * Upright that is the underside; lying on its long side it is the left or the right end, whichever is free (it can be turned).
 */
function plugRoom(f: Frame, s: Seat): { free: number; out: boolean; side: PlugSide; at: V3 } {
  const L = [f.X, f.Y, f.Z];
  const mid: V3 = [s.x, s.y, s.z + f.size[2] / 2];
  const a = ([2, 0, 1] as const).reduce<0 | 1 | 2>((m, k) => (f.size[k] > f.size[m] + 0.5 ? k : m), 2);
  const [thin, broad] = ([0, 1, 2] as const).filter((k) => k !== a).sort((x, y) => f.size[x] - f.size[y]);
  const half: V3 = [0, 0, 0];
  half[thin] = Math.min(f.size[thin], PLUG.thick) / 2 - 0.05;
  half[broad] = PLUG.wide / 2 - 0.05;
  /** The solid pieces on the lines of direction k inside a box. */
  const lines = (k: 0 | 1 | 2, lo: V3, hi: V3) => {
    const [u, v] = [k === 0 ? 1 : 0, k === 2 ? 1 : 2];
    const got: { p: V3; solid: readonly number[] }[] = [];
    for (let j = 0; j < L[k].nv; j++)
      for (let i = 0; i < L[k].nu; i++) {
        const p: V3 = [0, 0, 0];
        [p[u], p[v]] = [L[k].u0 + i * L[k].du, L[k].v0 + j * L[k].dv];
        if (p[u] >= lo[u] && p[u] <= hi[u] && p[v] >= lo[v] && p[v] <= hi[v]) got.push({ p, solid: L[k].at[j * L[k].nu + i] ?? [] });
      }
    return got;
  };
  const at = (e: 1 | -1) => {
    const face = mid[a] + (e * f.size[a]) / 2;
    let free = a === 2 ? face - (f.ground + s.y * Math.sin(rad(f.tilt))) / Math.cos(rad(f.tilt)) : Infinity;
    const [lo, hi]: [V3, V3] = [[...mid], [...mid]];
    for (const k of [thin, broad]) [lo[k], hi[k]] = [mid[k] - half[k], mid[k] + half[k]];
    for (const { solid } of lines(a, lo, hi)) for (let i = 0; i + 1 < solid.length; i += 2) if (e > 0 ? solid[i + 1] > face + 0.3 : solid[i] < face - 0.3) free = Math.min(free, Math.max(0, e > 0 ? solid[i] - face : face - solid[i + 1]));
    // The cable, 6 thick, goes on to one side somewhere along the plug (or straight on when nothing is there).
    const far = face + e * Math.min(free, PLUG.long);
    const way = (k: 0 | 1 | 2, to: 1 | -1) => {
      const third = ([0, 1, 2] as const).find((x) => x !== a && x !== k)!;
      const [from, till]: [V3, V3] = [[...mid], [...mid]];
      [from[a], till[a]] = [Math.min(face + e * 0.5, far), Math.max(face + e * 0.5, far)];
      [from[third], till[third]] = [mid[third] - 3, mid[third] + 3];
      const shut = new Map<number, boolean>();
      for (const l of lines(k, from, till)) shut.set(l.p[a], (shut.get(l.p[a]) ?? false) || l.solid.some((x) => (x - mid[k]) * to > 0));
      return [...shut.values()].some((x) => !x);
    };
    const out = free === Infinity || ([thin, broad] as const).some((k) => way(k, 1) || way(k, -1));
    const p: V3 = [...mid];
    p[a] = face;
    return { free, out, side: (a === 2 ? 'bottom' : a === 0 ? (e < 0 ? 'left' : 'right') : e < 0 ? 'front' : 'back') as PlugSide, at: toWorld(p, f.tilt) };
  };
  if (a === 2) return at(-1);
  const good = (x: { free: number; out: boolean }) => Math.min(x.free, PLUG.long) + (x.out ? 0.5 : 0);
  const [l, r] = [at(-1), at(1)];
  return good(r) > good(l) ? r : l;
}

/** Everything that is measured at one seat. */
function look(f: Frame, s: Seat): Look {
  const o: Look = { cut: 0, deep: 0, where: [0, 0, 0], front: Infinity, behind: Infinity, left: Infinity, right: Infinity, lip: 0, back: 0, sides: 0, under: f.runs[2], level: f.runs[2], goesIn: f.runs.some(Boolean) };
  const [w, d, h] = f.size;
  const mid: V3 = [s.x, s.y, s.z + h / 2];
  const from = Math.min(2, h * 0.15);
  let inMaterial = 0;
  const free = { front: true, behind: true, left: true, right: true, up: true, down: true };
  const rows: { z: number; a: number; b: number }[][] = [[], []];
  for (const k of [0, 1] as const) {
    const c = mid[k];
    let [lo, hi] = [Infinity, Infinity];
    for (const { solid, half, p } of through(f, k, s, 0.15)) {
      const z = p[2] + h / 2;
      let [a, b] = [Infinity, Infinity];
      for (let i = 0; i < solid.length; i += 2) {
        const [m, n] = [solid[i], solid[i + 1]];
        const over = Math.min(n, c + half) - Math.max(m, c - half);
        if (k === 1 && over > 0) {
          inMaterial += over;
          if (over > o.deep) [o.deep, o.where] = [over, [mid[0] + p[0], (Math.min(n, c + half) + Math.max(m, c - half)) / 2, mid[2] + p[2]]];
        }
        // Something before it, or behind it: that way it does not come in.
        if (m < c - half) {
          if (k) free.front = false;
          else free.left = false;
        }
        if (n > c + half) {
          if (k) free.behind = false;
          else free.right = false;
        }
        if (m <= c && n >= c) [a, b] = [Math.min(a, -half), Math.min(b, -half)];
        else if (n < c) a = Math.min(a, c - half - n);
        else b = Math.min(b, m - c - half);
      }
      if (z < from) continue;
      rows[k].push({ z, a, b });
      lo = Math.min(lo, a);
      hi = Math.min(hi, b);
    }
    if (k) [o.front, o.behind] = [lo, hi];
    else [o.left, o.right] = [lo, hi];
  }
  const cell = f.Y.du * f.Y.dv;
  o.cut = (inMaterial * cell) / (Math.min(w, f.max[0] - f.min[0]) * d * Math.min(h, f.max[2] - f.min[2]) * (f.round === undefined ? 1 : Math.PI / 4));
  const top = f.Y.dv / 2;
  const close = (one: number) => looseFrom(one) - one + 2;
  for (const r of rows[1]) {
    if (r.a <= close(d)) o.lip = Math.max(o.lip, r.z + top);
    if (r.b <= (f.tilt >= 3 ? 1.5 : close(d))) o.back = Math.max(o.back, r.z + top);
  }
  let [l, r] = [0, 0];
  for (const q of rows[0]) {
    if (q.a <= close(w)) l = Math.max(l, q.z + top);
    if (q.b <= close(w)) r = Math.max(r, q.z + top);
  }
  o.sides = Math.min(l, r);
  if (!f.runs[2]) {
    let [x0, x1, y0, y1] = [Infinity, -Infinity, Infinity, -Infinity];
    for (const { solid, half, p } of through(f, 2, s, 0.15)) {
      const low = s.z + h / 2 - half;
      for (let i = 0; i < solid.length; i += 2) {
        if (Math.abs(solid[i + 1] - low) <= 0.8) {
          o.under = true;
          [x0, x1, y0, y1] = [Math.min(x0, p[0]), Math.max(x1, p[0]), Math.min(y0, p[1]), Math.max(y1, p[1])];
        }
        if (solid[i + 1] > low + 0.9) free.up = false;
        if (solid[i] < s.z + h / 2 + half - 0.9) free.down = false;
      }
    }
    if (f.table !== undefined && Math.abs(tableAt(f, s.y + (d / 2) * Math.sign(f.tilt || 1)) - s.z) < 0.8) o.under = o.level = true;
    else o.level = o.under && x0 < w * 0.1 && x1 > -w * 0.1 && (f.tilt >= 3 || (y0 < d * 0.1 && y1 > -d * 0.1));
    if (!f.runs.some(Boolean)) o.goesIn = Object.values(free).some(Boolean);
  }
  return o;
}

/** From a rough place to where it really comes to rest. */
function settle(f: Frame, from: Seat, shift: boolean): { seat: Seat; seen: Look } {
  const s = { ...from };
  const z = drop(f, s);
  if (z !== undefined) s.z = z;
  let seen = look(f, s);
  for (let i = 0; i < 2; i++) {
    const was = { ...s };
    if (f.tilt >= 3) {
      // It leans against what is behind it.
      if (Math.abs(seen.behind) < 40) s.y += seen.behind - 0.05;
    } else if (shift && Number.isFinite(seen.front + seen.behind)) s.y += (seen.behind - seen.front) / 2;
    if (shift && Number.isFinite(seen.left + seen.right)) s.x += (seen.right - seen.left) / 2;
    if (Math.abs(s.x - was.x) + Math.abs(s.y - was.y) < 0.02) break;
    const down = drop(f, { ...s, z: s.z + 3 });
    if (down !== undefined) s.z = down;
    seen = look(f, s);
  }
  return { seat: s, seen };
}

// ---- What it means ---------------------------------------------------------------------------------------------------

export interface NamedBox {
  name: string;
  min: readonly number[];
  max: readonly number[];
}
const sizeOf = (b: NamedBox) => [0, 1, 2].reduce((v, k) => v * (b.max[k] - b.min[k]), 1);

function judge(f: Frame, ask: FitAsk, seat: Seat, o: Look, boxes: readonly NamedBox[], near: { x: number; y: number }): { faults: FitFault[]; facts: string[] } {
  const faults: FitFault[] = [];
  const facts: string[] = [];
  const add = (fix: string, user: string) => faults.push({ fix, user });
  const [w, d, h] = f.size;
  const it = ask.name;
  const runs = f.runs.some(Boolean);
  const play = runs ? 0 : PLAY;
  const room = (one: number) => `${n1(one + 2 * PLAY)} to ${n1(one + 4 * PLAY)}`;
  const deep = d + Math.min(o.front, near.y) + Math.min(o.behind, near.y);
  const wide = w + Math.min(o.left, near.x) + Math.min(o.right, near.x);
  let tight = false;
  let loose = false;
  const slot = f.runs[1] ? [] : [Number.isFinite(deep) ? `slot is ${n1(deep)} deep` : o.front < Infinity ? 'open at the back' : o.behind < Infinity ? 'open at the front' : 'open in front and behind'];
  if (!f.runs[0]) slot.push(Number.isFinite(wide) ? `${n1(wide)} wide` : 'open at the sides');
  facts.push(slot.join(', '));
  if (!f.runs[1] && deep - d < 2 * play - 0.15) {
    tight = true;
    add(`the slot is ${n1(deep)} deep (front to back), but the ${it} is ${n0(d)} there and needs ${room(d)}`, `the ${it} does not go in: the slot is ${n1(deep)} mm deep and it is ${n0(d)} mm thick`);
  }
  if (!f.runs[0] && wide - w < 2 * play - 0.15) {
    tight = true;
    add(`the room for it is ${n1(wide)} wide (left to right), but the ${it} is ${n0(w)} there and needs ${room(w)}`, `the ${it} does not go in: there is ${n1(wide)} mm for its width of ${n0(w)} mm`);
  }
  if (!tight && o.cut > 0.004) {
    const world = toWorld(o.where, f.tilt);
    const part = boxes.filter((b) => [0, 1, 2].every((k) => world[k] >= b.min[k] - 0.5 && world[k] <= b.max[k] + 0.5)).sort((a, b) => sizeOf(a) - sizeOf(b))[0]?.name;
    add(`the ${it} cuts ${n1(o.deep)} mm into ${part ?? 'the model'} at ${point(world)}: leave that space free`, `the ${it} does not go in: ${part ? part.replace(/_/g, ' ') : 'a part of the model'} is in the way`);
  }
  const thinY = !f.runs[1] && (runs || d < h * 0.5 || f.round === 2);
  const thinX = !f.runs[0] && (runs || f.round === 2 || (w < h * 0.5 && w <= d * 1.5));
  if (!tight && thinY && Number.isFinite(deep) && deep > looseFrom(d)) {
    loose = true;
    add(`the slot is ${n1(deep)} deep (front to back) for the ${it} of only ${n0(d)}: it falls over in it. Make it ${room(d)}`, `the slot is ${n1(deep)} mm deep, far too wide for the ${it} of ${n0(d)} mm`);
  }
  if (!tight && thinX && Number.isFinite(wide) && wide > looseFrom(w)) {
    loose = true;
    add(`the room for it is ${n1(wide)} wide (left to right) for the ${it} of only ${n0(w)}: make it ${room(w)}`, `the room is ${n1(wide)} mm wide, far too wide for the ${it} of ${n0(w)} mm`);
  }
  if (runs) {
    // A cable is held when something is on both sides of it.
    const both = (!f.runs[0] && Math.max(o.left, o.right) <= looseFrom(w) - w) || (!f.runs[1] && Math.max(o.front, o.behind) <= looseFrom(d) - d);
    if (!both && !faults.length) add(`nothing holds the ${it}: there must be material on both sides of it, ${n1(f.runs[1] ? w : d)} apart`, `nothing holds the ${it} on both sides`);
    return { faults, facts };
  }
  const foot = point(toWorld([seat.x, seat.y, seat.z], f.tilt));
  if (!o.under) add(`nothing is under the ${it} at ${foot}: give it a bottom or a ledge to rest on`, `nothing carries the ${it} from below: it falls through`);
  else if (!o.level) add(`the ${it} is carried from below on one side only: let the bottom or ledge go past its middle, ${foot}`, `the ${it} is only carried on one side and tips over`);
  if (ask.plug) {
    const p = plugRoom(f, seat);
    const [w2, t2] = [PLUG.wide + 2, PLUG.thick + 2];
    const where = p.side === 'bottom' ? `under the ${it}` : `at the ${p.side} end of the ${it}`;
    const how =
      p.side === 'bottom'
        ? `an opening of ${w2} wide and ${t2} deep or larger straight through the ledge and everything under it, with its middle at ${point(p.at)}, the foot of the ${it} ${PLUG.long + 5} or more above the ground, and open to the front or the back for the cable`
        : `an opening of ${w2} high and ${t2} deep or larger straight through the wall at the left or the right end of the ${it}, with its middle at ${point(p.at)} and ${PLUG.long} free behind it`;
    facts.push(p.free === Infinity ? `open ${where} for the plug` : `${n1(p.free)} free ${where} for the plug`);
    const plug = `${PLUG.wide} x ${PLUG.thick}, ${PLUG.long} straight`;
    if (p.free < PLUG.long) add(`the cable cannot be plugged in: only ${n1(p.free)} is free ${where} where the port is, a plug (${plug}) needs ${PLUG.long}: make ${how}`, `the charging plug does not fit ${where}: ${n1(p.free)} mm is free and it needs ${PLUG.long} mm`);
    else if (!p.out) add(`the cable cannot get out from ${where}: make ${how}`, `the cable cannot get out from ${where}`);
  }
  const pct = (v: number) => Math.min(100, Math.round((v / h) * 100));
  if (f.tilt >= 3) {
    facts.push(`leans back ${n0(f.tilt)} degrees`, `back support reaches ${pct(o.back)} % of its height`, `front lip ${n1(o.lip)} high`);
    if (o.back < h * MIN_BACK) {
      const to = toWorld([seat.x, seat.y + d / 2, seat.z + h * 0.45], f.tilt);
      // R323: "a plate up to about y 45, z 74" was missed three times: the block itself, 5 thick, 3 into the base, turned about the middle of its foot.
      // With a lip there already the slot is counted from that lip: without a back the thing had slid away from it.
      const face = o.lip >= MIN_LIP && Number.isFinite(o.front) ? seat.y + d / 2 - o.front + 1.4 : seat.y + d / 2 + 0.7;
      const leg = toWorld([seat.x, face + 2.5, seat.z - 3], f.tilt);
      const plate = `{"name":"backrest","shape":"box","x":[${n1(seat.x - w * 0.45)},${n1(seat.x + w * 0.45)}],"y":[${n1(leg[1] - 2.5)},${n1(leg[1] + 2.5)}],"z":[${n1(leg[2])},${n1(leg[2] + 3 + h * 0.6)}],"lean_back":${n1(f.tilt)}}`;
      add(`the back support reaches only ${pct(o.back)} % of the height of the ${it}: a plate behind it that leans back ${n0(f.tilt)} degrees has to go up to about y ${n0(to[1])}, z ${n0(to[2])}. This block does it, in place of the back support you have now: ${plate}`, `the back only supports the ${it} up to ${pct(o.back)} % of its height, so it falls over backwards`);
    }
    // R304: "8.8 to 9.8 from the back support" was put at the wrong place three times: the numbers of the box itself.
    const inner = toWorld([seat.x, Number.isFinite(o.behind) ? seat.y + o.behind - d / 2 - 2 * PLAY : seat.y - d / 2 - PLAY, seat.z], f.tilt);
    if (o.lip < MIN_LIP) add(`nothing is in front of the foot of the ${it}, so it slides off: add a lip there, ${room(d)} from the back support: a box with y ${n0(inner[1] - 4)} to ${n0(inner[1])} and z ${n0(inner[2] - 2)} to ${n0(inner[2] + 8)}, over the width of the ${it}, and let no cut take away more than the middle ${PLUG.wide + 8} of it`, `there is no edge in front, so the ${it} slides off`);
  } else {
    const least = Math.min(d < h * 0.35 ? Math.min(o.lip, o.back) : Infinity, w < h * 0.35 ? o.sides : Infinity);
    if (Number.isFinite(least)) {
      facts.push(`held over ${pct(least)} % of its height`);
      if (least < h * MIN_HOLD && !tight && !loose) add(`the ${it} stands upright and is held over only ${pct(least)} % of its height: let the walls around it go up ${n0(h * 0.2)} or more, or let it lean back against a plate (tilt)`, `the ${it} is hardly held (${pct(least)} % of its height) and falls over`);
    }
  }
  if (!o.goesIn && !tight && o.cut <= 0.004) add(`the ${it} cannot be put in: the model is closed around it on every side. Leave one side open, or make the lid its own object`, `the ${it} cannot be put in: it is closed on every side`);
  return { faults, facts };
}

/** The middle of what it weighs together, above the base? (Printed plastic at half infill, the thing 1.5 g/cm³.) */
function stays(tris: Float32Array, f: Frame, seats: readonly Seat[], it: string): { fault?: FitFault; fact: string } {
  const own = volumeOf(tris);
  const each = f.size[0] * f.size[1] * f.size[2] * (f.round === undefined ? 1 : Math.PI / 4) * 1.5;
  const mine = Math.abs(own.volume) * 0.62;
  let [m, x, y] = [mine, own.middle[0] * mine, own.middle[1] * mine];
  for (const s of seats) {
    const c = toWorld([s.x, s.y, s.z + f.size[2] / 2], f.tilt);
    m += each;
    x += c[0] * each;
    y += c[1] * each;
  }
  [x, y] = [x / m, y / m];
  const hull = footprint(tris, bounds(tris).min[2]);
  const by = insideBy(hull, x, y);
  if (by >= 1) return { fact: `stays standing (centre of mass ${n1(by)} inside the base)` };
  const xs = hull.map((p) => p[0]);
  const ys = hull.map((p) => p[1]);
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const way = y > y1 - 1 ? ['backwards', `let the base reach y ${n0(y + 10)} (it ends at ${n0(y1)})`] : y < y0 + 1 ? ['forwards', `let the base reach y ${n0(y - 10)} (it starts at ${n0(y0)})`] : x > x1 - 1 ? ['to the right', `let the base reach x ${n0(x + 10)}`] : x < x0 + 1 ? ['to the left', `let the base reach x ${n0(x - 10)}`] : ['over', 'make the base wider'];
  return { fact: 'falls over', fault: { fix: `with the ${it} in it, it falls ${way[0]}: the centre of mass is at x ${n0(x)}, y ${n0(y)}, not above the base; ${way[1]}`, user: `with the ${it} in it, the model falls ${way[0]}` } };
}

/**
 * Put it in and measure. The place the AI names comes first; when it does not work out there, code looks for the place where
 * it does (a small model names the middle instead of the underside). Undefined: not measured (no mesh, or no size).
 */
export function checkFit(mesh: Float32Array | undefined, ask: FitAsk, boxes: readonly NamedBox[] = []): FitResult | undefined {
  if (!mesh?.length || mesh.length / 9 > MAX_TRIS || ask.size.filter((v) => v > 0).length < 2 || ask.size.some((v) => !Number.isFinite(v))) return undefined;
  let tris = mesh;
  if (volumeOf(mesh).volume < 0) {
    // Inside out: the same solid, the other way round.
    tris = mesh.slice();
    for (let i = 0; i + 8 < tris.length; i += 9) for (let k = 0; k < 3; k++) [tris[i + 3 + k], tris[i + 6 + k]] = [tris[i + 6 + k], tris[i + 3 + k]];
  }
  const until = Date.now() + BUDGET_MS;
  const lean = leanOf(tris);
  const asked = ask.tilt ?? 0;
  // The plate as it really leans: "tilt 15" with a plate at 20 is a stand of 20 degrees.
  const real = lean.back !== undefined && lean.back <= 45 && (asked < 3 || Math.abs(lean.back - asked) <= 25) ? lean.back : undefined;
  const tilts = real === undefined ? [asked] : Math.abs(real - asked) < 2 ? [real] : [real, asked];
  const ground = bounds(tris).min[2];
  type Try = { f: Frame; seats: Seat[]; faults: FitFault[]; facts: string[]; far: number; moved: boolean };
  const tries: Try[] = [];
  const best = () => tries[0] as Try | undefined;
  const offer = (t: Try) => {
    const b = best();
    if (!b || t.faults.length < b.faults.length || (t.faults.length === b.faults.length && t.far < b.far - 0.01)) tries[0] = t;
  };
  const places = (ask.at ?? []).slice(0, 24);
  const whole = (f: Frame, got: readonly { seat: Seat; seen: Look }[], far: number, moved: boolean): Try => {
    const seats = got.map((g) => g.seat);
    const faults: FitFault[] = [];
    let facts: string[] = [];
    got.forEach(({ seat: s, seen }, i) => {
      // Its neighbour holds it as well as a wall does.
      const next = (k: 'x' | 'y', a: 0 | 1, b: 'x' | 'y', c: 0 | 1) => {
        const gaps = seats.filter((q) => q !== s && Math.abs(q[b] - s[b]) < f.size[c] * 0.6 && Math.abs(q[k] - s[k]) > 0.5).map((q) => Math.abs(q[k] - s[k]) - f.size[a]);
        return gaps.length ? Math.max(PLAY, ...[Math.min(...gaps)]) : Infinity;
      };
      const j = judge(f, ask, s, seen, boxes, { x: next('x', 0, 'y', 1), y: next('y', 1, 'x', 0) });
      for (const x of j.faults) if (!faults.some((y) => y.user === x.user)) faults.push(x);
      if (!i) facts = j.facts;
    });
    const same = seats.some((a, i) =>
      seats.slice(0, i).some((b) => Math.abs(a.z - b.z) < f.size[2] - 0.2 && (f.round === 2 ? Math.hypot(a.x - b.x, a.y - b.y) < f.size[0] - 0.2 : Math.abs(a.x - b.x) < f.size[0] - 0.2 && Math.abs(a.y - b.y) < f.size[1] - 0.2)),
    );
    if (same) faults.push({ fix: `two places of the ${ask.name} fill the same space: put their middles ${n1(Math.min(f.size[0], f.size[1]) + 2 * PLAY)} or more apart`, user: `there is not enough room between the places for the ${ask.name}` });
    if (!ask.fixed && !f.runs.some(Boolean)) {
      const st = stays(tris, f, seats, ask.name);
      facts = [...facts, st.fact];
      if (st.fault) faults.push(st.fault);
    }
    return { f, seats, faults, facts, far, moved };
  };
  for (const tilt of tilts) {
    const f = frameOf(tris, ask, tilt, !ask.fixed && places.length > 0 && places.every((p) => p[2] <= ground + 0.5));
    // 1. Where the AI puts it.
    if (places.length) {
      const got = places.map((p) => {
        const l = toLocal(p, tilt);
        const from = { x: l[0], y: l[1], z: l[2] + 3 };
        const plain = settle(f, from, false);
        return plain.seen.cut > 0.004 || Math.min(plain.seen.front, plain.seen.behind, plain.seen.left, plain.seen.right) < 0 ? settle(f, from, true) : plain;
      });
      offer(whole(f, got, Math.abs(tilt - asked) * 0.01, false));
    }
    // 2. Not right there: is there a place where it is? One piece only: several places are the AI's own plan.
    if (places.length > 1 || best()?.faults.length === 0) continue;
    const start = places[0] && toLocal(places[0], tilt);
    const mid = [(f.min[0] + f.max[0]) / 2, (f.min[1] + f.max[1]) / 2];
    const span = f.max[0] - f.min[0];
    const xs = f.runs[0] ? [mid[0]] : [...new Set([...(start ? [start[0]] : []), mid[0], ...[0.25, 0.75, 0.125, 0.375, 0.625, 0.875].map((q) => f.min[0] + span * q)])];
    const stepY = Math.max(1, f.size[1] / 5, (f.max[1] - f.min[1]) / 60);
    const ys = f.runs[1] ? [mid[1]] : Array.from({ length: Math.floor((f.max[1] - f.min[1]) / stepY) + 1 }, (_, i) => f.min[1] + i * stepY);
    const done = new Set<string>();
    search: for (const x of xs)
      for (const y of ys) {
        const heights: number[] = [];
        for (let z = f.max[2] + 1; z > f.min[2]; ) {
          const at = drop(f, { x, y, z });
          if (at === undefined) break;
          heights.push(at);
          if (f.runs[2]) break;
          z = at - 1.5;
        }
        for (const z of heights) {
          if (Date.now() > until) break search;
          const got = settle(f, { x, y, z }, true);
          const key = `${Math.round(got.seat.x)},${Math.round(got.seat.y)},${Math.round(got.seat.z)}`;
          if (done.has(key)) continue;
          done.add(key);
          // Without a place from the AI: in it rather than on top of it.
          const far = start ? 1 + Math.hypot(got.seat.x - start[0], got.seat.y - start[1], got.seat.z - start[2]) : 1 + (f.runs[2] ? 0 : got.seat.z - f.min[2]) + Math.abs(got.seat.x - mid[0]) * 0.1;
          offer(whole(f, [got], far, true));
        }
      }
  }
  const b = best();
  if (!b) return undefined;
  const faults = [...b.faults];
  if (lean.back === undefined && (asked >= 3 || faults.length)) {
    const use = n0(asked >= 3 ? asked : (lean.side ?? 15));
    const how = `use "lean_back": ${use} on that part and no slant (in a script lean_back(part, ${use}))`;
    if (lean.side !== undefined) faults.unshift({ fix: `a plate leans ${n0(lean.side)} degrees SIDEWAYS (to the left or right, turned about y) instead of back: ${how}`, user: 'the support leans sideways instead of back' });
    else if (asked >= 3 && lean.front !== undefined) faults.unshift({ fix: `a plate leans ${n0(lean.front)} degrees to the FRONT instead of back: ${how}`, user: 'the support leans to the front instead of back' });
  }
  // A small model draws the phone itself as a part: then there is no room for the real one.
  const real3 = ask.size.every((v) => v > 0) ? [...ask.size].sort((a, c) => a - c) : undefined;
  const itself = faults.length && real3 ? boxes.find((p) => [0, 1, 2].map((k) => p.max[k] - p.min[k]).sort((a, c) => a - c).every((v, k) => Math.abs(v - real3[k]) <= Math.max(0.3, real3[k] * 0.02))) : undefined;
  if (itself) faults.unshift({ fix: `${itself.name} is the ${ask.name} itself: leave that part out, only make what holds it`, user: `the ${ask.name} itself is drawn in the model, so there is no room for the real one` });
  const s = b.seats[0];
  const at = toWorld([s.x, s.y, s.z], b.f.tilt).map((v) => Math.round(v * 10) / 10 || 0) as V3;
  if (b.f.runs[2]) at[2] = 0;
  const cross = ask.size.filter((v, k) => v > 0 && (k < 2 || b.f.runs[0] || b.f.runs[1])).map(n0).join(' x ');
  const line = `${ask.name} ${cross}${b.seats.length > 1 ? ` (${b.seats.length} places)` : ''}: ${b.facts.join('; ')}: ${faults.length ? 'NOT RIGHT' : 'fits'}${b.moved && !faults.length && places.length ? ` (its place is ${point(at)}, not where you put it)` : ''}`;
  const back = /back support reaches (\d+) %/.exec(b.facts.join('; '))?.[1];
  return { name: ask.name, size: ask.size, ok: !faults.length, at, tilt: b.f.tilt, line, faults, ...(back && { back: Number(back) }) };
}

/** The triangles without the objects of their own (a lid drawn above its box is not in the way). */
export function withoutParts(tris: Float32Array, apart: readonly NamedBox[]): Float32Array {
  if (!apart.length) return tris;
  const keep: number[] = [];
  for (let i = 0; i + 8 < tris.length; i += 9) {
    const inOne = apart.some((b) => [0, 3, 6].every((c) => [0, 1, 2].every((k) => tris[i + c + k] >= b.min[k] - 0.02 && tris[i + c + k] <= b.max[k] + 0.02)));
    if (!inOne) for (let k = 0; k < 9; k++) keep.push(tris[i + k]);
  }
  return keep.length ? Float32Array.from(keep) : tris;
}
