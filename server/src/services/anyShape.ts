// R301 D: Code-Any-Shape 4B (github.com/dyfcalid/code-any-shape, Apache 2.0) as a helper for hard shapes: it writes a
// small 3D program (GeoFunc) from one picture, or from a 3D file. The model lies in /data/models3d; its Python parts are
// put in an own environment by a button in Settings (versions pinned) and can be taken away again. The program it writes
// runs in the same closed box as the scripts of make_3d_model (anyshape/box.py), never next to HiveMind itself.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statfsSync, statSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../config.js';
import { lockDataDir } from './build.js';
import { FILE3D, safe3d } from './blender.js';
import { OUTPUT_MAX, slot } from './model3d.js';
import { chownTree, sandboxDir, sandboxUser } from './sandbox.js';

/** The model file as it was fetched and checked (rev 6d3cb28aff374fb8b54148b7d9e088ff0a48af74). */
export const MODEL_BYTES = 9_078_620_536;
const CODE_REV = 'cd46a890607d22f0a262d62ee5d543eb3604c444';
/** Pinned; torch and torchvision come from the image. The program's Blender (bpy 5.2.6) is pinned by GeoFunc's own hash lock. */
export const PACKAGES = ['transformers==5.27.1', 'geofunc==1.1.0', 'flash-linear-attention==0.6.2', 'pillow>=10', 'scipy>=1.11', 'numpy>=1.26'];
export const CODE_PACKAGE = `code-any-shape @ https://github.com/dyfcalid/code-any-shape/archive/${CODE_REV}.zip`;
/** 9.1 GB of weights in half precision, the picture and up to 12,000 tokens. */
export const NEED_MB = 11_500;
const DISK_BYTES = 6e9;
const WRITE_MS = 20 * 60_000;
const RUN_MS = 5 * 60_000;

export const modelDir = () => process.env.ANYSHAPE_MODEL?.trim() || join(config.dataDir, 'models3d', 'code-any-shape-4b');
// Under cache/: the build user of the closed box may go in there, and nowhere else in the data folder.
export const partsDir = () => join(config.dataDir, 'cache', 'code-any-shape');
const venvPython = () => process.env.ANYSHAPE_PYTHON?.trim() || join(partsDir(), 'venv', 'bin', 'python');
const bpyDir = () => join(partsDir(), 'bpy');
const doneFile = () => join(partsDir(), 'installed.json');
const here = dirname(fileURLToPath(import.meta.url));
const program = (name: string) => [resolve(here, `../anyshape/${name}`), resolve(here, `../../anyshape/${name}`)].find((p) => existsSync(p));

export function modelThere(): boolean {
  try {
    return !!process.env.ANYSHAPE_MODEL || statSync(join(modelDir(), 'model.safetensors')).size === MODEL_BYTES;
  } catch {
    return false;
  }
}
/** A model file that is there but not whole (a copy or download that broke off). */
export function halfModelBytes(): number {
  if (process.env.ANYSHAPE_MODEL || modelThere() || !existsSync(modelDir())) return 0;
  return readdirSync(modelDir()).filter((f) => f.startsWith('model.safetensors')).reduce((n, f) => n + statSync(join(modelDir(), f)).size, 0);
}
/** Removes only such a half file. */
export function deleteHalfModel(): boolean {
  if (!halfModelBytes()) return false;
  for (const f of readdirSync(modelDir())) if (f.startsWith('model.safetensors')) rmSync(join(modelDir(), f), { force: true });
  return true;
}
export const partsThere = () => existsSync(doneFile()) || !!process.env.ANYSHAPE_PYTHON;
export const anyShapeReady = () => modelThere() && partsThere() && !!program('write.py') && !!program('box.py');

// ---- the button: install, with progress, and remove ----
export interface PartsJob {
  state: 'running' | 'done' | 'error';
  step: string;
  /** 1-based step and how many there are. */
  at: number;
  of: number;
  /** The last line the installer wrote. */
  line?: string;
  error?: string;
}
let job: PartsJob | undefined;
let stop: AbortController | undefined;

export const anyShapeStatus = () => ({ model: modelThere(), ...(halfModelBytes() > 0 && { halfBytes: halfModelBytes() }), installed: partsThere(), ready: anyShapeReady(), canInstall: !!basePython(), ...(job && { job: { ...job } }) });
const basePython = () => [process.env.TRAINER_PYTHON, '/opt/unsloth-venv/bin/python'].find((p) => p && existsSync(p));

