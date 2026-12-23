// R159: plain mesh geometry for painting marks on a 3D model and checking them after a change. No three.js, only
// arrays, so the web viewer and the server use the same code, and it has real unit tests (web/src/chat/meshGeom.test.ts).
// Coordinates of the MODEL are Z-up, millimetres, front = -Y (the side Sculta's front view looks at).
export type V3 = [number, number, number];

const sub = (a: ArrayLike<number>, i: number, b: ArrayLike<number>, j: number): V3 => [a[i] - b[j], a[i + 1] - b[j + 1], a[i + 2] - b[j + 2]];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const len = (a: V3) => Math.hypot(a[0], a[1], a[2]);

/** The box around xyz triples. */
export function bounds(pos: ArrayLike<number>): { min: V3; max: V3 } {
  const min: V3 = [Infinity, Infinity, Infinity];
  const max: V3 = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i + 2 < pos.length; i += 3)
    for (let k = 0; k < 3; k++) {
      const v = pos[i + k];
      if (v < min[k]) min[k] = v;
      if (v > max[k]) max[k] = v;
    }
  return { min, max };
}
const diagOf = (b: { min: readonly number[]; max: readonly number[] }) => (Number.isFinite(b.min[0]) ? Math.hypot(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]) : 0);

/**
 * Weld: an STL repeats every corner per triangle, so nothing is shared. Vertices at the same place (within a tiny
 * distance) get the same number. Returns the welded number of every vertex.
 */
export function weld(pos: ArrayLike<number>, eps?: number): { id: Uint32Array; count: number } {
  const n = Math.floor(pos.length / 3);
  const q = eps ?? Math.max(diagOf(bounds(pos)) * 1e-7, 1e-12);
  const seen = new Map<string, number>();
  const id = new Uint32Array(n);
  let count = 0;
  for (let v = 0; v < n; v++) {
    const key = `${Math.round(pos[v * 3] / q)},${Math.round(pos[v * 3 + 1] / q)},${Math.round(pos[v * 3 + 2] / q)}`;
    let k = seen.get(key);
    if (k === undefined) {
      k = count++;
      seen.set(key, k);
    }
    id[v] = k;
  }
  return { id, count };
}

/** Unit normal and area of every triangle (a degenerate one: normal 0,0,0). */
export function faceNormals(pos: ArrayLike<number>, idx: ArrayLike<number>): { normal: Float32Array; area: Float32Array } {
  const t = Math.floor(idx.length / 3);
  const normal = new Float32Array(t * 3);
  const area = new Float32Array(t);
  for (let f = 0; f < t; f++) {
    const a = idx[f * 3] * 3;
    const n = cross(sub(pos, idx[f * 3 + 1] * 3, pos, a), sub(pos, idx[f * 3 + 2] * 3, pos, a));
    const l = len(n);
    area[f] = l / 2;
    if (l > 0) normal.set([n[0] / l, n[1] / l, n[2] / l], f * 3);
  }
  return { normal, area };
}

/** A compressed list: the items of entry i are list[start[i] .. start[i+1]). */
export interface Csr {
  start: Uint32Array;
  list: Uint32Array;
}

function csr(n: number, pairs: (push: (i: number, v: number) => void) => void): Csr {
  const counts = new Uint32Array(n + 1);
  pairs((i) => counts[i + 1]++);
  for (let i = 0; i < n; i++) counts[i + 1] += counts[i];
  const list = new Uint32Array(counts[n]);
  const fill = counts.slice(0, n);
  pairs((i, v) => (list[fill[i]++] = v));
  return { start: counts, list };
}

/** The triangles that share an EDGE with each triangle (welded vertex numbers; a non-manifold edge counts too). */
export function edgeNeighbours(wid: ArrayLike<number>, idx: ArrayLike<number>, vertexCount: number): Csr {
  const t = Math.floor(idx.length / 3);
  const edges = new Map<number, number[]>();
  for (let f = 0; f < t; f++)
    for (let e = 0; e < 3; e++) {
      const a = wid[idx[f * 3 + e]];
      const b = wid[idx[f * 3 + ((e + 1) % 3)]];
      if (a === b) continue;
      const key = a < b ? a * vertexCount + b : b * vertexCount + a;
      const l = edges.get(key);
      if (l) l.push(f);
      else edges.set(key, [f]);
    }
  return csr(t, (push) => {
    for (const l of edges.values()) for (const f of l) for (const g of l) if (f !== g) push(f, g);
  });
}

