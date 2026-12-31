// R186: what code can tell about a mesh made from a picture: the GLB from ComfyUI is read here (plain arrays, no
// three.js), turned Z-up and scaled to the height the user asked (millimetres), written as a binary STL, and measured
// with the same code as every other 3D model (pieces3d.ts: loose pieces, what hangs in the air) plus whether the
// surface is closed and how much of it stands flat on the printer bed.
import { bounds, type V3 } from '@hivemind/shared';
import { modelPieces, type Pieces } from '../agent/pieces3d.js';

/** R304: the plain colours of a GLB as "#rrggbb name" (a guess from a picture made dark green light). A texture has no one colour: left out. */
export function glbColors(glb: Buffer): string[] {
  if (glb.length < 20 || glb.readUInt32LE(0) !== 0x46546c67) return [];
  let json: { materials?: { name?: unknown; pbrMetallicRoughness?: { baseColorFactor?: unknown; baseColorTexture?: unknown } }[] };
  try {
    json = JSON.parse(glb.subarray(20, 20 + glb.readUInt32LE(12)).toString('utf8')) as typeof json;
  } catch {
    return [];
  }
  const out = (Array.isArray(json.materials) ? json.materials : []).flatMap((m) => {
    const c = m?.pbrMetallicRoughness?.baseColorFactor;
    if (m?.pbrMetallicRoughness?.baseColorTexture || !Array.isArray(c) || c.length < 3 || !c.slice(0, 3).every((v) => typeof v === 'number')) return [];
    // The Blender kit reads "#rrggbb" with the same power (rgb() in hm_blender.py).
    const hex = c.slice(0, 3).map((v: number) => Math.round(255 * Math.min(1, Math.max(0, v)) ** (1 / 2.2)).toString(16).padStart(2, '0'));
    return [`#${hex.join('')} ${String(m.name ?? '').replace(/[^\p{L}\p{N} _-]/gu, '').slice(0, 30)}`.trim()];
  });
  return [...new Set(out)].slice(0, 12);
}

