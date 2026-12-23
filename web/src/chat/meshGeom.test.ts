// R159: the pure geometry under the paint tools and the check after a change (packages/shared/src/meshGeom.ts), on
// real meshes built here the way an STL has them (every triangle its own three corners, nothing shared).
import {
  boxToModel,
  brushSpot,
  fineAdjacency,
  fillMesh,
  fitAxes,
  floodFill,
  movedShare,
  paintRegions,
  sideOfNormal,
  stlTriangles,
  subdivide,
  surfaceDistance,
  surfaceSamples,
  toModel,
  triGrid,
  weld,
  type V3,
} from '@hivemind/shared';
import { describe, expect, it } from 'vitest';

type Tri = [V3, V3, V3];
const quad = (a: V3, b: V3, c: V3, d: V3): Tri[] => [
  [a, b, c],
  [a, c, d],
];
const flat = (tris: Tri[]) => Float32Array.from(tris.flat(2));
const indices = (tris: Float32Array) => Uint32Array.from({ length: tris.length / 3 }, (_, i) => i);

/** A box from min to max, outward normals, 12 triangles (2 per side), order: top, bottom, front, back, left, right. */
function box(min: V3, max: V3): Tri[] {
  const [x0, y0, z0] = min;
  const [x1, y1, z1] = max;
  return [
    ...quad([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]),
    ...quad([x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [x1, y0, z0]),
    ...quad([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]),
    ...quad([x0, y1, z0], [x0, y1, z1], [x1, y1, z1], [x1, y1, z0]),
    ...quad([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0]),
    ...quad([x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]),
  ];
}

/** A closed cylinder (radius r, z 0..h, n segments): the wall first (2n), then the top (n), then the bottom (n). */
function cylinder(r: number, h: number, n: number): Tri[] {
  const at = (i: number, z: number): V3 => [r * Math.cos((2 * Math.PI * i) / n), r * Math.sin((2 * Math.PI * i) / n), z];
  const wall: Tri[] = [];
  const top: Tri[] = [];
  const bottom: Tri[] = [];
  for (let i = 0; i < n; i++) {
    wall.push(...quad(at(i, 0), at(i + 1, 0), at(i + 1, h), at(i, h)));
    top.push([[0, 0, h], at(i, h), at(i + 1, h)]);
    bottom.push([[0, 0, 0], at(i + 1, 0), at(i, 0)]);
  }
  return [...wall, ...top, ...bottom];
}

/** A pipe: outer wall (normals out), inner wall (normals in), top and bottom rings. */
function pipe(ro: number, ri: number, h: number, n: number): Tri[] {
  const at = (r: number, i: number, z: number): V3 => [r * Math.cos((2 * Math.PI * i) / n), r * Math.sin((2 * Math.PI * i) / n), z];
  const out: Tri[] = [];
  for (let i = 0; i < n; i++) out.push(...quad(at(ro, i, 0), at(ro, i + 1, 0), at(ro, i + 1, h), at(ro, i, h)));
  for (let i = 0; i < n; i++) out.push(...quad(at(ri, i, 0), at(ri, i, h), at(ri, i + 1, h), at(ri, i + 1, 0)));
  for (let i = 0; i < n; i++) out.push(...quad(at(ri, i, h), at(ro, i, h), at(ro, i + 1, h), at(ri, i + 1, h)));
  for (let i = 0; i < n; i++) out.push(...quad(at(ri, i, 0), at(ri, i + 1, 0), at(ro, i + 1, 0), at(ro, i, 0)));
  return out;
}

const fillOf = (tris: Tri[]) => {
  const pos = flat(tris);
  return fillMesh(pos, indices(pos));
};
const sorted = (a: Uint32Array | number[]) => [...a].sort((x, y) => x - y);
const middle = (pos: Float32Array, f: number): V3 => [0, 1, 2].map((k) => (pos[f * 9 + k] + pos[f * 9 + 3 + k] + pos[f * 9 + 6 + k]) / 3) as V3;

describe('R159: weld (STL has no shared vertices)', () => {
  it('a box of 12 separate triangles has 8 corners', () => {
    const pos = flat(box([0, 0, 0], [10, 20, 30]));
    expect(pos.length / 3).toBe(36);
    expect(weld(pos).count).toBe(8);
  });
});

describe('R159: fill', () => {
  it('a box side is exactly that side (both triangles, nothing else)', () => {
    const m = fillOf(box([0, 0, 0], [10, 20, 30]));
    for (let side = 0; side < 6; side++) {
      expect(sorted(floodFill(m, side * 2))).toEqual([side * 2, side * 2 + 1]);
      expect(sorted(floodFill(m, side * 2 + 1))).toEqual([side * 2, side * 2 + 1]);
    }
  });

  it('the whole round wall of a cylinder, never its top or bottom', () => {
    const n = 48;
    const m = fillOf(cylinder(40, 90, n));
    expect(sorted(floodFill(m, 7))).toEqual(Array.from({ length: 2 * n }, (_, i) => i));
    expect(sorted(floodFill(m, 2 * n + 3))).toEqual(Array.from({ length: n }, (_, i) => 2 * n + i));
    // A coarse cylinder (8 sides, 45° apart) is 8 flat sides: then only the clicked side.
    expect(sorted(floodFill(fillOf(cylinder(40, 90, 8)), 0))).toEqual([0, 1]);
  });

  it('no leak round a sharp edge; a gentle fold (20°) is the same surface; a sliver does not open a way', () => {
    const roof = (deg: number): Tri[] => {
      const z = Math.tan((deg * Math.PI) / 180) * 10;
      return [...quad([0, 0, 0], [10, 0, 0], [10, 10, 0], [0, 10, 0]), ...quad([10, 0, 0], [20, 0, z], [20, 10, z], [10, 10, 0])];
    };
    expect(floodFill(fillOf(roof(45)), 0).length).toBe(2);
    expect(floodFill(fillOf(roof(20)), 0).length).toBe(4);
    // A zero-area sliver on the edge between two faces at 90°: the fill does not pass round the edge through it.
    const tris: Tri[] = [...quad([0, 0, 0], [10, 0, 0], [10, 10, 0], [0, 10, 0]), [[10, 0, 0], [10, 5, 0], [10, 10, 0]], ...quad([10, 0, 0], [10, 0, 10], [10, 10, 10], [10, 10, 0])];
    const got = sorted(floodFill(fillOf(tris), 0));
    expect(got).toContain(1);
    expect(got).not.toContain(3);
    expect(got).not.toContain(4);
  });
});

describe('R159: the finer copy and the brush', () => {
  const pos = flat(box([0, 0, 0], [100, 100, 2]));
  const fine = subdivide(pos, indices(pos), { target: 100 / 80, maxTris: 150_000 });
  const adj = fineAdjacency(fine);
  const isTop = (f: number) => [2, 5, 8].every((k) => fine.pos[f * 9 + k] === 2);
  const isBottom = (f: number) => [2, 5, 8].every((k) => fine.pos[f * 9 + k] === 0);
  const find = (ok: (f: number, c: V3) => boolean) => {
    for (let f = 0; f < fine.count; f++) if (ok(f, middle(fine.pos, f))) return f;
    return -1;
  };

  it('a flat side of 2 triangles becomes many small ones, under the cap; every one knows its original', () => {
    expect(fine.count).toBeGreaterThan(5_000);
    expect(fine.count).toBeLessThanOrEqual(150_000);
    let top = 0;
    for (let f = 0; f < fine.count; f++) if (isTop(f)) top++;
    expect(top).toBeGreaterThan(2_000);
    expect(new Set(fine.src).size).toBe(12);
    // The original is not changed.
    expect(pos.length).toBe(12 * 9);
    // A cap that is too small makes the triangles bigger instead of going over it.
    expect(subdivide(pos, indices(pos), { target: 0.01, maxTris: 3_000 }).count).toBeLessThanOrEqual(3_000);
  });

  it('a round spot on a 2-triangle side, only on the side facing the eye (never the hidden back)', () => {
    const start = find((f, c) => isTop(f) && Math.hypot(c[0] - 50, c[1] - 50) < 1);
    expect(start).toBeGreaterThanOrEqual(0);
    const spot = brushSpot(fine, adj, start, [50, 50, 2], 10, [50, 50, 300]);
    let area = 0;
    for (const f of spot) {
      expect(isTop(f)).toBe(true);
      const a = [0, 1].map((k) => fine.pos[f * 9 + 3 + k] - fine.pos[f * 9 + k]);
      const b = [0, 1].map((k) => fine.pos[f * 9 + 6 + k] - fine.pos[f * 9 + k]);
      area += Math.abs(a[0] * b[1] - a[1] * b[0]) / 2;
    }
    // About π r² (314 mm²): a round spot, far less than the side.
    expect(area).toBeGreaterThan(250);
    expect(area).toBeLessThan(380);
    // At the edge of a 2 mm plate with a 6 mm brush: the edge and the bottom are never painted.
    const edge = find((f, c) => isTop(f) && c[1] < 1 && Math.abs(c[0] - 50) < 1);
    const near = brushSpot(fine, adj, edge, [50, 0.5, 2], 6, [50, 0.5, 300]);
    expect(near.length).toBeGreaterThan(3);
    expect(near.every((f) => isTop(f))).toBe(true);
    expect(near.some((f) => isBottom(f))).toBe(false);
  });

  it('regions: one per connected colour, side, centre, box, normal, area, share, and points to check', () => {
    const colors = new Uint8Array(fine.count);
    for (let f = 0; f < fine.count; f++) {
      const c = middle(fine.pos, f);
      if (isTop(f) && Math.hypot(c[0] - 30, c[1] - 30) < 8) colors[f] = 2;
      if (isTop(f) && Math.hypot(c[0] - 75, c[1] - 75) < 5) colors[f] = 1;
    }
    const rs = paintRegions(fine, adj, colors, { partOf: () => 'plate', solid: pos });
    expect(rs.length).toBe(2);
    const [green, red] = rs;
    expect(green).toMatchObject({ n: 1, color: 2, part: 'plate', side: 'top', normal: [0, 0, 1] });
    expect(green.center[0]).toBeCloseTo(30, 0);
    expect(green.center[1]).toBeCloseTo(30, 0);
    expect(green.center[2]).toBe(2);
    expect(green.min[0]).toBeGreaterThan(21);
    expect(green.max[0]).toBeLessThan(39);
    expect(green.area).toBeGreaterThan(170);
    expect(green.share).toBeCloseTo(green.area / 10_000, 3);
    expect(green.points.length).toBe(60);
    expect(green.points.every((p) => p[2] === 2 && Math.hypot(p[0] - 30, p[1] - 30) < 8.5)).toBe(true);
    expect(red).toMatchObject({ n: 2, color: 1, side: 'top' });
  });
});

describe('R159: sides', () => {
  it('Z-up, front = -Y; within ~35° of an axis, else slanted', () => {
    expect(sideOfNormal([0, 0, 1])).toBe('top');
    expect(sideOfNormal([0, 0, -1])).toBe('bottom');
    expect(sideOfNormal([0, -1, 0])).toBe('front');
    expect(sideOfNormal([0, 1, 0])).toBe('back');
    expect(sideOfNormal([-1, 0, 0])).toBe('left');
    expect(sideOfNormal([1, 0, 0])).toBe('right');
    expect(sideOfNormal([0.7, 0, 0.7])).toBe('slanted');
    expect(sideOfNormal([0.3, 0, 0.95])).toBe('top');
  });

  it('the inner wall of a pipe is "inside"; a patch of the outer wall is its side; a whole wall is "around"', () => {
    const tris = flat(pipe(40, 35, 60, 48));
    const fine = subdivide(tris, indices(tris), { target: 2, maxTris: 60_000 });
    const colors = new Uint8Array(fine.count);
    for (let f = 0; f < fine.count; f++) {
      const c = middle(fine.pos, f);
      const r = Math.hypot(c[0], c[1]);
      if (r < 36 && c[0] > 30 && Math.abs(c[1]) < 6 && c[2] > 20 && c[2] < 40) colors[f] = 1; // inner wall at +X
      if (r > 39 && c[0] > 38 && Math.abs(c[1]) < 6 && c[2] > 20 && c[2] < 40) colors[f] = 2; // outer wall at +X
    }
    const rs = paintRegions(fine, fineAdjacency(fine), colors, { solid: tris });
    expect(rs.find((r) => r.color === 1)?.side).toBe('inside');
    expect(rs.find((r) => r.color === 2)?.side).toBe('right');
    const cyl = flat(cylinder(40, 90, 48));
    const fc = subdivide(cyl, indices(cyl), { target: 2, maxTris: 60_000 });
    const wall = new Uint8Array(fc.count);
    for (let f = 0; f < fc.count; f++) if (fc.src[f] < 96) wall[f] = 2;
    expect(paintRegions(fc, fineAdjacency(fc), wall)[0].side).toBe('around');
  });
});

describe('R159: axes and scale, checked against the card', () => {
  // A known asymmetrical model (Z-up, mm, Sculta's report): a mug with the handle at +X and a lug at the back (+Y).
  const card = { min: [-40, -30, 0], max: [65, 50, 90] };
  const glbOf = (p: readonly number[]): V3 => [p[0] / 1000, p[2] / 1000, -p[1] / 1000]; // Z-up mm → glTF Y-up metres
  const boxOf = (a: V3, b: V3) => ({ min: [0, 1, 2].map((i) => Math.min(a[i], b[i])), max: [0, 1, 2].map((i) => Math.max(a[i], b[i])) });

  it('a Y-up GLB in metres: turned and scaled, its box matches the card exactly', () => {
    const loaded = boxOf(glbOf(card.min), glbOf(card.max));
    const fit = fitAxes(loaded, 'glb', card);
    expect(fit).toEqual({ up: 'y', scale: 1000 });
    const back = boxToModel(loaded, fit);
    back.min.forEach((v, i) => expect(v).toBeCloseTo(card.min[i], 6));
    back.max.forEach((v, i) => expect(v).toBeCloseTo(card.max[i], 6));
    // One point: the handle's top at the right, towards the back, stays there (not mirrored to the front).
    const p = toModel(glbOf([60, 45, 80]), fit);
    expect(p[0]).toBeCloseTo(60, 6);
    expect(p[1]).toBeCloseTo(45, 6);
    expect(p[2]).toBeCloseTo(80, 6);
  });

  it('a GLB that is Z-up in mm (not converted) is recognised; an STL in mm stays as it is', () => {
    expect(fitAxes(card, 'glb', card)).toEqual({ up: 'z', scale: 1 });
    expect(fitAxes(card, 'stl', card)).toEqual({ up: 'z', scale: 1 });
    // Only the size known (an older card): W × D × H decides which axis is up.
    expect(fitAxes({ min: [0, 0, -0.08], max: [0.105, 0.09, 0] }, 'glb', { size: [105, 80, 90] })).toEqual({ up: 'y', scale: 1000 });
  });

  it('no card: the format’s convention (glTF Y-up in metres, STL Z-up)', () => {
    expect(fitAxes({ min: [0, 0, 0], max: [0.1, 0.09, 0.08] }, 'glb')).toEqual({ up: 'y', scale: 1000 });
    expect(fitAxes({ min: [0, 0, 0], max: [100, 90, 80] }, 'stl')).toEqual({ up: 'z', scale: 1 });
  });
});

describe('R159: the distance check', () => {
  it('distance to a surface; Infinity beyond the search radius', () => {
    const g = triGrid(flat(box([0, 0, 0], [100, 100, 10])));
    expect(surfaceDistance(g, [50, 50, 15], 20)).toBeCloseTo(5, 5);
    expect(surfaceDistance(g, [50, 50, 10], 20)).toBeCloseTo(0, 5);
    expect(surfaceDistance(g, [105, 50, 5], 20)).toBeCloseTo(5, 5);
    expect(surfaceDistance(g, [50, 50, 60], 20)).toBe(Infinity);
  });

  it('a raised top: the old top moved, the unmarked bottom did not', () => {
    const after = triGrid(flat(box([0, 0, 0], [100, 100, 20])));
    const top = surfaceSamples(flat(quad([0, 0, 10], [100, 0, 10], [100, 100, 10], [0, 100, 10])), 60);
    expect(top.length).toBe(60);
    expect(new Set(top.map((p) => p.join())).size).toBeGreaterThan(50);
    // (A point at the very edge of the old top lies on the new side wall: it did not move.)
    expect(movedShare(after, top, 0.5, 50).share).toBeGreaterThan(0.95);
    const bottom = surfaceSamples(flat(quad([0, 0, 0], [0, 100, 0], [100, 100, 0], [100, 0, 0])), 60);
    const still = movedShare(after, bottom, 0.5, 50);
    expect(still.share).toBe(0);
    expect(still.median).toBeLessThan(1e-9);
  });

  it('STL in binary and ASCII', () => {
    const ascii = new TextEncoder().encode('solid x\n facet normal 0 0 1\n  outer loop\n   vertex 0 0 0\n   vertex 10 0 0\n   vertex 10 8 9\n  endloop\n endfacet\nendsolid x\n');
    expect([...stlTriangles(ascii)!]).toEqual([0, 0, 0, 10, 0, 0, 10, 8, 9]);
    const bin = new Uint8Array(84 + 50);
    const dv = new DataView(bin.buffer);
    dv.setUint32(80, 1, true);
    [0, 0, 0, 10, 0, 0, 10, 8, 9].forEach((v, i) => dv.setFloat32(84 + 12 + i * 4, v, true));
    expect([...stlTriangles(bin)!]).toEqual([0, 0, 0, 10, 0, 0, 10, 8, 9]);
    expect(stlTriangles(new TextEncoder().encode('not an stl'))).toBeUndefined();
  });
});