/** A mesh ready to fill: welded, with normals, areas and edge neighbours. */
export interface FillMesh {
  normal: Float32Array;
  area: Float32Array;
  nb: Csr;
}

export function fillMesh(pos: ArrayLike<number>, idx: ArrayLike<number>): FillMesh {
  const w = weld(pos);
  return { ...faceNormals(pos, idx), nb: edgeNeighbours(w.id, idx, w.count) };
}

/**
 * Fill: the clicked surface. From the start triangle over neighbouring triangles while the angle between two
 * neighbours stays under maxDeg (so one side of a box, or the whole round wall of a cylinder), never round a sharp edge.
 * A degenerate sliver passes the normal it was entered with on (it never opens a way round an edge by itself).
 */
export function floodFill(m: FillMesh, start: number, maxDeg = 30): Uint32Array {
  const t = m.area.length;
  if (start < 0 || start >= t) return new Uint32Array(0);
  const cos = Math.cos((maxDeg * Math.PI) / 180);
  const inSet = new Uint8Array(t);
  const out: number[] = [start];
  inSet[start] = 1;
  // [triangle, the triangle whose normal it carries]
  const queue: number[] = [start, start];
  for (let h = 0; h < queue.length; h += 2) {
    const f = queue[h];
    const ref = queue[h + 1];
    for (let k = m.nb.start[f]; k < m.nb.start[f + 1]; k++) {
      const g = m.nb.list[k];
      if (inSet[g]) continue;
      const degenerate = m.area[g] === 0 || (m.normal[g * 3] === 0 && m.normal[g * 3 + 1] === 0 && m.normal[g * 3 + 2] === 0);
      if (!degenerate) {
        const c = m.normal[ref * 3] * m.normal[g * 3] + m.normal[ref * 3 + 1] * m.normal[g * 3 + 1] + m.normal[ref * 3 + 2] * m.normal[g * 3 + 2];
        if (c < cos) continue;
      }
      inSet[g] = 1;
      out.push(g);
      queue.push(g, degenerate ? ref : g);
    }
  }
  return Uint32Array.from(out);
}

/** A finer copy of a mesh to paint on: three corners per triangle (xyz, normals), and the original triangle of each. */
export interface FineMesh {
  count: number;
  pos: Float32Array;
  nrm: Float32Array;
  src: Uint32Array;
}

/**
 * The finer copy: a triangle whose longest edge is longer than `target` is cut in two at that edge's middle, again
 * until it is small enough (so a flat side of 2 triangles gets small ones, and an already fine part stays as it is).
 * Never more than maxTris triangles: the target grows to fit. The original mesh is not changed.
 */
