// R172: is a 3D model really in one piece? Sculta reports every part "watertight", but a figure of closed shapes that
// hang loose in the air is watertight too (it was called "fit for 3D printing"). Code measures the made STL itself, so
// it works for every route (blocks and scripts the AI writes): triangles → closed shells → shells that touch, cross or
// sit inside each other are one piece. A piece that does not reach the ground of the model floats.
import { bounds, type V3 } from '@hivemind/shared';

export interface Box3 {
  min: readonly number[];
  max: readonly number[];
}
export interface NamedBox extends Box3 {
  name: string;
}
export interface LoosePiece {
  /** "left_arm", or "a piece of nidoking". */
  name: string;
  min: V3;
  max: V3;
  /** The nearest other piece: how far, and the move that makes it touch. */
  gap?: number;
  move?: V3;
}
export interface Pieces {
  /** How many loose pieces the model has (1 = all attached). */
  count: number;
  /** Pieces that hang in the air and were not declared as their own object. */
  floating: LoosePiece[];
  /** Declared as their own object (a lid), but drawn in the air. */
  apart: number;
}

export const MAX_PIECE_TRIS = 400_000;
const BUDGET_MS = 10_000;

type Tri = readonly [V3, V3, V3];
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a: V3, b: V3, k: number): V3 => [a[0] + b[0] * k, a[1] + b[1] * k, a[2] + b[2] * k];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);

const onSegment = (p: V3, a: V3, b: V3): V3 => {
  const d = sub(b, a);
  const l = dot(d, d);
  return l > 0 ? add(a, d, clamp01(dot(sub(p, a), d) / l)) : a;
};
/** The point of a triangle nearest to p. */
function onTriangle(p: V3, [a, b, c]: Tri): V3 {
  const n = cross(sub(b, a), sub(c, a));
  const l = dot(n, n);
  if (l > 0) {
    const q = add(p, n, -dot(sub(p, a), n) / l);
    if (dot(cross(sub(b, a), sub(q, a)), n) >= 0 && dot(cross(sub(c, b), sub(q, b)), n) >= 0 && dot(cross(sub(a, c), sub(q, c)), n) >= 0) return q;
  }
  let best = a;
  let bd = Infinity;
  for (const q of [onSegment(p, a, b), onSegment(p, b, c), onSegment(p, c, a)]) {
    const v = sub(p, q);
    const d = dot(v, v);
    if (d < bd) [best, bd] = [q, d];
  }
  return best;
}
/** Squared distance of two segments. */
function segSeg(p1: V3, q1: V3, p2: V3, q2: V3): number {
  const d1 = sub(q1, p1);
  const d2 = sub(q2, p2);
  const r = sub(p1, p2);
  const a = dot(d1, d1);
  const e = dot(d2, d2);
  const f = dot(d2, r);
  let s = 0;
  let t = 0;
  if (a <= 1e-18) t = e > 1e-18 ? clamp01(f / e) : 0;
  else {
    const c = dot(d1, r);
    if (e <= 1e-18) s = clamp01(-c / a);
    else {
      const b = dot(d1, d2);
      const den = a * e - b * b;
      s = den > 1e-18 ? clamp01((b * f - c * e) / den) : 0;
      t = (b * s + f) / e;
      if (t < 0) [t, s] = [0, clamp01(-c / a)];
      else if (t > 1) [t, s] = [1, clamp01((b - c) / a)];
    }
  }
  const v = sub(add(p1, d1, s), add(p2, d2, t));
  return dot(v, v);
}
/** Does the segment pq go through the triangle? */
function pierces(p: V3, q: V3, [a, b, c]: Tri): boolean {
  const n = cross(sub(b, a), sub(c, a));
  const dp = dot(sub(p, a), n);
  const dq = dot(sub(q, a), n);
  if (dp * dq > 0 || dp === dq) return false;
  const x = add(p, sub(q, p), dp / (dp - dq));
  return dot(cross(sub(b, a), sub(x, a)), n) >= 0 && dot(cross(sub(c, b), sub(x, b)), n) >= 0 && dot(cross(sub(a, c), sub(x, c)), n) >= 0;
}
/** Are two triangles within tol of each other (or crossing)? */
function trisTouch(s: Tri, t: Tri, tol: number): boolean {
  const tt = tol * tol;
  for (let i = 0; i < 3; i++) {
    if (pierces(s[i], s[(i + 1) % 3], t) || pierces(t[i], t[(i + 1) % 3], s)) return true;
    const u = sub(s[i], onTriangle(s[i], t));
    const v = sub(t[i], onTriangle(t[i], s));
    if (dot(u, u) <= tt || dot(v, v) <= tt) return true;
    for (let j = 0; j < 3; j++) if (segSeg(s[i], s[(i + 1) % 3], t[j], t[(j + 1) % 3]) <= tt) return true;
  }
  return false;
}

