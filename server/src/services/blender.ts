// R192: 3D models with Blender (4.5 LTS, GPL, in the image at /opt/blender, run as a separate program). The AI writes a
// short Python script with the modelling helpers of server/blender/hm_blender.py; Blender builds the model, saves the
// files and draws four views, on the processor: no graphics card and no ComfyUI. It runs like every other program an AI
// writes for: an argument list (never a shell), an empty environment, its own temporary folder under the sandbox (as the
// unprivileged build user when HiveMind is root), output names chosen here, a time limit, a size limit, two at a time,
// and the turn's stop. hm_blender.py itself refuses scripts that import or reach for anything but modelling.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Model3dFormat } from '@hivemind/shared';
import { lockDataDir } from './build.js';
import { errorLine, nearestName, OUTPUT_MAX, partsOf, SCRIPT_MAX, scultaBin, slot, type ScultaResult } from './model3d.js';
import { chownTree, sandboxDir, sandboxUser } from './sandbox.js';

export const BLENDER_MS = 180_000;
/** What Blender can save here (no STEP: that is a CAD format Blender does not have). */
export const BLENDER_FORMATS: readonly Model3dFormat[] = ['glb', 'stl', '3mf', 'obj', 'blend'];

const here = dirname(fileURLToPath(import.meta.url));

/** hm_blender.py: next to the bundle (image) or in the source tree. */
export const blenderProgram = () => [resolve(here, '../blender/hm_blender.py'), resolve(here, '../../blender/hm_blender.py')].find((p) => existsSync(p));

/** Where Blender is: BLENDER_BIN (tests, another install) or the image's /opt/blender/blender. Undefined: not here. */
export function blenderBin(): string | undefined {
  const p = process.env.BLENDER_BIN?.trim() || '/opt/blender/blender';
  try {
    return statSync(p).isFile() ? p : undefined;
  } catch {
    return undefined;
  }
}
export const blenderAvailable = () => !!blenderBin() && !!blenderProgram();
/** Can make_3d_model work here? Blender, or (an install without it) Sculta. */
export const model3dAvailable = () => blenderAvailable() || !!scultaBin();

/** The helpers and their arguments, for hints (and a test keeps them equal to hm_blender.py). */
export const BLENDER_HELPERS: Record<string, string> = {
  creature: 'name, height=100, color, belly_color, head=0.28, head_width=1, neck=0.03, shoulders=0.4, belly=0.46, depth=0.85, legs=0.24, leg_thick=0.2, feet=0.22, arms=0.34, arm_thick=0.12, pose="ready", tail=0, tail_thick=0.17, tail_up=0.25, snout=0, snout_width=0.62, mouth=True, smile=0.25, ears=0, ear_width=0.5, ear_out=0.6, ear_color, horn=0, horns=0, horn_color, spikes=0, spike_size=0.08, spike_color, belly_plates=0, claws=0, toes=0, claw_size=0.05, claw_color, toe_size=0, stance=1, teeth=0, eyes=0.045, eye_color, pupil, angry=False, lean=0, eyes_up=0, mouth_width=0.62',
  hat: 'body, name="hat", color="purple", style="pointed", height=1, brim=1.45, bend=0.25, band="gold", buckle=None, stars=0, star_color="gold"',
  cape: 'body, name="cape", color="red", length=0.85, wide=1.35, folds=5, collar=True, clasp="gold"',
  staff: 'body, name="staff", hand="right", color="brown", top="orb", top_color="cyan", length=1, thick=0.036',
  star: 'name, at=(x, y, z), r, thick=2, color="gold", points=5, toward=(dx, dy, dz), on=part',
  hold: 'body, part, hand="right"',
  wear: 'body, hat, feather, …',
  mascot: 'name, thing or [parts], face_on=part, color, glove="white", shoe="red", pose="down", arms=0.5, legs=0.32, thick=0.055, feet=0.3, hands=0.2, eyes=0.11, eye_color, pupil, line, smile=0.5, face=True',
  box: 'name, x=(start, end), y=(start, end), z=(start, end), color, radius=0, turn=(rx, ry, rz)',
  ball: 'name, at=(x, y, z), size=(width, depth, height), color, turn=(rx, ry, rz), on=part',
  limb: 'name, points=[(x, y, z), …], radii=[r, …], color',
  cylinder: 'name, start=(x, y, z), end=(x, y, z), r, r2, color',
  disc: 'name, at=(x, y, z) of its back, r, thick=2, color, toward=(dx, dy, dz), dome=0, on=part',
  cone: 'name, start=(x, y, z), end=(x, y, z), r, r2=0, color',
  tube: 'name, start, end, r, wall, color',
  ring: 'name, at, r, thick, color, turn',
  lathe: 'name, profile=[(radius, z), …], at, color',
  plate: 'name, outline=[(x, y), …], z=(start, end), color, turn',
  text3d: 'name, text, at, size, depth, color, turn',
  mesh: 'name, verts, faces, color',
  gear: 'name, teeth, module, height, bore, at, color',
  thread: 'name, diameter, pitch, length, at, color',
  move: 'part, (dx, dy, dz)',
  turn: 'part, (rx, ry, rz), about',
  lean_back: 'part, degrees',
  scale: 'part, factor, about',
  fit: 'part, width, depth, height',
  copy: 'part, name',
  mirror: 'part, name, axis="x"',
  cut: 'part, cutter, …',
  hole: 'part, at=(x, y, z), axis, d, depth, countersink',
  join: 'name, part, part, …',
  blend: 'name, part, part, …, soft',
  color: 'part, colour, roughness, metallic',
  paint: 'part, colour, at=(x, y, z), r',
  hollow: 'part, wall, open_top=True',
  keep_solid: 'part, wall',
  round_edges: 'part, r',
  ring_of: 'part, n, around=(0, 0, 0), axis="z"',
  row_of: 'part, n, step=(dx, dy, dz)',
  earlier: '',
  loft: 'name, sections=[(place, width, depth, dx, dy), …], color, axis="z", round=2',
  profile: 'name, front=[(z, width), …], side=[(z, y_front, y_back), …], color, round=2',
  on: 'part, direction=(dx, dy, dz), at=None, out=0',
  plates: 'name, start, end, n, width, thick, color, on=part, facing=(0, -1, 0)',
  spikes: 'name, points=[(x, y, z), …], n, length, r, color, on=part, toward=(0, 0, 1)',
  claws: 'name, at, toward=(dx, dy, dz), n=3, length, r, spread=25, color, curl=25, both=True, blunt=False',
  eye: 'name, at, r, color="white", pupil="black", look=(0, -1, 0), lid=None, both=True, on=head',
  mouth: 'part, at, width, height, depth, smile=0.25',
  cloth: 'name, z=(bottom, top), r=(bottom, top), at=(x, y), wall=1.5, folds=0, around=360, toward=(0, 1), color',
  hair: 'name, on=head, n=12, length, r, around=(0, 0.3, 1), spread=70, fall=0.6, curl=0, color',
  smooth: 'part, levels=1',
  bend: 'body, part, front=0, out=0, turn=0',
  joint: 'part, other, at="left_forearm" (a bone) or (x, y, z), kind="ball", toward=(dx, dy, dz), axis="x", r, gap=0.35, swing=25, bend=(0, 90), apart=False',
  horn: 'name, at, length, base=thickness at the skin, tip, bend=25, color="white", on=part, toward=(dx, dy, dz), both=False',
  claw: 'name, at, length, base, tip, bend=40, color="white", on=part, toward=(dx, dy, dz), both=False',
  spike: 'name, at, length, base, tip, bend=0, color="white", on=part, toward=(dx, dy, dz), both=False',
  ear: 'name, at, length, base=width, tip, bend=10, color, on=part, toward=(dx, dy, dz), both=False, flat=0.32',
  tail: 'name, at, length, base, tip, bend=45, color, on=part, toward=(dx, dy, dz)',
  tooth: 'name, at, length, base, tip, bend=12, color="white", on=part, toward=(0, 0, -1), both=False',
  skin: 'name, lines=[[(x, y, z), …], …], radii=[[r, …], …], color, levels=2',
  open_file: '"file name", height=mm',
  thicken: 'part, mm=1',
  pose: 'part, about=(x, y, z), turn=(rx, ry, rz), x=(start, end), y=(start, end), z=(start, end), soft=5',
  flat_base: 'part, cut_off=1',
  pieces: 'part',
  take: 'part, x=(start, end), y=(start, end), z=(start, end), name',
};