export type Runner = (cmd: string, args: string[], o: { signal: AbortSignal; line(t: string): void; env?: Record<string, string> }) => Promise<string>;
const runStep: Runner = (cmd, args, o) =>
  new Promise((done, fail) => {
    const child = spawn(cmd, args, { env: { PATH: process.env.PATH, HOME: partsDir(), PIP_DISABLE_PIP_VERSION_CHECK: '1', PIP_NO_CACHE_DIR: '1', PIP_PROGRESS_BAR: 'off', PYTHONUNBUFFERED: '1', ...o.env }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, signal: o.signal, killSignal: 'SIGKILL' });
    let out = '';
    const take = (d: Buffer) => {
      out = (out + d.toString()).slice(-8000);
      const l = d.toString().trim().split(/[\r\n]+/).at(-1)?.trim();
      if (l) o.line(l.slice(0, 160));
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    child.on('error', fail);
    child.on('close', (c) => (c === 0 ? done(out.trim()) : fail(new Error(out.trim().split('\n').slice(-3).join(' ').slice(-400) || `it stopped with code ${c}`))));
  });

/** Starts the install (one at a time); follow it with anyShapeStatus(). */
export function installParts(run: Runner = runStep): Promise<void> {
  if (job?.state === 'running') throw Object.assign(new Error('It is being installed already'), { statusCode: 409 });
  const base = basePython();
  if (!base) throw Object.assign(new Error('This needs the Docker image of HiveMind: its Python with PyTorch is not here'), { statusCode: 400 });
  const ctl = (stop = new AbortController());
  const steps: [string, () => Promise<unknown>][] = [];
  const j: PartsJob = (job = { state: 'running', step: 'Starting', at: 0, of: 0 });
  const go = (cmd: string, args: string[]) => run(cmd, args, { signal: ctl.signal, line: (l) => void (j.line = l) });
  const py = join(partsDir(), 'venv', 'bin', 'python');
  steps.push(
    ['Making an own Python environment', async () => {
      rmSync(partsDir(), { recursive: true, force: true });
      mkdirSync(partsDir(), { recursive: true });
      const free = statfsSync(partsDir());
      if (free.bavail * free.bsize < DISK_BYTES) throw new Error(`Not enough disk space in the data folder: it needs about ${DISK_BYTES / 1e9} GB free`);
      await go(base, ['-m', 'venv', join(partsDir(), 'venv')]);
      // The image's PyTorch stays behind it, so it is not fetched a second time (as for Heretic).
      const ask = 'import site; print(site.getsitepackages()[0])';
      const from = (await go(base, ['-c', ask])).split('\n').at(-1)!.trim();
      const to = (await go(py, ['-c', ask])).split('\n').at(-1)!.trim();
      writeFileSync(join(to, 'zz-training-stack.pth'), `${from}\n`);
    }],
    ['Fetching the Python packages', () => go(py, ['-m', 'pip', 'install', ...PACKAGES])],
    ['Fetching Code-Any-Shape', () => go(py, ['-m', 'pip', 'install', '--no-deps', CODE_PACKAGE])],
    ['Fetching Blender as a Python module (1.1 GB)', () => go(py, ['-m', 'geofunc', 'setup', '--dir', bpyDir()])],
    ['Trying it', () => go(py, ['-c', 'import torch, transformers, geofunc, code_any_shape.model, code_any_shape.images; from transformers import Qwen3_5ForConditionalGeneration; print("ok", transformers.__version__, geofunc.__version__)'])],
  );
  j.of = steps.length;
  return (async () => {
    try {
      for (const [name, step] of steps) {
        j.step = name;
        j.at++;
        delete j.line;
        await step();
      }
      writeFileSync(doneFile(), JSON.stringify({ at: new Date().toISOString(), packages: [...PACKAGES, CODE_PACKAGE] }));
      j.state = 'done';
      j.step = 'Installed';
    } catch (e) {
      j.state = 'error';
      j.error = ctl.signal.aborted ? 'Stopped' : (e as Error).message;
      rmSync(partsDir(), { recursive: true, force: true });
    }
  })();
}
export const stopInstall = () => stop?.abort();
/** Takes the Python parts away (the model file stays: it is fetched by hand). */
export function removeParts() {
  if (job?.state === 'running') throw Object.assign(new Error('It is being installed: stop that first'), { statusCode: 409 });
  if (using) throw Object.assign(new Error('It is working for a chat right now'), { statusCode: 409 });
  rmSync(partsDir(), { recursive: true, force: true });
  job = undefined;
}

// ---- using it ----
let using = 0;
export class NoRoom extends Error {}
export interface Drafted {
  program: string;
  glb: Buffer;
  tokens: number;
  loadS: number;
  writeS: number;
  /** What was done to the picture first. */
  note: string;
  /** The model ran into its limit or into a loop: the program may be cut. */
  cut: boolean;
}
export type DraftSource = { picture: { data: Buffer; ext: string } } | { mesh: { data: Buffer; ext: string } };
/** The card's turn: a card with room, or why there is none (never waits long: the model can build without this helper). */
export type DraftTurn = { gpu?: string; name?: string; release(): void } | { none: string };

export function child(cmd: string, args: string[], o: { cwd?: string; env: Record<string, string | undefined>; input?: string; signal: AbortSignal; ms: number; user?: { uid: number; gid: number }; line?: (l: string) => void }): Promise<{ code: number | null; err: string; late: boolean }> {
  return new Promise((done, fail) => {
    const win = process.platform === 'win32';
    const [bin, argv] = /\.[cm]?js$/i.test(cmd) ? [process.execPath, [cmd, ...args]] : [cmd, args];
    const c = spawn(bin, argv, { ...(o.cwd && { cwd: o.cwd }), env: o.env as NodeJS.ProcessEnv, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: !win, ...o.user });
    let err = '';
    let buf = '';
    let late = false;
    const kill = () => {
      try {
        if (!win && c.pid) process.kill(-c.pid, 'SIGKILL');
        else c.kill('SIGKILL');
      } catch {
        c.kill('SIGKILL');
      }
    };
    const timer = setTimeout(() => {
      late = true;
      kill();
    }, o.ms);
    o.signal.addEventListener('abort', kill, { once: true });
    if (o.signal.aborted) kill();
    const end = () => {
      clearTimeout(timer);
      o.signal.removeEventListener('abort', kill);
    };
    c.stdin.on('error', () => {});
    c.stdin.end(o.input ?? '');
    c.stdout.on('data', (d: Buffer) => {
      buf += d.toString();
      const lines = buf.split('\n');
      buf = lines.pop()!;
      for (const l of lines) o.line?.(l);
    });
    c.stderr.on('data', (d: Buffer) => (err = (err + d.toString()).slice(-4000)));
    c.on('error', (e) => {
      end();
      fail(e);
    });
    c.on('close', (code) => {
      end();
      done({ code, err, late });
    });
  });
}
const stopped = () => Object.assign(new Error('Stopped'), { name: 'AbortError' });

/** One job in the closed box: the build user, an empty environment, an own folder that always goes. */
async function inBox(j: { what: 'run'; program: string } | { what: 'draw'; mesh: { data: Buffer; ext: string } }, signal: AbortSignal): Promise<Buffer> {
  const free = await slot(signal);
  const dir = join(sandboxDir, `blender-${randomUUID()}`);
  const user = sandboxUser();
  try {
    if (user) lockDataDir();
    mkdirSync(join(dir, 'home'), { recursive: true });
    writeFileSync(join(dir, 'box.py'), readFileSync(program('box.py')!));
    const threads = Math.max(2, Math.min(12, Math.floor(availableParallelism() / 2)));
    if (j.what === 'draw') writeFileSync(join(dir, `in.${j.mesh.ext}`), j.mesh.data);
    writeFileSync(join(dir, 'job.json'), JSON.stringify({ bpy: bpyDir(), threads, ...(j.what === 'run' ? j : { what: 'draw', mesh: `in.${j.mesh.ext}` }) }));
    if (user) chownTree(dir, user.uid, user.gid);
    const env: Record<string, string> = { HOME: join(dir, 'home'), TMPDIR: dir, PATH: '/usr/bin:/bin' };
    if (process.platform === 'win32' && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
    const r = await child(venvPython(), ['-B', join(dir, 'box.py'), join(dir, 'job.json')], { cwd: dir, env, signal, ms: RUN_MS, ...(user && { user }) });
    if (signal.aborted) throw stopped();
    if (r.late) throw new Error(`it did not finish within ${RUN_MS / 60_000} minutes`);
    const out = join(dir, j.what === 'run' ? 'out.glb' : 'out.png');
    let said: { ok?: boolean; error?: string } = {};
    try {
      said = JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8')) as typeof said;
    } catch {
      /* it fell over: the reason is on stderr */
    }
    if (!said.ok || !existsSync(out)) throw new Error(String(said.error ?? (r.err.trim().split('\n').pop() || `it stopped with code ${r.code}`)).slice(0, 400));
    if (statSync(out).size > OUTPUT_MAX) throw new Error('its shape is too big');
    return readFileSync(out);
  } finally {
    free();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A picture or a 3D file → the program and its shape. `turn` gives the graphics card; NoRoom when there is none. */
export async function draftShape(src: DraftSource, o: { signal: AbortSignal; note(t: string): void; turn(o: { signal: AbortSignal; needMb: number; note(t: string): void }): Promise<DraftTurn> }): Promise<Drafted> {
  if (!anyShapeReady()) throw new Error('Code-Any-Shape is not installed here');
  using++;
  const tmp = join(config.dataDir, 'tmp', `anyshape-${randomUUID()}`);
  try {
    let pic: { data: Buffer; ext: string };
    if ('mesh' in src) {
      if (!FILE3D.test(`.${src.mesh.ext}`) || src.mesh.ext === '3mf') throw new Error(`it cannot read .${src.mesh.ext} files`);
      const safe = safe3d(src.mesh.data, src.mesh.ext);
      if ('error' in safe) throw new Error(safe.error);
      o.note('Drawing the 3D file the way the helper wants to see it…');
      pic = { data: await inBox({ what: 'draw', mesh: { data: safe.data, ext: src.mesh.ext.toLowerCase() } }, o.signal), ext: 'png' };
    } else pic = src.picture;
    mkdirSync(tmp, { recursive: true });
    const picture = join(tmp, `in.${/^(?:png|jpe?g|webp|bmp)$/i.test(pic.ext) ? pic.ext.toLowerCase() : 'png'}`);
    writeFileSync(picture, pic.data);
    const turn = await o.turn({ signal: o.signal, needMb: NEED_MB, note: o.note });
    if ('none' in turn) throw new NoRoom(turn.none);
    let got: Omit<Drafted, 'glb' | 'cut'> & { finish?: string } | undefined;
    let wrong: { text: string; code?: string } | undefined;
    try {
      const r = await child(venvPython(), [program('write.py')!], {
        env: { PATH: process.env.PATH, HOME: tmp, ...(process.env.SystemRoot && { SystemRoot: process.env.SystemRoot }), PYTHONUNBUFFERED: '1', TOKENIZERS_PARALLELISM: 'false', HF_HUB_OFFLINE: '1', ...(process.env.LD_LIBRARY_PATH && { LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH }), ...(turn.gpu && { CUDA_VISIBLE_DEVICES: turn.gpu }) },
        input: JSON.stringify({ model: modelDir(), picture, needMb: NEED_MB - 500 }),
        signal: o.signal,
        ms: WRITE_MS,
        line: (l) => {
          try {
            const m = JSON.parse(l) as { event?: string; text?: string; code?: string } & NonNullable<typeof got>;
            if (m.event === 'log' && m.text) o.note(m.text);
            else if (m.event === 'error') wrong = { text: m.text ?? 'it failed', ...(m.code && { code: m.code }) };
            else if (m.event === 'done') got = m;
          } catch {
            /* a stray print of a library */
          }
        },
      });
      if (o.signal.aborted) throw stopped();
      if (wrong) throw wrong.code === 'room' ? new NoRoom(wrong.text) : new Error(wrong.text);
      if (!got) throw new Error(r.late ? `it did not finish within ${WRITE_MS / 60_000} minutes` : r.err.trim().split('\n').pop()?.slice(0, 300) || `it stopped with code ${r.code}`);
    } finally {
      turn.release();
    }
    const text = /```(?:python)?\s*\n([\s\S]*?)```/.exec(got.program)?.[1] ?? got.program;
    o.note('Running its program in Blender…');
    const glb = await inBox({ what: 'run', program: text }, o.signal);
    return { program: text, glb, tokens: Number(got.tokens) || 0, loadS: Number(got.loadS) || 0, writeS: Number(got.writeS) || 0, note: String(got.note ?? ''), cut: got.finish !== 'stop' };
  } finally {
    using--;
    rmSync(tmp, { recursive: true, force: true });
  }
}