export function subdivide(pos: ArrayLike<number>, idx: ArrayLike<number>, o: { target: number; maxTris: number; nrm?: ArrayLike<number> }): FineMesh {
  const t0 = Math.floor(idx.length / 3);
  const { area, normal } = faceNormals(pos, idx);
  let target = Math.max(o.target, 1e-12);
  // Grow the target until the estimate fits (about 0.3 t² of area per small triangle).
  for (let i = 0; i < 80; i++) {
    let est = 0;
    for (let f = 0; f < t0; f++) est += Math.max(1, area[f] / (0.3 * target * target));
    if (est <= o.maxTris * 0.85) break;
    target *= 1.15;
  }
  const cap = Math.max(o.maxTris, t0);
  let P = new Float32Array(Math.min(cap, Math.max(t0 * 4, 1024)) * 9);
  let N = new Float32Array(P.length);
  let S = new Uint32Array(P.length / 9);
  const grow = (need: number) => {
    if (need * 9 <= P.length) return;
    const size = Math.min(cap, Math.max(need, (P.length / 9) * 2));
    const p2 = new Float32Array(size * 9);
    p2.set(P);
    const n2 = new Float32Array(size * 9);
    n2.set(N);
    const s2 = new Uint32Array(size);
    s2.set(S);
    [P, N, S] = [p2, n2, s2];
  };
  grow(t0);
  for (let f = 0; f < t0; f++) {
    for (let c = 0; c < 3; c++) {
      const v = idx[f * 3 + c];
      for (let k = 0; k < 3; k++) {
        P[f * 9 + c * 3 + k] = pos[v * 3 + k];
        N[f * 9 + c * 3 + k] = o.nrm ? o.nrm[v * 3 + k] : normal[f * 3 + k];
      }
    }
    S[f] = f;
  }
  let count = t0;
  const t2 = target * target;
  const e2 = (i: number, a: number, b: number) => {
    const x = P[i + a * 3] - P[i + b * 3];
    const y = P[i + a * 3 + 1] - P[i + b * 3 + 1];
    const z = P[i + a * 3 + 2] - P[i + b * 3 + 2];
    return x * x + y * y + z * z;
  };
  const mid = new Float32Array(3);
  const mn = new Float32Array(3);
  for (let f = 0; f < count; f++) {
    while (count < cap) {
      const i = f * 9;
      const l0 = e2(i, 0, 1);
      const l1 = e2(i, 1, 2);
      const l2 = e2(i, 2, 0);
      const m = Math.max(l0, l1, l2);
      if (m <= t2) break;
      // Corners a, b of the longest edge and c the other one.
      const [a, b, c] = m === l0 ? [0, 1, 2] : m === l1 ? [1, 2, 0] : [2, 0, 1];
      grow(count + 1);
      const j = count * 9;
      for (let k = 0; k < 3; k++) {
        mid[k] = (P[i + a * 3 + k] + P[i + b * 3 + k]) / 2;
        mn[k] = N[i + a * 3 + k] + N[i + b * 3 + k];
      }
      const ml = Math.hypot(mn[0], mn[1], mn[2]) || 1;
      for (let k = 0; k < 3; k++) mn[k] /= ml;
      // New triangle: mid, b, c (the winding a → b → c stays).
      P.set(mid, j);
      N.set(mn, j);
      P.copyWithin(j + 3, i + b * 3, i + b * 3 + 3);
      N.copyWithin(j + 3, i + b * 3, i + b * 3 + 3);
      P.copyWithin(j + 6, i + c * 3, i + c * 3 + 3);
      N.copyWithin(j + 6, i + c * 3, i + c * 3 + 3);
      S[count] = S[f];
      count++;
      // This triangle becomes a, mid, c.
      P.set(mid, i + b * 3);
      N.set(mn, i + b * 3);
    }
  }
  return { count, pos: P.slice(0, count * 9), nrm: N.slice(0, count * 9), src: S.slice(0, count) };
}

/** The triangles that share a corner with each corner of a fine mesh (for the brush and the regions). */
export interface FineAdjacency {
  /** Welded number of every corner (3 per triangle). */
  corner: Uint32Array;
  /** Per welded vertex: the triangles at it. */
  vt: Csr;
}

export function fineAdjacency(fine: FineMesh): FineAdjacency {
  const w = weld(fine.pos);
  const vt = csr(w.count, (push) => {
    for (let c = 0; c < fine.count * 3; c++) push(w.id[c], Math.floor(c / 3));
  });
  return { corner: w.id, vt };
}

const centroid = (pos: ArrayLike<number>, f: number): V3 => [
  (pos[f * 9] + pos[f * 9 + 3] + pos[f * 9 + 6]) / 3,
  (pos[f * 9 + 1] + pos[f * 9 + 4] + pos[f * 9 + 7]) / 3,
  (pos[f * 9 + 2] + pos[f * 9 + 5] + pos[f * 9 + 8]) / 3,
];
/** Face normal (not unit: its length is twice the area) of triangle f of a 9-numbers-per-triangle array. */
const faceN = (pos: ArrayLike<number>, f: number): V3 => cross(sub(pos, f * 9 + 3, pos, f * 9), sub(pos, f * 9 + 6, pos, f * 9));

