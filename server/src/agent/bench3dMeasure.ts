// R303: what the "3D building" test measures on a finished model, by code only: the triangles of the STL file.
// x = left-right, y = front(-)-back(+), z = up, all in mm.
export type Tris = Float32Array; // 9 numbers a triangle

/** The triangles of a binary STL. */
export function readStl(b: Buffer): Tris {
  const n = b.length >= 84 ? Math.min(b.readUInt32LE(80), Math.floor((b.length - 84) / 50)) : 0;
  const out = new Float32Array(n * 9);
  for (let i = 0; i < n; i++) for (let k = 0; k < 9; k++) out[i * 9 + k] = b.readFloatLE(84 + i * 50 + 12 + k * 4);
  return out;
}
export interface Box3 {
  min: number[];
  max: number[];
}
/** The same triangles as a binary STL. */
export function stlOf(t: Tris): Buffer {
  const n = Math.floor(t.length / 9);
  const b = Buffer.alloc(84 + n * 50);
  b.writeUInt32LE(n, 80);
  for (let i = 0; i < n; i++) for (let k = 0; k < 9; k++) b.writeFloatLE(t[i * 9 + k], 84 + i * 50 + 12 + k * 4);
  return b;
}
export function boxOf(t: Tris): Box3 {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < t.length; i++) {
    const a = i % 3;
    if (t[i] < min[a]) min[a] = t[i];
    if (t[i] > max[a]) max[a] = t[i];
  }
  return { min, max };
}
export const sizeOf3 = (t: Tris) => {
  const b = boxOf(t);
  return b.max.map((v, i) => v - b.min[i]);
};
export function volumeOf(t: Tris): number {
  let v = 0;
  for (let i = 0; i < t.length; i += 9) {
    const [ax, ay, az, bx, by, bz, cx, cy, cz] = t.subarray(i, i + 9);
    v += ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);
  }
  return Math.abs(v / 6);
}
/** The loose pieces: triangles that share a corner (to 0.001 mm) belong together. Dust under 1 mm³ does not count. */
export function piecesOf(t: Tris): Tris[] {
  const n = t.length / 9;
  const up = Int32Array.from({ length: n }, (_, i) => i);
  const root = (i: number) => {
    while (up[i] !== i) i = up[i] = up[up[i]];
    return i;
  };
  const at = new Map<string, number>();
  for (let i = 0; i < n; i++)
    for (let k = 0; k < 3; k++) {
      const p = i * 9 + k * 3;
      const key = `${Math.round(t[p] * 1000)},${Math.round(t[p + 1] * 1000)},${Math.round(t[p + 2] * 1000)}`;
      const o = at.get(key);
      if (o === undefined) at.set(key, i);
      else up[root(i)] = root(o);
    }
  const by = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const r = root(i);
    if (!by.has(r)) by.set(r, []);
    by.get(r)!.push(i);
  }
  return [...by.values()]
    .map((l) => {
      const out = new Float32Array(l.length * 9);
      l.forEach((i, j) => out.set(t.subarray(i * 9, i * 9 + 9), j * 9));
      return out;
    })
    .filter((p) => volumeOf(p) > 1);
}
/** Every edge has its partner: the printer knows what is inside. */
export function closed(t: Tris): boolean {
  const edges = new Map<string, number>();
  const key = (p: number) => `${Math.round(t[p] * 1000)},${Math.round(t[p + 1] * 1000)},${Math.round(t[p + 2] * 1000)}`;
  for (let i = 0; i < t.length; i += 9) {
    const k = [key(i), key(i + 3), key(i + 6)];
    if (k[0] === k[1] || k[1] === k[2] || k[0] === k[2]) continue;
    for (let e = 0; e < 3; e++) {
      const a = k[e];
      const b = k[(e + 1) % 3];
      const [id, d] = a < b ? [`${a}|${b}`, 1] : [`${b}|${a}`, -1];
      edges.set(id, (edges.get(id) ?? 0) + d);
    }
  }
  let open = 0;
  for (const v of edges.values()) if (v) open++;
  return edges.size > 0 && open / edges.size < 0.002;
}
/** Where a straight line along `axis` goes in and out of the model, at (u, v) on the other two axes. */
export function crossings(t: Tris, axis: 0 | 1 | 2, u: number, v: number): number[] {
  const [a, b] = [0, 1, 2].filter((x) => x !== axis);
  // A hair off the asked place: never exactly along an edge.
  const pu = u + 0.00137;
  const pv = v + 0.00091;
  const out: number[] = [];
  for (let i = 0; i < t.length; i += 9) {
    const [x1, y1, x2, y2, x3, y3] = [t[i + a], t[i + b], t[i + 3 + a], t[i + 3 + b], t[i + 6 + a], t[i + 6 + b]];
    const d = (y2 - y3) * (x1 - x3) + (x3 - x2) * (y1 - y3);
    if (Math.abs(d) < 1e-12) continue;
    const w1 = ((y2 - y3) * (pu - x3) + (x3 - x2) * (pv - y3)) / d;
    const w2 = ((y3 - y1) * (pu - x3) + (x1 - x3) * (pv - y3)) / d;
    if (w1 < 0 || w2 < 0 || w1 + w2 > 1) continue;
    out.push(w1 * t[i + axis] + w2 * t[i + 3 + axis] + (1 - w1 - w2) * t[i + 6 + axis]);
  }
  return out.sort((x, y) => x - y);
}
/** Is this point inside the model? */
export const inside = (t: Tris, p: readonly number[]) => crossings(t, 2, p[0], p[1]).filter((z) => z > p[2]).length % 2 === 1;