/** Triangles as a flat list of corners (9 numbers per triangle), in the GLB's own axes (Y-up) and units. */
export function glbTriangles(glb: Buffer): Float32Array {
  if (glb.length < 20 || glb.readUInt32LE(0) !== 0x46546c67) throw new Error('Not a GLB file');
  let json: GltfJson | undefined;
  let bin: Buffer | undefined;
  for (let at = 12; at + 8 <= glb.length; ) {
    const len = glb.readUInt32LE(at);
    const type = glb.readUInt32LE(at + 4);
    const chunk = glb.subarray(at + 8, at + 8 + len);
    if (type === 0x4e4f534a) json = JSON.parse(chunk.toString('utf8')) as GltfJson;
    else if (type === 0x004e4942) bin = chunk;
    at += 8 + len;
  }
  if (!json) throw new Error('The GLB has no JSON part');
  if ((json.extensionsRequired ?? []).length) throw new Error(`The GLB needs ${json.extensionsRequired!.join(', ')}, which code cannot read`);
  const out: number[] = [];
  const accessor = (i: number): { data: ArrayLike<number>; size: number } => {
    const a = json!.accessors?.[i];
    if (!a || a.bufferView === undefined || !bin) throw new Error('The GLB has an accessor without data');
    const view = json!.bufferViews![a.bufferView];
    const size = ({ SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 } as Record<string, number>)[a.type] ?? 1;
    const Arr = ({ 5126: Float32Array, 5125: Uint32Array, 5123: Uint16Array, 5121: Uint8Array } as Record<number, Float32ArrayConstructor | Uint32ArrayConstructor | Uint16ArrayConstructor | Uint8ArrayConstructor>)[a.componentType];
    if (!Arr) throw new Error('The GLB uses a number type code cannot read');
    const start = (view.byteOffset ?? 0) + (a.byteOffset ?? 0);
    const stride = view.byteStride ?? 0;
    const el = Arr.BYTES_PER_ELEMENT;
    if (!stride || stride === size * el) {
      const end = start + a.count * size * el;
      if (end > bin.length) throw new Error('The GLB is cut off');
      const copy = new Uint8Array(bin.subarray(start, end));
      return { data: new Arr(copy.buffer, 0, a.count * size), size };
    }
    const data = new Float64Array(a.count * size);
    const dv = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
    const read = (o: number) => (el === 4 ? (a.componentType === 5126 ? dv.getFloat32(o, true) : dv.getUint32(o, true)) : el === 2 ? dv.getUint16(o, true) : dv.getUint8(o));
    for (let k = 0; k < a.count; k++) for (let c = 0; c < size; c++) data[k * size + c] = read(start + k * stride + c * el);
    return { data, size };
  };
  const drawMesh = (mi: number, m: number[]) => {
    for (const p of json!.meshes?.[mi]?.primitives ?? []) {
      if ((p.mode ?? 4) !== 4 || p.attributes?.POSITION === undefined) continue;
      const pos = accessor(p.attributes.POSITION).data;
      const n = pos.length / 3;
      const idx = p.indices !== undefined ? accessor(p.indices).data : Array.from({ length: n }, (_, i) => i);
      for (let t = 0; t + 2 < idx.length; t += 3)
        for (let c = 0; c < 3; c++) {
          const v = idx[t + c] * 3;
          const [x, y, z] = [pos[v], pos[v + 1], pos[v + 2]];
          out.push(m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]);
        }
    }
  };
  const visit = (ni: number, parent: number[], depth: number) => {
    const node = json!.nodes?.[ni];
    if (!node || depth > 32) return;
    const m = mul(parent, nodeMatrix(node));
    if (node.mesh !== undefined) drawMesh(node.mesh, m);
    for (const c of node.children ?? []) visit(c, m, depth + 1);
  };
  const scene = json.scenes?.[json.scene ?? 0];
  if (scene?.nodes?.length) for (const n of scene.nodes) visit(n, IDENTITY, 0);
  else (json.meshes ?? []).forEach((_, i) => drawMesh(i, IDENTITY));
  if (!out.length) throw new Error('The GLB has no triangles');
  return new Float32Array(out);
}

interface GltfJson {
  scene?: number;
  scenes?: { nodes?: number[] }[];
  nodes?: { mesh?: number; children?: number[]; matrix?: number[]; translation?: number[]; rotation?: number[]; scale?: number[] }[];
  meshes?: { primitives?: { attributes?: { POSITION?: number }; indices?: number; mode?: number }[] }[];
  accessors?: { bufferView?: number; byteOffset?: number; componentType: number; count: number; type: string }[];
  bufferViews?: { byteOffset?: number; byteLength: number; byteStride?: number }[];
  extensionsRequired?: string[];
}

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
/** Column-major 4×4 product a·b. */
function mul(a: number[], b: number[]): number[] {
  const r = new Array<number>(16).fill(0);
  for (let c = 0; c < 4; c++) for (let row = 0; row < 4; row++) for (let k = 0; k < 4; k++) r[c * 4 + row] += a[k * 4 + row] * b[c * 4 + k];
  return r;
}
function nodeMatrix(n: NonNullable<GltfJson['nodes']>[number]): number[] {
  if (Array.isArray(n.matrix) && n.matrix.length === 16) return n.matrix;
  const [tx, ty, tz] = n.translation ?? [0, 0, 0];
  const [x, y, z, w] = n.rotation ?? [0, 0, 0, 1];
  const [sx, sy, sz] = n.scale ?? [1, 1, 1];
  return [
    (1 - 2 * (y * y + z * z)) * sx, 2 * (x * y + z * w) * sx, 2 * (x * z - y * w) * sx, 0,
    2 * (x * y - z * w) * sy, (1 - 2 * (x * x + z * z)) * sy, 2 * (y * z + x * w) * sy, 0,
    2 * (x * z + y * w) * sz, 2 * (y * z - x * w) * sz, (1 - 2 * (x * x + y * y)) * sz, 0,
    tx, ty, tz, 1,
  ];
}