interface Shell {
  tris: number[];
  min: V3;
  max: V3;
  /** Signed: a hollow inside (a cavity) is negative. */
  volume: number;
}

const boxGap = (a: Box3, b: Box3) => Math.max(...[0, 1, 2].map((k) => Math.max(a.min[k] - b.max[k], b.min[k] - a.max[k])));
const boxVol = (b: Box3) => [0, 1, 2].reduce((v, k) => v * Math.max(1e-6, b.max[k] - b.min[k]), 1);
/** How much two boxes are the same box (0..1). */
function sameBox(a: Box3, b: Box3): number {
  const both = [0, 1, 2].reduce((v, k) => v * Math.max(0, Math.min(a.max[k], b.max[k]) - Math.max(a.min[k], b.min[k])), 1);
  return both / (boxVol(a) + boxVol(b) - both || 1);
}

/** Distances this small still print as one piece. */
export const touchTolerance = (diag: number) => Math.max(diag * 0.0005, Math.min(0.2, diag * 0.002));

/**
 * The pieces of a model (triangles in mm, Z-up). `parts` are the exported parts, `blocks` the single blocks inside them
 * (only for a better name). Undefined: not measured (no mesh, far too many triangles, or out of time): say nothing then.
 */
export function modelPieces(pos: Float32Array | undefined, o: { parts?: readonly NamedBox[]; blocks?: readonly NamedBox[]; separate?: readonly string[] } = {}): Pieces | undefined {
  const n = Math.floor((pos?.length ?? 0) / 9);
  if (!pos || !n || n > MAX_PIECE_TRIS) return undefined;
  const until = Date.now() + BUDGET_MS;
  const all = bounds(pos);
  const diag = Math.hypot(...sub(all.max, all.min));
  if (!Number.isFinite(diag) || diag <= 0) return undefined;
  const tol = touchTolerance(diag);
  const tri = (t: number): Tri => [0, 3, 6].map((k) => [pos[t * 9 + k], pos[t * 9 + k + 1], pos[t * 9 + k + 2]] as V3) as unknown as Tri;

  // 1. Triangles that share a corner are one shell.
  const step = Math.max(diag * 1e-6, 1e-5);
  const corner = new Map<string, number>();
  const up = Array.from({ length: n }, (_, i) => i);
  const root = (a: number[], i: number) => {
    while (a[i] !== i) i = a[i] = a[a[i]];
    return i;
  };
  for (let t = 0; t < n; t++)
    for (let k = 0; k < 9; k += 3) {
      const key = `${Math.round(pos[t * 9 + k] / step)},${Math.round(pos[t * 9 + k + 1] / step)},${Math.round(pos[t * 9 + k + 2] / step)}`;
      const first = corner.get(key);
      if (first === undefined) corner.set(key, t);
      else up[root(up, t)] = root(up, first);
    }
  const byRoot = new Map<number, Shell>();
  for (let t = 0; t < n; t++) {
    const r = root(up, t);
    let s = byRoot.get(r);
    if (!s) byRoot.set(r, (s = { tris: [], min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity], volume: 0 }));
    s.tris.push(t);
    const [a, b, c] = tri(t);
    for (const p of [a, b, c])
      for (let k = 0; k < 3; k++) {
        if (p[k] < s.min[k]) s.min[k] = p[k];
        if (p[k] > s.max[k]) s.max[k] = p[k];
      }
    s.volume += dot(sub(a, all.min), cross(sub(b, all.min), sub(c, all.min))) / 6;
  }
  const shells = [...byRoot.values()];
  const join = shells.map((_, i) => i);
  const unite = (i: number, j: number) => void (join[root(join, i)] = root(join, j));

  // 2. Shells whose surfaces touch or cross are one piece.
  const boxed = (s: Shell, zone: Box3) =>
    s.tris
      .map((t) => {
        const T = tri(t);
        return { T, min: [0, 1, 2].map((k) => Math.min(T[0][k], T[1][k], T[2][k])), max: [0, 1, 2].map((k) => Math.max(T[0][k], T[1][k], T[2][k])) };
      })
      .filter((x) => boxGap(x, zone) <= tol)
      .sort((x, y) => x.min[0] - y.min[0]);
  for (let i = 0; i < shells.length; i++)
    for (let j = i + 1; j < shells.length; j++) {
      if (root(join, i) === root(join, j) || boxGap(shells[i], shells[j]) > tol) continue;
      if (Date.now() > until) return undefined;
      const A = boxed(shells[i], shells[j]);
      // R325: in slabs along z: a figure with seven sockets took 4.5 s, so its pieces were "not checked".
      const slab = (z: number) => Math.floor(((z - all.min[2]) / diag) * 256);
      const B = new Map<number, ReturnType<typeof boxed>>();
      for (const b of boxed(shells[j], shells[i])) for (let z = slab(b.min[2] - tol); z <= slab(b.max[2] + tol); z++) B.get(z)?.push(b) ?? B.set(z, [b]);
      let hit = false;
      for (let a = 0; a < A.length && !hit; a++) {
        if (a % 64 === 0 && Date.now() > until) return undefined;
        for (let z = slab(A[a].min[2]); z <= slab(A[a].max[2]) && !hit; z++)
          for (const b of B.get(z) ?? []) {
            if (b.min[0] > A[a].max[0] + tol) break;
            if (boxGap(A[a], b) <= tol && trisTouch(A[a].T, b.T, tol)) {
              hit = true;
              break;
            }
          }
      }
      if (hit) unite(i, j);
    }

  // 3. A shell in the MATERIAL of another is part of it; one in a hollow of it (a ball in a rattle) is loose.
  const around = (p: V3, s: Shell) => {
    // A slightly slanted ray, so it does not run along edges.
    const q = add(p, [1, 0.0137, 0.0071], diag * 3);
    let hits = 0;
    for (const t of s.tris) if (pierces(p, q, tri(t))) hits++;
    return hits % 2 === 1;
  };
  for (let i = 0; i < shells.length; i++) {
    const p = tri(shells[i].tris[0])[0];
    const outer = shells
      .map((s, j) => ({ s, j }))
      .filter(({ s, j }) => j !== i && root(join, j) !== root(join, i) && [0, 1, 2].every((k) => p[k] >= s.min[k] && p[k] <= s.max[k]) && around(p, s))
      .sort((x, y) => Math.abs(x.s.volume) - Math.abs(y.s.volume));
    if (Date.now() > until) return undefined;
    if (!outer.length) continue;
    const solid = outer.find((x) => x.s.volume > 0);
    if (!solid) continue;
    if (shells[i].volume < 0 || outer.reduce((d, x) => d + Math.sign(x.s.volume), 0) > 0) unite(i, solid.j);
  }

  // 4. The pieces, biggest first; the ones that do not reach the ground hang in the air.
  const groups = new Map<number, Shell>();
  shells.forEach((s, i) => {
    const r = root(join, i);
    const g = groups.get(r);
    if (!g) groups.set(r, { tris: [...s.tris], min: [...s.min], max: [...s.max], volume: s.volume });
    else {
      for (const t of s.tris) g.tris.push(t);
      g.volume += s.volume;
      for (let k = 0; k < 3; k++) {
        g.min[k] = Math.min(g.min[k], s.min[k]);
        g.max[k] = Math.max(g.max[k], s.max[k]);
      }
    }
  });
  const pieces = [...groups.values()].sort((a, b) => b.volume - a.volume);
  if (pieces.length === 1) return { count: 1, floating: [], apart: 0 };
  const holds = (b: Box3, g: Box3) => [0, 1, 2].every((k) => g.min[k] >= b.min[k] - tol && g.max[k] <= b.max[k] + tol);
  const parts = o.parts ?? [];
  const partOf = (g: Shell) => parts.filter((p) => holds(p, g)).sort((a, b) => boxVol(a) - boxVol(b))[0];
  // One declared name is ONE object: only its biggest piece may stand alone.
  const declared = new Set<string>();
  const floating: LoosePiece[] = [];
  let apart = 0;
  for (const g of pieces) {
    const part = partOf(g);
    const own = !!part && !!o.separate?.includes(part.name) && !declared.has(part.name);
    if (own) declared.add(part.name);
    if (g.min[2] <= all.min[2] + tol) continue;
    if (own) {
      apart++;
      continue;
    }
    const like = [...(o.blocks ?? []), ...parts].map((b) => ({ b, q: sameBox(b, g) })).sort((x, y) => y.q - x.q)[0];
    const near = floating.length < 8 ? nearest(g, pieces.filter((x) => x !== g), tri) : {};
    floating.push({ name: like && like.q > 0.6 ? like.b.name : part ? `a piece of ${part.name}` : 'a piece', min: g.min, max: g.max, ...near });
  }
  return { count: pieces.length, floating, apart };
}