export const SIDES6 = ['front', 'back', 'left', 'right', 'top', 'below'] as const;
/** What a camera on that side sees: per cell how far the skin is from the camera's end of the frame (NaN = nothing). */
export function depthFrom(t: Tris, side: (typeof SIDES6)[number], frame: Box3, cells = 96): Float32Array {
  const axis = side === 'front' || side === 'back' ? 1 : side === 'left' || side === 'right' ? 0 : 2;
  const near = side === 'front' || side === 'left' || side === 'below' ? 1 : -1;
  const [a, b] = [0, 1, 2].filter((x) => x !== axis);
  const step = Math.max(...frame.max.map((v, i) => v - frame.min[i])) / cells;
  const out = new Float32Array(cells * cells).fill(NaN);
  for (let i = 0; i < t.length; i += 9) {
    const P = [0, 3, 6].map((k) => [(t[i + k + a] - frame.min[a]) / step, (t[i + k + b] - frame.min[b]) / step, near === 1 ? t[i + k + axis] - frame.min[axis] : frame.max[axis] - t[i + k + axis]]);
    const d = (P[1][1] - P[2][1]) * (P[0][0] - P[2][0]) + (P[2][0] - P[1][0]) * (P[0][1] - P[2][1]);
    if (Math.abs(d) < 1e-9) continue;
    const lo = (k: number) => Math.max(0, Math.ceil(Math.min(P[0][k], P[1][k], P[2][k]) - 0.5));
    const hi = (k: number) => Math.min(cells - 1, Math.floor(Math.max(P[0][k], P[1][k], P[2][k]) - 0.5));
    for (let y = lo(1); y <= hi(1); y++)
      for (let x = lo(0); x <= hi(0); x++) {
        const w1 = ((P[1][1] - P[2][1]) * (x + 0.5 - P[2][0]) + (P[2][0] - P[1][0]) * (y + 0.5 - P[2][1])) / d;
        const w2 = ((P[2][1] - P[0][1]) * (x + 0.5 - P[2][0]) + (P[0][0] - P[2][0]) * (y + 0.5 - P[2][1])) / d;
        if (w1 < -1e-6 || w2 < -1e-6 || w1 + w2 > 1 + 1e-6) continue;
        const z = w1 * P[0][2] + w2 * P[1][2] + (1 - w1 - w2) * P[2][2];
        const c = y * cells + x;
        if (!(out[c] <= z)) out[c] = z;
      }
  }
  return out;
}
const frameOf = (...ts: Tris[]): Box3 => {
  const bs = ts.map(boxOf);
  return { min: [0, 1, 2].map((i) => Math.min(...bs.map((b) => b.min[i]))), max: [0, 1, 2].map((i) => Math.max(...bs.map((b) => b.max[i]))) };
};
/** Moved so it stands on the ground with its middle at x = 0, y = 0: where someone put the model says nothing. */
export function grounded(t: Tris): Tris {
  const b = boxOf(t);
  const by = [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, b.min[2]];
  return t.map((v, i) => v - by[i % 3]);
}
/** How much two outlines (0 to 1) agree, per side; the skin there must also be about as far away (a tenth of the size). */
export function sixSides(model: Tris, target: Tris): { side: string; same: number }[] {
  const frame = frameOf(model, target);
  const off = Math.max(...frame.max.map((v, i) => v - frame.min[i])) / 10;
  return SIDES6.map((side) => {
    const m = depthFrom(model, side, frame);
    const g = depthFrom(target, side, frame);
    let both = 0;
    let any = 0;
    m.forEach((v, i) => {
      const [p, q] = [!Number.isNaN(v), !Number.isNaN(g[i])];
      if (p || q) any++;
      if (p && q) both += Math.abs(v - g[i]) <= off ? 1 : 0.5;
    });
    return { side, same: any ? both / any : 0 };
  });
}
/** Left and right the same? The front and top outline against their own mirror image: 1 = exactly. */
export function symmetryOf(t: Tris): number {
  const m = t.map((v, i) => (i % 3 ? v : -v));
  const b = boxOf(t);
  const c = (b.min[0] + b.max[0]) / 2;
  const a = t.map((v, i) => (i % 3 ? v : v - c));
  const back = m.map((v, i) => (i % 3 ? v : v + c));
  const l = sixSides(a, back).filter((s) => s.side === 'front' || s.side === 'top');
  return Math.min(...l.map((s) => s.same));
}
/** Points spread evenly over the skin (always the same ones: no luck in the score). */
export function samplesOf(t: Tris, n = 2500): Float32Array {
  const area = new Float64Array(t.length / 9);
  let all = 0;
  for (let i = 0; i < area.length; i++) {
    const p = t.subarray(i * 9, i * 9 + 9);
    const [ux, uy, uz, vx, vy, vz] = [p[3] - p[0], p[4] - p[1], p[5] - p[2], p[6] - p[0], p[7] - p[1], p[8] - p[2]];
    all += Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
    area[i] = all;
  }
  const out = new Float32Array(n * 3);
  let i = 0;
  for (let k = 0; k < n; k++) {
    const want = ((k + 0.5) / n) * all;
    while (i < area.length - 1 && area[i] < want) i++;
    let r = (k * 0.754877666) % 1;
    let s = (k * 0.569840291) % 1;
    if (r + s > 1) [r, s] = [1 - r, 1 - s];
    for (let a = 0; a < 3; a++) out[k * 3 + a] = t[i * 9 + a] * (1 - r - s) + t[i * 9 + 3 + a] * r + t[i * 9 + 6 + a] * s;
  }
  return out;
}
const nearest = (p: ArrayLike<number>, at: number, cloud: Float32Array) => {
  let best = Infinity;
  for (let j = 0; j < cloud.length; j += 3) {
    const d = (p[at] - cloud[j]) ** 2 + (p[at + 1] - cloud[j + 1]) ** 2 + (p[at + 2] - cloud[j + 2]) ** 2;
    if (d < best) best = d;
  }
  return Math.sqrt(best);
};
/** The middle distance between two skins, both ways, in mm. */
export function skinDistance(a: Tris, b: Tris): number {
  const [p, q] = [samplesOf(a), samplesOf(b)];
  const one = (x: Float32Array, y: Float32Array) => {
    let s = 0;
    for (let i = 0; i < x.length; i += 3) s += nearest(x, i, y);
    return s / (x.length / 3);
  };
  return (one(p, q) + one(q, p)) / 2;
}
/** How far this place is from the model's skin. */
export const reach = (cloud: Float32Array, at: readonly number[]) => nearest(at, 0, cloud);
/** Which pieces hang loose, and which lie wholly inside the others (nobody can see those). A blended figure keeps its
 *  claws and eyes as their own closed skins, so pieces that sink into each other are one. */
export function togetherOf(pieces: Tris[]): { groups: number; buried: number } {
  const up = pieces.map((_, i) => i);
  const root = (i: number): number => (up[i] === i ? i : (up[i] = root(up[i])));
  const boxes = pieces.map(boxOf);
  const near = (i: number, j: number) => [0, 1, 2].every((a) => boxes[i].min[a] <= boxes[j].max[a] + 0.05 && boxes[j].min[a] <= boxes[i].max[a] + 0.05);
  const pts = pieces.map((p) => samplesOf(p, 60));
  let buried = 0;
  for (let i = 0; i < pieces.length; i++) {
    let hidden = 0;
    for (let k = 0; k < pts[i].length; k += 3) {
      let covered = false;
      for (let j = 0; j < pieces.length; j++) {
        if (i === j || !near(i, j) || !inside(pieces[j], pts[i].subarray(k, k + 3) as unknown as number[])) continue;
        up[root(i)] = root(j);
        covered = true;
      }
      if (covered) hidden++;
    }
    if (hidden * 3 === pts[i].length) buried++;
  }
  // Two skins that cross with few points inside: the big one's corners in the small one count too (done above, j and i swap).
  return { groups: new Set(pieces.map((_, i) => root(i))).size, buried };
}
