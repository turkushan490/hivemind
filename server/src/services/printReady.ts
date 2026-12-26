// R195: print finishing in Blender for a model made from a picture. server/blender/print_ready.py runs as its own
// program, like services/blender.ts runs hm_blender.py: an argument list (never a shell), an empty environment, its own
// temporary folder under the sandbox (as the unprivileged build user when HiveMind is root), output names chosen here,
// a time limit, a size limit, the shared two-at-a-time slot and the turn's stop. In: the GLB (or STL) and the height in
// mm. Out: one or more STL parts in mm (and a 3MF), plus the numbers before and after. A failure leaves the unfixed
// model as it was: the caller says so.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lockDataDir } from './build.js';
import { blenderBin } from './blender.js';
import { OUTPUT_MAX, slot } from './model3d.js';
import { chownTree, sandboxDir, sandboxUser } from './sandbox.js';

export const PRINT_READY_MS = 300_000;
/** The default printer bed (mm): a common 220 × 220 × 250 machine. */
export const DEFAULT_BED: [number, number, number] = [220, 220, 250];
export const MIN_WALL_MM = 1.2;
export const PIN_PLAY_MM = 0.2;
/** At most this many parts come back (a split of something huge would be dozens: refused instead). */
export const MAX_PARTS = 24;

const here = dirname(fileURLToPath(import.meta.url));
/** print_ready.py: next to the bundle (image) or in the source tree. */
export const printReadyProgram = () => [resolve(here, '../blender/print_ready.py'), resolve(here, '../../blender/print_ready.py')].find((p) => existsSync(p));
export const printReadyAvailable = () => !!blenderBin() && !!printReadyProgram();

export interface PrintFacts {
  triangles: number;
  openEdges: number;
  pieces: number;
  /** W × D × H in mm. */
  size: [number, number, number];
  volumeMm3: number;
  /** What stands flat on the bed (mm²). */
  baseMm2: number;
}

export interface PrintReadyDone {
  ok: true;
  parts: { name: string; data: Buffer; size: [number, number, number]; openEdges: number }[];
  threemf?: Buffer;
  before: PrintFacts;
  after: PrintFacts;
  /** enough: it already stood; cut: a little off the bottom; plinth: a low disc under it. */
  base: 'enough' | 'cut' | 'plinth';
  thin: { minWall: number; share: number; where: string };
  bed: [number, number, number];
  steps: string[];
  notes: string[];
  ms: number;
}
export type PrintReady = PrintReadyDone | { ok: false; kind: 'missing' | 'failed' | 'timeout' | 'stopped' | 'refused'; error: string };

const num = (v: unknown, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const v3 = (v: unknown): [number, number, number] => (Array.isArray(v) ? [num(v[0]), num(v[1]), num(v[2])] : [0, 0, 0]);
function factsOf(v: unknown): PrintFacts {
  const f = (v ?? {}) as Record<string, unknown>;
  return { triangles: num(f.triangles), openEdges: num(f.openEdges), pieces: num(f.pieces), size: v3(f.size), volumeMm3: num(f.volumeMm3), baseMm2: num(f.baseMm2) };
}
const line = (s: unknown) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);

function command(bin: string, args: string[]): [string, string[]] {
  return /\.[cm]?js$/i.test(bin) ? [process.execPath, [bin, ...args]] : [bin, args];
}