const MAX_NEAR = 150;

/** About how far a piece is from the other pieces, and which way (corner to surface, both ways; only the triangles closest to the other piece). */
function nearest(g: Shell, others: readonly Shell[], tri: (t: number) => Tri): { gap?: number; move?: V3 } {
  let best: V3 | undefined;
  let d = Infinity;
  const closest = (s: Shell, to: Box3) =>
    s.tris
      .map((t) => {
        const T = tri(t);
        return { T, d: Math.hypot(...[0, 1, 2].map((k) => Math.max(0, Math.min(T[0][k], T[1][k], T[2][k]) - to.max[k], to.min[k] - Math.max(T[0][k], T[1][k], T[2][k])))) };
      })
      .sort((a, b) => a.d - b.d)
      .slice(0, MAX_NEAR)
      .map((x) => x.T);
  for (const o of [...others].sort((a, b) => boxGap(g, a) - boxGap(g, b)).slice(0, 4)) {
    if (boxGap(g, o) >= Math.sqrt(d)) continue;
    const mine = closest(g, o);
    const theirs = closest(o, g);
    for (const [from, to, way] of [
      [mine, theirs, 1],
      [theirs, mine, -1],
    ] as const)
      for (const s of from)
        for (const p of s)
          for (const t of to) {
            const v = sub(onTriangle(p, t), p);
            const l = dot(v, v);
            if (l < d) [best, d] = [[v[0] * way, v[1] * way, v[2] * way], l];
          }
  }
  return best ? { gap: Math.sqrt(d), move: best } : {};
}