/** R196: proven example scripts (server/blender/examples), each really run and looked at: the AI asks for one by name. */
const examplesDir = () => {
  const p = blenderProgram();
  return p ? join(dirname(p), 'examples') : undefined;
};

/** The example names with their first comment line ("creature: standing biped creature with …"). */
export function blenderExamples(): { name: string; about: string }[] {
  const dir = examplesDir();
  if (!dir || !existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /^[a-z0-9_]+\.py$/.test(f))
    .sort()
    .map((f) => ({ name: f.replace(/\.py$/, ''), about: (/^#\s*(.+)$/m.exec(readFileSync(join(dir, f), 'utf8'))?.[1] ?? '').trim().slice(0, 160) }));
}

/** One example script by name (only a name from the list: never a path). */
export function blenderExample(name: unknown): string | undefined {
  const n = String(name ?? '').toLowerCase().trim();
  const dir = examplesDir();
  if (!dir || !blenderExamples().some((e) => e.name === n)) return undefined;
  return readFileSync(join(dir, `${n}.py`), 'utf8');
}

/** R196: a side picture the model was drawn from, with its outline in mm (hm_blender.py render_sides). */
export interface BlenderSide {
  side: string;
  png?: Buffer;
  mask?: { w: number; h: number; mm: number; rows: string[] };
}
/** R196: the user's picture of one side, small, as RGBA (code cuts the subject out). */
export interface BlenderRefPixels {
  side: string;
  w: number;
  h: number;
  rgba: Uint8Array;
}
export interface BlenderProfileSlice {
  from: number;
  to: number;
  x: number[];
  y: number[];
}
export type BlenderResult = ScultaResult & { sides?: BlenderSide[]; refPixels?: BlenderRefPixels[]; profile?: BlenderProfileSlice[]; /** R209: the bones in the .blend file. */ rig?: string[]; /** R287: what code measured and could not put right on the finished model. */ measured?: MeasuredFault[]; /** R312: the joints that must move after printing, tried by code. */ joints?: JointCheck[]; /** R287: the share of each named part's skin that can be seen from anywhere, and from the front. */ shown?: ShownPart[] };
export interface JointCheck {
  name: string;
  kind: 'ball' | 'hinge';
  ok: boolean;
  /** Room between the two sides in mm, and how far it turned without hitting anything (hinge: from, to; ball: to every side). */
  gap?: number;
  turns?: number[];
}
export interface MeasuredFault {
  kind: 'hidden' | 'link' | 'eyes' | 'open' | 'joint' | 'list';
  part: string;
  text: string;
}
export interface ShownPart {
  name: string;
  any: number;
  front: number;
  /** R301: where it is, in mm. */
  min?: number[];
  max?: number[];
  /** R319: how many of it can be seen, how long one is (mm, corner to corner) and its colour (#rrggbb). */
  n?: number;
  long?: number;
  color?: string;
}
const SIDE_NAMES = ['front', 'back', 'left', 'right', 'angle', 'angle_back', 'top', 'below'];
const REF_EXT = /^(png|jpe?g|webp|bmp)$/;

/** One short hint, with the fix, for a model that has to repair its script. */
export function blenderHint(error: string, script = ''): string {
  const e = error.toLowerCase();
  if (/name 'units'|name 'cyl'|unsupported operand type\(s\) for \|/.test(e) || /^\s*units\(/m.test(script)) return 'That is the old Sculta language. Write plain Python with the Blender helpers: body = box("body", (-50, 50), (-30, 30), (0, 40), "blue").';
  if (/\bbpy\b|bmesh/.test(script) && !/name '|structrna/.test(e)) return 'Do not write raw bpy code. Write the model again with only the helpers: box, ball, limb, cylinder, cone, tube, lathe, plate, cut, hole, join, blend, mirror (see the guide), without any import.';
  const missing = /name '(\w+)' is not defined/i.exec(error)?.[1];
  if (missing) {
    const near = nearestName(missing, Object.keys(BLENDER_HELPERS));
    return `"${missing}" does not exist${near ? `: use ${near}(${BLENDER_HELPERS[near]})` : '. Give every part to a variable before you use it, and use only the helpers in the guide'}.`;
  }
  const fn = /(\w+)\(\) (?:got|missing|takes)/i.exec(error)?.[1];
  if (fn && BLENDER_HELPERS[fn] !== undefined) return `It is ${fn}(${BLENDER_HELPERS[fn]}).`;
  const prop = /'Object' object has no attribute '(\w+)'/.exec(error)?.[1];
  if (prop) return `Only what creature() or mascot() gives has .head, .torso and such; this is a plain part, without .${prop}.${new RegExp(`^\\s*${prop}\\s*=`, 'm').test(script) ? ` Your script has the part itself: write ${prop} instead (on=${prop}).` : ' Give that part a name of its own and use that name.'}`;
  if (/does not touch/.test(e)) return 'Look at the places in the message and move the cutter into the part; a cutter sticks out on both sides. Places count from the middle, so use half a diameter: something on a 60 mm circle sits at x = 30.';
  if (/empty scene/.test(e)) return 'Names that start with _ are helpers and are left out: give the finished part a name without _.';
  if (/removed|structrna/.test(e)) {
    // Which part, and where it went: without that the same script came back three times.
    const lines = script.split('\n');
    const at = Number(/line (\d+)/.exec(e)?.[1]);
    const words = new Set((lines[at - 1] ?? '').match(/[A-Za-z_]\w*/g) ?? []);
    const eaten = lines.slice(0, Math.max(0, at - 1)).flatMap((l, i) => {
      const m = /^\s*(\w+)\s*=\s*(blend|join|cut|hole)\((.*)/.exec(l);
      const used = m ? [...new Set(m[3].replace(/"[^"]*"|'[^']*'|copy\([^)]*\)/g, ' ').match(/[A-Za-z_]\w*/g) ?? [])].filter((x) => x !== m[1] && words.has(x) && (!BLENDER_HELPERS[x] || lines.some((l2) => new RegExp(`^\\s*${x}\\s*=(?!=)`).test(l2)))) : [];
      return used.length ? [`${used.join(', ')} went into ${m![1]} on line ${i + 1}`] : [];
    });
    return `That part is used up: after cut, join or blend only the result exists.${eaten.length ? ` ${eaten.slice(0, 3).join('; ')}: use that result on line ${at}, and leave the used parts out.` : ''} Use copy(part) first when you need it twice.`;
  }
  if (/not allowed|not needed/.test(e)) return 'Only build the shape: no files, no rendering, no other modules. HiveMind saves the files and makes the pictures.';
  if (/syntax|expected|indent|never closed|unterminated/.test(e)) return 'The Python on that line is wrong: count the brackets and quotes.';
  return 'Fix that line; the rest of the script was not the problem.';
}

function command(bin: string, args: string[]): [string, string[]] {
  return /\.[cm]?js$/i.test(bin) ? [process.execPath, [bin, ...args]] : [bin, args];
}

const at3 = (v: unknown): number[] | undefined => (Array.isArray(v) && v.length === 3 && v.every((x) => Number.isFinite(x)) ? v.map(Number) : undefined);

interface BlenderJson {
  ok?: boolean;
  error?: string;
  system?: boolean;
  parts?: Record<string, unknown>[];
  notes?: string[];
  sides?: { side?: unknown; mask?: { w?: unknown; h?: unknown; mm?: unknown; rows?: unknown[] } }[];
  refs?: { side?: unknown; w?: unknown; h?: unknown; rgba?: unknown }[];
  profile?: BlenderProfileSlice[];
  rig?: unknown[];
  faults?: { kind?: unknown; part?: unknown; text?: unknown }[];
  joints?: { name?: unknown; kind?: unknown; ok?: unknown; gap?: unknown; turns?: unknown }[];
  shown?: { name?: unknown; any?: unknown; front?: unknown; min?: unknown; max?: unknown; n?: unknown; long?: unknown; color?: unknown }[];
}

/** R201: the 3D files open_file() can open. */
export const FILE3D = /\.(?:glb|gltf|stl|obj|ply|3mf|fbx)$/i;
/** R301: the biggest 3D file that is opened. */
export const FILE3D_MAX = 100 * 1024 * 1024;

/** R301: a 3D file is data: nothing in it may point outside itself. Returns what is safe to open, or why not. */
export function safe3d(data: Buffer, ext: string): { data: Buffer } | { error: string } {
  if (!data.length) return { error: 'the file is empty' };
  if (data.length > FILE3D_MAX) return { error: `the file is too big (${Math.round(data.length / 1024 / 1024)} MB, at most ${FILE3D_MAX / 1024 / 1024})` };
  const e = ext.toLowerCase();
  if (e === 'gltf' || e === 'glb') {
    let json: string;
    if (e === 'glb') {
      if (data.length < 20 || data.toString('latin1', 0, 4) !== 'glTF') return { error: 'this is not a real .glb file' };
      json = data.toString('utf8', 20, 20 + Math.min(data.length - 20, data.readUInt32LE(12)));
    } else json = data.toString('utf8');
    try {
      const j = JSON.parse(json) as { buffers?: { uri?: unknown }[]; images?: { uri?: unknown }[] };
      if ([...(j.buffers ?? []), ...(j.images ?? [])].some((x) => typeof x?.uri === 'string' && !x.uri.startsWith('data:'))) return { error: 'its shape or colours are in other files next to it: save it as one .glb file and send that' };
    } catch {
      return { error: 'the file is damaged' };
    }
  }
  // An .obj may name other files for its colours: those lines go.
  if (e === 'obj') return { data: Buffer.from(data.toString('latin1').replace(/^[ \t]*(?:mtllib|call|csh)\b[^\n]*$/gim, ''), 'latin1') };
  if (e === '3mf' && data.toString('latin1', 0, 2) !== 'PK') return { error: 'this is not a real .3mf file' };
  return { data };
}

/** Runs one script. The answer has the same shape as Sculta's, always in mm. The temporary folder is always removed. */
export async function runBlender(o: {
  script: string;
  formats: readonly Model3dFormat[];
  /** The version this one changes: earlier() in the script opens it. heightMm: that model's real height. */
  earlier?: { data: Buffer; ext: 'glb' | 'stl'; heightMm?: number };
  /** R201: 3D files the user put in the chat, for open_file("name") in the script. */
  files?: readonly { name: string; data: Buffer; ext: string }[];
  /** The one overall size the user asked for: the whole model is scaled to it, exactly. */
  fit?: Partial<Record<'width' | 'depth' | 'height', number>>;
  preview?: boolean;
  /** The model is only looked at: nothing is closed or repaired first. */
  asIs?: boolean;
  /** R196: larger pictures of these sides (front, back, left, right, angle), with the outline of the four straight ones. */
  views?: readonly string[];
  /** R211: the views show only this part of the height (shares, 0 = the ground, 1 = the top). */
  zoom?: readonly [number, number];
  /** R196: the user's pictures of sides, read back small so code can cut the subject out and compare outlines. */
  refs?: readonly { side: string; data: Buffer; ext: string }[];
  signal?: AbortSignal;
  timeoutMs?: number;
  /** R292: what the kit does, as it happens (whole lines of steps.jsonl), for the live view. */
  onSteps?: (lines: string[]) => void;
}): Promise<BlenderResult> {
  const bin = blenderBin();
  const program = blenderProgram();
  if (!bin || !program) return { ok: false, kind: 'failed', error: 'Blender is not installed here' };
  const script = String(o.script ?? '');
  if (!script.trim()) return { ok: false, kind: 'refused', error: 'The script is empty' };
  if (Buffer.byteLength(script) > SCRIPT_MAX) return { ok: false, kind: 'refused', error: `The script is too long (at most ${SCRIPT_MAX / 1024} KB)` };
  const formats = [...new Set(o.formats.filter((f) => BLENDER_FORMATS.includes(f)))];
  if (!formats.length) formats.push('glb');
  if (o.signal?.aborted) return { ok: false, kind: 'stopped', error: 'Stopped' };
  let free: () => void;
  try {
    free = await slot(o.signal);
  } catch {
    return { ok: false, kind: 'stopped', error: 'Stopped' };
  }
  const t0 = Date.now();
  const user = sandboxUser();
  const dir = join(sandboxDir, `blender-${randomUUID()}`);
  try {
    if (user) lockDataDir();
    mkdirSync(join(dir, 'home'), { recursive: true });
    if (o.earlier) writeFileSync(join(dir, `earlier.${o.earlier.ext}`), o.earlier.data);
    // Names on disk are chosen here; the script asks by the name the user knows.
    const given = Object.fromEntries(
      (o.files ?? [])
        .filter((f) => FILE3D.test(`.${f.ext}`) && f.data.length)
        .flatMap((f) => {
          const s = safe3d(f.data, f.ext);
          return 'data' in s ? [{ ...f, data: s.data }] : [];
        })
        .slice(0, 4)
        .map((f, i) => {
          const file = `file-${i + 1}.${f.ext.toLowerCase()}`;
          writeFileSync(join(dir, file), f.data);
          return [f.name.toLowerCase(), file];
        }),
    );
    // The program goes along, so the build user needs no rights on HiveMind's own folder.
    writeFileSync(join(dir, 'hm_blender.py'), readFileSync(program));
    const stepsProgram = join(dirname(program), 'hm_steps.py');
    if (existsSync(stepsProgram)) writeFileSync(join(dir, 'hm_steps.py'), readFileSync(stepsProgram));
    const views = [...new Set((o.views ?? []).filter((v) => SIDE_NAMES.includes(v)))];
    // File names are chosen here (side and extension from short lists), never taken from the caller.
    const refs = (o.refs ?? [])
      .filter((r) => SIDE_NAMES.includes(r.side) && REF_EXT.test(r.ext.toLowerCase()) && r.data.length && r.data.length <= OUTPUT_MAX)
      .slice(0, 4)
      .map((r) => {
        const file = `ref-${r.side}.${r.ext.toLowerCase()}`;
        writeFileSync(join(dir, file), r.data);
        return { side: r.side, file };
      });
    writeFileSync(join(dir, 'job.json'), JSON.stringify({ script, formats, preview: o.preview !== false, ...(o.asIs && { asIs: true }), ...(o.onSteps && { steps: true }), ...(views.length && { views }), ...(o.zoom && { zoom: o.zoom }), ...(refs.length && { refs }), ...(o.fit && { fit: o.fit }), ...(Object.keys(given).length && { files: given }), ...(o.earlier && { earlier: `earlier.${o.earlier.ext}`, ...(o.earlier.heightMm && { earlierHeight: o.earlier.heightMm }) }) }));
    if (user) chownTree(dir, user.uid, user.gid);
    const threads = Math.max(2, Math.min(12, Math.floor(availableParallelism() / 2)));
    const [file, argv] = command(bin, ['--background', '--factory-startup', '--threads', String(threads), '--python', join(dir, 'hm_blender.py'), '--', join(dir, 'job.json')]);
    // An empty environment: no HiveMind secrets reach the program.
    const env: Record<string, string> = { HOME: join(dir, 'home'), TMPDIR: dir };
    if (process.platform === 'win32' && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
    const timeoutMs = Math.max(500, o.timeoutMs ?? BLENDER_MS);
    const r = await new Promise<{ code: number | null; err: string; ended?: 'timeout' | 'stopped'; spawnError?: string }>((res) => {
      const win = process.platform === 'win32';
      let err = '';
      let ended: 'timeout' | 'stopped' | undefined;
      let done = false;
      const steps = o.onSteps ? followLines(join(dir, 'steps.jsonl'), o.onSteps) : undefined;
      const child = spawn(file, argv, { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: !win, ...(user && { uid: user.uid, gid: user.gid }) });
      const kill = () => {
        try {
          if (!win && child.pid) process.kill(-child.pid, 'SIGKILL');
          else child.kill('SIGKILL');
        } catch {
          child.kill('SIGKILL');
        }
      };
      const finish = (code: number | null, spawnError?: string) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        steps?.stop();
        o.signal?.removeEventListener('abort', onAbort);
        res({ code, err, ...(ended && { ended }), ...(spawnError && { spawnError }) });
      };
      const timer = setTimeout(() => {
        ended = 'timeout';
        kill();
      }, timeoutMs);
      const onAbort = () => {
        ended = 'stopped';
        kill();
      };
      o.signal?.addEventListener('abort', onAbort, { once: true });
      child.stdout.resume();
      child.stderr.on('data', (d: Buffer) => {
        err = (err + d.toString()).slice(-16 * 1024);
      });
      child.on('error', (e) => finish(null, e.message));
      child.on('close', (c) => finish(c));
    });
    if (r.ended === 'timeout') return { ok: false, kind: 'timeout', error: `Blender did not finish within ${Math.round(timeoutMs / 1000)} seconds: make the model simpler (fewer parts or copies)` };
    if (r.ended === 'stopped' || o.signal?.aborted) return { ok: false, kind: 'stopped', error: 'Stopped' };
    if (r.spawnError) return { ok: false, kind: 'failed', error: `Blender could not start: ${r.spawnError}` };
    let j: BlenderJson | undefined;
    try {
      j = JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8')) as BlenderJson;
    } catch {
      j = undefined;
    }
    if (!j) return { ok: false, kind: r.code === 0 ? 'failed' : 'script', error: `Blender stopped without a model (exit code ${String(r.code)})${r.err.trim() ? `: ${r.err.trim().split('\n').pop()!.slice(0, 300)}` : ': this shape is too heavy or not possible'}` };
    if (!j.ok) {
      const error = String(j.error ?? 'The model could not be made').slice(0, 600);
      const line = errorLine(error);
      return { ok: false, kind: j.system ? 'failed' : 'script', error, ...(line && { line }) };
    }
    const files: Partial<Record<Model3dFormat, Buffer>> = {};
    const warnings: string[] = [];
    for (const f of formats) {
      const path = join(dir, `model.${f}`);
      if (!existsSync(path)) continue;
      const size = statSync(path).size;
      if (size > OUTPUT_MAX) {
        // The 3D view and the printer need these two; another format that is too big is only left out.
        if (f === 'glb' || f === 'stl') return { ok: false, kind: 'refused', error: `The model is too big (${Math.round(size / 1024 / 1024)} MB as .${f}; at most ${OUTPUT_MAX / 1024 / 1024} MB a file): use fewer parts or copies` };
        warnings.push(`The .${f} file was left out: it is too big (${Math.round(size / 1024 / 1024)} MB)`);
        continue;
      }
      files[f] = readFileSync(path);
    }
    if (!Object.keys(files).length) return { ok: false, kind: 'failed', error: 'Blender wrote no model file' };
    const previewPath = join(dir, 'preview.png');
    const preview = existsSync(previewPath) && statSync(previewPath).size <= OUTPUT_MAX ? readFileSync(previewPath) : undefined;
    // Two parts can not share a name in Blender, so a name is a key.
    const { parts, size } = partsOf({ parts: Object.fromEntries((j.parts ?? []).map((p) => [String(p.name), p])) });
    const notes = (j.notes ?? []).map((n) => String(n).replace(/^HM-NOTE /, '')).slice(0, 12);
    const sides: BlenderSide[] = (j.sides ?? []).flatMap((s) => {
      if (!SIDE_NAMES.includes(String(s.side))) return [];
      const p = join(dir, `side-${String(s.side)}.png`);
      const png = existsSync(p) && statSync(p).size <= OUTPUT_MAX ? readFileSync(p) : undefined;
      const m = s.mask;
      const mask = m && Array.isArray(m.rows) && Number.isFinite(m.w) && Number.isFinite(m.h) && Number.isFinite(m.mm) && m.rows.length <= 400 ? { w: Number(m.w), h: Number(m.h), mm: Number(m.mm), rows: m.rows.map(String) } : undefined;
      return [{ side: String(s.side), ...(png && { png }), ...(mask && { mask }) }];
    });
    const refPixels: BlenderRefPixels[] = (j.refs ?? []).flatMap((x) => {
      const rgba = Buffer.from(String(x.rgba ?? ''), 'base64');
      const w = Number(x.w);
      const h = Number(x.h);
      return SIDE_NAMES.includes(String(x.side)) && w > 0 && h > 0 && w * h <= 400 * 400 && rgba.length === w * h * 4 ? [{ side: String(x.side), w, h, rgba: new Uint8Array(rgba) }] : [];
    });
    const profile = Array.isArray(j.profile) ? j.profile.slice(0, 20) : undefined;
    const rig = Array.isArray(j.rig) ? j.rig.filter((x): x is string => typeof x === 'string').slice(0, 60) : [];
    const measured = (Array.isArray(j.faults) ? j.faults : []).flatMap((f): MeasuredFault[] => (/^(?:hidden|link|eyes|open|joint)$/.test(String(f.kind)) && f.text ? [{ kind: String(f.kind) as MeasuredFault['kind'], part: String(f.part ?? '').slice(0, 80), text: String(f.text).slice(0, 400) }] : [])).slice(0, 12);
    const joints = (Array.isArray(j.joints) ? j.joints : []).slice(0, 40).map((x): JointCheck => ({ name: String(x.name).slice(0, 80), kind: x.kind === 'hinge' ? 'hinge' : 'ball', ok: x.ok === true, ...(Number.isFinite(x.gap) && { gap: Number(x.gap) }), ...(Array.isArray(x.turns) && { turns: x.turns.map(Number) }) }));
    const shown = (Array.isArray(j.shown) ? j.shown : []).flatMap((s): ShownPart[] => (s.name && Number.isFinite(s.any) && Number.isFinite(s.front) ? [{ name: String(s.name), any: Number(s.any), front: Number(s.front), ...(at3(s.min) && at3(s.max) && { min: at3(s.min), max: at3(s.max) }), ...(Number.isFinite(s.n) && { n: Number(s.n) }), ...(Number.isFinite(s.long) && { long: Number(s.long) }), ...(/^#[0-9a-f]{6}$/.test(String(s.color)) && { color: String(s.color) }) }] : [])).slice(0, 160);
    return { ok: true, parts, warnings, unit: 'mm', size, files, ...(preview && { preview }), ms: Date.now() - t0, ...(notes.length && { notes }), ...(sides.length && { sides }), ...(refPixels.length && { refPixels }), ...(rig.length && { rig }), ...(measured.length && { measured }), ...(joints.length && { joints }), ...(shown.length && { shown }), ...(profile?.length && { profile }) };
  } finally {
    free();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** R292: the whole lines a program adds to a file, a few times a second. Its trouble is never the build's trouble. */
export function followLines(path: string, tell: (lines: string[]) => void, every = 250, most = 40 * 1024 * 1024): { stop: () => void } {
  let at = 0;
  let rest = Buffer.alloc(0);
  const read = () => {
    try {
      const size = Math.min(statSync(path).size, most);
      if (size <= at) return;
      const buf = Buffer.alloc(size - at);
      const fd = openSync(path, 'r');
      let n = 0;
      try {
        n = readSync(fd, buf, 0, buf.length, at);
      } finally {
        closeSync(fd);
      }
      at += n;
      const all = Buffer.concat([rest, buf.subarray(0, n)]);
      const end = all.lastIndexOf(10);
      rest = Buffer.from(all.subarray(end + 1));
      const lines = end < 0 ? [] : all.subarray(0, end).toString('utf8').split('\n').filter(Boolean);
      if (lines.length) tell(lines);
    } catch {
      /* not there yet, or gone: the live view is extra */
    }
  };
  const t = setInterval(read, every);
  return {
    stop: () => {
      clearInterval(t);
      read();
    },
  };
}

/** Temporary Blender folders a crash left behind. */
export function cleanBlenderLeftovers() {
  try {
    for (const name of readdirSync(sandboxDir)) if (name.startsWith('blender-')) rmSync(join(sandboxDir, name), { recursive: true, force: true });
  } catch {
    /* no sandbox folder yet */
  }
}

/** What the AI reads in a 3D turn: how to build in Blender. Blocks for technical things, a script for everything else. */
export const BLENDER_GUIDE = `BLENDER SCRIPT ("script" of make_3d_model): for figures, animals, characters, toys, plants, food, furniture, curved, round or detailed things, gears, threads, lathe shapes and text. Short Python that ONLY calls the ready-made helpers below: they are already there and do the Blender work. No import, no bpy, no own helper functions, no materials, camera or saving: raw bpy code goes wrong here.
1 = 1 mm. x = left (-) to right (+), 0 is the middle. y = front (-) to back (+): the face looks to -y. z = up, the ground is 0.
Make parts (each returns a part; color is a name or "#rrggbb"):
ball(name, at, size, color, turn=, on=) size = full (width, depth, height); on=part (only ball and disc have it) puts it ON the skin of that part, at is then a direction from its middle as in on(part, at): ball("nose", (0,-1,0), 6, "black", on=head). limb(name, points, radii, color) = a bent round shape through the points, thick or thin per point: arms, legs, tails, necks, ears, horns, claws, branches (a last radius of 0.5 is a point). box(name, x=(a,b), y=(a,b), z=(a,b), color, radius=) cylinder(name, start, end, r, r2, color) (start and end are the middles of its two flat ends) disc(name, at, r, thick, color, toward=(0,-1,0), dome=0) = a round flat plate lying AGAINST a surface (a round screen, dial, button, badge, speaker): at = the middle of its back, toward = where it looks (the front by itself; with on=part away from that part), dome = how far it bulges. cone(name, start, end, r, r2, color) tube(name, start, end, r, wall, color) ring(name, at, r, thick, color, turn=) lathe(name, profile=[(radius,z),...], at, color) plate(name, outline=[(x,y),...], z=(a,b), color, turn=) text3d(name, text, at, size, depth, color, turn=) gear(name, teeth, module, height, bore) thread(name, diameter, pitch, length)
FOR EVERYTHING THAT STANDS ON TWO LEGS (a monster, a cartoon creature, a character): START WITH creature, never place a head, body, arms and legs yourself and never use "parts" (blocks) for it: blocks give a stack of boxes. creature(name, height=100, color=, belly_color=, ...) = a WHOLE standing figure with every part joined and in the right place: body, neck, head, muzzle, arms, legs, feet, tail. You choose what it looks like; all sizes are shares of the height: head (0.28; a child or a cute one 0.4) head_width (1 = round) neck (0.03; long 0.15) shoulders and belly (widths; stocky 0.45 and 0.5, slim 0.22 and 0.24) depth (front to back, 0.85) legs (length 0.24) leg_thick (0.2) feet (0.22) arms (length 0.34) arm_thick (0.12) pose ("ready" = fists in front, "down", "forward", "up" = raised, "out" = wide) tail (length, 0 = none; 0.6 long) tail_thick (0.17) tail_up (0.25) snout (length, 0 = flat face; 0.12) snout_width (share of the head, 0.62) mouth (True) smile (0.25; 0 straight, -0.4 grim, 0.7 happy) ears (length, 0 = none; 0.2) ear_width (0.5) ear_out (0 straight up, 1 sideways up, 1.8 hanging) ear_color (the inside) horn (one on the forehead, length) horns (a pair, length) horn_color spikes (how many down the back and tail) spike_size (0.08) spike_color belly_plates (how many, 0 = a smooth belly; their colour is belly_color) claws and toes (how many claws per hand and per foot; none unless you give them, 3 for a beast) claw_size (0.05) claw_color toe_size (0 = as the claws; 0.1 with toes=1 = one big toe claw) stance (1; 1.5 = legs wide apart, a fighter) teeth (how many fangs, 0 = none) eyes (radius 0.045) eye_color pupil angry (False; True = heavy brows for a fierce one) lean (0.1 = bent forward) eyes_up (0; 1 = big eyes bulging on top of the head, like a frog) mouth_width (0.62; 1 = a very wide mouth). Round and friendly: head=0.42, head_width=1.3, belly=0.58, legs=0.15, eyes=0.08, smile=0.6. ITS EYES, WITH PUPILS, ARE ALREADY THERE: never add eye or pupil parts to it; change eyes, eye_color, pupil or angry, or give eyes=0 first when you must make your own. It gives a list for blend, and each part by name for on(): body.head, body.torso, body.snout, body.tail, body.shoulder, body.hands, body.feet; body.tail_tip is the POINT at the end of the tail: ball("flame", body.tail_tip, (14,14,20), "orange"). ONLY these option names exist; anything else is a part you add yourself. SKELETON AND POSE: every creature gets a real skeleton in its Blender file by itself (hips, chest, neck, head, left_/right_ arm, forearm, hand, leg, shin, foot, tail, tail_mid, tail_tip), so the user can pose and animate it. To pose it yourself, add lines at the END, after blend, in degrees: bend(body, "left_arm", out=70), bend(body, "right_leg", front=35), bend(body, "head", turn=30). front = to the front (a tail: up), out = sideways away from the middle, turn = look to its own left. left is the figure's own left. READY CLOTHES AND GEAR, one line each AFTER blend, code makes them fit (never build your own brimmed hat, cape or staff): hat(body, color="purple", style="pointed", buckle="gold", stars=3) (style also "top", "round") = a hat with a brim above the eyes. cape(body, color="red", length=0.85) = hangs from the shoulders, with a collar and a clasp. staff(body, hand="right", top="crystal") (top also "orb", "star", "none") = a long staff standing on the ground in its hand. With a hat give creature() no horns. star("name", (0,-1,0), r, 2, "gold", on=part) = a flat star ON a part. A detail (star, buckle, badge) must stand 1 mm or more OUT of the part it lies on, and whatever hangs on something needs a link of 1.2 mm or thicker; code measures both. OTHER THINGS IN THE HANDS AND ON THE HEAD: never work out where a hand or the head is. Make the thing by itself around (0,0,0), standing up (a sword with its hilt low and its blade up, a shield as a disc, a helmet or hat with its opening down), and give it to the figure AFTER blend, never also in blend: hold(body, sword, hand="right"), hold(body, shield, hand="left"), wear(body, helmet, feather). Name the part it is held by "handle", "hilt" or "grip" before you join it: that end goes in the hand. Code puts it exactly in the hand or on the head, and it goes along with the pose. To bend an arm start from pose="ready" or "out", never "down" (an arm against a fat belly is one skin with it). Sizes: a sword about 0.45 of the height, a shield 0.35 across, a helmet as wide as the head; anything longer than 0.7 of the height stands on the ground beside the figure. For a pose change of an existing model only add or change bend lines. Keep comments to one or two lines.
FOR A THING THAT CAME ALIVE (a cartoon object, machine, food or household thing with a face, arms and legs): NEVER creature() and never your own arms, legs or face. Build only the thing itself, standing on z = 0, then mascot(name, [thing, extra parts], face_on=part, color=, glove="white", shoe="red", pose="down") = two eyes and a smile on the front of face_on, two arms with gloves (cuff, fingers, thumb), two legs with shoes, joined and standing. color = arms and legs. pose: "down", "out", "up", "hips", "wave". Shares of the thing: arms (0.5) legs (0.32) thick (0.055) feet (0.3; big shoes 0.42) hands (0.2) eyes (0.11) smile (0.5; -0.5 sad). Eyes are white on a dark front, black on a light one, or eye_color, pupil, line (the mouth). It is the finished model: no join after it, so every extra part (antennas, knobs, a hat) goes in the list. A part the user names gets its own part: a round screen is disc(…) and face_on. Mind the shape of the thing: a television or radio is wider than high. bend(name, "left_arm", out=40) works on it.
FOR FOUR-LEGGED ANIMALS, VEHICLES, AND EXTRA PARTS ON A creature: loft(name, [(z, width, depth, dx, dy), ...], color) = a body through cross-sections (a torso, a neck, a snout; axis="y" for a body lying front to back: (y, width, height, dx, dz); round=5 makes it boxy, for car bodies; width 0 at an end = a point). profile(name, front=[(z, width), ...], side=[(z, y_front, y_back), ...], color) = a standing body from its outline seen from the front and from the side. limb(..., flat=0.3) = flattened (ears, leaves, tails, wings); both=True also makes the mirrored one. on(part, (dx, dy, dz)) = the point ON the skin of a part in that direction from its middle: put things there so nothing floats (horn = limb("horn", [on(head, (0,0,1)), on(head, (0,0,1)) + (0,-4,12)], [4,0.5], "white")). eye(name, at, r, on=head, lid="green") = eyeball, pupil and lid, both sides. claws(name, at, toward, n, length, r) = claws or (blunt=True) fingers, both sides. plates(name, start, end, n, width, thick, color, on=body) = belly plates or armour lying on a part. spikes(name, [points], n, length, color=, on=body, toward=(0,1,0)) = spikes standing on the skin along a line. WHAT GROWS OUT OF A BODY, one line each with a length you can change: horn(name, (0,-0.3,1), 24, base=8, bend=30, on=head) = a curved horn from the skin of head in that direction, 24 mm to its tip, 8 thick where it starts, bent 30 degrees to the back; claw, spike, ear, tail and tooth work the same way (both=True also makes the other side; toward= another way, to= where it bends to). Too short? Only change length. skin(name, [[p, p, p], [p, p]], [[r, r, r], [r, r]], color) = one soft body over lines that share a point (a branch, antlers, a hand). hair(name, head, n, length, r, around=(0,0.6,0.4), fall=0.9) = hair locks lying on the head and falling down. cloth(name, (z_bottom, z_top), (r_bottom, r_top), folds=8) = a skirt; around=200, toward=(0,1) = a cape. mouth(part, at, width, smile=0.5) cuts a mouth into the finished skin. smooth(part) rounds a boxy part off. blend(..., detail=2) = a finer skin (slower).
Change parts: mirror(part) = a copy on the other side (x to -x). EVERYTHING THAT COMES IN PAIRS (legs, arms, ears, antennas, wheels) is made ONCE at its own x, never x = 0, and then mirrored. copy(part) move(part,(dx,dy,dz)) turn(part,(rx,ry,rz)) lean_back(part, 15) = leans back 15 degrees about its foot, the top away from the viewer (the back plate of a stand; never turn() for that) scale(part, f) fit(part, height=100) = exactly that size. hole(part, at, axis, d, depth=) cut(part, cutter) hollow(part, wall) round_edges(part, r) ring_of(part, n) = n copies in a circle; put the first one at HALF the circle's diameter (6 bolt holes on a 60 mm circle: the first at x = 30). paint(part, color, at, r) colours a spot of a finished skin. color(part, c, roughness, metallic)
Make it one: blend(name, part, part, ..., soft=2) = ONE smooth skin over organic parts, colours stay. join(name, part, part, ...) = one solid with sharp seams (technical). After cut, join or blend the old parts are used up; give the result a name.
Loops, lists and math work too.
HOW TO MAKE A GOOD FIGURE, IN STAGES (simple technical things skip this): 1) PLAN: the total height, then every part with its place and size as a fraction of the height (from the user's pictures when there are any: where the head starts, how wide the body is at the hips, ...); write the plan as comments at the top. For a creature() the plan is its numbers: read them from the pictures (head height / total height, belly width / total height, ...), build it at once with stage="refine", then change only the numbers that are wrong and add what is special with on(). For anything else: 2) BLOCKOUT: only the big masses (body, head, upper and lower limbs, tail) as loft/ball/limb, each starting INSIDE its neighbour, one side made and mirrored; send it with stage="blockout". 3) LOOK AND MEASURE: the result gives the outline overlap with the user's pictures and where it is too wide or too narrow, and a viewer names faults per side. 4) REFINE the worst part only: send "edit" with just the changed part lines (stage="refine"); a version that measures worse is thrown back automatically and the better one stays. 5) DETAILS: eyes, claws, plates, spikes, hair, mouth (stage="details"). 6) FINAL: stage="final". Use 15 to 40 parts (a creature() is one line and counts as all of them). Words such as fast, quick, simple or easy in the request are about how to WORK (few rounds), never about the look: do not make the figure slim, sporty or bare because of them. Flat colour areas (a belly) stick out 1 or 2 mm. blend() everything that belongs to the body; small parts (eyes, teeth, claws, spikes) stay sharp in a blend and go ON the skin: use on(). Feet flat on z = 0.
PROVEN EXAMPLES: call make_3d_model with example="<name>" (nothing is built, it costs no try) to read the nearest one or two before you write a figure, then work out your own numbers: ${'{EXAMPLES}'}.
Example (a standing horned monster 140 mm high, with a spike on each shoulder added; choose your own numbers from the reference pictures):
body = creature("monster", height=140, color="#4f8a4a", belly_color="cream", head=0.26, snout=0.13, snout_width=0.7, shoulders=0.42, belly=0.46, legs=0.24, leg_thick=0.2, arms=0.36, arm_thick=0.13, tail=0.6, tail_thick=0.18, horn=0.14, ears=0.1, spikes=8, belly_plates=5, claws=3, toes=3, angry=True)
top = on(body.shoulder, (0.7,0,1))
pad = cone("pad", top - (2,0,3), top + (8,0,12), 6, 0, "cream")
monster = blend("monster", body, pad, mirror(pad))
Example (a small sitting dragon, 112 mm; its numbers belong to this dragon, work out your own for another thing or pose):
body = ball("body", (0,0,38), (44,38,56), "purple")
belly = ball("belly", (0,-12,36), (32,20,46), "cream")
neck = limb("neck", [(0,2,58),(0,-2,70)], [13,11], "purple")
head = ball("head", (0,-6,82), (30,34,26), "purple")
snout = ball("snout", (0,-22,78), (18,18,13), "purple")
ear = limb("ear", [(10,2,90),(18,6,104),(20,8,112)], [6,4,0.5], "purple")
eye = ball("eye", (8,-20,87), 5, "black")
horn = cone("horn", (0,-20,83), (0,-28,98), 3.5, 0, "white")
arm = limb("arm", [(18,-4,54),(28,-10,42),(24,-20,34)], [7,6,5], "purple")
leg = limb("leg", [(14,-2,22),(20,-14,14),(18,-18,7)], [13,10,7], "purple")
foot = ball("foot", (18,-24,5), (16,24,10), "purple")
claws = [cone("claw", (18+dx,-34,4), (18+dx,-40,2), 2, 0, "white") for dx in (-5,0,5)]
tail = limb("tail", [(0,14,20),(4,34,10),(14,50,10),(26,56,18)], [11,8,5,1], "purple")
spikes = [cone("spike", (0,14+i*2,60-i*13), (0,28+i*3,66-i*13), 5, 0, "white") for i in range(3)]
dragon = blend("dragon", body, belly, neck, head, snout, ear, mirror(ear), eye, mirror(eye), horn, arm, mirror(arm), leg, mirror(leg), foot, mirror(foot), claws, [mirror(c) for c in claws], tail, spikes, soft=2)
Example (a wall hook, exact sizes):
board = box("board", (-20,20), (0,5), (0,80), "grey", radius=1)
arm = limb("arm", [(0,2,20),(0,-25,18),(0,-34,34)], [6,5,4], "grey")
hook = join("hook", board, arm)
for z in (12, 68): hole(hook, (0,0,z), "y", 4, countersink=8)
Example (a round disc, 50 mm across, 10 high, with 4 screw holes of 5 mm on a 36 mm circle, 16 grooves in the outer edge and a 12 mm hole from below, 6 deep; take away with cut or hole, never with join):
disc = cylinder("disc", (0,0,0), (0,0,10), 25, color="blue")
screw = cylinder("_screw", (18,0,-1), (18,0,11), 2.5)  # holes: at half of 36, inside the disc
cut(disc, ring_of(screw, 4))
groove = cylinder("_groove", (25,0,-1), (25,0,11), 1)  # grooves: on the outer edge
cut(disc, ring_of(groove, 16))
hole(disc, (0,0,0), "z", 12, depth=6)
Example (a mug): mug = lathe("mug", [(0,0),(35,0),(40,6),(40,90),(36,90),(36,8),(0,6)], color="orange"); handle = limb("handle", [(38,0,70),(60,0,65),(62,0,35),(38,0,25)], 5, "orange"); join("mug", mug, handle)
JOINTS THAT MOVE AFTER PRINTING (the user wants a posable, movable or articulated print): a figure is one solid piece until you add them. LAST in the script, after every blend, join and cut: body, arm = joint(body, "arm", at=(28,0,74), toward=(1,0,0), swing=20) cuts that limb off at the place and makes a ball joint (turns every way: shoulder, hip, neck, tail); arm, fore = joint(arm, "fore", at=(44,0,74), kind="hinge", toward=(1,0,0), axis="y", bend=(0,90)) bends one way (elbow, knee). at = the middle of the limb, toward = along the limb away from the body. On a creature() ALWAYS give a bone as at and leave toward out, never your own coordinates: body, arm = joint(body, "arm_l", at="left_arm"); body, sl = joint(body, "shin_l", at="left_shin", kind="hinge", bend=(-40,0)); bones: left_arm, left_forearm, left_leg, left_shin, neck, tail, tail_mid and the right ones. Head and jaw: body, head = joint(body, "head"); body, jaw = joint(body, "jaw") (code cuts the lower jaw under the mouth, on a hinge); proven together with head=0.27, neck=0.12, snout=0.20, no spikes on the neck. Proven to move: creature(..., height=160, pose="out", arms=0.4, arm_thick=0.09, legs=0.34, leg_thick=0.13, tail=0.7), shoulders and tail swing=15, elbows bend=(0,60), knees bend=(-40,0). Short thick limbs stay melted to the body: make them thinner and longer. Limbs 6 mm or more apart and 9 mm or more thick there. It prints in place, already put together; apart=True = push-fit. Code tries every joint: room, hold, turning. A joint that cannot be made is left out and named, the rest of the figure is made.
Objects that belong apart (a lid): add a line "# separate: lid". The WHOLE script only for a new model. After that ALWAYS "edit", also to repair a script that failed: "edit": [{"part": "body", "set": {"horns": 0.15}}] changes only those options of that line, [{"part": "arm", "code": "arm = limb(...)"}]: every line that starts with "arm =" is replaced by that code and the rest stays.`;

/** The guide with the list of proven examples filled in. */
export const blenderGuide = () => BLENDER_GUIDE.replace('{EXAMPLES}', blenderExamples().map((e) => `${e.name} (${e.about.replace(/\s*\(.*$/, '').slice(0, 70)})`).join('; ') || 'none here');