/**
 * Y-up (GLB) → Z-up (printers, Sculta's front = -Y), scaled so the height is `heightMm`, standing on z = 0 and centred
 * on x and y. Returns the new corners and the size in mm.
 */
export function toPrintMm(tris: Float32Array, heightMm: number): { pos: Float32Array; size: V3; scale: number } {
  const b = bounds(tris);
  const h = b.max[1] - b.min[1];
  if (!(h > 0)) throw new Error('The mesh has no height');
  const k = heightMm / h;
  const cx = (b.min[0] + b.max[0]) / 2;
  const cz = (b.min[2] + b.max[2]) / 2;
  const pos = new Float32Array(tris.length);
  for (let i = 0; i < tris.length; i += 3) {
    pos[i] = (tris[i] - cx) * k;
    pos[i + 1] = -(tris[i + 2] - cz) * k;
    pos[i + 2] = (tris[i + 1] - b.min[1]) * k;
  }
  const nb = bounds(pos);
  return { pos, size: [nb.max[0] - nb.min[0], nb.max[1] - nb.min[1], nb.max[2] - nb.min[2]], scale: k };
}

/** A binary STL (millimetres, Z-up) from the corners. */
export function writeStl(pos: Float32Array, name = 'hivemind'): Buffer {
  const n = Math.floor(pos.length / 9);
  const buf = Buffer.alloc(84 + n * 50);
  buf.write(`binary STL from HiveMind: ${name}`.slice(0, 79), 0, 'ascii');
  buf.writeUInt32LE(n, 80);
  for (let t = 0; t < n; t++) {
    const o = 84 + t * 50;
    const p = t * 9;
    const ux = pos[p + 3] - pos[p], uy = pos[p + 4] - pos[p + 1], uz = pos[p + 5] - pos[p + 2];
    const vx = pos[p + 6] - pos[p], vy = pos[p + 7] - pos[p + 1], vz = pos[p + 8] - pos[p + 2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const l = Math.hypot(nx, ny, nz) || 1;
    nx /= l; ny /= l; nz /= l;
    buf.writeFloatLE(nx, o); buf.writeFloatLE(ny, o + 4); buf.writeFloatLE(nz, o + 8);
    for (let k = 0; k < 9; k++) buf.writeFloatLE(pos[p + k], o + 12 + k * 4);
  }
  return buf;
}

/** Is the surface closed? Every edge (after welding equal corners) belongs to exactly two triangles. */
export function openEdges(pos: Float32Array): number {
  const n = Math.floor(pos.length / 9);
  const b = bounds(pos);
  const q = Math.max(Math.hypot(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]) * 1e-6, 1e-9);
  const ids = new Map<string, number>();
  const id = (i: number) => {
    const key = `${Math.round(pos[i] / q)},${Math.round(pos[i + 1] / q)},${Math.round(pos[i + 2] / q)}`;
    let v = ids.get(key);
    if (v === undefined) ids.set(key, (v = ids.size));
    return v;
  };
  const corner = new Uint32Array(n * 3);
  for (let t = 0; t < n * 3; t++) corner[t] = id(t * 3);
  const edges = new Map<number, number>();
  const count = ids.size;
  for (let t = 0; t < n; t++)
    for (let e = 0; e < 3; e++) {
      const a = corner[t * 3 + e];
      const c = corner[t * 3 + ((e + 1) % 3)];
      if (a === c) continue;
      const key = a < c ? a * count + c : c * count + a;
      edges.set(key, (edges.get(key) ?? 0) + 1);
    }
  let open = 0;
  for (const v of edges.values()) if (v !== 2) open++;
  return open;
}

