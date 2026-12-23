// R158: an STL has no unit, and slicers read its numbers as millimetres. Whatever unit a script used (units("cm"),
// "in", or Sculta's default metres), the STL the user downloads is in millimetres. The spec does not say in which unit
// Sculta writes the numbers, so code measures it: the STL's own bounding box is compared with the size Sculta reports
// (in the script's unit) and scaled to mm. Binary and ASCII STL; the other formats are not touched.
/** mm per unit of a script (units("mm") …; Sculta's default is metres). */
export const SCRIPT_UNIT_MM: Record<string, number> = { mm: 1, cm: 10, m: 1000, um: 0.001, in: 25.4, ft: 304.8 };

type V3 = [number, number, number];

/** A binary STL: an 80-byte header, a triangle count, then 50 bytes a triangle (and nothing else). */
export const isBinaryStl = (b: Buffer) => b.length >= 84 && 84 + 50 * b.readUInt32LE(80) === b.length;

const VERTEX = /(vertex\s+)([-+]?[\d.]+(?:e[-+]?\d+)?)(\s+)([-+]?[\d.]+(?:e[-+]?\d+)?)(\s+)([-+]?[\d.]+(?:e[-+]?\d+)?)/gi;

/** The bounding box of an STL, or undefined when it is no STL (or has no triangles). */
export function stlBounds(b: Buffer): { min: V3; max: V3 } | undefined {
  const min: V3 = [Infinity, Infinity, Infinity];
  const max: V3 = [-Infinity, -Infinity, -Infinity];
  const see = (x: number, y: number, z: number) => {
    [x, y, z].forEach((v, i) => {
      if (!Number.isFinite(v)) return;
      if (v < min[i]) min[i] = v;
      if (v > max[i]) max[i] = v;
    });
  };
  if (isBinaryStl(b)) {
    const n = b.readUInt32LE(80);
    for (let t = 0; t < n; t++)
      for (let v = 0; v < 3; v++) {
        const o = 84 + t * 50 + 12 + v * 12;
        see(b.readFloatLE(o), b.readFloatLE(o + 4), b.readFloatLE(o + 8));
      }
  } else {
    const s = b.toString('latin1');
    if (!/^\s*solid\b/i.test(s)) return undefined;
    for (const m of s.matchAll(VERTEX)) see(Number(m[2]), Number(m[4]), Number(m[6]));
  }
  return min.every(Number.isFinite) && max.every(Number.isFinite) ? { min, max } : undefined;
}

/** The same STL with every vertex times k (normals stay: a uniform scale keeps their direction). */
export function scaleStl(b: Buffer, k: number): Buffer {
  if (k === 1) return b;
  if (isBinaryStl(b)) {
    const out = Buffer.from(b);
    const n = out.readUInt32LE(80);
    for (let t = 0; t < n; t++)
      for (let v = 0; v < 9; v++) {
        const o = 84 + t * 50 + 12 + v * 4;
        out.writeFloatLE(out.readFloatLE(o) * k, o);
      }
    return out;
  }
  const f = (x: string) => String(Number((Number(x) * k).toPrecision(9)));
  return Buffer.from(
    b.toString('latin1').replace(VERTEX, (_m, a: string, x: string, s1: string, y: string, s2: string, z: string) => `${a}${f(x)}${s1}${f(y)}${s2}${f(z)}`),
    'latin1',
  );
}

const near = (a: readonly number[], b: readonly number[]) => a.every((x, i) => Math.abs(x - b[i]) <= Math.max(1e-6, Math.abs(b[i]) * 0.02));

/**
 * The STL in millimetres. `size` is what Sculta reported (in the script's unit). The STL is measured: in the script's
 * unit → times the unit's mm; in metres → times 1000; already in mm → as it is. When it cannot be measured, the script's
 * unit is assumed (and `mm` is false when the file could not be scaled).
 */
export function stlToMm(b: Buffer, unit: string, size: readonly number[]): { data: Buffer; factor: number; mm: boolean } {
  const perUnit = SCRIPT_UNIT_MM[unit] ?? 1000;
  const box = stlBounds(b);
  if (!box) return { data: b, factor: 1, mm: perUnit === 1 };
  const got = [0, 1, 2].map((i) => box.max[i] - box.min[i]);
  const want = size.slice(0, 3);
  let factor = perUnit;
  if (want.some((x) => x > 0)) {
    if (near(got, want)) factor = perUnit;
    else if (near(got, want.map((x) => (x * perUnit) / 1000))) factor = 1000;
    else if (near(got, want.map((x) => x * perUnit))) factor = 1;
  }
  return { data: scaleStl(b, factor), factor, mm: true };
}
