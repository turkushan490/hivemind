// R160: small models build a 3D model from simple blocks; code writes the Sculta script. Measured on the server: 9B-30B
// models writing Sculta failed on PLACEMENT (centres, moves, rotations; holes went up instead of through), while the same
// models giving JSON with x / y / z as [start, end] got the plate, the size and two through holes right on the first try.
// So make_3d_model also takes `parts`, `holes` and `cuts`: this module reads them (messy input from weak models is the
// normal case: "80 mm", {min,max}, one number, a JSON string), checks them by code with one concrete line per problem
// (floating parts, holes through nothing, unit slips, a size off by a clear factor…), fixes what is safe to fix (start >
// end, faces that only touch get 0.2 mm overlap, mirror copies) and writes a readable Sculta script with clear part names.
// It never throws on bad input: it returns a text the model can act on.
import type { Measure } from './measurements.js';
import { sizeTolerance } from './measurements.js';

export type Axis = 'x' | 'y' | 'z';
/** R301: what grows out of a body, made by the ready helpers of the Blender kit (horn(…), tail(…)). */
export type Grown = 'limb' | 'horn' | 'claw' | 'spike' | 'ear' | 'tail' | 'tooth';
export type Shape = 'box' | 'rounded_box' | 'cylinder' | 'cone' | 'sphere' | 'tube' | Grown;
export type Range = [number, number];
export const SHAPES: readonly Shape[] = ['box', 'rounded_box', 'cylinder', 'cone', 'sphere', 'tube'];
export const GROWN: readonly Grown[] = ['limb', 'horn', 'claw', 'spike', 'ear', 'tail', 'tooth'];
const isGrown = (s: Shape): s is Grown => (GROWN as readonly Shape[]).includes(s);
const AXES: readonly Axis[] = ['x', 'y', 'z'];

export interface BlockPart {
  name: string;
  shape: Shape;
  x: Range;
  y: Range;
  z: Range;
  /** cylinder / cone / tube: the direction of its length. */
  axis?: Axis;
  /** tube: the wall thickness. box / rounded_box (R193): hollow, open at the top, with walls and a bottom this thick. */
  wall?: number;
  /** A box with a wall: code adds a loose lid this thick that fits (a rim inside with LID_PLAY). */
  lid?: number;
  /** rounded_box: the edge radius. */
  radius?: number;
  /** cone: the diameter at its tip (0 = a point), and which end of its axis range the tip is at (default end). */
  tip_diameter?: number;
  tip?: 'start' | 'end';
  /** R301, grown shapes: degrees it bends; the part it grows out of, where on it (a direction like [0, 0, 1] or a place in mm) and how long. */
  bend?: number;
  base_diameter?: number;
  on?: string;
  at?: [number, number, number];
  toward?: [number, number, number];
  length?: number;
  /** 0..1 each. */
  color?: [number, number, number];
  /** A slant in degrees about one axis (turned about its own middle). */
  slant?: { axis: Axis; deg: number };
  /** R289: leans back this many degrees: the top to +y, turned about the middle of its foot (the axis is no choice). */
  lean_back?: number;
  /** Its own object (a lid next to a box): exported apart, never "floating". */
  separate?: boolean;
}

export interface BlockHole {
  name: string;
  axis: Axis;
  x: number;
  y: number;
  z: number;
  diameter: number;
  /** A blind hole this deep, from the face nearest its point. */
  depth?: number;
  /** The top diameter of a countersink at the face nearest its point. */
  countersink?: number;
}

export interface Blocks {
  parts: BlockPart[];
  holes: BlockHole[];
  cuts: BlockPart[];
  mirror?: Axis;
}

export const MAX_PARTS = 60;
/** Faces this close count as touching (closed by code); farther apart a part floats. */
const TOUCH_GAP = 0.5;
const OVERLAP = 0.2;

// ---- Reading messy arguments ---------------------------------------------------------------------------------------

const UNIT_MM: Record<string, number> = { mm: 1, cm: 10, m: 1000, in: 25.4, inch: 25.4, inches: 25.4, '"': 25.4 };

/** A length in mm from a number or a string ("80", "80 mm", "8 cm", "-12,5mm"); undefined when it is none. */
export function toMm(v: unknown): number | undefined {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v !== 'string') return undefined;
  const m = /^\s*([-+]?\d+(?:[.,]\d+)?|[-+]?[.,]\d+)\s*(mm|cm|m|inch(?:es)?|in|")?\s*$/i.exec(v);
  if (!m) return undefined;
  const n = Number(m[1].replace(',', '.'));
  return Number.isFinite(n) ? n * UNIT_MM[(m[2] ?? 'mm').toLowerCase()] : undefined;
}

const r3 = (n: number) => Math.round(n * 1000) / 1000;
/** A number as the script writes it (at most 3 decimals, no trailing zeros, no -0). */
export const fmt = (n: number) => {
  const v = r3(n);
  return String(Object.is(v, -0) ? 0 : v);
};

const parseJson = (s: string): unknown => {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
};

type RangeRead = { range: Range; note?: string } | { error: string; /** R301: start and end are this same number. */ flat?: number };

/**
 * A [start, end] range from what a weak model sends: [0, 80], ["0", "80 mm"], {min, max} / {start, end} / {from, to},
 * "0-80", "0 to 80", "[0, 80]", or one number (a size centred at 0, said in a note). start > end is swapped silently.
 */