/** The triangles touching triangle f (sharing a corner). */
function* around(adj: FineAdjacency, f: number): Generator<number> {
  for (let c = 0; c < 3; c++) {
    const v = adj.corner[f * 3 + c];
    for (let k = adj.vt.start[v]; k < adj.vt.start[v + 1]; k++) yield adj.vt.list[k];
  }
}

/**
 * The brush: a round spot of the surface around `center`, grown over the surface from the triangle that was hit (so
 * it never jumps to another part that is merely near), only triangles that face the eye (never through to the hidden
 * back side). The hit triangle always counts.
 */
export function brushSpot(fine: FineMesh, adj: FineAdjacency, start: number, center: readonly number[], radius: number, eye?: readonly number[]): number[] {
  if (start < 0 || start >= fine.count) return [];
  const r2 = radius * radius;
  const seen = new Set<number>([start]);
  const out = [start];
  for (let h = 0; h < out.length; h++)
    for (const g of around(adj, out[h])) {
      if (seen.has(g)) continue;
      seen.add(g);
      const c = centroid(fine.pos, g);
      const d: V3 = [c[0] - center[0], c[1] - center[1], c[2] - center[2]];
      if (dot(d, d) > r2) continue;
      if (eye) {
        const n = faceN(fine.pos, g);
        if (dot(n, [eye[0] - c[0], eye[1] - c[1], eye[2] - c[2]]) <= 0) continue;
      }
      out.push(g);
    }
  return out;
}

/** The side of the model a normal points to (Z-up, front = -Y). */
export type Side = 'top' | 'bottom' | 'front' | 'back' | 'left' | 'right' | 'inside' | 'slanted' | 'around';
export const SIDES: readonly Side[] = ['top', 'bottom', 'front', 'back', 'left', 'right', 'inside', 'slanted', 'around'];
const SIDE_OF_AXIS: Record<string, Side> = { '+z': 'top', '-z': 'bottom', '-y': 'front', '+y': 'back', '-x': 'left', '+x': 'right' };

/** A normal's side: the axis it is within ~35° of, else "slanted". */
export function sideOfNormal(n: readonly number[]): Side {
  const l = Math.hypot(n[0], n[1], n[2]);
  if (!(l > 0)) return 'slanted';
  let k = 0;
  for (let i = 1; i < 3; i++) if (Math.abs(n[i]) > Math.abs(n[k])) k = i;
  if (Math.abs(n[k]) / l < 0.82) return 'slanted';
  return SIDE_OF_AXIS[`${n[k] > 0 ? '+' : '-'}${'xyz'[k]}`];
}

/** Möller–Trumbore: does the ray from o along d hit triangle i (9 numbers) farther than eps? */
function rayHits(o: V3, d: V3, P: ArrayLike<number>, i: number, eps: number): boolean {
  const e1 = sub(P, i + 3, P, i);
  const e2 = sub(P, i + 6, P, i);
  const p = cross(d, e2);
  const det = dot(e1, p);
  if (Math.abs(det) < 1e-12) return false;
  const inv = 1 / det;
  const s: V3 = [o[0] - P[i], o[1] - P[i + 1], o[2] - P[i + 2]];
  const u = dot(s, p) * inv;
  if (u < 0 || u > 1) return false;
  const q = cross(s, e1);
  const v = dot(d, q) * inv;
  if (v < 0 || u + v > 1) return false;
  return dot(e2, q) * inv > eps;
}

/** One painted region, in model coordinates (Z-up, mm). */
export interface PaintRegion {
  /** 1, 2, … (largest first). */
  n: number;
  /** The paint (1 = red, 2 = green). */
  color: number;
  part?: string;
  side: Side;
  center: V3;
  min: V3;
  max: V3;
  normal: V3;
  area: number;
  /** Its share of that side of the model (0..1); of the whole surface for inside / slanted / around. */
  share: number;
  /** Up to `points` surface points, spread by area (for the check after a change). */
  points: V3[];
}

const round = (x: number, d = 2) => {
  const k = 10 ** d;
  const r = Math.round(x * k) / k;
  return Object.is(r, -0) ? 0 : r;
};
const r3 = (v: readonly number[], d = 2): V3 => [round(v[0], d), round(v[1], d), round(v[2], d)];