/** Runs print_ready.py on one model. The temporary folder is always removed. */
export async function runPrintReady(o: {
  model: { data: Buffer; ext: 'glb' | 'stl' };
  heightMm: number;
  bed?: readonly number[];
  minWall?: number;
  play?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<PrintReady> {
  const bin = blenderBin();
  const program = printReadyProgram();
  if (!bin || !program) return { ok: false, kind: 'missing', error: 'Blender is not installed here' };
  if (!(o.heightMm >= 1 && o.heightMm <= 5000)) return { ok: false, kind: 'refused', error: 'The height must be between 1 and 5000 mm' };
  if (!o.model.data.length || o.model.data.length > OUTPUT_MAX) return { ok: false, kind: 'refused', error: 'The model file is empty or too big to finish' };
  const bed = (o.bed?.length === 3 && o.bed.every((x) => x >= 20 && x <= 2000) ? [...o.bed] : DEFAULT_BED) as [number, number, number];
  if (o.signal?.aborted) return { ok: false, kind: 'stopped', error: 'Stopped' };
  let free: () => void;
  try {
    free = await slot(o.signal);
  } catch {
    return { ok: false, kind: 'stopped', error: 'Stopped' };
  }
  const t0 = Date.now();
  const user = sandboxUser();
  const dir = join(sandboxDir, `blender-print-${randomUUID()}`);
  try {
    if (user) lockDataDir();
    mkdirSync(join(dir, 'home'), { recursive: true });
    const input = `model.${o.model.ext}`;
    writeFileSync(join(dir, input), o.model.data);
    writeFileSync(join(dir, 'print_ready.py'), readFileSync(program));
    writeFileSync(join(dir, 'job.json'), JSON.stringify({ input, height: o.heightMm, bed, minWall: o.minWall ?? MIN_WALL_MM, play: o.play ?? PIN_PLAY_MM, formats: ['stl', '3mf'] }));
    if (user) chownTree(dir, user.uid, user.gid);
    const threads = Math.max(2, Math.min(12, Math.floor(availableParallelism() / 2)));
    const [file, argv] = command(bin, ['--background', '--factory-startup', '--threads', String(threads), '--python', join(dir, 'print_ready.py'), '--', join(dir, 'job.json')]);
    // An empty environment: no HiveMind secrets reach the program.
    const env: Record<string, string> = { HOME: join(dir, 'home'), TMPDIR: dir };
    if (process.platform === 'win32' && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
    const timeoutMs = Math.max(500, o.timeoutMs ?? PRINT_READY_MS);
    const r = await new Promise<{ code: number | null; err: string; ended?: 'timeout' | 'stopped'; spawnError?: string }>((res) => {
      const win = process.platform === 'win32';
      let err = '';
      let ended: 'timeout' | 'stopped' | undefined;
      let done = false;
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
    if (r.ended === 'timeout') return { ok: false, kind: 'timeout', error: `Blender did not finish the print preparation within ${Math.round(timeoutMs / 1000)} seconds` };
    if (r.ended === 'stopped' || o.signal?.aborted) return { ok: false, kind: 'stopped', error: 'Stopped' };
    if (r.spawnError) return { ok: false, kind: 'failed', error: `Blender could not start: ${r.spawnError}` };
    let j: Record<string, unknown> | undefined;
    try {
      j = JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8')) as Record<string, unknown>;
    } catch {
      j = undefined;
    }
    if (!j) return { ok: false, kind: 'failed', error: `Blender stopped without a result (exit code ${String(r.code)})${r.err.trim() ? `: ${r.err.trim().split('\n').pop()!.slice(0, 300)}` : ''}` };
    if (j.ok !== true) return { ok: false, kind: 'failed', error: line(j.error) || 'The print preparation failed' };
    const listed = Array.isArray(j.parts) ? (j.parts as Record<string, unknown>[]) : [];
    if (!listed.length) return { ok: false, kind: 'failed', error: 'Blender wrote no part' };
    if (listed.length > MAX_PARTS) return { ok: false, kind: 'refused', error: `The model would need ${listed.length} parts to fit the bed: give a smaller height` };
    const parts: PrintReadyDone['parts'] = [];
    for (const [i, p] of listed.entries()) {
      // Names are chosen here, never taken from the program's answer.
      const name = `part-${i + 1}.stl`;
      const path = join(dir, name);
      if (!existsSync(path)) return { ok: false, kind: 'failed', error: `Blender did not write ${name}` };
      const size = statSync(path).size;
      if (size > OUTPUT_MAX) return { ok: false, kind: 'refused', error: `A finished part is too big (${Math.round(size / 1024 / 1024)} MB; at most ${OUTPUT_MAX / 1024 / 1024} MB)` };
      parts.push({ name, data: readFileSync(path), size: v3(p.size), openEdges: num(p.openEdges) });
    }
    const mf = join(dir, 'print.3mf');
    const threemf = existsSync(mf) && statSync(mf).size <= OUTPUT_MAX ? readFileSync(mf) : undefined;
    const thin = (j.thin ?? {}) as Record<string, unknown>;
    const base = j.base === 'cut' || j.base === 'plinth' ? j.base : 'enough';
    return {
      ok: true,
      parts,
      ...(threemf && { threemf }),
      before: factsOf(j.before),
      after: factsOf(j.after),
      base,
      thin: { minWall: num(thin.minWall, MIN_WALL_MM), share: num(thin.share), where: line(thin.where) },
      bed,
      steps: (Array.isArray(j.steps) ? j.steps : []).map(line).filter(Boolean).slice(0, 12),
      notes: (Array.isArray(j.notes) ? j.notes : []).map(line).filter(Boolean).slice(0, 12),
      ms: Date.now() - t0,
    };
  } finally {
    free();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The short card line: "print ready: flat base added, split into 2 parts" (from what Blender reported). */
export function printReadyShort(r: PrintReadyDone): string {
  const bits: string[] = [];
  if (r.base === 'cut') bits.push('flat base added');
  if (r.base === 'plinth') bits.push('plinth added');
  if (r.parts.length > 1) bits.push(`split into ${r.parts.length} parts`);
  if (r.thin.share > 0) bits.push('some parts still thin');
  return `print ready${bits.length ? `: ${bits.join(', ')}` : ''}`;
}

/** The plain lines the AI reads: what was done, the numbers before and after, and what is still not right. */
export function printReadyLines(r: PrintReadyDone): string[] {
  const mm = (s: number[]) => s.map((x) => Math.round(x)).join(' × ');
  const closed = r.parts.every((p) => p.openEdges === 0);
  return [
    `Print ready (Blender, ${Math.round(r.ms / 1000)} s): ${r.steps.join('; ') || 'nothing needed changing'}.`,
    `Before: ${r.before.pieces} piece${r.before.pieces === 1 ? '' : 's'}, ${r.before.openEdges} open edges, ${Math.round(r.before.baseMm2)} mm² on the bed. After: ${r.after.pieces} piece${r.after.pieces === 1 ? '' : 's'}, ${r.after.openEdges} open edges, ${Math.round(r.after.baseMm2)} mm² on the bed, ${mm(r.after.size)} mm.`,
    r.parts.length > 1 ? `It is split into ${r.parts.length} parts for a ${r.bed.join(' × ')} mm bed: ${r.parts.map((p) => `${p.name} ${mm(p.size)} mm`).join(', ')}.` : '',
    closed ? 'Every printed part is closed (watertight).' : 'A printed part is still NOT closed: say so.',
    ...r.notes.map((n) => `Still: ${n}.`),
  ].filter(Boolean);
}