export function toRange(v: unknown, what: string): RangeRead {
  let x = v;
  if (typeof x === 'string') {
    const t = x.trim();
    if (/^[[{]/.test(t)) x = parseJson(t) ?? t;
    else {
      const m = /^\s*([-+]?[\d.,]+\s*[a-z"]*)\s*(?:to|tot|\.\.\.?|…|,|;|–|—|\s-\s|(?<=\d)-(?=[\d+-]))\s*([-+]?[\d.,]+\s*[a-z"]*)\s*$/i.exec(t);
      if (m) x = [m[1], m[2]];
    }
  }
  if (x && typeof x === 'object' && !Array.isArray(x)) {
    const o = x as Record<string, unknown>;
    const lo = o.min ?? o.start ?? o.from ?? o.lo ?? o.low ?? o.begin ?? o['0'];
    const hi = o.max ?? o.end ?? o.to ?? o.hi ?? o.high ?? o['1'];
    if (lo !== undefined && hi !== undefined) x = [lo, hi];
    else {
      const c = toMm(o.center ?? o.centre ?? o.mid ?? o.middle);
      const s = toMm(o.size ?? o.length ?? o.width);
      if (c !== undefined && s !== undefined) x = [c - Math.abs(s) / 2, c + Math.abs(s) / 2];
    }
  }
  if (Array.isArray(x)) {
    if (x.length === 1) x = x[0];
    else if (x.length >= 2) {
      const a = toMm(x[0]);
      const b = toMm(x[1]);
      if (a === undefined || b === undefined) return { error: `${what} must be two numbers [start, end] in mm, got ${JSON.stringify(v).slice(0, 60)}` };
      if (a === b) return { flat: a, error: `${what} starts and ends at ${fmt(a)}: give it a size, [start, end] with start < end` };
      return { range: a < b ? [a, b] : [b, a] };
    }
  }
  const one = toMm(x);
  if (one !== undefined && one !== 0) {
    const h = Math.abs(one) / 2;
    return { range: [-h, h], note: `${what} was one number (${fmt(one)}): taken as a size centred at 0, [${fmt(-h)}, ${fmt(h)}]` };
  }
  if (one === 0) return { flat: 0, error: `${what} is 0: give it a size, [start, end] in mm with start < end` };
  if (v === undefined || v === null || v === '') return { error: `${what} is missing: give [start, end] in mm` };
  return { error: `${what} must be [start, end] in mm, got ${JSON.stringify(v).slice(0, 60)}` };
}

const SHAPE_ALIAS: Record<string, Shape> = {
  box: 'box', cube: 'box', cuboid: 'box', block: 'box', plate: 'box', board: 'box', slab: 'box', rect: 'box', rectangle: 'box', bar: 'box', beam: 'box', wall: 'box',
  rounded_box: 'rounded_box', roundedbox: 'rounded_box', rounded: 'rounded_box', round_box: 'rounded_box', rounded_cube: 'rounded_box', rounded_rectangle: 'rounded_box', fillet_box: 'rounded_box',
  cylinder: 'cylinder', cyl: 'cylinder', rod: 'cylinder', disc: 'cylinder', disk: 'cylinder', peg: 'cylinder', pin: 'cylinder', round: 'cylinder', post: 'cylinder', shaft: 'cylinder', dowel: 'cylinder',
  cone: 'cone', taper: 'cone', tapered: 'cone', frustum: 'cone',
  sphere: 'sphere', ball: 'sphere', ellipsoid: 'sphere', globe: 'sphere',
  tube: 'tube', pipe: 'tube', ring: 'tube', hollow_cylinder: 'tube', sleeve: 'tube', bushing: 'tube',
  limb: 'limb', arm: 'limb', leg: 'limb', finger: 'limb', neck: 'limb', capsule: 'limb', bent_limb: 'limb', curve: 'limb', tapered_cylinder: 'limb', branch: 'limb',
  horn: 'horn', antler: 'horn', tusk: 'horn', claw: 'claw', talon: 'claw', nail: 'claw', spike: 'spike', thorn: 'spike', spine: 'spike', ear: 'ear', tail: 'tail', tentacle: 'tail', tooth: 'tooth', teeth: 'tooth', fang: 'tooth',
};
const shapeOf = (v: unknown): Shape | 'hole' | undefined => {
  const s = String(v ?? '').toLowerCase().trim().replace(/[\s-]+/g, '_');
  if (/^(?:hole|bore|drill|drill_hole)$/.test(s)) return 'hole';
  return SHAPE_ALIAS[s] ?? SHAPE_ALIAS[s.replace(/s$/, '')];
};
/** R301: an unknown shape on a part called "left_horn_tip": its name says what it is. */
const shapeByName = (name: string): Grown | undefined => {
  for (const w of name.split('_')) {
    const s = shapeOf(w);
    if (s && s !== 'hole' && isGrown(s)) return s;
  }
  return undefined;
};
const vecOf = (v: unknown): [number, number, number] | undefined => {
  const x = typeof v === 'string' ? parseJson(v.trim().replace(/^\(/, '[').replace(/\)$/, ']')) : v;
  if (!Array.isArray(x) || x.length < 3) return undefined;
  const n = x.slice(0, 3).map((e) => toMm(e));
  return n.every((e) => e !== undefined) && n.some((e) => e !== 0) ? (n as [number, number, number]) : undefined;
};

const axisOf = (v: unknown): Axis | undefined => {
  const s = String(v ?? '').toLowerCase().trim();
  if (s === 'x' || s === 'y' || s === 'z') return s;
  if (/^(?:vertical|up|down|height|top|bottom|z[- ]?axis|top to bottom|up-?down)$/.test(s)) return 'z';
  if (/^(?:front|back|depth|front to back|front-?back|y[- ]?axis|through)$/.test(s)) return 'y';
  if (/^(?:left|right|width|side|sideways|left to right|left-?right|x[- ]?axis)$/.test(s)) return 'x';
  return undefined;
};

const COLOURS: Record<string, [number, number, number]> = {
  red: [0.8, 0.1, 0.1], green: [0.15, 0.6, 0.2], blue: [0.15, 0.3, 0.8], white: [0.95, 0.95, 0.95], black: [0.08, 0.08, 0.08], grey: [0.5, 0.5, 0.5], gray: [0.5, 0.5, 0.5],
  yellow: [0.95, 0.8, 0.1], orange: [0.95, 0.5, 0.1], brown: [0.45, 0.28, 0.15], wood: [0.65, 0.45, 0.25], silver: [0.75, 0.75, 0.78], gold: [0.85, 0.65, 0.2],
  pink: [0.95, 0.55, 0.7], purple: [0.5, 0.2, 0.6], beige: [0.85, 0.78, 0.62], terracotta: [0.72, 0.36, 0.24],
};
const colourOf = (v: unknown): [number, number, number] | undefined => {
  if (v === undefined || v === null || v === '') return undefined;
  let c: unknown = v;
  if (typeof c === 'string') {
    const s = c.trim().toLowerCase();
    if (COLOURS[s]) return COLOURS[s];
    const hex = /^#?([0-9a-f]{6})$/.exec(s);
    if (hex) return [0, 2, 4].map((i) => r3(parseInt(hex[1].slice(i, i + 2), 16) / 255)) as [number, number, number];
    c = s.startsWith('[') || s.startsWith('(') ? parseJson(s.replace(/^\(/, '[').replace(/\)$/, ']')) : s.split(/[\s,]+/);
  }
  if (Array.isArray(c) && c.length >= 3) {
    const n = c.slice(0, 3).map((x) => Number(x));
    if (n.every((x) => Number.isFinite(x) && x >= 0)) {
      const k = n.some((x) => x > 1) ? 255 : 1;
      return n.map((x) => r3(Math.min(1, x / k))) as [number, number, number];
    }
  }
  return undefined;
};

/** {axis, deg} from {axis, deg|degrees|angle}, a number (about slant_axis, default x) or "20 about y" / "x 20". */
const slantOf = (v: unknown, axisHint: unknown): { axis: Axis; deg: number } | undefined => {
  if (v === undefined || v === null || v === '' || v === 0 || v === false) return undefined;
  if (typeof v === 'object' && !Array.isArray(v)) {
    const o = v as Record<string, unknown>;
    const deg = Number(o.deg ?? o.degrees ?? o.angle ?? o.value);
    const axis = axisOf(o.axis ?? o.about ?? axisHint) ?? 'x';
    return Number.isFinite(deg) && deg !== 0 ? { axis, deg } : undefined;
  }
  if (typeof v === 'string') {
    const deg = Number(/[-+]?\d+(?:\.\d+)?/.exec(v)?.[0]);
    const axis = axisOf(/\b([xyz])\b/i.exec(v)?.[1]) ?? axisOf(axisHint) ?? 'x';
    return Number.isFinite(deg) && deg !== 0 ? { axis, deg } : undefined;
  }
  const deg = Number(v);
  return Number.isFinite(deg) && deg !== 0 ? { axis: axisOf(axisHint) ?? 'x', deg } : undefined;
};

/** A name as the script uses it ("Hook arm!" → hook_arm). */
export const identOf = (v: unknown, fallback: string) => {
  const s = String(v ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 30)
    .replace(/_+$/, '');
  return !s ? fallback : /^\d/.test(s) ? `p_${s}` : s;
};

/** A list from an array, a JSON string of one, or one object. */
const listOf = (v: unknown): { list: unknown[] } | { error: string } => {
  if (v === undefined || v === null || v === '') return { list: [] };
  // The argument check wraps a string in a list for an array parameter: ["[{...}]"].
  let x: unknown = Array.isArray(v) && v.length === 1 && typeof v[0] === 'string' && /^\s*[[{]/.test(v[0]) ? v[0] : v;
  if (typeof x === 'string') {
    const t = x.trim();
    x = parseJson(t) ?? parseJson(t.replace(/'/g, '"'));
    if (x === undefined) return { error: `could not read it as JSON (${t.slice(0, 60)}…)` };
  }
  if (Array.isArray(x)) return { list: x };
  if (x && typeof x === 'object') {
    const o = x as Record<string, unknown>;
    // {"plate": {...}, "arm": {...}}: named entries.
    if (!('shape' in o) && !('x' in o) && !('axis' in o) && !('parts' in o) && Object.values(o).every((e) => e && typeof e === 'object' && !Array.isArray(e)))
      return { list: Object.entries(o).map(([k, e]) => ({ name: k, ...(e as object) })) };
    return { list: [o] };
  }
  return { error: 'it must be a list of objects' };
};

/** Does the call give blocks (parts / holes / cuts) at all? */
export function hasBlocks(a: Record<string, unknown>): boolean {
  const given = (v: unknown) => v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && !v.length);
  return given(a.parts) || given(a.holes) || given(a.cuts) || given(a.blocks);
}

type PartRead = { part: BlockPart; asCut?: boolean; /** R301: sides whose start and end are the same; no ranges at all (it stands "on" a part). */ flat?: Axis[]; placeless?: boolean } | { error: string };

function readPart(raw: unknown, i: number, kind: 'part' | 'cut', notes: string[]): PartRead {
  const label = `${kind} ${i + 1}`;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: `${label} must be an object like {"name":"plate","shape":"box","x":[-15,15],"y":[0,5],"z":[0,80]}` };
  const o = raw as Record<string, unknown>;
  const name = identOf(o.name ?? o.id ?? o.label, `${kind}_${i + 1}`);
  const who = `${kind} ${name}`;
  const shapeRaw = o.shape ?? o.type ?? o.kind ?? 'box';
  const shape = shapeOf(shapeRaw) ?? (kind === 'part' ? shapeByName(name) : undefined);
  if (!shape) return { error: `${who}: shape "${String(shapeRaw).slice(0, 30)}" is not known; use one of ${SHAPES.join(', ')}, ${GROWN.join(', ')}` };
  if (!shapeOf(shapeRaw)) notes.push(`${who}: shape "${String(shapeRaw).slice(0, 30)}" is not known, made as a ${shape}`);
  const grown = shape !== 'hole' && isGrown(shape);
  const on = grown && typeof o.on === 'string' && o.on.trim() ? identOf(o.on, '') : '';
  const flat: Axis[] = [];
  let missing = 0;
  // x/y/z from ranges, or from a size + a centre ("size":[30,5,80], "center":[0,2.5,40]).
  const size = Array.isArray(o.size) ? o.size : Array.isArray(o.dimensions) ? o.dimensions : undefined;
  const at = Array.isArray(o.center) ? o.center : Array.isArray(o.centre) ? o.centre : Array.isArray(o.position) ? o.position : Array.isArray(o.at) ? o.at : undefined;
  const ranges: Partial<Record<Axis, Range>> = {};
  for (const [n, ax] of AXES.entries()) {
    let v = o[ax] ?? o[ax.toUpperCase()];
    if (v === undefined && size && size.length >= 3) {
      const s = toMm(size[n]);
      const c = at && at.length >= 3 ? toMm(at[n]) : 0;
      if (s !== undefined && c !== undefined) v = [c - Math.abs(s) / 2, c + Math.abs(s) / 2];
    }
    const r = toRange(v, `${who} ${ax}`);
    if ('error' in r) {
      // R301: [c, c] means "centre c": its size comes from the sides that are known (settle).
      if (r.flat !== undefined && kind === 'part') {
        flat.push(ax);
        ranges[ax] = [r.flat, r.flat];
        continue;
      }
      if (on && v === undefined) {
        missing++;
        ranges[ax] = [0, 0];
        continue;
      }
      return { error: r.error };
    }
    if (r.note) notes.push(r.note);
    ranges[ax] = r.range;
  }
  const part: BlockPart = { name, shape: shape === 'hole' ? 'cylinder' : shape, x: ranges.x!, y: ranges.y!, z: ranges.z! };
  if (part.shape === 'cylinder' || part.shape === 'cone' || part.shape === 'tube') {
    const given = axisOf(o.axis ?? o.direction ?? o.along);
    // No axis: the side whose two other sides are most alike (a round cross-section).
    const sz = AXES.map((a) => part[a][1] - part[a][0]);
    const guess = AXES.map((a, n) => ({ a, d: Math.abs(sz[(n + 1) % 3] - sz[(n + 2) % 3]) / Math.max(sz[(n + 1) % 3], sz[(n + 2) % 3]) })).sort((p, q) => p.d - q.d)[0].a;
    part.axis = given ?? guess;
  }
  if (isGrown(part.shape)) {
    // Its length runs along the longest side, and code says at which end the tip is (settle).
    part.axis = axisOf(o.axis ?? o.direction ?? o.along);
    const num = (...v: unknown[]) => v.map(toMm).find((x) => x !== undefined && x > 0);
    const base = num(o.base_diameter, o.base, o.thickness, o.diameter);
    const tip = toMm(o.tip_diameter ?? o.end_diameter ?? (Number.isFinite(Number(o.tip)) ? o.tip : undefined));
    const length = num(o.length);
    const bend = Number(o.bend ?? o.curve ?? o.curl);
    if (base) part.base_diameter = base;
    if (tip !== undefined && tip >= 0) part.tip_diameter = tip;
    if (length) part.length = length;
    if (Number.isFinite(bend) && bend !== 0) part.bend = Math.max(-300, Math.min(300, bend));
    if (/^(?:start|bottom|begin|low|down)$/i.test(String(o.tip ?? ''))) part.tip = 'start';
    if (/^(?:end|top|high|up)$/i.test(String(o.tip ?? ''))) part.tip = 'end';
    if (on) {
      part.on = on;
      const at = vecOf(o.at) ?? vecOf(o.position) ?? vecOf(o.center);
      if (at) part.at = at;
    }
    const toward = vecOf(o.toward);
    if (toward) part.toward = toward;
  }
  if (part.shape === 'tube') {
    const w = toMm(o.wall ?? o.thickness ?? o.wall_thickness);
    if (w !== undefined && w > 0) part.wall = w;
  }
  if (part.shape === 'rounded_box') {
    const rr = toMm(o.radius ?? o.r ?? o.round ?? o.fillet);
    if (rr !== undefined && rr > 0) part.radius = rr;
  }
  // R193: a box with a "wall" is hollow and open at the top; "lid" adds one that fits. The AI asks, code does the sums.
  if (kind === 'part' && (part.shape === 'box' || part.shape === 'rounded_box')) {
    const w = toMm(o.wall ?? o.wall_thickness);
    const lid = o.lid === true || o.lid === 'true' ? (w ?? 2) : toMm(o.lid);
    if (w !== undefined && w > 0) {
      if (LID_NAME.test(name)) return { error: `${who}: leave this part out and give the box itself "wall" and "lid" (the thickness of the lid): code makes a lid that fits` };
      const min = Math.min(...(['x', 'y'] as const).map((a) => part[a][1] - part[a][0]));
      if (min <= 2 * w + 1 || part.z[1] - part.z[0] <= w) return { error: `${who}: walls of ${fmt(w)} mm leave no room inside. Give a thinner "wall", or leave "wall" out for a solid block` };
      if ((part.radius ?? 0) > 3 * w) return { error: `${who}: radius ${fmt(part.radius!)} is too round for walls of ${fmt(w)} mm; use at most ${fmt(3 * w)}` };
      if (part.slant || o.slant || o.tilt || o.lean_back) return { error: `${who}: a box with "wall" cannot have a slant or lean back` };
      part.wall = w;
      if (lid !== undefined && lid > 0) part.lid = lid;
    } else if (lid !== undefined && lid > 0) return { error: `${who}: "lid" needs "wall" (the wall thickness) on the same box` };
  }
  if (part.shape === 'cone') {
    const t = toMm(o.tip_diameter ?? o.top_diameter ?? o.end_diameter);
    if (t !== undefined && t >= 0) part.tip_diameter = t;
    if (/^(?:start|bottom|begin|low|down)$/i.test(String(o.tip ?? o.narrow ?? ''))) part.tip = 'start';
  }
  const colourRaw = o.colour ?? o.color;
  const colour = colourOf(colourRaw);
  if (colour) part.color = colour;
  else if (colourRaw !== undefined && colourRaw !== null && colourRaw !== '') notes.push(`${who}: colour "${String(colourRaw).slice(0, 20)}" not known, left out`);
  // R289: a bare "tilt": 15 means leaning back; turned about "x" by +15 the top came to the front.
  const bare = o.tilt !== undefined && o.tilt_axis === undefined && o.slant === undefined && Number.isFinite(Number(o.tilt)) ? o.tilt : undefined;
  const lean = Number(o.lean_back ?? o.leans_back ?? o.lean ?? bare);
  if (Number.isFinite(lean) && lean !== 0) {
    if (Math.abs(lean) > 80) return { error: `${who}: lean_back is in degrees from upright, at most 80 (15 to 25 for a stand)` };
    part.lean_back = lean;
  } else {
    const slant = slantOf(o.slant ?? o.tilt ?? o.rotate ?? o.rotation, o.slant_axis ?? o.tilt_axis);
    if (slant) part.slant = slant;
  }
  if (kind === 'part' && (o.separate === true || o.separate === 'true' || o.loose === true)) part.separate = true;
  const asCut = kind === 'part' && (shape === 'hole' || o.cut === true || o.subtract === true || o.remove === true || o.negative === true);
  if (asCut && flat.length) return { error: `${who} ${flat[0]} starts and ends at ${fmt(part[flat[0]][0])}: give it a size, [start, end] with start < end` };
  return { part, ...(asCut && { asCut }), ...(flat.length && { flat }), ...(missing === 3 && { placeless: true }) };
}

/** Where a grown shape points when nothing else says so: [direction, does "on" decide it]. */
const GROWS: Record<Grown, [number, number, number]> = { limb: [0, 0, -1], horn: [0, 0, 1], claw: [0, -1, 0], spike: [0, 0, 1], ear: [0, 0, 1], tail: [0, 1, 0], tooth: [0, 0, -1] };

/**
 * R301: what is clear is repaired, not sent back (5 tries went on "x starts and ends at 0"): [c, c] is a centre, its size
 * comes from the other sides of the part, or from the parts next to it; a horn "on" the head gets its place from the head.
 */
function settle(read: { part: BlockPart; flat?: Axis[]; placeless?: boolean }[], notes: string[], errors: string[]): void {
  const whole = read.filter((r) => !r.flat && !r.placeless).map((r) => r.part);
  for (const r of read.filter((x) => x.flat)) {
    const { part: p } = r;
    const flat = r.flat!;
    const known = AXES.filter((a) => !flat.includes(a)).map((a) => sizeOf(p, a));
    const boxed = p.shape === 'box' || p.shape === 'rounded_box';
    const away = (q: BlockPart) => Math.hypot(...AXES.map((a) => Math.max(0, gapOn(p, q, a))));
    const near3 = [...whole].filter((q) => q !== p).sort((a, b) => away(a) - away(b));
    let size: number | undefined;
    if (known.length && boxed) {
      // A flat plate: as thick as the thinnest side of the nearest box, never thicker than a quarter of itself.
      const next = near3.find((q) => q.shape === 'box' || q.shape === 'rounded_box');
      size = Math.max(1, Math.min(next ? Math.min(...AXES.map((a) => sizeOf(next, a))) : Infinity, Math.min(...known) / (known.length > 1 ? 10 : 4)));
    } else if (known.length === 2) size = Math.min(...known);
    else if (known.length === 1) size = known[0] / 4;
    else if (near3[0]) size = Math.max(...AXES.map((a) => sizeOf(near3[0], a))) * 0.3;
    if (!size || size <= 0) {
      errors.push(`part ${p.name} ${flat[0]} starts and ends at ${fmt(p[flat[0]][0])}: give it a size, [start, end] with start < end`);
      continue;
    }
    size = r3(size);
    for (const a of flat) p[a] = [r3(p[a][0] - size / 2), r3(p[a][0] + size / 2)];
    notes.push(`part ${p.name}: ${flat.join(' and ')} had the same start and end, taken as its middle with a size of ${fmt(size)} mm (give [start, end] for another size)`);
  }
  const all = read.map((r) => r.part);
  const big = [...all].filter((p) => !read.find((r) => r.part === p)?.placeless).sort((p, q) => vol(q) - vol(p))[0];
  for (const { part: p, placeless } of read) {
    if (!isGrown(p.shape)) continue;
    let host = p.on ? (all.find((q) => q !== p && q.name === p.on) ?? all.find((q) => q !== p && !q.on && (q.name.includes(p.on!) || p.on!.includes(q.name)))) : undefined;
    // Never round in a circle: a on b on a.
    for (let q = host, n = 0; q && n <= all.length; q = q.on ? all.find((x) => x.name === q!.on) : undefined, n++) if (q === p || n === all.length) host = undefined;
    if (p.on && !host) {
      if (placeless) {
        errors.push(`part ${p.name}: there is no part "${p.on}" to stand on. The parts are: ${all.filter((q) => q !== p).map((q) => q.name).join(', ') || 'none'}`);
        continue;
      }
      notes.push(`part ${p.name}: there is no part "${p.on}", so it stands at its own x, y, z`);
      delete p.on;
    }
    if (host) p.on = host.name;
    if (placeless && host) {
      const c = AXES.map((a) => mid(host![a]));
      const half = AXES.map((a) => sizeOf(host!, a) / 2);
      const len = p.length ?? r3(Math.max(...half) * 0.8);
      p.length = len;
      const at = p.at ?? GROWS[p.shape];
      p.at = at as [number, number, number];
      const place = Math.max(...at.map(Math.abs)) > 2;
      const d = place ? at.map((v, i) => v - c[i]) : [...at];
      const long = Math.hypot(...d) || 1;
      const n = d.map((v) => v / long);
      const out = Math.min(...n.map((v, i) => (Math.abs(v) < 1e-6 ? Infinity : half[i] / Math.abs(v))));
      const from = place ? at : c.map((v, i) => v + n[i] * out * 0.85);
      const way = p.toward ? p.toward.map((v) => v / Math.hypot(...p.toward!)) : p.shape === 'tooth' ? GROWS.tooth : n;
      const thick = (p.base_diameter ?? len * 0.3) / 2;
      AXES.forEach((a, i) => (p[a] = [r3(Math.min(from[i], from[i] + way[i] * len) - thick * (1 - Math.abs(way[i]))), r3(Math.max(from[i], from[i] + way[i] * len) + thick * (1 - Math.abs(way[i])))]));
    }
    p.axis ??= [...AXES].sort((a, b) => sizeOf(p, b) - sizeOf(p, a))[0];
    if (!p.tip) {
      // Up for a horn or an ear, down for a claw, a tooth or a leg, and away from the body to the sides.
      const down = p.shape === 'claw' || p.shape === 'tooth' || p.shape === 'limb';
      const start = p.axis === 'z' ? down : big && big !== p ? mid(p[p.axis]) < mid(big[p.axis]) : false;
      if (start) p.tip = 'start';
    }
  }
}

function readHole(raw: unknown, i: number, notes: string[]): { hole: BlockHole } | { error: string } {
  const label = `hole ${i + 1}`;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: `${label} must be an object like {"axis":"y","x":0,"y":2,"z":70,"diameter":5}` };
  const o = raw as Record<string, unknown>;
  const name = identOf(o.name, `hole_${i + 1}`);
  const pt: Partial<Record<Axis, number>> = {};
  for (const ax of AXES) {
    const v = o[ax] ?? o[ax.toUpperCase()];
    if (v === undefined || v === null || v === '') continue;
    const one = toMm(v);
    if (one !== undefined) pt[ax] = one;
    else {
      // A range: its middle.
      const r = toRange(v, `${label} ${ax}`);
      if ('error' in r) return { error: `${label} ${ax} must be one number (the middle of the hole), got ${JSON.stringify(v).slice(0, 40)}` };
      pt[ax] = (r.range[0] + r.range[1]) / 2;
    }
  }
  let axis = axisOf(o.axis ?? o.direction ?? o.along);
  const missing = AXES.filter((a) => pt[a] === undefined);
  // No axis but one coordinate left out: that is the way it goes.
  if (!axis && missing.length === 1) axis = missing[0];
  if (!axis) return { error: `${label}: give axis x, y or z (y = from front to back, z = from top to bottom, x = from left to right)` };
  for (const a of missing) if (a !== axis) return { error: `${label}: give its middle point (x, y and z in mm; ${a} is missing)` };
  const dRaw = o.diameter ?? o.d ?? o.size ?? o.width;
  let d = toMm(dRaw);
  if (d === undefined) {
    const rr = toMm(o.radius ?? o.r);
    if (rr !== undefined) d = rr * 2;
  }
  if (d === undefined && typeof dRaw === 'string') {
    const m = /^\s*M(\d+(?:\.\d+)?)\s*$/i.exec(dRaw);
    if (m) {
      d = Number(m[1]) + 0.4;
      notes.push(`${label} ${dRaw}: made ${fmt(d)} mm (screw clearance)`);
    }
  }
  if (d === undefined || d <= 0) return { error: `${label}: give its diameter in mm (e.g. "diameter": 5)` };
  const hole: BlockHole = { name, axis, x: pt.x ?? 0, y: pt.y ?? 0, z: pt.z ?? 0, diameter: Math.abs(d) };
  const depth = toMm(o.depth ?? o.deep);
  if (depth !== undefined && depth > 0) hole.depth = depth;
  const cs = o.countersink ?? o.countersunk ?? o.csk;
  if (cs === true || cs === 'true' || cs === 'yes') hole.countersink = r3(hole.diameter * 2);
  else {
    const c = toMm(cs);
    if (c !== undefined && c > hole.diameter) hole.countersink = c;
    else if (c !== undefined && c > 0) notes.push(`${label}: countersink ${fmt(c)} is not wider than the hole, left out`);
  }
  return { hole };
}

export type BlocksRead = { ok: true; blocks: Blocks; notes: string[] } | { ok: false; text: string };

/** The blocks of a call, normalised (names unique, ranges ordered, mm), or one clear text why not. */
export function readBlocks(a: Record<string, unknown>): BlocksRead {
  const notes: string[] = [];
  let src: Record<string, unknown> = a;
  // {"blocks": {...}} or {"blocks": "<json>"}: one level deeper.
  if (a.blocks !== undefined && a.parts === undefined) {
    const b = typeof a.blocks === 'string' ? parseJson(a.blocks) : a.blocks;
    if (b && typeof b === 'object' && !Array.isArray(b)) src = { ...a, ...(b as object) };
    else if (Array.isArray(b)) src = { ...a, parts: b };
  }
  const errors: string[] = [];
  const lists: Record<'parts' | 'holes' | 'cuts', unknown[]> = { parts: [], holes: [], cuts: [] };
  for (const key of ['parts', 'holes', 'cuts'] as const) {
    const l = listOf(src[key]);
    if ('error' in l) errors.push(`"${key}": ${l.error}`);
    else lists[key] = l.list;
  }
  // A whole blocks object given as the parts string.
  const inner = lists.parts.length === 1 ? (lists.parts[0] as Record<string, unknown> | null) : null;
  if (inner && typeof inner === 'object' && Array.isArray(inner.parts)) {
    lists.parts = inner.parts as unknown[];
    if (!lists.holes.length && Array.isArray(inner.holes)) lists.holes = inner.holes;
    if (!lists.cuts.length && Array.isArray(inner.cuts)) lists.cuts = inner.cuts;
    if (src.mirror === undefined && inner.mirror !== undefined) src = { ...src, mirror: inner.mirror };
  }
  if (errors.length) return { ok: false, text: errors.join('\n') };
  if (lists.parts.length > MAX_PARTS * 2) return { ok: false, text: `${lists.parts.length} parts: at most ${MAX_PARTS}. Merge small parts into bigger blocks.` };
  const parts: BlockPart[] = [];
  const cuts: BlockPart[] = [];
  const holes: BlockHole[] = [];
  const readParts: { part: BlockPart; flat?: Axis[]; placeless?: boolean }[] = [];
  lists.parts.forEach((p, i) => {
    const r = readPart(p, i, 'part', notes);
    if ('error' in r) return void errors.push(r.error);
    (r.asCut ? cuts : parts).push(r.part);
    if (!r.asCut) readParts.push(r);
  });
  if (!errors.length) settle(readParts, notes, errors);
  lists.cuts.forEach((p, i) => {
    const r = readPart(p, i, 'cut', notes);
    if ('error' in r) errors.push(r.error);
    else cuts.push(r.part);
  });
  lists.holes.forEach((h, i) => {
    const r = readHole(h, i, notes);
    if ('error' in r) errors.push(r.error);
    else holes.push(r.hole);
  });
  if (errors.length) return { ok: false, text: errors.slice(0, 12).join('\n') };
  if (!parts.length) return { ok: false, text: 'Give at least one part in "parts" (holes and cuts only remove).' };
  // Unique names (the script needs them): plate, plate_2…
  const seen = new Set<string>();
  for (const p of [...parts, ...cuts, ...holes]) {
    let n = p.name;
    for (let i = 2; seen.has(n); i++) n = `${p.name}_${i}`;
    p.name = n;
    seen.add(n);
  }
  const m = src.mirror;
  const mirror = m === true || m === 'true' ? 'x' : axisOf(Array.isArray(m) ? m[0] : m);
  if (m !== undefined && m !== null && m !== '' && m !== false && m !== 'none' && !mirror) notes.push(`mirror "${String(m).slice(0, 10)}" not understood (use "x"), left out`);
  return { ok: true, blocks: { parts, holes, cuts, ...(mirror && { mirror }) }, notes };
}

// ---- Geometry checks -----------------------------------------------------------------------------------------------

const idx = (a: Axis) => (a === 'x' ? 0 : a === 'y' ? 1 : 2);
const sizeOf = (p: Pick<BlockPart, Axis>, a: Axis) => p[a][1] - p[a][0];
const vol = (p: BlockPart) => sizeOf(p, 'x') * sizeOf(p, 'y') * sizeOf(p, 'z');
/** Positive: the gap between two boxes along an axis; negative: how deep they overlap; 0: they touch. */
const gapOn = (p: Pick<BlockPart, Axis>, q: Pick<BlockPart, Axis>, a: Axis) => Math.max(p[a][0], q[a][0]) - Math.min(p[a][1], q[a][1]);
const mirrorRange = (r: Range): Range => [-r[1], -r[0]];

/** The play of a rim in its box, on every side. */
const LID_PLAY = 0.3;

/** How far the rim of a lid goes into its box. */
const rimOf = (p: BlockPart) => r3(Math.min(4, (p.z[1] - p.z[0] - (p.wall ?? 0)) / 2));

/** R193: what stands in the box (a divider) and is in the way of the rim of its lid. */
function lidBlocked(b: Blocks): string[] {
  return b.parts.flatMap((p) => {
    if (p.lid === undefined || p.wall === undefined) return [];
    const room = r3(p.z[1] - rimOf(p) - LID_PLAY);
    const w = p.wall;
    return b.parts
      .filter((q) => q !== p && !q.separate && q.z[1] > room + 0.01 && q.z[0] < p.z[1] && (['x', 'y'] as const).every((a) => q[a][0] < p[a][1] - w - LID_PLAY && q[a][1] > p[a][0] + w + LID_PLAY))
      .map((q) => `${q.name} goes up to z ${fmt(q.z[1])}, but the rim of the lid of ${p.name} comes down to ${fmt(p.z[1] - rimOf(p))}: the lid would not close. Let ${q.name} end at z ${fmt(room)}`);
  });
}

/** R193: a box with a wall → its bottom and four walls; with a lid → a loose lid with a rim, above it. */
export function expandHollow(b: Blocks): Blocks {
  if (!b.parts.some((p) => p.wall !== undefined && p.shape !== 'tube')) return b;
  const cuts = [...b.cuts];
  const parts = b.parts.flatMap((p): BlockPart[] => {
    if (p.wall === undefined || p.shape === 'tube') return [p];
    const { wall: w, lid, ...solid } = p;
    const inner = (a: Axis, more: number): Range => [r3(p[a][0] + w + more), r3(p[a][1] - w - more)];
    // Real walls, so dividers inside stay; a rounded box is hollowed by a cut (its corners are one piece).
    const up: Range = [r3(p.z[0] + w), p.z[1]];
    const ix = inner('x', 0);
    const iy = inner('y', 0);
    const plain: BlockPart = { ...solid, shape: 'box' };
    const shell: BlockPart[] =
      p.shape === 'box'
        ? [
            { ...plain, name: `${p.name}_bottom`, z: [p.z[0], up[0]] },
            { ...plain, name: `${p.name}_front`, y: [p.y[0], iy[0]], z: up },
            { ...plain, name: `${p.name}_back`, y: [iy[1], p.y[1]], z: up },
            { ...plain, name: `${p.name}_left`, x: [p.x[0], ix[0]], y: iy, z: up },
            { ...plain, name: `${p.name}_right`, x: [ix[1], p.x[1]], y: iy, z: up },
          ]
        : [solid];
    if (p.shape !== 'box') cuts.push({ name: `${p.name}_inside`, shape: 'box', x: ix, y: iy, z: [up[0], r3(up[1] + 1)] });
    if (lid === undefined) return shell;
    const under = p.z[1] + LID_LIFT;
    const rim = rimOf(p);
    const colour = p.color && { color: p.color };
    return [
      ...shell,
      { name: `${p.name}_lid`, shape: p.shape, x: p.x, y: p.y, z: [r3(under + rim), r3(under + rim + lid)], ...(p.radius !== undefined && { radius: Math.min(p.radius, r3(lid / 2 - 0.1)) }), ...colour, separate: true },
      { name: `${p.name}_lid_rim`, shape: 'box', x: inner('x', LID_PLAY), y: inner('y', LID_PLAY), z: [r3(under), r3(under + rim + Math.min(1, lid / 2))], ...colour, separate: true },
    ];
  });
  return { ...b, parts, cuts };
}

/** The mirror copies made by code (a part that is already the same on both sides gets none). */
export function expandMirror(b: Blocks): Blocks {
  const ax = b.mirror;
  if (!ax) return b;
  // R274: a left foot, a right foot AND "mirror": the other side is there already, so no copy is made on top of it.
  const covers = (o: Range, r: Range) => near(o[0], r[0]) && near(o[1], r[1]);
  const there = (p: BlockPart, all: BlockPart[]) => all.some((o) => o !== p && o.shape === p.shape && AXES.every((a) => covers(o[a], a === ax ? mirrorRange(p[a]) : p[a])));
  const flip = (p: BlockPart, _: number, all: BlockPart[]): BlockPart[] => {
    if (Math.abs(p[ax][0] + p[ax][1]) < 0.01 || there(p, all)) return [];
    const q: BlockPart = { ...p, name: `${p.name}_mirror`, [ax]: mirrorRange(p[ax]) };
    if ((p.shape === 'cone' || isGrown(p.shape)) && p.axis === ax) q.tip = p.tip === 'start' ? 'end' : 'start';
    if (p.slant && p.slant.axis !== ax) q.slant = { axis: p.slant.axis, deg: -p.slant.deg };
    if (p.lean_back && ax !== 'x') q.lean_back = -p.lean_back;
    const turned = (v: [number, number, number]) => v.map((n, i) => (AXES[i] === ax ? -n : n)) as [number, number, number];
    if (p.at) q.at = turned(p.at);
    if (p.toward) q.toward = turned(p.toward);
    // What grows on a part that is copied too grows on the copy.
    if (p.on && all.some((h) => h.name === p.on && Math.abs(h[ax][0] + h[ax][1]) >= 0.01 && !there(h, all))) q.on = `${p.on}_mirror`;
    return [q];
  };
  return {
    parts: b.parts.flatMap((p, i, all) => [p, ...flip(p, i, all)]),
    cuts: b.cuts.flatMap((p, i, all) => [p, ...flip(p, i, all)]),
    holes: b.holes.flatMap((h) => (Math.abs(h[ax]) < 0.01 ? [h] : [h, { ...h, name: `${h.name}_mirror`, [ax]: -h[ax] }])),
  };
}

const ROUND_CROSS = new Set<Shape>(['cylinder', 'cone', 'tube', 'sphere']);

const LID_NAME = /(?:^|_)(?:lid|cap|cover|deksel)(?:_|$)/i;
const LID_FIRST = /^(?:lid|deksel)(?:_|$)/i;

/**
 * R193: does this cut go through this part? The cut that hollows the model leaves an object of its own alone when it
 * only comes up into it from below (a lid drawn closed: its rim hangs in the hollow).
 */
function cutHits(c: BlockPart, p: BlockPart, parts: readonly BlockPart[]): boolean {
  if (!AXES.every((a) => gapOn(p, c, a) < 0)) return false;
  if (!p.separate || c.z[0] >= p.z[0] - 0.01) return true;
  const joined = parts.filter((x) => !x.separate);
  if (!joined.length) return true;
  const model = boundsOf(joined);
  // Wider than the model: the hollow of a cap that goes around it.
  if ((['x', 'y'] as const).some((a) => c[a][0] < model[a][0] - 0.01 || c[a][1] > model[a][1] + 0.01)) return true;
  const covers = (['x', 'y'] as const).every((a) => Math.min(p[a][1], c[a][1]) - Math.max(p[a][0], c[a][0]) > 0.6 * sizeOf(p, a));
  return !(covers && AXES.every((a) => gapOn(model, c, a) < 0));
}

const boxy = (p: BlockPart) => (p.shape === 'box' || p.shape === 'rounded_box') && !p.slant && !p.lean_back;

/** R264: a pallet got the advice for a box with a lid, and the model gave up. */
const BOXY_NAME = /(?:^|[\s_])(?:lid|deksel|cover|box|doos|case|tray|drawer|lade|cap|dop|rim|base|bodem|wall|wand|shell)(?=$|[\s_\d])/i;

/**
 * R193: where an object of its own (a lid) and the model fill the same space: it cannot be put on. Exact for straight
 * boxes and cuts (the space is split at every edge); other shapes are left alone.
 */
function collision(b: Blocks): { p: BlockPart; q: BlockPart; at: Record<Axis, Range> } | undefined {
  if (b.cuts.some((c) => !boxy(c))) return undefined;
  const joined = b.parts.filter((x) => !x.separate && boxy(x));
  for (const p of b.parts.filter((x) => x.separate && boxy(x)))
    for (const q of joined) {
      if (!AXES.every((a) => gapOn(p, q, a) < -0.25)) continue;
      const cuts = b.cuts.filter((c) => cutHits(c, p, b.parts) || cutHits(c, q, b.parts));
      const steps = AXES.map((a) => {
        const lo = Math.max(p[a][0], q[a][0]);
        const hi = Math.min(p[a][1], q[a][1]);
        const e = [...new Set([lo, hi, ...cuts.flatMap((c) => c[a])])].filter((v) => v >= lo && v <= hi).sort((m, n) => m - n);
        return e.slice(1).map((v, i): Range => [e[i], v]).filter((r) => r[1] - r[0] > 0.25);
      });
      for (const x of steps[0])
        for (const y of steps[1])
          for (const z of steps[2]) {
            const cell = { x, y, z };
            if (!cuts.some((c) => AXES.every((a) => mid(cell[a]) > c[a][0] && mid(cell[a]) < c[a][1]))) return { p, q, at: cell };
          }
    }
  return undefined;
}

/** "lid" and "lid_rim": blocks of the same object. */
const sameName = (a: string, b: string) => a.startsWith(`${b}_`) || b.startsWith(`${a}_`);

/** R193: the objects of their own: separate blocks that overlap are one object (a lid with its rim). First the block that names it ("lid" of "lid" + "lid_rim"), else the biggest. */
export function separateObjects(parts: readonly BlockPart[]): BlockPart[][] {
  const groups: BlockPart[][] = [];
  for (const p of parts.filter((x) => x.separate)) {
    const hit = groups.filter((g) => g.some((q) => AXES.every((a) => gapOn(p, q, a) < 0)));
    const one = [...hit.flat(), p];
    for (const g of hit) groups.splice(groups.indexOf(g), 1);
    groups.push(one);
  }
  return groups.map((g) => {
    const head = g.find((p) => g.length > 1 && g.every((q) => q === p || q.name.startsWith(`${p.name}_`))) ?? g.reduce((x, y) => (vol(y) > vol(x) ? y : x));
    return [head, ...g.filter((p) => p !== head)];
  });
}

/**
 * Faces that only touch (or are a hair apart) get OVERLAP by code: the smaller part grows into the other (a round part
 * is moved instead when the face is on its round side, so it stays round). Returns how many joints were closed.
 */
export function closeTouching(parts: BlockPart[]): number {
  let closed = 0;
  for (let i = 0; i < parts.length; i++)
    for (let j = i + 1; j < parts.length; j++) {
      const p = parts[i];
      const q = parts[j];
      if (!!p.separate !== !!q.separate) continue;
      const g = AXES.map((a) => gapOn(p, q, a));
      const touch = AXES.filter((_, n) => g[n] > -OVERLAP + 1e-9 && g[n] <= TOUCH_GAP);
      const over = AXES.filter((_, n) => g[n] < -1e-9);
      if (touch.length !== 1 || over.length !== 2) continue;
      const a = touch[0];
      // R193: two objects of their own that only touch stay two; "lid" and "lid_rim" are one, and so are "lid_top" on "lid_rim".
      if (p.separate && !sameName(p.name, q.name) && !(a === 'z' && LID_FIRST.test(p.name) && LID_FIRST.test(q.name))) continue;
      const need = g[idx(a)] + OVERLAP;
      const [small, big] = vol(p) <= vol(q) ? [p, q] : [q, p];
      const below = small[a][0] < big[a][0];
      const round = ROUND_CROSS.has(small.shape) && (small.shape === 'sphere' || small.axis !== a);
      const d = below ? need : -need;
      if (round) small[a] = [small[a][0] + d, small[a][1] + d];
      else if (below) small[a] = [small[a][0], small[a][1] + need];
      else small[a] = [small[a][0] - need, small[a][1]];
      closed++;
    }
  return closed;
}

const near = (x: number, y: number) => Math.abs(x - y) <= 0.01;
const inside = (v: number, r: Range) => v >= r[0] - 0.01 && v <= r[1] + 0.01;
/** The bounding box of parts, [min, max] per axis. */
export const boundsOf = (parts: readonly Pick<BlockPart, Axis>[]): Record<Axis, Range> =>
  Object.fromEntries(AXES.map((a) => [a, [Math.min(...parts.map((p) => p[a][0])), Math.max(...parts.map((p) => p[a][1]))]])) as Record<Axis, Range>;

/** The parts a hole along an axis through its point runs through. */
const holeHits = (h: BlockHole, parts: readonly BlockPart[], axis: Axis = h.axis) => parts.filter((p) => AXES.every((a) => a === axis || inside(h[a], p[a])));

const AXIS_WAY: Record<Axis, string> = { x: 'left to right', y: 'front to back', z: 'top to bottom' };
const SIDE_WORD: Record<Axis, string> = { x: 'width (x)', y: 'depth (y)', z: 'height (z)' };

/** The checks before running (on the expanded, closed blocks): one concrete line per problem; empty: fine. */
export function blockProblems(b: Blocks, measures: readonly Measure[] = []): string[] {
  const out: string[] = [];
  const parts = b.parts;
  if (parts.length > MAX_PARTS) return [`${parts.length} parts: at most ${MAX_PARTS}. Merge small parts into bigger blocks.`];
  // 1. The size against the asked size: a unit slip (all 10× off), or one side off by a clear factor.
  // R193: the asked size is the box; a lid of its own drawn above it does not count.
  const whole = parts.filter((p) => !p.separate);
  const box = boundsOf(whole.length ? whole : parts);
  // Blocks have fixed directions: width = x, depth = y, height = z, length = the longer of x and y.
  const span = { x: sizeOf(box, 'x'), y: sizeOf(box, 'y'), z: sizeOf(box, 'z') };
  const sized = {
    checks: measures
      .filter((ms) => ms.overall)
      .map((ms) => {
        const a: Axis = ms.kind === 'height' ? 'z' : ms.kind === 'width' ? 'x' : ms.kind === 'depth' ? 'y' : span.x >= span.y ? 'x' : 'y';
        return { measure: ms, axis: a.toUpperCase(), made: span[a], ok: Math.abs(span[a] - ms.mm) <= sizeTolerance(ms.mm) };
      }),
  };
  if (sized.checks.length) {
    const ratios = sized.checks.map((c) => c.made / c.measure.mm);
    const slip = [0.1, 0.01, 0.001, 10].find((f) => ratios.every((q) => Math.abs(q / f - 1) <= 0.15));
    if (slip) {
      const c = sized.checks[0];
      out.push(
        `Everything is ${slip < 1 ? `${fmt(1 / slip)}× too small` : `${fmt(slip)}× too big`} for the asked size: the ${c.measure.kind} is ${fmt(c.made)} mm but ${fmt(c.measure.mm)} mm was asked. All numbers are millimetres (8 cm = 80): ${slip < 1 ? `multiply every number by ${fmt(1 / slip)}` : `divide every number by ${fmt(slip)}`}.`,
      );
    } else {
      const misses = sized.checks.filter((c) => !c.ok);
      const c = misses[0];
      const q = c ? c.made / c.measure.mm : 1;
      if (misses.length === 1 && (q >= 1.5 || q <= 1 / 1.5)) {
        const a = c.axis.toLowerCase() as Axis;
        // The part(s) that set that side: the one reaching highest, and (not for the height) the one reaching lowest.
        const top = [...(whole.length ? whole : parts)].sort((p, r) => r[a][1] - p[a][1])[0];
        const low = [...(whole.length ? whole : parts)].sort((p, r) => p[a][0] - r[a][0])[0];
        const setters = a === 'z' || top === low ? `${top.name} (${a} up to ${fmt(top[a][1])})` : `${low.name} (${a} from ${fmt(low[a][0])}) and ${top.name} (${a} up to ${fmt(top[a][1])})`;
        out.push(`The ${SIDE_WORD[a]} is ${fmt(c.made)} mm but ${fmt(c.measure.mm)} mm was asked (${q > 1 ? `${fmt(q)}× too big` : `${fmt(1 / q)}× too small`}): that side is set by ${setters}.`);
      }
    }
  }
  // 2. Parts that touch nothing: every group of joined parts must hold the biggest group or a separate part.
  const parent = parts.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (let i = 0; i < parts.length; i++) for (let j = i + 1; j < parts.length; j++) if ((parts[i].on === parts[j].name || parts[j].on === parts[i].name || AXES.every((a) => gapOn(parts[i], parts[j], a) <= TOUCH_GAP))) parent[find(i)] = find(j);
  const groups = new Map<number, number[]>();
  parts.forEach((_, i) => groups.set(find(i), [...(groups.get(find(i)) ?? []), i]));
  const plain = [...groups.values()].filter((g) => !g.some((i) => parts[i].separate));
  const weight = (g: number[]) => g.reduce((s, i) => s + vol(parts[i]), 0);
  const main = [...plain].sort((g, h) => weight(h) - weight(g))[0] ?? [];
  for (const g of plain) {
    if (g === main) continue;
    for (const i of g) {
      const p = parts[i];
      let best: { q: BlockPart; gaps: number[]; d: number } | undefined;
      for (const j of main) {
        const gaps = AXES.map((a) => Math.max(0, gapOn(p, parts[j], a)));
        const d = Math.hypot(...gaps);
        if (!best || d < best.d) best = { q: parts[j], gaps, d };
      }
      if (!best) continue;
      const far = AXES.map((a, n) => ({ a, g: best!.gaps[n] }))
        .filter((x) => x.g > TOUCH_GAP)
        .sort((x, y) => y.g - x.g);
      out.push(`${p.name} floats: nearest part ${best.q.name} is ${far.map((x, n) => `${fmt(x.g)} mm${n === 0 ? ' away' : ''} in ${x.a}`).join(' and ')}. Make it touch or overlap (or give "separate": true if it is its own object).`);
    }
  }
  // R193: a lid that is not its own object is fused to the box and never opens.
  const fused = parts.filter((x) => !x.separate && /(?:^|_)(?:lid|deksel)(?:_|$)/i.test(x.name));
  if (fused.length && fused.length < parts.length) out.push(`${fused.map((p) => p.name).join(' and ')} would be fused to the box, so it never opens. Give ${fused.length === 1 ? 'it' : 'each of them'} "separate": true, and draw the lid above the box (a rim under it that goes into the box keeps it in place). Only if it must be fixed on: call it "top"`);
  const hit = collision(b);
  if (hit) {
    const r = (a: Axis) => `${a} ${fmt(hit.at[a][0])} to ${fmt(hit.at[a][1])}`;
    out.push(
      BOXY_NAME.test(b.parts.map((x) => x.name).join(' '))
        ? `${hit.p.name} and ${hit.q.name} fill the same space (${AXES.map(r).join(', ')}), so ${hit.p.name} cannot be put on or taken off. What goes INTO the box must be 0.3 mm smaller than the opening on every side (opening x -48 to 48: rim x -47.7 to 47.7); what lies on top starts at the top edge of the box`
        : `${hit.p.name} is "separate" but fills the same space as ${hit.q.name} (${AXES.map(r).join(', ')}). When it is fixed to the rest (glued, nailed, one print), leave "separate" out: joined parts may touch and overlap. When it is loose, move it out of there`,
    );
  }
  // R193: a cut that goes right through a lid leaves an open ring. The AI gets the same cut, ending inside the lid.
  for (const p of parts.filter((x) => x.separate && LID_NAME.test(x.name)))
    for (const c of b.cuts) {
      const wide = (['x', 'y'] as const).every((a) => Math.min(p[a][1], c[a][1]) - Math.max(p[a][0], c[a][0]) > 0.6 * sizeOf(p, a));
      if (!wide || !cutHits(c, p, parts) || c.z[0] > p.z[0] + 0.01 || c.z[1] < p.z[1] - 0.01) continue;
      const top = Math.max(p.z[0] + sizeOf(p, 'z') / 2, p.z[1] - 2);
      out.push(`${p.name} has no top left: the cut ${c.name} goes right through it (z ${fmt(p.z[0])} to ${fmt(p.z[1])}). Let that cut end inside the lid: "z":[${fmt(c.z[0])},${fmt(top)}], or draw the lid higher, above the box`);
    }
  // 3. A part wholly inside another box does nothing.
  for (const p of parts)
    for (const q of parts) {
      if (p === q || p.on || !!p.separate !== !!q.separate || (q.shape !== 'box' && q.shape !== 'rounded_box')) continue;
      const same = AXES.every((a) => near(p[a][0], q[a][0]) && near(p[a][1], q[a][1]));
      if (AXES.every((a) => p[a][0] >= q[a][0] - 0.01 && p[a][1] <= q[a][1] + 0.01) && !(same && parts.indexOf(p) < parts.indexOf(q))) {
        out.push(`${p.name} is wholly inside ${q.name}: it adds nothing. Move it to where it shows, or leave it out.`);
        break;
      }
    }
  // 4. Holes through no part, or lengthwise through a thin part (it would split it); cuts that remove nothing.
  for (const h of b.holes) {
    const hits = holeHits(h, parts);
    const others = AXES.filter((a) => a !== h.axis);
    if (!hits.length) {
      const would = others.map((a) => ({ a, hit: holeHits(h, parts, a)[0] })).find((x) => x.hit);
      out.push(
        `${h.name} along ${h.axis} at ${others.map((a) => `${a}=${fmt(h[a])}`).join(', ')} goes through no part.${would ? ` Along ${would.a} (${AXIS_WAY[would.a]}) it would go through ${would.hit!.name}.` : ' Put its middle point inside a part.'}`,
      );
      continue;
    }
    if (h.depth !== undefined) continue;
    for (const p of hits) {
      const len = sizeOf(p, h.axis);
      const thin = [...others].sort((x, y) => sizeOf(p, x) - sizeOf(p, y))[0];
      if (len >= 4 * sizeOf(p, thin) && h.diameter >= sizeOf(p, thin) - 0.01) {
        out.push(`${h.name} along ${h.axis} runs lengthwise through ${p.name} (${fmt(len)} mm long) and would cut it in two: ${p.name} is only ${fmt(sizeOf(p, thin))} mm thick in ${thin}. A hole through it goes along ${thin} (${AXIS_WAY[thin]}).`);
        break;
      }
    }
  }
  for (const c of b.cuts) if (!parts.some((p) => AXES.every((a) => gapOn(p, c, a) < 0))) out.push(`cut ${c.name} touches no part: it removes nothing. Put it where it should cut.`);
  return out;
}

// ---- The script ----------------------------------------------------------------------------------------------------

/** The turn that points a Z-up primitive along an axis; "start" points its top end to the low side. */
const TURN: Record<Axis, Record<'end' | 'start', string>> = {
  z: { end: '', start: ' | rot(180, 0, 0)' },
  y: { end: ' | rot(-90, 0, 0)', start: ' | rot(90, 0, 0)' },
  x: { end: ' | rot(0, 90, 0)', start: ' | rot(0, -90, 0)' },
};
const rotAbout = (axis: Axis, deg: number) => ` | rot(${axis === 'x' ? fmt(deg) : 0}, ${axis === 'y' ? fmt(deg) : 0}, ${axis === 'z' ? fmt(deg) : 0})`;

/** One shape at the origin, as Sculta (before its slant and move). */
function shapeExpr(p: BlockPart): string {
  const s = { x: sizeOf(p, 'x'), y: sizeOf(p, 'y'), z: sizeOf(p, 'z') };
  if (p.shape === 'box') return `box(${fmt(s.x)}, ${fmt(s.y)}, ${fmt(s.z)})`;
  if (p.shape === 'rounded_box') {
    const r = Math.max(0.1, Math.min(p.radius ?? 2, Math.min(s.x, s.y, s.z) / 2 - 0.05));
    return `box(${fmt(s.x)}, ${fmt(s.y)}, ${fmt(s.z)}) | bevel(all, ${fmt(r)}, segs=3)`;
  }
  if (p.shape === 'sphere') return `sphere(${fmt(s.x / 2)}, segs=48)${near(s.x, s.y) && near(s.x, s.z) ? '' : ` | scale(1, ${fmt(s.y / s.x)}, ${fmt(s.z / s.x)})`}`;
  const axis = p.axis ?? 'z';
  const len = s[axis];
  const [u, v] = AXES.filter((a) => a !== axis);
  const d = s[u];
  // A cross-section that is not round: stretched along the second cross side after the turn (world directions).
  const f = (a: Axis) => (a === v ? fmt(s[v] / d) : '1');
  const stretch = near(s[u], s[v]) ? '' : ` | scale(${f('x')}, ${f('y')}, ${f('z')})`;
  if (p.shape === 'cylinder') return `cyl(${fmt(d / 2)}, ${fmt(len)}, segs=48)${TURN[axis].end}${stretch}`;
  if (p.shape === 'tube') {
    const wall = Math.max(0.2, Math.min(p.wall ?? Math.max(1, d * 0.1), d / 2 - 0.2));
    return `pipe(${fmt(d / 2)}, ${fmt(d / 2 - wall)}, ${fmt(len)})${TURN[axis].end}${stretch}`;
  }
  const tip = Math.min(d / 2, Math.max(0.05, (p.tip_diameter ?? (p.shape === 'limb' ? d * 0.75 : 0)) / 2));
  return `cone(${fmt(d / 2)}, ${fmt(tip)}, ${fmt(len)}, segs=48)${TURN[axis][p.tip ?? 'end']}${stretch}`;
}

const mid = (r: Range) => (r[0] + r[1]) / 2;
const moveTo = (p: BlockPart) => ` | move(${fmt(mid(p.x))}, ${fmt(mid(p.y))}, ${fmt(mid(p.z))})`;
const rangeText = (p: BlockPart) => AXES.map((a) => `${a} ${fmt(p[a][0])}..${fmt(p[a][1])}`).join(', ');

function partLines(p: BlockPart, ident: string, what = ''): [string, string] {
  const desc = `${p.shape}${p.axis ? ` along ${p.axis}` : ''}${p.slant ? `, slanted ${fmt(p.slant.deg)}° about ${p.slant.axis}` : ''}${p.lean_back ? `, leans back ${fmt(p.lean_back)}°` : ''}`;
  const colour = p.color ? ` | color(${p.color.map(fmt).join(', ')})` : '';
  // Its foot at the origin, the top turned to the back (rot(-90, 0, 0) points up to +y), then to its place.
  if (p.lean_back) return [`# ${what}${p.name}: ${desc}, ${rangeText(p)}`, `${ident} = ${shapeExpr(p)} | move(0, 0, ${fmt(sizeOf(p, 'z') / 2)})${rotAbout('x', -p.lean_back)} | move(${fmt(mid(p.x))}, ${fmt(mid(p.y))}, ${fmt(p.z[0])})${colour}`];
  return [`# ${what}${p.name}: ${desc}, ${rangeText(p)}`, `${ident} = ${shapeExpr(p)}${p.slant ? rotAbout(p.slant.axis, p.slant.deg) : ''}${moveTo(p)}${colour}`];
}

/** The cutters of a hole: the hole (out on both sides, or blind from the nearest face) and its countersink. */
function holeLines(h: BlockHole, hits: readonly BlockPart[], all: readonly BlockPart[]): string[] {
  const a = h.axis;
  const box = boundsOf(all);
  const hit = hits.length ? boundsOf(hits) : box;
  // The face it starts from: the one of the parts it hits nearest its point.
  // A point in the middle: the top (z), the front (y, the side you see) or the right (x).
  const dHigh = Math.abs(h[a] - hit[a][1]);
  const dLow = Math.abs(h[a] - hit[a][0]);
  const fromHigh = Math.abs(dHigh - dLow) < 0.01 ? a !== 'y' : dHigh < dLow;
  const face = fromHigh ? hit[a][1] : hit[a][0];
  const [lo, hi] = h.depth !== undefined ? (fromHigh ? [face - h.depth, face + 1] : [face - 1, face + h.depth]) : [box[a][0] - 1, box[a][1] + 1];
  const at = (c: number) => AXES.map((x) => fmt(x === a ? c : h[x])).join(', ');
  const where = AXES.filter((x) => x !== a).map((x) => `${x}=${fmt(h[x])}`).join(', ');
  const lines = [
    `# ${h.name}: Ø${fmt(h.diameter)} ${h.depth !== undefined ? `${fmt(h.depth)} deep from the ${fromHigh ? 'high' : 'low'} ${a} side` : `right through, ${AXIS_WAY[a]}`}, at ${where}`,
    `_${h.name} = cyl(${fmt(h.diameter / 2)}, ${fmt(hi - lo)}, segs=32)${TURN[a].end} | move(${at((lo + hi) / 2)})`,
  ];
  if (h.countersink !== undefined) {
    // A 90° countersink at that face, 0.5 mm out of it.
    const depth = (h.countersink - h.diameter) / 2 + 0.5;
    const c0 = fromHigh ? face + 0.5 - depth : face - 0.5;
    lines.push(`_${h.name}_countersink = cone(${fmt(h.diameter / 2)}, ${fmt(h.countersink / 2 + 0.5)}, ${fmt(depth)}, segs=32)${TURN[a][fromHigh ? 'end' : 'start']} | move(${at(c0 + depth / 2)})`);
  }
  return lines;
}

/** The whole script from (checked) blocks. `name` is the finished object's name. */
export function blocksScript(b: Blocks, name: string): string {
  const parts = b.parts;
  const main = identOf(name, 'model');
  const used = new Set<string>([main, ...parts.map((p) => `_${p.name}`)]);
  const top = (n: string) => {
    let x = n;
    for (let i = 2; used.has(x); i++) x = `${n}_${i}`;
    used.add(x);
    return x;
  };
  const objects: { ident: string; parts: BlockPart[] }[] = [];
  const joined = parts.filter((p) => !p.separate);
  if (joined.length) objects.push({ ident: main, parts: joined });
  for (const g of separateObjects(parts)) objects.push({ ident: top(g[0].name), parts: g });
  const box = boundsOf(parts);
  const count = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const L: string[] = [
    'units("mm")',
    `# ${main}: made from blocks by HiveMind. ${[count(parts.length, 'part'), ...(b.holes.length ? [count(b.holes.length, 'hole')] : []), ...(b.cuts.length ? [count(b.cuts.length, 'cut')] : [])].join(', ')}. x = left-right, y = front(-)/back(+), z = up. About ${fmt(sizeOf(box, 'x'))} x ${fmt(sizeOf(box, 'y'))} x ${fmt(sizeOf(box, 'z'))} mm.`,
  ];
  for (const p of [...joined, ...objects.filter((o) => o.ident !== main && o.parts.length > 1).flatMap((o) => o.parts)]) L.push(...partLines(p, `_${p.name}`));
  const cutsOf = new Map<string, string[]>(objects.map((o) => [o.ident, []]));
  for (const c of b.cuts) {
    L.push(...partLines(c, `_${c.name}`, 'cut '));
    for (const o of objects) if (o.parts.some((p) => cutHits(c, p, parts))) cutsOf.get(o.ident)!.push(`_${c.name}`);
  }
  for (const h of b.holes) {
    const hits = holeHits(h, parts);
    L.push(...holeLines(h, hits, parts));
    for (const o of objects) if (o.parts.some((p) => hits.includes(p))) cutsOf.get(o.ident)!.push(`_${h.name}`, ...(h.countersink !== undefined ? [`_${h.name}_countersink`] : []));
  }
  const tail = (ident: string) => cutsOf.get(ident)!.map((c) => `\n  | cut(${c})`).join('');
  for (const o of objects) {
    if (o.ident !== main && o.parts.length === 1) {
      // A separate object is written straight under its own name.
      const [comment, line] = partLines(o.parts[0], o.ident, 'separate object ');
      L.push(comment, line + tail(o.ident));
    } else L.push(`${o.ident} = _${o.parts[0].name}${o.parts.slice(1).map((p) => `\n  | add(_${p.name})`).join('')}${tail(o.ident)}`);
  }
  return L.join('\n') + '\n';
}

/** R192: the same (checked) blocks as a Blender script (the helpers of server/blender/hm_blender.py). */
export function blocksBlender(b: Blocks, name: string): string {
  const main = identOf(name, 'model');
  const r = (x: Range) => `(${fmt(x[0])}, ${fmt(x[1])})`;
  const at = (v: Record<Axis, number>) => `(${AXES.map((a) => fmt(v[a])).join(', ')})`;
  const shape = (p: BlockPart, q: string): string => {
    const colour = p.color ? `, color=(${p.color.map(fmt).join(', ')})` : '';
    const size = AXES.map((a) => fmt(sizeOf(p, a))).join(', ');
    let e: string;
    if (p.shape === 'box') e = `box(${q}, ${r(p.x)}, ${r(p.y)}, ${r(p.z)}${colour})`;
    else if (p.shape === 'rounded_box') e = `box(${q}, ${r(p.x)}, ${r(p.y)}, ${r(p.z)}${colour}, radius=${fmt(p.radius ?? 2)})`;
    else if (p.shape === 'sphere') e = `ball(${q}, ${at({ x: mid(p.x), y: mid(p.y), z: mid(p.z) })}, (${size})${colour})`;
    else if (isGrown(p.shape)) {
      const axis = p.axis ?? 'z';
      const cross = AXES.filter((a) => a !== axis).map((a) => sizeOf(p, a));
      const base = p.base_diameter ?? (p.on && p.length ? undefined : Math.min(...cross));
      const [from, to] = p.tip === 'start' ? [1, 0] : [0, 1];
      const foot = { x: mid(p.x), y: mid(p.y), z: mid(p.z), [axis]: p[axis][from] } as Record<Axis, number>;
      const dir = AXES.map((a) => (a === axis ? (p.tip === 'start' ? -1 : 1) : 0));
      const len = p.length ?? sizeOf(p, axis);
      if (p.shape === 'limb' && !p.bend && !p.on) {
        const b = base ?? len * 0.25;
        return `limb(${q}, [${at(foot)}, ${at({ ...foot, [axis]: p[axis][to] } as Record<Axis, number>)}], radii=[${fmt(b / 2)}, ${fmt((p.tip_diameter ?? b * 0.75) / 2)}]${colour})`;
      }
      const more = [
        base !== undefined && `base=${fmt(base)}`,
        (p.tip_diameter ?? (p.shape === 'limb' && base !== undefined ? base * 0.75 : undefined)) !== undefined && `tip=${fmt(p.tip_diameter ?? base! * 0.75)}`,
        p.bend !== undefined ? `bend=${fmt(p.bend)}` : p.shape === 'limb' && 'bend=0',
        p.on && `on=${`p_${p.on}`}`,
        // Without "at" on a part the place is its foot; on a skin the shape grows straight out, unless told where to.
        p.toward ? `toward=(${p.toward.map(fmt).join(', ')})` : !(p.on && p.at) && `toward=(${dir.join(', ')})`,
      ].filter(Boolean);
      // A limb that bends is a tail with a thick end.
      e = `${p.shape === 'limb' ? 'tail' : p.shape}(${q}, ${p.at ? `(${p.at.map(fmt).join(', ')})` : at(foot)}, ${fmt(len)}, ${more.join(', ')}${colour})`;
    } else {
      const axis = p.axis ?? 'z';
      const [u, v] = AXES.filter((a) => a !== axis);
      const d = sizeOf(p, u);
      const end = (n: 0 | 1) => at({ x: mid(p.x), y: mid(p.y), z: mid(p.z), [axis]: p[axis][n] } as Record<Axis, number>);
      const [from, to] = p.shape === 'cone' && p.tip === 'start' ? [end(1), end(0)] : [end(0), end(1)];
      if (p.shape === 'cylinder') e = `cylinder(${q}, ${from}, ${to}, ${fmt(d / 2)}${colour})`;
      else if (p.shape === 'tube') e = `tube(${q}, ${from}, ${to}, ${fmt(d / 2)}, ${fmt(Math.max(0.2, Math.min(p.wall ?? Math.max(1, d * 0.1), d / 2 - 0.2)))}${colour})`;
      else e = `cone(${q}, ${from}, ${to}, ${fmt(d / 2)}, ${fmt(Math.min(d / 2, Math.max(0, (p.tip_diameter ?? 0) / 2)))}${colour})`;
      if (!near(d, sizeOf(p, v))) e = `scale(${e}, (${AXES.map((a) => (a === v ? fmt(sizeOf(p, v) / d) : '1')).join(', ')}))`;
    }
    if (p.lean_back) return `lean_back(${e}, ${fmt(p.lean_back)})`;
    return p.slant ? `turn(${e}, (${AXES.map((a) => (a === p.slant!.axis ? fmt(p.slant!.deg) : '0')).join(', ')}))` : e;
  };
  const box = boundsOf(b.parts);
  const L = [`# ${main}: made from blocks by HiveMind. 1 = 1 mm, x = left-right, y = front(-)/back(+), z = up. About ${fmt(sizeOf(box, 'x'))} x ${fmt(sizeOf(box, 'y'))} x ${fmt(sizeOf(box, 'z'))} mm.`];
  // Every block is a variable p_<name>; a cutter is made once per object it goes through (a cut uses it up).
  const v = (n: string) => `p_${n}`;
  // R301: what grows on a part comes after that part.
  const deep = (p: BlockPart): number => (p.on ? 1 + deep(b.parts.find((q) => q.name === p.on) ?? ({} as BlockPart)) : 0);
  for (const p of [...b.parts].sort((x, y) => deep(x) - deep(y))) L.push(`${v(p.name)} = ${shape(p, JSON.stringify(p.name))}`);
  const joined = b.parts.filter((p) => !p.separate);
  const objects = [...(joined.length ? [{ ident: 'model', parts: joined }] : []), ...separateObjects(b.parts).map((g) => ({ ident: v(g[0].name), parts: g }))];
  if (joined.length) L.push(`model = join(${JSON.stringify(main)}, ${joined.map((p) => v(p.name)).join(', ')})`);
  for (const o of objects) if (o.ident !== 'model' && o.parts.length > 1) L.push(`${o.ident} = join(${JSON.stringify(o.parts[0].name)}, ${o.parts.map((p) => v(p.name)).join(', ')})`);
  for (const c of b.cuts) for (const o of objects) if (o.parts.some((p) => cutHits(c, p, b.parts))) L.push(`cut(${o.ident}, ${shape(c, JSON.stringify(`_${c.name}`))})`);
  for (const h of b.holes) {
    const hits = holeHits(h, b.parts);
    for (const o of objects)
      if (o.parts.some((p) => hits.includes(p)))
        L.push(`hole(${o.ident}, ${at(h)}, "${h.axis}", ${fmt(h.diameter)}${h.depth !== undefined ? `, depth=${fmt(h.depth)}` : ''}${h.countersink !== undefined ? `, countersink=${fmt(h.countersink)}` : ''})  # ${h.name}`);
  }
  for (const g of separateObjects(b.parts)) L.push(`# separate: ${g[0].name}`);
  return L.join('\n') + '\n';
}

/** The blocks as compact JSON (saved next to the script, and shown back to the model to change one number). */
export function blocksJson(b: Blocks): string {
  const part = (p: BlockPart) => ({
    name: p.name,
    shape: p.shape,
    x: p.x.map(r3),
    y: p.y.map(r3),
    z: p.z.map(r3),
    ...(p.axis && { axis: p.axis }),
    ...(p.wall !== undefined && { wall: r3(p.wall) }),
    ...(p.lid !== undefined && { lid: r3(p.lid) }),
    ...(p.radius !== undefined && { radius: r3(p.radius) }),
    ...(p.tip_diameter !== undefined && { tip_diameter: r3(p.tip_diameter) }),
    ...(p.tip === 'start' && { tip: 'start' }),
    ...(p.base_diameter !== undefined && { base_diameter: r3(p.base_diameter) }),
    ...(p.bend !== undefined && { bend: r3(p.bend) }),
    ...(p.on && { on: p.on }),
    ...(p.at && { at: p.at.map(r3) }),
    ...(p.toward && { toward: p.toward.map(r3) }),
    ...(p.length !== undefined && { length: r3(p.length) }),
    ...(p.color && { color: p.color }),
    ...(p.slant && { slant: p.slant }),
    ...(p.lean_back && { lean_back: r3(p.lean_back) }),
    ...(p.separate && { separate: true }),
  });
  return JSON.stringify({
    parts: b.parts.map(part),
    ...(b.holes.length && { holes: b.holes.map((h) => ({ ...h, x: r3(h.x), y: r3(h.y), z: r3(h.z) })) }),
    ...(b.cuts.length && { cuts: b.cuts.map(part) }),
    ...(b.mirror && { mirror: b.mirror }),
  });
}

/**
 * R193: a lid drawn closed makes the whole thing look like a solid block. It is its own object, so code draws it
 * LID_LIFT mm above the box, with its own cuts. Returns how many lids went up. (After the checks: they need it closed.)
 */
const LID_LIFT = 10;
export function liftLids(b: Blocks): number {
  const joined = b.parts.filter((p) => !p.separate);
  if (!joined.length) return 0;
  const model = boundsOf(joined);
  let lifted = 0;
  for (const g of separateObjects(b.parts)) {
    if (!g.some((p) => LID_NAME.test(p.name))) continue;
    const box = boundsOf(g);
    const over = (['x', 'y'] as const).every((a) => gapOn(box, model, a) < 0);
    if (!over || box.z[1] <= model.z[1] || box.z[0] >= model.z[1] + LID_LIFT - 0.01) continue;
    // A hole straight down goes through the lid wherever it is; any other hole would have to move along: leave it closed.
    if (b.holes.some((h) => (h.axis !== 'z' || h.depth !== undefined || h.countersink !== undefined) && holeHits(h, b.parts).some((p) => g.includes(p)))) continue;
    const d = r3(model.z[1] + LID_LIFT - box.z[0]);
    const up = (r: Range): Range => [r3(r[0] + d), r3(r[1] + d)];
    b.cuts = b.cuts.flatMap((c) => {
      if (!g.some((p) => cutHits(c, p, b.parts))) return [c];
      const own = { ...c, name: `${c.name}_lid`, z: up(c.z) };
      return b.parts.some((p) => !g.includes(p) && cutHits(c, p, b.parts)) ? [c, own] : [own];
    });
    for (const p of g) p.z = up(p.z);
    lifted++;
  }
  return lifted;
}

export type BlocksScript = { ok: true; script: string; blocks: Blocks; notes: string[]; partNames: string[]; /** R172: every block with its box in mm, and the ones that are their own object. */ boxes: { name: string; min: number[]; max: number[] }[]; separate: string[]; /** R192: the same model as a Blender script. */ blender: string } | { ok: false; text: string };

/** Read → expand the mirror → close touching faces → check → write. Never throws. */
export function blocksToScript(a: Record<string, unknown>, o: { name: string; measures?: readonly Measure[] }): BlocksScript {
  try {
    const read = readBlocks(a);
    if (!read.ok) return read;
    const full = expandMirror(expandHollow(read.blocks));
    // Copies: the closing must not change the saved blocks.
    const work: Blocks = { parts: full.parts.map((p) => ({ ...p })), cuts: full.cuts, holes: full.holes };
    const closed = closeTouching(work.parts);
    const problems = [...lidBlocked(read.blocks), ...blockProblems(work, o.measures ?? [])];
    if (problems.length) return { ok: false, text: [...problems.map((p) => `- ${p}`), ...read.notes.map((n) => `(note: ${n})`)].join('\n') };
    const lids = liftLids(work);
    const copies = full.parts.length - read.blocks.parts.length;
    const notes = [...read.notes, ...(closed ? [`${closed} joint${closed === 1 ? '' : 's'} that only touched got ${OVERLAP} mm overlap`] : []), ...(lids ? [`the lid is drawn ${LID_LIFT} mm above the box so the inside shows (it fits when you put it on)`] : []), ...(copies ? [`mirror ${read.blocks.mirror}: ${copies} cop${copies === 1 ? 'y' : 'ies'}`] : [])];
    return { ok: true, script: blocksScript(work, o.name), blender: blocksBlender(work, o.name), blocks: read.blocks, notes, partNames: work.parts.map((p) => p.name), boxes: work.parts.map((p) => ({ name: p.name, min: AXES.map((a) => p[a][0]), max: AXES.map((a) => p[a][1]) })), separate: work.parts.filter((p) => p.separate).map((p) => p.name) };
  } catch (e) {
    return { ok: false, text: `The blocks could not be read (${e instanceof Error ? e.message : String(e)}). Send parts as a list of {"name","shape","x":[start,end],"y":[start,end],"z":[start,end]} in mm.` };
  }
}

// ---- Consumed helpers without "_" ----------------------------------------------------------------------------------

/** The names in Sculta's "NOTE: --scene includes 2 consumed helper part(s) [hook, plate]; prefix helpers with '_'". */
export function consumedHelpers(text: string): string[] {
  const m = /consumed helper part(?:\(s\)|s)?\s*\[([^\]]*)\]/i.exec(String(text ?? ''));
  if (!m) return [];
  return [...new Set(m[1].split(',').map((s) => s.trim().replace(/^["'`]|["'`]$/g, '')).filter((s) => /^[A-Za-z]\w*$/.test(s)))];
}

/** Those names become helpers (_name) everywhere in the script outside strings, comments and keyword arguments. */
export function prefixHelpers(script: string, names: readonly string[]): string | undefined {
  // The script with strings and comments blanked (same length), so a name inside one is not touched.
  const code = script.replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g, (s) => s[0] + ' '.repeat(s.length - 2) + s[0]).replace(/#[^\n]*/g, (s) => ' '.repeat(s.length));
  const defined = (n: string) => new RegExp(`^\\s*${n}\\s*=(?!=)`, 'm').test(code);
  const todo = names.filter((n) => defined(n) && !defined(`_${n}`));
  if (!todo.length) return undefined;
  const at: number[] = [];
  for (const n of todo)
    for (const m of code.matchAll(new RegExp(`(?<![\\w.])${n}(?!\\w)`, 'g'))) {
      const i = m.index!;
      // A keyword argument inside a call ("r=5") or a call of a function with that name is not the part.
      const before = code.slice(0, i);
      const after = code.slice(i + n.length);
      if (/[(,]\s*$/.test(before) && /^\s*=(?!=)/.test(after)) continue;
      if (/^\s*\(/.test(after)) continue;
      at.push(i);
    }
  let out = script;
  for (const i of at.sort((p, q) => q - p)) out = `${out.slice(0, i)}_${out.slice(i)}`;
  return out === script ? undefined : out;
}

// ---- Texts for the model -------------------------------------------------------------------------------------------

/** R289: read only when the request really has something that must fit in it (the guide is in every 3D turn). */
export const HOLD_GUIDE = `SOMETHING THAT HAS TO HOLD A THING (a stand, holder, box, case, shelf, clip for a phone, bottle, battery, book, cable): the size of that thing is never the size of your model. Give "holds": {"name", "size":[x,y,z] of the thing as it sits, "at":[x,y,z] = the middle of its underside, "tilt": degrees it leans back, "round": true for a round one, "fixed": true when the model is screwed or clamped on}; code puts it in and measures if it fits. Leave 1 to 2 mm more room than the thing is thick.
Example, a stand for a tablet of 170 wide, 9 thick, 240 high: a base, a lip in front and a plate behind that leans back, 11 mm apart:
{"name":"tablet-stand","parts":[{"name":"base","shape":"box","x":[-70,70],"y":[-30,75],"z":[0,8]},{"name":"lip","shape":"box","x":[-70,70],"y":[-26,-21],"z":[7,24]},{"name":"back","shape":"box","x":[-70,70],"y":[-10,-4],"z":[6,130],"lean_back":18}],"holds":{"name":"tablet","size":[170,9,240],"at":[0,-15,8],"tilt":18}}`;

/** R160: the block way, first and recommended (the direction text and examples of the prototype). */
export const BLOCKS_GUIDE = `3D MODELS (tool make_3d_model). BEST WAY: give "parts" (and "holes", "cuts") instead of a script; code writes the script. Numbers in mm (8 cm = 80).
Directions: x = left (-) to right (+), 0 is the middle. y = front (-) to back (+): what sticks out towards the viewer has negative y. z = down to up, the lowest point is 0.
parts: {"name","shape","x":[start,end],"y":[start,end],"z":[start,end]}; the shape fills that space. Shapes: box, rounded_box (radius), cylinder, cone (tip_diameter), tube (a ROUND pipe, wall), sphere, horn, claw, spike, ear, tail, tooth, limb; a box or rounded_box with "wall" is hollow and open at the top, and "lid" (its thickness) adds a loose lid that fits; cylinder/cone/tube get "axis" = the direction of their length. Optional: "color", "lean_back": degrees (top to the back), "slant":{"axis","deg"}, "separate":true (its own object, e.g. a lid). Parts that belong together must touch or overlap.
holes: {"axis","x","y","z","diameter"}: a round hole right through along axis (y = front to back, z = top to bottom, x = left to right) at that middle point; "depth" makes it blind; "countersink" = its top diameter. cuts: like parts, removed. "mirror":"x" copies all to the other side.
A picture from an angle makes front parts look shifted to the left or right: give x around 0 (like [-8, 8]) unless clearly off to one side. The user's sizes are for the whole object. Work out every part first, also small ones, then check each sits where the picture shows it.
Example, an upright board 60 wide, 4 thick, 90 high with a shelf 40 deep in front and two screw holes:
{"name":"bracket","parts":[{"name":"board","shape":"box","x":[-30,30],"y":[0,4],"z":[0,90]},{"name":"shelf","shape":"box","x":[-30,30],"y":[-40,1],"z":[20,24]}],"holes":[{"axis":"y","x":-20,"y":2,"z":75,"diameter":4},{"axis":"y","x":20,"y":2,"z":75,"diameter":4}]}
Example, a hollow box of 93 x 57 x 34 with 2.2 mm walls, a lid that fits and one divider in the middle (walls and lid come from "wall" and "lid", never draw them yourself; everything else, like a divider or a handle, is a part of its own):
{"name":"box","parts":[{"name":"tray","shape":"box","x":[-46.5,46.5],"y":[-28.5,28.5],"z":[0,34],"wall":2.2,"lid":3},{"name":"divider","shape":"box","x":[-1.1,1.1],"y":[-27,27],"z":[1,29]}]}
The numbers are of the example only: work out your own from the sizes the user gave.`;

/** R160: the Sculta language, shorter, for the shapes blocks cannot do (gears, threads, lathe shapes, text). */
export const SCULTA_SHORT = `SCULTA 3D, only for shapes blocks cannot do (gears, threads, lathe/revolved shapes, text): give a whole Sculta script in "script" instead of parts.
Rules: start with units("mm"). Z-up; X = width, Y = depth (front is -Y), Z = height. Primitives are centred at (0,0,0) unless at=(x,y,z) or z0=Z. Every top-level name is exported; helpers start with _. # comment. A line going on with an op starts with |. Joined parts sink into each other (1 mm or more, also in a figure: head into neck, arm into body); code measures the model and a piece that hangs loose is not finished. Objects meant to be loose (a lid): add a line # separate: lid. Cutters stick out on both sides. Never load().
Prims: box(sx,sy,sz) cyl(r,h,segs=32) cone(r0,r1,h) sphere(r) torus(R,r) pipe(ro,ri,h) [ro = OUTER radius, first] revolve([(r,z),...],segs=48) extrude2d([(x,y),...],z0,z1) gear(z,m=,h=,bore=) arc_tube(center=,rx=,rz=,start=,end=,r=) thread(r0,r1,pitch,turns) text3d("T",height=,depth=).
Ops (| op): add(b) cut(b) intersect(b) mirror(x) array(n,step) radial(n,r=) shell(t,open_top=true) bevel(vertical|top_rim|all, w) move(x,y,z) rot(rx,ry,rz) scale(sx,sy,sz) align_z0(z) mat(name, color=(r,g,b)) color(r,g,b).
Example (a mug):
units("mm")
_body = cyl(40, 90, segs=48, z0=0) | shell(5, open_top=true)
_handle = arc_tube(center=(38, 0, 45), rx=22, rz=25, start=-85, end=85, r=5)
mug = _body | add(_handle)
A hole through an upright plate: cyl(2.5, 20) | rot(90, 0, 0) | move(x, 0, z). Send the WHOLE script or the WHOLE blocks in every call.`;

/** R160: after failed scripts, the way that works for small models. */
export const BLOCKS_OFFER =
  'Scripts keep failing: build it from blocks instead (no script): "parts" with x, y, z as [start, end] in mm, "holes" with axis, x, y, z, diameter. Code writes the script.';

/** Where a model's blocks are saved: next to its script. */
export const blocksPathOf = (scriptPath: string) => scriptPath.replace(/\.(?:sculta|py)$/, '.blocks.json');