/**
 * Painted triangles → regions: every connected group of the same colour. `colors` has one entry per fine triangle (0 =
 * none). `partOf` names the part of an original triangle; `solid` (the original triangles, 9 numbers each) tells an
 * inside surface (a ray along its normal hits the model again). At most maxRegions, the largest first; specks smaller
 * than minShare of the whole surface are dropped.
 */
export function paintRegions(
  fine: FineMesh,
  adj: FineAdjacency,
  colors: Uint8Array,
  o: { partOf?: (src: number) => string | undefined; solid?: Float32Array; maxRegions?: number; points?: number; minShare?: number } = {},
): PaintRegion[] {
  const t = fine.count;
  const areas = new Float32Array(t);
  const sideTotal = new Map<Side, number>();
  let total = 0;
  for (let f = 0; f < t; f++) {
    const n = faceN(fine.pos, f);
    const a = len(n) / 2;
    areas[f] = a;
    total += a;
    const s = sideOfNormal(n);
    sideTotal.set(s, (sideTotal.get(s) ?? 0) + a);
  }
  const seen = new Uint8Array(t);
  const groups: { color: number; tris: number[]; area: number }[] = [];
  for (let f = 0; f < t; f++) {
    if (!colors[f] || seen[f]) continue;
    const color = colors[f];
    const tris = [f];
    seen[f] = 1;
    for (let h = 0; h < tris.length; h++)
      for (const g of around(adj, tris[h]))
        if (!seen[g] && colors[g] === color) {
          seen[g] = 1;
          tris.push(g);
        }
    let area = 0;
    for (const g of tris) area += areas[g];
    groups.push({ color, tris, area });
  }
  const minArea = total * (o.minShare ?? 1e-4);
  const kept = groups
    .filter((g) => g.area > minArea)
    .sort((a, b) => b.area - a.area)
    .slice(0, o.maxRegions ?? 24);
  const want = o.points ?? 60;
  const diag = diagOf(bounds(fine.pos));
  return kept.map((g, i) => {
    const min: V3 = [Infinity, Infinity, Infinity];
    const max: V3 = [-Infinity, -Infinity, -Infinity];
    const c: V3 = [0, 0, 0];
    const nn: V3 = [0, 0, 0];
    const parts = new Map<string, number>();
    for (const f of g.tris) {
      const a = areas[f];
      const ce = centroid(fine.pos, f);
      const n = faceN(fine.pos, f);
      for (let k = 0; k < 3; k++) {
        c[k] += ce[k] * a;
        nn[k] += n[k] / 2;
        for (let v = 0; v < 3; v++) {
          const x = fine.pos[f * 9 + v * 3 + k];
          if (x < min[k]) min[k] = x;
          if (x > max[k]) max[k] = x;
        }
      }
      const p = o.partOf?.(fine.src[f]);
      if (p) parts.set(p, (parts.get(p) ?? 0) + a);
    }
    const area = g.area || 1e-12;
    const center: V3 = [c[0] / area, c[1] / area, c[2] / area];
    // The mean normal: its length says how much the normals agree (a wall painted all round cancels out).
    const mean: V3 = [nn[0] / area, nn[1] / area, nn[2] / area];
    const ml = len(mean);
    // Points spread by area: the triangle where the running area passes (k + ½) / K of the whole.
    const k = Math.min(want, g.tris.length);
    const points: V3[] = [];
    let run = 0;
    let next = 0;
    for (const f of g.tris) {
      run += areas[f];
      while (next < k && run >= ((next + 0.5) / k) * g.area) {
        points.push(r3(centroid(fine.pos, f), 3));
        next++;
      }
    }
    let side: Side = ml < 0.35 ? 'around' : sideOfNormal(mean);
    // Inside: rays along the normals of a few of its triangles hit the model again (the inner wall of a mug).
    if (o.solid?.length) {
      const step = Math.max(1, Math.floor(g.tris.length / 8));
      let tried = 0;
      let hit = 0;
      for (let j = 0; j < g.tris.length && tried < 8; j += step) {
        const f = g.tris[j];
        const n = faceN(fine.pos, f);
        const l = len(n);
        if (!(l > 0)) continue;
        const d: V3 = [n[0] / l, n[1] / l, n[2] / l];
        const ce = centroid(fine.pos, f);
        const from: V3 = [ce[0] + d[0] * diag * 1e-4, ce[1] + d[1] * diag * 1e-4, ce[2] + d[2] * diag * 1e-4];
        tried++;
        for (let s = 0; s + 8 < o.solid.length; s += 9)
          if (rayHits(from, d, o.solid, s, diag * 1e-4)) {
            hit++;
            break;
          }
      }
      if (tried && hit / tried >= 0.5) side = 'inside';
    }
    const base = side === 'inside' || side === 'slanted' || side === 'around' ? total : sideTotal.get(side) ?? total;
    const part = [...parts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    return {
      n: i + 1,
      color: g.color,
      ...(part && { part }),
      side,
      center: r3(center),
      min: r3(min),
      max: r3(max),
      normal: ml > 0 ? r3([mean[0] / ml, mean[1] / ml, mean[2] / ml], 3) : [0, 0, 0],
      area: round(g.area),
      share: base > 0 ? Math.min(1, round(g.area / base, 3)) : 0,
      points,
    };
  });
}

// ---- Axes and units ------------------------------------------------------------------------------------------------

/** How a loaded file maps to the model's coordinates: which axis is up in the FILE, and the factor to mm. */
export interface AxisFit {
  up: 'z' | 'y';
  scale: number;
}

/**
 * File → model (Z-up, mm). glTF is Y-up (+Y up, +Z towards the viewer = the model's front, -Y), so its (x, y, z) is
 * the model's (x, -z, y).
 */
export const toModel = (p: readonly number[], f: AxisFit): V3 => (f.up === 'y' ? [p[0] * f.scale, -p[2] * f.scale, p[1] * f.scale] : [p[0] * f.scale, p[1] * f.scale, p[2] * f.scale]);

/** The box of a file box after toModel (a turn swaps and mirrors axes, so min and max are taken again). */
export function boxToModel(b: { min: readonly number[]; max: readonly number[] }, f: AxisFit): { min: V3; max: V3 } {
  const a = toModel(b.min, f);
  const c = toModel(b.max, f);
  return { min: [Math.min(a[0], c[0]), Math.min(a[1], c[1]), Math.min(a[2], c[2])], max: [Math.max(a[0], c[0]), Math.max(a[1], c[1]), Math.max(a[2], c[2])] };
}

const SCALES = [1, 1000, 10, 25.4, 304.8, 0.001];
/** The format's own convention: glTF and OBJ Y-up, STL and 3MF Z-up. */
export const defaultUp = (format: string): 'y' | 'z' => (/^(glb|gltf|obj)$/i.test(format) ? 'y' : 'z');

const triple = (v: unknown): v is readonly number[] => Array.isArray(v) && v.length >= 3 && v.slice(0, 3).every((x) => typeof x === 'number' && Number.isFinite(x));

/**
 * Which axis is up and how big a unit is, CHECKED against what is known: the card's box (min/max in mm, from Sculta's
 * own report) or at least its size (W × D × H mm). An asymmetrical box decides the direction too. Without a card: the
 * format's convention, and metres for a small glTF (its unit is the metre).
 */
export function fitAxes(loaded: { min: readonly number[]; max: readonly number[] }, format: string, card?: { size?: readonly number[]; min?: readonly number[]; max?: readonly number[] }): AxisFit {
  const def = defaultUp(format);
  const ups: ('y' | 'z')[] = def === 'y' ? ['y', 'z'] : ['z', 'y'];
  const box = card && triple(card.min) && triple(card.max) ? { min: card.min, max: card.max } : undefined;
  const size = box ? [0, 1, 2].map((i) => box.max[i] - box.min[i]) : card && triple(card.size) && card.size.some((x) => x > 0) ? card.size.slice(0, 3) : undefined;
  if (size) {
    const unit = Math.hypot(size[0], size[1], size[2]) || 1;
    let best: { f: AxisFit; err: number } | undefined;
    for (const up of ups)
      for (const scale of SCALES) {
        const b = boxToModel(loaded, { up, scale });
        let err = 0;
        for (let i = 0; i < 3; i++) {
          err += Math.abs(b.max[i] - b.min[i] - size[i]);
          if (box) err += Math.abs(b.min[i] - box.min[i]) + Math.abs(b.max[i] - box.max[i]);
        }
        err /= unit;
        if (!best || err < best.err - 1e-3) best = { f: { up, scale }, err };
      }
    if (best) return best.f;
  }
  const d = diagOf(loaded);
  return { up: def, scale: /^(glb|gltf)$/i.test(format) && d > 0 && d < 5 ? 1000 : 1 };
}

// ---- Distance to a surface (the check after a change) ------------------------------------------------------------

/** Triangles of an STL file (binary or ASCII), 9 numbers each; undefined when it is no STL. */
export function stlTriangles(b: Uint8Array): Float32Array | undefined {
  if (b.length >= 84) {
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const n = dv.getUint32(80, true);
    if (84 + 50 * n === b.length) {
      const out = new Float32Array(n * 9);
      for (let t = 0; t < n; t++) for (let k = 0; k < 9; k++) out[t * 9 + k] = dv.getFloat32(84 + t * 50 + 12 + k * 4, true);
      return out;
    }
  }
  let s = '';
  for (let i = 0; i < b.length; i += 32768) s += String.fromCharCode(...b.subarray(i, i + 32768));
  if (!/^\s*solid\b/i.test(s)) return undefined;
  const nums: number[] = [];
  for (const m of s.matchAll(/vertex\s+([-+]?[\d.]+(?:e[-+]?\d+)?)\s+([-+]?[\d.]+(?:e[-+]?\d+)?)\s+([-+]?[\d.]+(?:e[-+]?\d+)?)/gi)) nums.push(Number(m[1]), Number(m[2]), Number(m[3]));
  const t = Math.floor(nums.length / 9);
  return t ? Float32Array.from(nums.slice(0, t * 9)) : undefined;
}

/** Triangles sorted into a grid of cubes, for "the nearest surface within r". */
export interface TriGrid {
  tris: Float32Array;
  cell: number;
  min: V3;
  cells: Map<string, number[]>;
}

export function triGrid(tris: Float32Array, cell?: number): TriGrid {
  const b = bounds(tris);
  const d = diagOf(b) || 1;
  const c = Math.max(cell ?? d / 48, d / 400);
  const cells = new Map<string, number[]>();
  for (let t = 0; t < tris.length / 9; t++) {
    const lo = [0, 1, 2].map((k) => Math.floor((Math.min(tris[t * 9 + k], tris[t * 9 + 3 + k], tris[t * 9 + 6 + k]) - b.min[k]) / c));
    const hi = [0, 1, 2].map((k) => Math.floor((Math.max(tris[t * 9 + k], tris[t * 9 + 3 + k], tris[t * 9 + 6 + k]) - b.min[k]) / c));
    for (let x = lo[0]; x <= hi[0]; x++)
      for (let y = lo[1]; y <= hi[1]; y++)
        for (let z = lo[2]; z <= hi[2]; z++) {
          const key = `${x},${y},${z}`;
          const l = cells.get(key);
          if (l) l.push(t);
          else cells.set(key, [t]);
        }
  }
  return { tris, cell: c, min: b.min, cells };
}

/** The squared distance from p to triangle i (Ericson, Real-Time Collision Detection 5.1.5). */
function pointTri2(p: V3, T: Float32Array, i: number): number {
  const a: V3 = [T[i], T[i + 1], T[i + 2]];
  const ab = sub(T, i + 3, T, i);
  const ac = sub(T, i + 6, T, i);
  const ap: V3 = [p[0] - a[0], p[1] - a[1], p[2] - a[2]];
  const d1 = dot(ab, ap);
  const d2 = dot(ac, ap);
  const at = (q: readonly number[]) => (q[0] - p[0]) ** 2 + (q[1] - p[1]) ** 2 + (q[2] - p[2]) ** 2;
  const plus = (u: number, v: number): V3 => [a[0] + ab[0] * u + ac[0] * v, a[1] + ab[1] * u + ac[1] * v, a[2] + ab[2] * u + ac[2] * v];
  if (d1 <= 0 && d2 <= 0) return at(a);
  const bp: V3 = [p[0] - T[i + 3], p[1] - T[i + 4], p[2] - T[i + 5]];
  const d3 = dot(ab, bp);
  const d4 = dot(ac, bp);
  if (d3 >= 0 && d4 <= d3) return at([T[i + 3], T[i + 4], T[i + 5]]);
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) return at(plus(d1 / (d1 - d3), 0));
  const cp: V3 = [p[0] - T[i + 6], p[1] - T[i + 7], p[2] - T[i + 8]];
  const d5 = dot(ab, cp);
  const d6 = dot(ac, cp);
  if (d6 >= 0 && d5 <= d6) return at([T[i + 6], T[i + 7], T[i + 8]]);
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) return at(plus(0, d2 / (d2 - d6)));
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
    return at([T[i + 3] + (T[i + 6] - T[i + 3]) * w, T[i + 4] + (T[i + 7] - T[i + 4]) * w, T[i + 5] + (T[i + 8] - T[i + 5]) * w]);
  }
  const den = 1 / (va + vb + vc);
  return at(plus(vb * den, vc * den));
}

