// Picture check: a local, uncensored checker inside HiveMind (not in ComfyUI, no cloud): OpenCLIP ViT-bigG-14
// similarity, WD14 (eva02-large v3) Danbooru tags and a JoyCaption Beta One caption, for a LIST of pictures at once.
// One batch = one Python process (server/piccheck/worker.py): the models load once, every picture of the list is
// checked, and the process ends — which always frees the GPU memory, also on an error or a cancel (the process is
// killed). Never one load per picture. On the GPU it takes its turn with the shared GPU lock (never interrupting
// ComfyUI jobs that are not ours); the CPU only when the user chose it.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../config.js';

export interface PictureCheckResult {
  /** Danbooru tags with their score (general ≥ 0.35, character ≥ 0.75). */
  tags?: Record<string, number>;
  /** The character tags among them. */
  characters?: string[];
  /** general / sensitive / questionable / explicit. */
  rating?: string;
  caption?: string;
  /** CLIP cosine similarity to each reference, in order. */
  clipRefs?: number[];
  /** CLIP cosine similarity to the text. */
  clipText?: number;
}

export interface PictureCheckTiming {
  device: 'cuda' | 'cpu';
  loadS: number;
  perPictureS: number[];
  unloadS: number;
  peakVramMb?: number;
  vramAfterMb?: number;
}

export interface PictureCheckBatch {
  /** Absolute file paths. */
  pictures: string[];
  refs?: string[];
  /** What the pictures must show (CLIP text similarity). */
  text?: string;
  want?: { tags?: boolean; caption?: boolean; clip?: boolean };
  /** Only when the user chose it ("GPU busy: … CPU (slow)"). */
  cpu?: boolean;
}

export interface PictureCheckOut {
  results: PictureCheckResult[];
  timing: PictureCheckTiming;
}

/** The GPU's turn: 'busy' says what held it (the user is then asked: wait / CPU / skip). */
export type GpuTurn = { kind: 'gpu'; release(): Promise<void> } | { kind: 'busy'; holder: string };

export interface PictureCheckDeps {
  /** Runs ONE worker process for the whole batch; resolves with its final answer. Killed when the signal aborts. */
  run(job: PictureCheckBatch & { device: 'cuda' | 'cpu'; models: string }, o: { signal: AbortSignal; note(t: string): void }): Promise<PictureCheckOut>;
  /** Takes the shared GPU lock (waits at most waitMs); release() gives it back. */
  gpuTurn(o: { signal: AbortSignal; waitMs: number; note(t: string): void }): Promise<GpuTurn>;
  log?(line: string): void;
}

export const PICTURE_CHECK_MODELS = () => join(config.dataDir, 'models', 'picture-check');

/**
 * Checks a list of pictures in ONE batch: one GPU turn, one load, all pictures, one unload. `busy` (nothing checked)
 * when the GPU could not be had in waitMs — the caller asks the user, the checker never moves to the CPU by itself.
 */
export async function checkPictureBatch(
  batch: PictureCheckBatch,
  deps: PictureCheckDeps,
  o: { signal: AbortSignal; waitMs?: number; note?(t: string): void },
): Promise<PictureCheckOut | { busy: string }> {
  const note = o.note ?? (() => {});
  if (!batch.pictures.length) return { results: [], timing: { device: batch.cpu ? 'cpu' : 'cuda', loadS: 0, perPictureS: [], unloadS: 0 } };
  let turn: GpuTurn | undefined;
  if (!batch.cpu) {
    turn = await deps.gpuTurn({ signal: o.signal, waitMs: o.waitMs ?? 30 * 60_000, note });
    if (turn.kind === 'busy') return { busy: turn.holder };
  }
  const t0 = Date.now();
  try {
    const out = await deps.run({ ...batch, device: batch.cpu ? 'cpu' : 'cuda', models: PICTURE_CHECK_MODELS() }, { signal: o.signal, note });
    const t = out.timing;
    const per = t.perPictureS.length ? t.perPictureS.reduce((a, b) => a + b, 0) / t.perPictureS.length : 0;
    (deps.log ?? console.log)(
      `[picture-check] ${batch.pictures.length} picture(s), ${batch.refs?.length ?? 0} ref(s) on ${t.device}: load ${t.loadS}s, ${per.toFixed(2)}s per picture, unload ${t.unloadS}s` +
        `${t.peakVramMb !== undefined ? `, peak ${t.peakVramMb} MB, after ${t.vramAfterMb ?? 0} MB` : ''} — ${((Date.now() - t0) / 1000).toFixed(1)}s in all`,
    );
    return out;
  } finally {
    // The worker process has ended (its GPU memory is free): the GPU goes back to ComfyUI.
    if (turn?.kind === 'gpu') await turn.release().catch(() => {});
  }
}

const here = dirname(fileURLToPath(import.meta.url));
const script = () => [resolve(here, '../piccheck/worker.py'), resolve(here, '../../piccheck/worker.py')].find((p) => existsSync(p));
const python = () => [process.env.PICCHECK_PYTHON, '/opt/unsloth-venv/bin/python'].find((p) => p && existsSync(p));
const LIBS = ['/opt/piccheck-lib', '/opt/voice-lib'];

/** The image has the picture checker's Python packages (or a test/env stands in for them). */
export const pictureCheckInstalled = () => !!script() && !!python() && (!!process.env.PICCHECK_PYTHON || existsSync(join(LIBS[0], 'open_clip')));

/** Runs the worker: one process per batch, killed (GPU freed) on cancel. */
export function runWorker(job: PictureCheckBatch & { device: 'cuda' | 'cpu'; models: string }, o: { signal: AbortSignal; note(t: string): void }): Promise<PictureCheckOut> {
  const py = python();
  const file = script();
  if (!py || !file || !pictureCheckInstalled()) return Promise.reject(new Error('The picture checker is not in this image (needs the HiveMind Docker image)'));
  return new Promise((done, fail) => {
    const env = { ...process.env, PYTHONPATH: [...LIBS, process.env.PYTHONPATH].filter(Boolean).join(':'), PYTHONUNBUFFERED: '1', TOKENIZERS_PARALLELISM: 'false' };
    const child = spawn(py, [file], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out: PictureCheckOut | undefined;
    let err = '';
    let tail = '';
    let buf = '';
    const kill = () => child.kill('SIGKILL');
    o.signal.addEventListener('abort', kill, { once: true });
    child.stdout.on('data', (d: Buffer) => {
      buf += d.toString();
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line.startsWith('{')) continue;
        try {
          const m = JSON.parse(line) as { event: string; text?: string } & Partial<PictureCheckOut>;
          if (m.event === 'log' && m.text) o.note(m.text);
          else if (m.event === 'error') err = m.text ?? 'failed';
          else if (m.event === 'done' && m.results && m.timing) out = { results: m.results, timing: m.timing };
        } catch {
          /* not ours */
        }
      }
    });
    child.stderr.on('data', (d: Buffer) => {
      tail = (tail + d.toString()).slice(-1500);
    });
    child.on('error', (e) => fail(e));
    child.on('close', (code) => {
      o.signal.removeEventListener('abort', kill);
      if (o.signal.aborted) return fail(new Error('Stopped'));
      if (out) return done(out);
      fail(new Error(`Picture check failed: ${err || tail.trim().split('\n').slice(-3).join(' ') || `exit ${code}`}`.slice(0, 700)));
    });
    child.stdin.end(JSON.stringify(job) + '\n');
  });
}