/** R287: is every edge of this mesh shared (triangles in mm)? Then the skin has no hole, also with shells that lie in each other. */
export function closedMesh(pos: Float32Array | undefined): boolean | undefined {
  const n = Math.floor((pos?.length ?? 0) / 9);
  if (!pos || !n || n > MAX_PIECE_TRIS) return undefined;
  const ids = new Map<string, number>();
  const id = (i: number) => {
    const k = `${pos[i]},${pos[i + 1]},${pos[i + 2]}`;
    let v = ids.get(k);
    if (v === undefined) ids.set(k, (v = ids.size));
    return v;
  };
  const odd = new Set<number>();
  for (let t = 0; t < n; t++) {
    const c = [id(t * 9), id(t * 9 + 3), id(t * 9 + 6)];
    if (c[0] === c[1] || c[1] === c[2] || c[2] === c[0]) continue;
    for (let k = 0; k < 3; k++) {
      const [a, b] = [c[k], c[(k + 1) % 3]];
      const e = Math.min(a, b) * 2 ** 26 + Math.max(a, b);
      if (!odd.delete(e)) odd.add(e);
    }
  }
  return !odd.size;
}

/** Objects a script declares as their own ("# separate: lid, base"): stays in the script, so a later version keeps it. */
/** The limbs that joint(part, "arm", …) cuts loose: they belong apart, their joint holds them. */
export const jointed = (script: string): string[] => [...script.replace(/#[^\n]*/g, '').matchAll(/\bjoint\(\s*\w+\s*,\s*["']?([\w ]+)/g)].map((m) => m[1].trim().replace(/ /g, '_')).flatMap((n) => [n, `${n}_pin`]);
export const separateIn = (script: string): string[] => [...jointed(script), ...[...script.matchAll(/^[^\n#]*#\s*separate\s*:\s*([^\n]*)/gim)].flatMap((m) => m[1].split(/[\s,;]+/)).filter((x) => /^\w+$/.test(x))];

/** One line per floating piece for the agent, in the script's unit. */
export function floatLines(list: readonly LoosePiece[], unit: string, perUnit: number): string[] {
  const r = (x: number) => String(Math.round((x / perUnit) * 10) / 10 || 0);
  const v = (x: readonly number[]) => `(${x.map(r).join(', ')})`;
  return [
    ...list.slice(0, 8).map((p) => `${p.name}, from ${v(p.min)} to ${v(p.max)}, hangs loose in the air${p.gap !== undefined && p.move ? `: about ${r(p.gap)} ${unit} from the nearest piece; moving it by about ${v(p.move)} makes it touch, go a little further so it sinks in` : ''}`),
    ...(list.length > 8 ? [`and ${list.length - 8} more loose pieces`] : []),
  ];
}