/** The distance from p to the nearest surface, or Infinity when none is within maxR (maxR is kept to 12 grid cells). */
export function surfaceDistance(g: TriGrid, p: readonly number[], maxR: number): number {
  const r = Math.min(maxR, 12 * g.cell);
  const q: V3 = [p[0], p[1], p[2]];
  const lo = [0, 1, 2].map((k) => Math.floor((q[k] - r - g.min[k]) / g.cell));
  const hi = [0, 1, 2].map((k) => Math.floor((q[k] + r - g.min[k]) / g.cell));
  let best = r * r;
  let found = false;
  const done = new Set<number>();
  for (let x = lo[0]; x <= hi[0]; x++)
    for (let y = lo[1]; y <= hi[1]; y++)
      for (let z = lo[2]; z <= hi[2]; z++) {
        const l = g.cells.get(`${x},${y},${z}`);
        if (!l) continue;
        for (const t of l) {
          if (done.has(t)) continue;
          done.add(t);
          const d = pointTri2(q, g.tris, t * 9);
          if (d <= best) {
            best = d;
            found = true;
          }
        }
      }
  return found ? Math.sqrt(best) : Infinity;
}

/** How much of a list of points is off the surface: the share farther than tol, and the median distance. */
export function movedShare(g: TriGrid, points: readonly (readonly number[])[], tol: number, maxR: number): { share: number; median: number } {
  if (!points.length) return { share: 0, median: 0 };
  const ds = points.map((p) => surfaceDistance(g, p, maxR)).sort((a, b) => a - b);
  return { share: ds.filter((d) => d > tol).length / ds.length, median: ds[Math.floor(ds.length / 2)] };
}

