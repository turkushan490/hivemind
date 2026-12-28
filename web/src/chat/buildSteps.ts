// R292: the steps Blender took for a model (server/blender/hm_steps.py), read back: what each one says in plain words, how
// long it plays, and which shapes show after it. No three.js here, so the pace and the words can be tested.

export interface Shape {
  lo: number[];
  hi: number[];
  /** Places, 16 bits each between lo and hi; corners of the triangles (big: 32 bits). Base64. */
  p: string;
  i: string;
  big?: 1;
  /** [red, green, blue, how many triangles], in the order of the triangles. */
  c: number[][];
}
export type Part = { id: number; name: string } & Shape;
export interface Step {
  n: number;
  op: string;
  line: number;
  t: number;
  new?: Part[];
  change?: Part[];
  move?: { id: number; name: string; m: number[][] }[];
  gone?: { id: number; name: string }[];
  using?: string[];
  last?: 1;
}
export interface Steps {
  name?: string;
  script?: string;
  steps: Step[];
  error?: string;
  errorLine?: number;
}

/** Adds lines of a build to what is known already (a broken line is left out). */
export function readLines(into: Steps, lines: readonly string[]): Steps {
  const out: Steps = { ...into, steps: [...into.steps] };
  for (const l of lines) {
    if (!l) continue;
    try {
      const d = JSON.parse(l) as Partial<Step> & { head?: 1; name?: string; script?: string; end?: 1; error?: string };
      if (d.head) Object.assign(out, { name: d.name, script: d.script });
      else if (d.end) Object.assign(out, { ...(d.error && { error: d.error, errorLine: d.line }) });
      else if (typeof d.n === 'number' && typeof d.op === 'string') out.steps.push(d as Step);
    } catch {
      /* half a line: the rest of the build still shows */
    }
  }
  return out;
}

const nice = (n: string) => n.replace(/[._]\d+$/, '').replace(/_/g, ' ').trim() || 'part';
/** "arm", "arm and hand", "arm, hand and 3 more"; two of a kind are said once. */
export function said(names: readonly string[]): string {
  const count = new Map<string, number>();
  for (const n of names.map(nice)) count.set(n, (count.get(n) ?? 0) + 1);
  const xs = [...count].map(([n, k]) => (k > 1 ? `${k} × ${n}` : n));
  if (xs.length <= 1) return xs[0] ?? 'the model';
  return xs.length <= 3 ? `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}` : `${xs.slice(0, 2).join(', ')} and ${xs.length - 2} more`;
}

const MAKES: Record<string, string> = { ball: 'Adds a round shape', box: 'Adds a block', limb: 'Draws a tube', cylinder: 'Adds a cylinder', disc: 'Adds a disc', cone: 'Adds a cone', tube: 'Adds a pipe', ring: 'Adds a ring', lathe: 'Turns a shape round', plate: 'Cuts out a plate', text3d: 'Writes letters', gear: 'Makes a gear', thread: 'Makes a screw thread', loft: 'Shapes', profile: 'Shapes', cloth: 'Drapes cloth', hair: 'Adds hair', eye: 'Adds an eye', spikes: 'Adds spikes', claws: 'Adds claws', plates: 'Adds plates', star: 'Adds a star', copy: 'Copies', mirror: 'Mirrors to the other side', ring_of: 'Repeats in a ring', row_of: 'Repeats in a row', open_file: 'Opens the 3D file', earlier: 'Opens the version before', pieces: 'Takes it apart' };
const DOES: Record<string, string> = { move: 'Moves', turn: 'Turns', scale: 'Resizes', fit: 'Makes to size', color: 'Colours', paint: 'Paints', hollow: 'Hollows out', round_edges: 'Rounds the edges of', smooth: 'Smooths', mouth: 'Cuts a mouth in', bend: 'Bends', hole: 'Drills a hole in', hold: 'Gives to the hand', wear: 'Puts on', hat: 'Makes a hat', cape: 'Makes a cape', staff: 'Makes a staff' };

/** One short line for a step. */
export function stepText(s: Step): string {
  const fresh = (s.new ?? []).map((p) => p.name);
  const gone = (s.gone ?? []).map((p) => p.name);
  const other = [...(s.change ?? []), ...(s.move ?? [])].map((p) => p.name);
  if (s.last) return 'Finished';
  if (s.op === 'equip') return 'Puts everything in its place';
  if (s.op === 'cut') return `Cuts ${said(gone.length ? gone : (s.using ?? []).slice(1))} out of ${said(other.length ? other : (s.using ?? []).slice(0, 1))}`;
  if (s.op === 'blend' || s.op === 'join') return `${s.op === 'blend' ? 'Melts' : 'Joins'} ${gone.length > 1 ? `${gone.length} parts` : 'it'} into one: ${said(fresh.length ? fresh : other)}`;
  if (fresh.length && MAKES[s.op]) return `${MAKES[s.op]}: ${said(fresh)}`;
  if (DOES[s.op]) return `${DOES[s.op]}${/^(?:hat|cape|staff)$/.test(s.op) ? '' : ` ${said(other.length ? other : fresh.length ? fresh : (s.using ?? []))}`}`;
  if (fresh.length) return `Adds ${said(fresh)}`;
  if (gone.length && !other.length) return `Takes away ${said(gone)}`;
  return `Works on ${said(other)}`;
}