/** How much of the model touches the bed (faces within 0.3 mm of z = 0 facing down), in mm², and the footprint. */
export function flatBase(pos: Float32Array): { touchMm2: number; footprintMm2: number } {
  const b = bounds(pos);
  let touch = 0;
  for (let p = 0; p + 8 < pos.length; p += 9) {
    if (Math.max(pos[p + 2], pos[p + 5], pos[p + 8]) - b.min[2] > 0.3) continue;
    const ux = pos[p + 3] - pos[p], uy = pos[p + 4] - pos[p + 1], uz = pos[p + 5] - pos[p + 2];
    const vx = pos[p + 6] - pos[p], vy = pos[p + 7] - pos[p + 1], vz = pos[p + 8] - pos[p + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const area = Math.hypot(nx, ny, nz) / 2;
    if (area > 0 && nz / (2 * area) < -0.9) touch += area;
  }
  return { touchMm2: touch, footprintMm2: (b.max[0] - b.min[0]) * (b.max[1] - b.min[1]) };
}

export interface MeshFacts {
  /** W × D × H in mm (Z-up). */
  size: V3;
  box: { min: V3; max: V3 };
  triangles: number;
  closed: boolean;
  openEdges: number;
  pieces?: Pieces;
  base: { touchMm2: number; footprintMm2: number };
  stl: Buffer;
}

/** Everything at once: GLB → STL in mm at the asked height, plus the measurements. */
export function meshFacts(glb: Buffer, heightMm: number, name = 'model'): MeshFacts {
  const tris = glbTriangles(glb);
  const { pos } = toPrintMm(tris, heightMm);
  return measure(pos, name);
}

/** R195: the corners of a binary STL (already mm, Z-up), e.g. a part made print ready in Blender. */
export function stlTriangles(stl: Buffer): Float32Array {
  if (stl.length < 84) throw new Error('Not an STL file');
  const n = stl.readUInt32LE(80);
  if (!n || 84 + n * 50 > stl.length) throw new Error('The STL is cut off or empty');
  const pos = new Float32Array(n * 9);
  for (let t = 0; t < n; t++) for (let k = 0; k < 9; k++) pos[t * 9 + k] = stl.readFloatLE(84 + t * 50 + 12 + k * 4);
  return pos;
}

/** R195: the same measurements for a finished STL (the file itself is kept as it is). */
export function stlFacts(stl: Buffer, name = 'model'): MeshFacts {
  return { ...measure(stlTriangles(stl), name), stl };
}

function measure(pos: Float32Array, name: string): MeshFacts {
  const box = bounds(pos);
  const size: V3 = [box.max[0] - box.min[0], box.max[1] - box.min[1], box.max[2] - box.min[2]];
  const open = openEdges(pos);
  let pieces: Pieces | undefined;
  try {
    pieces = modelPieces(pos, { parts: [{ name, min: box.min, max: box.max }] });
  } catch {
    /* too big or too slow to measure: said as not measured */
  }
  return { size, box, triangles: Math.floor(pos.length / 9), closed: open === 0, openEdges: open, ...(pieces && { pieces }), base: flatBase(pos), stl: writeStl(pos, name) };
}

/** The plain lines about printing, from the measurements only. */
export function printLines(f: MeshFacts): string[] {
  const lines: string[] = [];
  lines.push(f.closed ? 'The surface is closed (watertight).' : `The surface is NOT closed: ${f.openEdges} open edge${f.openEdges === 1 ? '' : 's'}; a slicer may repair it, but say so.`);
  if (!f.pieces) lines.push('Whether it is one piece was not measured (too big to measure).');
  else if (f.pieces.floating.length) lines.push(`${f.pieces.floating.length} loose piece${f.pieces.floating.length === 1 ? '' : 's'} hang${f.pieces.floating.length === 1 ? 's' : ''} in the air: not ready for 3D printing as it is.`);
  else lines.push(f.pieces.count > 1 ? `${f.pieces.count} separate pieces, all on the ground.` : 'One piece.');
  const cm2 = f.base.touchMm2 / 100;
  const share = f.base.footprintMm2 > 0 ? f.base.touchMm2 / f.base.footprintMm2 : 0;
  lines.push(
    cm2 < 0.05
      ? 'It has no flat base: it touches the bed only at points, so it needs supports or a flat cut at the bottom.'
      : share < 0.05
        ? `Its flat base is small (${cm2.toFixed(1)} cm² on the bed): it may tip over; a brim or supports help.`
        : `It stands on a flat base of ${cm2.toFixed(1)} cm².`,
  );
  return lines;
}