/**
 * n points spread by area over triangles (9 numbers each): sample k lies in the triangle where the running area passes
 * (k + ½) / n of the whole, at a spread-out spot inside it (so a big flat triangle gets many points, not one).
 */
export function surfaceSamples(tris: Float32Array, n: number): V3[] {
  const t = Math.floor(tris.length / 9);
  const areas = new Float64Array(t);
  let total = 0;
  for (let f = 0; f < t; f++) {
    areas[f] = len(faceN(tris, f)) / 2;
    total += areas[f];
  }
  const out: V3[] = [];
  if (!total) return out;
  let run = 0;
  let next = 0;
  for (let f = 0; f < t && next < n; f++) {
    run += areas[f];
    while (next < n && run >= ((next + 0.5) / n) * total) {
      // A low-discrepancy spot (golden ratios), folded into the triangle.
      let u = (next * 0.6180339887 + 0.31) % 1;
      let v = (next * 0.7548776662 + 0.17) % 1;
      if (u + v > 1) [u, v] = [1 - u, 1 - v];
      const i = f * 9;
      out.push([0, 1, 2].map((k) => tris[i + k] + (tris[i + 3 + k] - tris[i + k]) * u + (tris[i + 6 + k] - tris[i + k]) * v) as V3);
      next++;
    }
  }
  return out;
}
