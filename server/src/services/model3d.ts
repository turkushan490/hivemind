// R157: 3D models in the chat. Sculta (GPL-3.0, github.com/wrong-nebula/sculta, v0.4.7 in the image at /opt/sculta)
// turns a short script into a watertight 3D model in milliseconds, without Blender or a GPU. It runs as a separate
// program: an argument list (never a shell), the script on stdin, an empty environment, its own temporary folder under
// the sandbox (as the unprivileged build user when HiveMind is root), --fs-root that folder, output names chosen HERE
// (Sculta's --fs-root does not limit --out), a time limit, a size limit, at most two at a time, and the turn's stop.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CHAT_FILE_MAX, MODEL3D_FORMATS, type Model3dFormat, type Model3dPart } from '@hivemind/shared';
import { chownTree, sandboxDir, sandboxUser } from './sandbox.js';
import { lockDataDir } from './build.js';

export const SCULTA_VERSION = '0.4.7';
export const SCRIPT_MAX = 64 * 1024;
export const RUN_MS = 30_000;
/** One output file at most this big (the size rule of every chat file), all of them together at most twice that. */
export const OUTPUT_MAX = CHAT_FILE_MAX;
const STDOUT_MAX = 4 * 1024 * 1024;
const PARALLEL = 2;

/** Where the binary is: SCULTA_BIN (tests, another install) or the image's /opt/sculta/sculta. Undefined: not here. */
export function scultaBin(): string | undefined {
  const p = process.env.SCULTA_BIN?.trim() || '/opt/sculta/sculta';
  try {
    return statSync(p).isFile() ? p : undefined;
  } catch {
    return undefined;
  }
}

/** Is Sculta here? (The Windows .exe and a dev machine have none: then the tool is simply not offered.) */
export const model3dAvailable = () => !!scultaBin();

export interface ScultaPart extends Model3dPart {
  volume?: number;
  size?: [number, number, number];
  bboxMin?: [number, number, number];
  bboxMax?: [number, number, number];
}

export type ScultaResult =
  | {
      ok: true;
      parts: ScultaPart[];
      warnings: string[];
      /** The unit of the script (units("mm")); Sculta's default is metres. */
      unit: string;
      /** Width × depth × height of all parts together. */
      size: [number, number, number];
      files: Partial<Record<Model3dFormat, Buffer>>;
      preview?: Buffer;
      ms: number;
      /** R160: Sculta's NOTE lines on stderr (e.g. consumed helper parts that were exported too). */
      notes?: string[];
    }
  | {
      ok: false;
      /** script: Sculta refused the script (a line and a message); refused: our own checks; timeout / stopped / failed. */
      kind: 'script' | 'refused' | 'timeout' | 'stopped' | 'failed';
      error: string;
      line?: number;
    };