// ---- The pace ------------------------------------------------------------------------------------------------------

/** The video ends with one full turn of the finished model. */
export const TURN_S = 4;
const START_S = 0.4;

export interface Clock {
  /** When each step begins, in seconds; it plays until the next one. */
  at: number[];
  /** When the last step stands and the turn begins. */
  built: number;
  total: number;
}
/** A replay takes 10 to 25 seconds, whether there are three steps or six hundred. */
export function clockOf(steps: readonly Step[]): Clock {
  const weight = steps.map((s) => (s.last ? 1.4 : s.op === 'blend' || s.op === 'join' || s.op === 'cut' ? 1.6 : 1));
  const all = weight.reduce((a, b) => a + b, 0) || 1;
  const build = Math.min(24.5, Math.max(10, START_S + all * 0.6 + TURN_S)) - START_S - TURN_S;
  const at: number[] = [];
  let t = START_S;
  for (const w of weight) {
    at.push(t);
    t += (w / all) * build;
  }
  return { at, built: t, total: t + TURN_S };
}
/** Which step plays at this second, and how far it is (0..1). k = -1: nothing yet. */
export function whereAt(c: Clock, t: number): { k: number; u: number } {
  if (!c.at.length || t < c.at[0]) return { k: -1, u: 1 };
  let lo = 0;
  let hi = c.at.length - 1;
  while (lo < hi) {
    const m = (lo + hi + 1) >> 1;
    if (c.at[m] <= t) lo = m;
    else hi = m - 1;
  }
  const end = c.at[lo + 1] ?? c.built;
  return { k: lo, u: Math.min(1, (t - c.at[lo]) / Math.max(1e-3, end - c.at[lo])) };
}
/** Where the camera stands at this second of a replay: a slow walk while it is built, then one full turn. */
export function angleAt(c: Clock, t: number): number {
  const a = -34 + 50 * Math.min(1, t / Math.max(0.1, c.built));
  const u = Math.min(1, Math.max(0, (t - c.built) / TURN_S));
  return a + 360 * u * u * (3 - 2 * u);
}
/** Live: about 0.6 s a step, quicker the more steps are waiting, so the picture never falls far behind Blender. */
export const liveStep = (waiting: number) => Math.max(0.05, 0.62 / (1 + Math.max(0, waiting - 1) / 5));

// ---- What shows after a step ---------------------------------------------------------------------------------------

export type M34 = number[][];
export const STILL: M34 = [
  [1, 0, 0, 0],
  [0, 1, 0, 0],
  [0, 0, 1, 0],
];
/** a after b. */
export const times = (a: M34, b: M34): M34 => a.map((r) => [0, 1, 2, 3].map((j) => r[0] * b[0][j] + r[1] * b[1][j] + r[2] * b[2][j] + (j === 3 ? r[3] : 0)));

export interface Shown {
  id: number;
  name: string;
  shape: Shape;
  m: M34;
}
export type Scene = Map<number, Shown>;
/** The scene after each step, made from the one before. */
export function scenesOf(steps: readonly Step[], before: readonly Scene[] = []): Scene[] {
  const out = before.slice(0, steps.length);
  for (let k = out.length; k < steps.length; k++) {
    const s = steps[k];
    const now: Scene = new Map(k ? out[k - 1] : []);
    for (const g of s.gone ?? []) now.delete(g.id);
    for (const p of [...(s.new ?? []), ...(s.change ?? [])]) now.set(p.id, { id: p.id, name: p.name, shape: p, m: STILL });
    for (const v of s.move ?? []) {
      const was = now.get(v.id);
      if (was) now.set(v.id, { ...was, m: times(v.m, was.m) });
    }
    out.push(now);
  }
  return out;
}
export interface Box {
  lo: number[];
  hi: number[];
}
export function boxOf(scene: Scene | undefined): Box | undefined {
  let b: Box | undefined;
  for (const s of scene?.values() ?? []) {
    for (let c = 0; c < 8; c++) {
      const p = [0, 1, 2].map((i) => ((c >> i) & 1 ? s.shape.hi[i] : s.shape.lo[i]));
      const q = s.m.map((r) => r[0] * p[0] + r[1] * p[1] + r[2] * p[2] + r[3]);
      if (!q.every(Number.isFinite)) continue;
      b ??= { lo: [...q], hi: [...q] };
      for (let i = 0; i < 3; i++) {
        b.lo[i] = Math.min(b.lo[i], q[i]);
        b.hi[i] = Math.max(b.hi[i], q[i]);
      }
    }
  }
  return b;
}
export const bothBoxes = (a: Box | undefined, b: Box | undefined): Box | undefined => (!a ? b : !b ? a : { lo: a.lo.map((x, i) => Math.min(x, b.lo[i])), hi: a.hi.map((x, i) => Math.max(x, b.hi[i])) });