/** The unit a script sets with units("mm"); metres when it sets none. */
export function scriptUnit(script: string): string {
  return /^\s*units\(\s*["'](m|cm|mm|um|in|ft)["']\s*\)/m.exec(script)?.[1] ?? 'm';
}

/**
 * load() may only read a file our own code put in the folder (by its plain name): anything else — a path, a variable,
 * a joined string — is refused before Sculta runs. Returns why, or undefined when the script may run.
 */
export function refusedLoad(script: string, allowed: readonly string[] = []): string | undefined {
  // The script with strings and comments blanked (same length), so a load( inside a string or comment is not a call.
  const code = script.replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g, (s) => s[0] + ' '.repeat(s.length - 2) + s[0]).replace(/#[^\n]*/g, (s) => ' '.repeat(s.length));
  for (const m of code.matchAll(/\bload\s*\(/g)) {
    const rest = script.slice(m.index! + m[0].length);
    const name = /^\s*["']([^"'\\/\n]+)["']\s*[,)]/.exec(rest)?.[1];
    if (!name || !allowed.includes(name))
      return name
        ? `load("${name}") is refused: only files HiveMind put next to the script can be loaded, and there is no "${name}". Build the model from primitives instead.`
        : 'load() is refused: only files HiveMind put next to the script can be loaded, by their plain name. Build the model from primitives instead.';
  }
  return undefined;
}

/** The error's line number ("line 2: expected ')'"). */
export const errorLine = (error: string): number | undefined => {
  const n = Number(/\bline (\d+)\b/i.exec(error)?.[1]);
  return Number.isInteger(n) && n > 0 ? n : undefined;
};

/**
 * R158: the functions of Sculta 0.4.7 and their arguments, from `sculta spec` (the order of the positional ones is the
 * spec's: pipe(ro, ri, h) has the OUTER radius first). Used to name the nearest valid name in a hint.
 */
export const SCULTA_ARGS: Record<string, readonly string[]> = {
  box: ['sx', 'sy', 'sz'],
  cyl: ['r', 'h', 'segs', 'axis'],
  cone: ['r0', 'r1', 'h', 'segs'],
  sphere: ['r', 'segs', 'rings'],
  icosphere: ['r', 'subdiv'],
  torus: ['R', 'r', 'segs', 'rings'],
  pipe: ['ro', 'ri', 'h'],
  revolve: ['points', 'segs'],
  extrude2d: ['points', 'z0', 'z1', 'holes'],
  loft: ['sections', 't'],
  sheet: ['rows', 't', 'closed'],
  gear: ['z', 'm', 'h', 'bore'],
  arc_tube: ['center', 'rx', 'rz', 'start', 'end', 'r'],
  tube: ['points', 'r'],
  thread: ['r0', 'r1', 'pitch', 'turns'],
  text3d: ['text', 'height', 'depth'],
  add: ['b', 'at'],
  cut: ['b', 'at'],
  intersect: ['b'],
  union: ['parts'],
  mirror: ['axis'],
  array: ['n', 'step'],
  radial: ['n', 'r', 'axis'],
  shell: ['t', 'open_top'],
  subsurf: ['levels', 'crease'],
  bevel: ['edges', 'w', 'segs'],
  extrude: ['faces', 'd'],
  inset: ['faces', 'amt', 'depth'],
  move: ['x', 'y', 'z'],
  rot: ['rx', 'ry', 'rz'],
  scale: ['sx', 'sy', 'sz'],
  align: ['axis', 'where', 'val'],
  on: ['base'],
  align_z0: ['z'],
  mat: ['name', 'color', 'metallic', 'roughness', 'alpha', 'emissive', 'transmission', 'double_sided'],
  color: ['r', 'g', 'b', 'a'],
  smooth: ['angle'],
  flat: [],
  group: ['path'],
  inst: ['p', 'at', 'rot', 'group'],
  units: ['unit'],
  del: ['name'],
  range: ['n'],
  len: ['x'],
  sum: ['xs'],
  sqrt: ['x'],
  sin: ['x'],
  cos: ['x'],
  tan: ['x'],
  asin: ['x'],
  acos: ['x'],
  atan: ['x'],
  atan2: ['y', 'x'],
  abs: ['x'],
};
/** The primitives: they also take at=, z0= and rot=. */
const PRIMS = new Set(['box', 'cyl', 'cone', 'sphere', 'icosphere', 'torus', 'pipe', 'revolve', 'extrude2d', 'loft', 'sheet', 'gear', 'arc_tube', 'tube', 'thread', 'text3d']);
const PRIM_COMMON = ['at', 'z0', 'rot'];
/** Words a model brings from other tools, and the Sculta name for them. */
const ALIAS: Record<string, string> = {
  cylinder: 'cyl', cube: 'box', cuboid: 'box', ball: 'sphere', ring: 'torus', difference: 'cut', subtract: 'cut', minus: 'cut', translate: 'move', rotate: 'rot',
  fillet: 'bevel', chamfer: 'bevel', hollow: 'shell', merge: 'add', join: 'add', combine: 'add', material: 'mat', colour: 'color', linear_extrude: 'extrude2d',
  rotate_extrude: 'revolve', polygon: 'extrude2d', text: 'text3d', radius: 'r', height: 'h', segments: 'segs', thickness: 't', width: 'w', position: 'at', pos: 'at',
  offset: 'at', center: 'at', centre: 'at', outer: 'ro', inner: 'ri', r_out: 'ro', r_in: 'ri', outer_radius: 'ro', inner_radius: 'ri', rotation: 'rot',
};

function editDistance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...new Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}

/** The valid name nearest to a wrong one (a known alias first, then by spelling), or undefined when none is close. */
export function nearestName(wrong: string, valid: readonly string[]): string | undefined {
  const w = wrong.trim();
  const near = (x: string, y: string) => editDistance(x.toLowerCase(), y.toLowerCase()) <= Math.max(1, Math.floor(x.length / 3));
  const alias = ALIAS[w.toLowerCase()];
  if (alias && valid.includes(alias)) return alias;
  let best: string | undefined;
  let bestD = Infinity;
  for (const v of valid) {
    if (v === w) continue;
    const d = editDistance(w.toLowerCase(), v.toLowerCase());
    if (d < bestD) [best, bestD] = [v, d];
  }
  if (best !== undefined && near(w, best)) return best;
  // A misspelt word from another tool ("hieght" → height → h).
  const typo = Object.keys(ALIAS).find((k) => near(w, k) && valid.includes(ALIAS[k]));
  return typo ? ALIAS[typo] : undefined;
}

/** The names a script defines (name = …), so "unknown name body" can point at "_body". */
const definedNames = (script: string) => [...script.matchAll(/^\s*([A-Za-z_]\w*)\s*=(?!=)/gm)].map((m) => m[1]);

/** One short hint, with the fix, for a small model that has to repair its script. */
export function scriptHint(error: string, script = ''): string {
  const e = error.toLowerCase();
  if (/load\(|escapes allowed directory|filesystem/.test(e)) return 'Do not use load(): build the model from primitives (box, cyl, sphere, revolve, extrude2d…) and ops.';
  // "pipe requires 0 < r_in (1.6) < r_out (1.5)": the radii were swapped (three times in a row on the server).
  if (/\bpipe\b|r_in|r_out|inner radius|outer radius/.test(e)) {
    const call = /\bpipe\s*\(\s*([^,()]+?)\s*,\s*([^,()]+?)\s*,/.exec(script);
    return `pipe(ro, ri, h): the OUTER radius comes FIRST and must be larger than the inner one, e.g. pipe(40, 35, 90) is a tube 40 mm outside and 35 mm inside.${call ? ` Swap them: pipe(${call[2]}, ${call[1]}, …).` : ''} The wall is ro - ri.`;
  }
  if (/empty scene/.test(e)) return 'Nothing was exported: every name starts with _. Names with _ are helpers; give the finished part a name WITHOUT _ (hook = _plate | add(_arm)).';
  // Turning a cutter: rot= belongs on the primitive or after a |, never on cut()/add().
  if (/unknown (?:keyword )?argument '?rot'?/.test(e))
    return 'cut() and add() take no rot=: turn the cutter itself first, e.g. cut(cyl(2.5, 20) | rot(90, 0, 0) | move(0, 0, 60)) is a hole from front to back at height 60.';
  // Sculta itself names the right argument: that beats a guess of ours.
  const meant = /did you mean '(\w+)'\?(?: \(valid: ([^)]+)\))?/i.exec(error);
  if (meant) return `Use ${meant[1]} instead${meant[2] ? ` (allowed there: ${meant[2]})` : ''}.`;
  const quoted = /[`'"]([A-Za-z_]\w*)[`'"]/.exec(error)?.[1] ?? /\b(?:argument|keyword|kwarg|parameter|name|identifier|function|variable)\s+([A-Za-z_]\w*)/i.exec(error)?.[1];
  const fnRaw = /\b(?:for|of|in|to)\s+[`'"]?([A-Za-z_]\w*)[`'"]?\s*\(?/i.exec(error)?.[1]?.toLowerCase();
  const fn = fnRaw && SCULTA_ARGS[fnRaw] ? fnRaw : undefined;
  if (/unknown (?:argument|keyword|kwarg|parameter)|unexpected (?:keyword )?argument|no (?:such )?(?:argument|parameter)/.test(e)) {
    const args = fn ? [...SCULTA_ARGS[fn], ...(PRIMS.has(fn) ? PRIM_COMMON : [])] : [...new Set([...Object.values(SCULTA_ARGS).flat(), ...PRIM_COMMON])];
    const near = quoted ? nearestName(quoted, args) : undefined;
    return `${quoted ? `"${quoted}" is no argument${fn ? ` of ${fn}()` : ''}` : 'That argument does not exist'}${near ? `: use ${near}=` : ''}. ${
      fn ? `${fn}() takes: ${SCULTA_ARGS[fn].join(', ')}${PRIMS.has(fn) ? ' (and at=, z0=, rot=)' : ''}.` : 'Use only the arguments in the Sculta reference.'
    }`;
  }
  if (/unknown (?:function|op|primitive|name|identifier|variable|call)|not defined|undefined|no such|is not a function/.test(e)) {
    const near = quoted ? nearestName(quoted, [...Object.keys(SCULTA_ARGS), ...definedNames(script)]) : undefined;
    return `${quoted ? `"${quoted}" is not known` : 'That name is not known'}${near ? `: use ${near}` : ''}. Use only the functions in the Sculta reference, and define every name before you use it (_name = … for helper parts).`;
  }
  if (/expected '\)'|unclosed|end of input|unbalanced/.test(e)) return 'A bracket is not closed: count ( and ) on that line. A pipe that goes on the next line starts that line with |.';
  if (/expected/.test(e)) return 'The syntax is wrong on that line: compare it with the reference (name = expr | op(...)), keyword arguments as name=value.';
  if (/watertight|manifold|boolean|self-?intersect/.test(e))
    return 'The solid is not closed: make joined parts overlap a little (0.2–0.5 mm) instead of only touching, make every cutter taller than what it cuts (out on both sides), and apply bevel() before shell().';
  return 'Fix that line and send the whole script again.';
}

let running = 0;
const waiting: (() => void)[] = [];
/** At most PARALLEL Sculta runs at a time; the rest wait (and stop waiting when the turn is stopped). */
async function slot(signal?: AbortSignal): Promise<() => void> {
  if (running >= PARALLEL)
    await new Promise<void>((res, rej) => {
      const go = () => {
        signal?.removeEventListener('abort', stop);
        res();
      };
      const stop = () => {
        const i = waiting.indexOf(go);
        if (i >= 0) waiting.splice(i, 1);
        rej(new Error('stopped'));
      };
      waiting.push(go);
      signal?.addEventListener('abort', stop, { once: true });
    });
  running++;
  let freed = false;
  return () => {
    if (freed) return;
    freed = true;
    running--;
    waiting.shift()?.();
  };
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const vec3 = (v: unknown): [number, number, number] | undefined =>
  Array.isArray(v) && v.length >= 3 && v.slice(0, 3).every((x) => typeof x === 'number' && Number.isFinite(x)) ? [v[0] as number, v[1] as number, v[2] as number] : undefined;

/** Sculta's --json answer: the last line that is a JSON object, else the whole output. */
export function parseScultaJson(stdout: string): Record<string, unknown> | undefined {
  const asObject = (t: string) => {
    try {
      const v = JSON.parse(t) as unknown;
      return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  };
  for (const l of stdout.trim().split('\n').reverse()) {
    const t = l.trim();
    const v = t.startsWith('{') ? asObject(t) : undefined;
    if (v) return v;
  }
  return asObject(stdout.trim());
}

/** The parts of a successful --json answer, with the size of them all together. */
export function partsOf(j: Record<string, unknown>): { parts: ScultaPart[]; size: [number, number, number] } {
  const raw = j.parts && typeof j.parts === 'object' ? (j.parts as Record<string, Record<string, unknown> | undefined>) : {};
  const parts: ScultaPart[] = Object.entries(raw).map(([name, p]) => {
    const size = vec3(p?.size);
    const bboxMin = vec3(p?.bbox_min);
    const bboxMax = vec3(p?.bbox_max);
    const verts = num(p?.verts);
    const faces = num(p?.faces);
    const volume = num(p?.volume);
    return {
      name,
      watertight: p?.watertight === true,
      ...(verts !== undefined && { verts }),
      ...(faces !== undefined && { faces }),
      ...(volume !== undefined && { volume }),
      ...(size && { size }),
      ...(bboxMin && { bboxMin }),
      ...(bboxMax && { bboxMax }),
    };
  });
  // All parts together: from the boxes when every part has one, else the biggest size of each side.
  let size: [number, number, number] = [0, 0, 0];
  if (parts.length && parts.every((p) => p.bboxMin && p.bboxMax)) {
    const lo = [0, 1, 2].map((i) => Math.min(...parts.map((p) => p.bboxMin![i])));
    const hi = [0, 1, 2].map((i) => Math.max(...parts.map((p) => p.bboxMax![i])));
    size = [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]];
  } else for (const p of parts) if (p.size) size = [Math.max(size[0], p.size[0]), Math.max(size[1], p.size[1]), Math.max(size[2], p.size[2])];
  return { parts, size };
}

/** How the binary is started: a .js/.mjs stand-in (tests) runs with this Node. */
function command(bin: string, args: string[]): [string, string[]] {
  return /\.[cm]?js$/i.test(bin) ? [process.execPath, [bin, ...args]] : [bin, args];
}

/**
 * Makes a model: the script goes in on stdin, the files come back as buffers (the caller saves them in the chat's
 * folder). The temporary folder is always removed.
 */
export async function runSculta(o: {
  script: string;
  formats: readonly Model3dFormat[];
  /** Files our code puts next to the script, which load("<name>") may read. */
  inputs?: { name: string; data: Buffer }[];
  preview?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<ScultaResult> {
  const bin = scultaBin();
  if (!bin) return { ok: false, kind: 'failed', error: 'Sculta is not installed here' };
  const script = String(o.script ?? '');
  if (!script.trim()) return { ok: false, kind: 'refused', error: 'The script is empty' };
  if (Buffer.byteLength(script) > SCRIPT_MAX) return { ok: false, kind: 'refused', error: `The script is too long (at most ${SCRIPT_MAX / 1024} KB)` };
  const inputs = (o.inputs ?? []).filter((f) => /^\w[\w .-]{0,80}\.(glb|obj|stl)$/i.test(f.name));
  const why = refusedLoad(script, inputs.map((f) => f.name));
  if (why) return { ok: false, kind: 'refused', error: why };
  const formats = [...new Set(o.formats.filter((f) => (MODEL3D_FORMATS as readonly string[]).includes(f)))];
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
  const dir = join(sandboxDir, `sculta-${randomUUID()}`);
  try {
    if (user) lockDataDir();
    mkdirSync(dir, { recursive: true });
    for (const f of inputs) writeFileSync(join(dir, f.name), f.data);
    if (user) chownTree(dir, user.uid, user.gid);
    // Every output name is ours: model.<format> and preview.png in this folder, nothing the script can choose.
    const outs = formats.map((f) => ({ format: f, path: join(dir, `model.${f}`) }));
    const previewPath = join(dir, 'preview.png');
    const args = ['eval', '--scene', '--json', '--fs-root', dir, ...outs.flatMap((x) => ['--out', x.path]), ...(o.preview !== false ? ['--render', previewPath, '--size', '512', '--view', 'quad'] : []), '-'];
    const [file, argv] = command(bin, args);
    // An empty environment: no HiveMind secrets reach the program.
    const env: Record<string, string> = {};
    if (process.platform === 'win32' && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
    const timeoutMs = Math.max(500, o.timeoutMs ?? RUN_MS);
    const r = await new Promise<{ code: number | null; out: string; err: string; ended?: 'timeout' | 'stopped'; spawnError?: string }>((res) => {
      const win = process.platform === 'win32';
      let out = '';
      let err = '';
      let ended: 'timeout' | 'stopped' | undefined;
      let done = false;
      const child = spawn(file, argv, { cwd: dir, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: !win, ...(user && { uid: user.uid, gid: user.gid }) });
      const kill = () => {
        try {
          if (!win && child.pid) process.kill(-child.pid, 'SIGKILL');
          else child.kill('SIGKILL');
        } catch {
          try {
            child.kill('SIGKILL');
          } catch {
            /* already gone */
          }
        }
      };
      const finish = (code: number | null, spawnError?: string) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        o.signal?.removeEventListener('abort', onAbort);
        res({ code, out, err, ...(ended && { ended }), ...(spawnError && { spawnError }) });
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
      child.stdout.on('data', (d: Buffer) => {
        if (out.length < STDOUT_MAX) out += d.toString();
      });
      child.stderr.on('data', (d: Buffer) => {
        if (err.length < 64 * 1024) err += d.toString();
      });
      child.on('error', (e) => finish(null, e.message));
      child.on('close', (c) => finish(c));
      child.stdin.on('error', () => {
        /* the program ended before it read everything */
      });
      child.stdin.end(script);
    });
    if (r.ended === 'timeout') return { ok: false, kind: 'timeout', error: `Sculta did not finish within ${Math.round(timeoutMs / 1000)} seconds: make the model simpler (fewer segments, parts or copies)` };
    if (r.ended === 'stopped' || o.signal?.aborted) return { ok: false, kind: 'stopped', error: 'Stopped' };
    if (r.spawnError) return { ok: false, kind: 'failed', error: `Sculta could not start: ${r.spawnError}` };
    const j = parseScultaJson(r.out);
    if (!j || j.ok !== true || r.code !== 0) {
      const said = (typeof j?.error === 'string' && j.error) || r.err.replace(/^ERR:\s*/gm, '').trim().split('\n')[0] || `Sculta stopped with exit code ${String(r.code)}`;
      const error = said.slice(0, 600);
      const line = errorLine(error);
      // An export or system error is no fault of the script.
      const system = !line && !/empty scene/i.test(error) && /export failed|os error|permission denied|read-only file system/i.test(error);
      return { ok: false, kind: system ? 'failed' : 'script', error, ...(line && { line }) };
    }
    const files: Partial<Record<Model3dFormat, Buffer>> = {};
    let total = 0;
    for (const x of outs) {
      if (!existsSync(x.path)) continue;
      const size = statSync(x.path).size;
      total += size;
      if (size > OUTPUT_MAX || total > OUTPUT_MAX * 2)
        return { ok: false, kind: 'refused', error: `The model is too big (${Math.round(size / 1024 / 1024)} MB as .${x.format}; at most ${OUTPUT_MAX / 1024 / 1024} MB a file): use fewer segments, parts or copies` };
      files[x.format] = readFileSync(x.path);
    }
    if (!Object.keys(files).length) return { ok: false, kind: 'failed', error: 'Sculta wrote no model file' };
    const preview = existsSync(previewPath) && statSync(previewPath).size <= OUTPUT_MAX ? readFileSync(previewPath) : undefined;
    const { parts, size } = partsOf(j);
    const warnings = Array.isArray(j.warnings) ? j.warnings.map((w) => (typeof w === 'string' ? w : JSON.stringify(w)).slice(0, 300)).slice(0, 12) : [];
    if (j.boolean_approximate === true) warnings.push('A boolean was approximated: check the joins.');
    const notes = r.err.split('\n').map((l) => l.trim()).filter((l) => /^NOTE\b/i.test(l)).slice(0, 8);
    return { ok: true, parts, warnings, unit: scriptUnit(script), size, files, ...(preview && { preview }), ms: Date.now() - t0, ...(notes.length && { notes }) };
  } finally {
    free();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Temporary Sculta folders a crash left behind. */
export function cleanScultaLeftovers() {
  try {
    for (const name of readdirSync(sandboxDir)) if (name.startsWith('sculta-')) rmSync(join(sandboxDir, name), { recursive: true, force: true });
  } catch {
    /* no sandbox folder yet */
  }
}

/**
 * The Sculta language for the model (only in turns about 3D): the reference of v0.4.7 (`sculta spec`), the script that
 * was tried by hand, and patterns from three upstream recipes that use only functions this version has (enclosure,
 * bolt, flange).
 */
export const SCULTA_REFERENCE = `SCULTA 3D (tool make_3d_model): write a Sculta-Pipe script; HiveMind runs it, shows the model and gives the files.
Rules: Z-up. Start with units("mm") for real objects (the default is metres). Every part you want is a top-level name; helper parts start with _ and are not exported. # starts a comment (// is floor division). A line that goes on with an op starts with |. Primitives are centred at (0,0,0) unless at=(x,y,z) or z0=Z is given. Axes: X = width (left-right), Y = depth (front is -Y), Z = height (up): box(width, depth, height), and cyl/cone/pipe stand upright along Z. All numbers in mm: 8 cm = 80. Joined parts should overlap a little; cutters must be taller than what they cut. Never use load().
Prims: box(sx,sy,sz) cyl(r,h,segs=32) cone(r0,r1,h,segs=32) sphere(r,segs=32) icosphere(r,subdiv=1) torus(R,r,segs=32) pipe(ro,ri,h) [ro = OUTER radius, first and larger than ri] revolve([(r,z),...],segs=32) extrude2d([(x,y),...],z0,z1,holes=) loft([(z,[(x,y),...]),...]) gear(z,m=,h=,bore=) arc_tube(center=,rx=,rz=,start=-90,end=90,r=) tube([(x,y,z),...],r=) thread(r0,r1,pitch,turns) text3d("T",height=,depth=). Common args: at=(x,y,z) or at=[...], z0=Z, rot=(rx,ry,rz).
Ops (| op, or op(m,...)): add(b,at=) cut(b,at=) intersect(b) mirror(x|y|z) array(n,step) radial(n,r=,axis=z) shell(t,open_top=true) subsurf(levels=1) bevel(vertical|top_rim|bottom_rim|outer_rim|all, w, segs=1) extrude(top|bottom|sides, d) inset(top|bottom|sides, amt, depth=0) move(x,y,z) rot(rx,ry,rz) scale(sx,sy,sz) align(x|y|z, min|center|max, val) on(base) align_z0(z) mat(name, color=(r,g,b), metallic=0, roughness=0.5) color(r,g,b) smooth(angle=35) flat().
Language: name = expr | op; scalars persist (w = 40); def f(a=1)=expr; [e for i in range(n)]; math + - * / sqrt sin cos tan atan2 abs pi.
Example (a mug, tested):
units("mm")
_body = cyl(40, 90, segs=48, z0=0) | shell(5, open_top=true)
_handle = arc_tube(center=(38, 0, 45), rx=22, rz=25, start=-85, end=85, r=5)
mug = _body | add(_handle)
  | mat("terracotta", color=(0.72, 0.36, 0.24), metallic=0.0, roughness=0.72)
More patterns:
enclosure = box(30, 20, 10, z0=0) | bevel(vertical, 2, segs=3) | shell(1.5, open_top=true)
_head = cyl(7, 4, segs=6, z0=0)
_shank = thread(3.2, 4.2, 1.6, 6) | align_z0(3.8)
bolt = _head | add(_shank)
flange = box(40, 20, 4) | cut(cyl(5, 10)) | cut(cyl(2.5, 10), at=[(-14,-5,0), (-14,5,0), (14,-5,0), (14,5,0)])
_wall = box(60, 4, 90, z0=0)
_shelf = box(60, 40, 4, z0=20) | move(0, -20, 0)
_screw = cyl(2, 20) | rot(90, 0, 0)
bracket = _wall | add(_shelf) | cut(_screw, at=[(-20,0,75), (20,0,75)])
(bracket: an upright plate 60 wide, 4 deep, 90 high; the shelf sticks out to the front; a hole through an upright plate is a cyl turned with rot(90, 0, 0), a hole through a flat plate is not turned.)
Everything is SOLID unless the user asks for something hollow (a mug, an open box, a tray): only then use shell(). "10 by 10 by 5 cm" alone is just box(100, 100, 50, z0=0).
First think of each part as: what it is, its width x depth x height, and where its middle is. Then write it. The finished part has a name WITHOUT _ and joins every helper.
Use real sizes in mm (a mug is about 80 mm wide and 90 mm high). Send the WHOLE script in every call. On an error you get the line and a hint: fix that line and call again.`;
