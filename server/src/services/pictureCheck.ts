// Picture check: a local, uncensored checker inside HiveMind (not in ComfyUI, no cloud): OpenCLIP ViT-bigG-14
// similarity, WD14 (eva02-large v3) Danbooru tags and a JoyCaption Beta One caption, for a LIST of pictures at once.
// One batch = one Python process (server/piccheck/worker.py): the models load once, every picture of the list is
// checked, and the process ends — which always frees the GPU memory, also on an error or a cancel (the process is
// killed). Never one load per picture. On the GPU it takes its turn with the shared GPU lock (never interrupting
// ComfyUI jobs that are not ours); the CPU only when the user chose it.
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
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
  want?: { tags?: boolean; caption?: boolean; clip?: boolean; /** Caption only the first N pictures (references). */ captionMax?: number };
  /** Only when the user chose it ("GPU busy: … CPU (slow)"). */
  cpu?: boolean;
  /** The free GPU memory the worker needs before it loads anything (else it refuses with a "vram" error). */
  needMb?: number;
}

/** Peak GPU memory of a batch (measured: 9.8 GB with the caption model, the stages load one after another). */
// R118: CLIP now loads via the CPU (5 GB on the GPU, was 9.8) and the captioner is a saved 4-bit copy: ~7 GB in all.
export const vramNeedMb = (want?: PictureCheckBatch['want']) => (want && want.caption === false ? 5500 : 7000);

/** The worker refused or ran out of GPU memory (ComfyUI, Ollama or another job still holds it). */
export class VramError extends Error {
  constructor(
    message: string,
    readonly freeMb?: number,
  ) {
    super(message);
  }
}

export interface PictureCheckOut {
  results: PictureCheckResult[];
  timing: PictureCheckTiming;
}

/** The GPU's turn: 'busy' says what held it (the user is then asked: wait / CPU / skip). */
/** `gpu`: run the worker on this GPU only (a UUID: CUDA_VISIBLE_DEVICES), e.g. the T4 while ComfyUI draws on the 3080. */
export type GpuTurn = { kind: 'gpu'; gpu?: string; release(): Promise<void> } | { kind: 'busy'; holder: string };

export interface PictureCheckDeps {
  /** Runs ONE worker process for the whole batch; resolves with its final answer. Killed when the signal aborts. */
  run(job: PictureCheckBatch & { device: 'cuda' | 'cpu'; models: string }, o: { signal: AbortSignal; note(t: string): void }): Promise<PictureCheckOut>;
  /** Takes the shared GPU lock (waits at most waitMs); release() gives it back. */
  gpuTurn(o: { signal: AbortSignal; waitMs: number; note(t: string): void }): Promise<GpuTurn>;
  /** With the GPU turn held: make every other GPU user on this machine let go (Ollama models, the voice engine, ComfyUI). */
  freeGpu?(needMb: number): Promise<void>;
  log?(line: string): void;
}

export const PICTURE_CHECK_MODELS = () => join(config.dataDir, 'models', 'picture-check');

/** The three models, their folder under PICTURE_CHECK_MODELS and what each does (for the Picture check card). */
export const PICTURE_CHECK_PARTS = [
  { id: 'clip', name: 'OpenCLIP ViT-bigG-14', folder: 'openclip', does: 'How alike a picture is to the reference pictures and to the text (similarity).' },
  { id: 'tags', name: 'WD14 eva02-large v3', folder: 'wd-eva02-large-tagger-v3', does: 'Danbooru tags (character, looks, rating): what is missing compared with the references.' },
  { id: 'caption', name: 'JoyCaption Beta One (4-bit)', folder: 'joycaption-beta-one', does: 'A plain-language caption of what the picture shows.' },
] as const;

/** A finished batch, for the Picture check card: how long it took and the scores. */
export interface PictureCheckRecord {
  at: string;
  pictures: number;
  refs: number;
  device: 'cuda' | 'cpu';
  loadS: number;
  perPictureS: number;
  unloadS: number;
  /** The worker process ended and the GPU memory it held is free again. */
  unloadOk: boolean;
  peakVramMb?: number;
  /** Per picture: the best CLIP similarity to a reference (0..1) and to the text. */
  scores: { ref?: number; text?: number }[];
  error?: string;
}

const recent: PictureCheckRecord[] = [];
let current: { phase: 'waiting' | 'checking'; pictures: number; since: string } | undefined;

/** The last batches (newest first) and what is running now. */
export const pictureCheckActivity = () => ({ recent: [...recent], ...(current && { current: { ...current } }) });

function remember(r: PictureCheckRecord) {
  recent.unshift(r);
  recent.splice(10);
}

const folderBytes = (dir: string): number => {
  let n = 0;
  try {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      n += e.isDirectory() ? folderBytes(p) : e.isFile() ? statSync(p).size : 0;
    }
  } catch {
    /* not there */
  }
  return n;
};

/** Which of the three models are downloaded (they download once, on the first check) and their size on disk. */
export const pictureCheckModels = () =>
  PICTURE_CHECK_PARTS.map((m) => {
    const bytes = folderBytes(join(PICTURE_CHECK_MODELS(), m.folder));
    return { ...m, downloaded: bytes > 50 * 1024 ** 2, bytes };
  });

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
  const since = new Date().toISOString();
  if (!batch.cpu) {
    current = { phase: 'waiting', pictures: batch.pictures.length, since };
    try {
      turn = await deps.gpuTurn({ signal: o.signal, waitMs: o.waitMs ?? 30 * 60_000, note });
    } catch (e) {
      current = undefined;
      throw e;
    }
    if (turn.kind === 'busy') {
      current = undefined;
      return { busy: turn.holder };
    }
  }
  current = { phase: 'checking', pictures: batch.pictures.length, since };
  const t0 = Date.now();
  try {
    let out: PictureCheckOut;
    const needMb = batch.cpu ? 0 : (batch.needMb ?? vramNeedMb(batch.want));
    const job = { ...batch, device: batch.cpu ? ('cpu' as const) : ('cuda' as const), models: PICTURE_CHECK_MODELS(), ...(needMb && { needMb }), ...(turn?.kind === 'gpu' && turn.gpu && { gpu: turn.gpu }) };
    try {
      try {
        out = await deps.run(job, { signal: o.signal, note });
      } catch (e) {
        // Not enough free GPU memory (it never loads into a full GPU): everything else lets go, then one more try.
        if (!(e instanceof VramError) || !deps.freeGpu || o.signal.aborted) throw e;
        note(`Only ${e.freeMb ?? '?'} MB GPU memory free (the check needs ~${needMb} MB) — freeing the GPU (Ollama, ComfyUI) and trying again…`);
        await deps.freeGpu(needMb).catch(() => {});
        await new Promise((r) => setTimeout(r, 3000));
        out = await deps.run(job, { signal: o.signal, note });
      }
    } catch (e) {
      if (e instanceof VramError) {
        remember({ at: since, pictures: batch.pictures.length, refs: batch.refs?.length ?? 0, device: 'cuda', loadS: 0, perPictureS: 0, unloadS: 0, unloadOk: true, scores: [], error: e.message.slice(0, 300) });
        return { busy: `not enough free GPU memory for the picture check (${e.message})` };
      }
      remember({ at: since, pictures: batch.pictures.length, refs: batch.refs?.length ?? 0, device: batch.cpu ? 'cpu' : 'cuda', loadS: 0, perPictureS: 0, unloadS: 0, unloadOk: true, scores: [], error: (e as Error).message.slice(0, 300) });
      throw e;
    }
    const t = out.timing;
    const per = t.perPictureS.length ? t.perPictureS.reduce((a, b) => a + b, 0) / t.perPictureS.length : 0;
    remember({
      at: since,
      pictures: batch.pictures.length,
      refs: batch.refs?.length ?? 0,
      device: t.device,
      loadS: t.loadS,
      perPictureS: Math.round(per * 100) / 100,
      unloadS: t.unloadS,
      // The process has ended; on the GPU it also reports what it still held just before exiting.
      unloadOk: t.vramAfterMb === undefined || t.vramAfterMb < 512,
      ...(t.peakVramMb !== undefined && { peakVramMb: t.peakVramMb }),
      scores: out.results.map((r) => ({ ...(r.clipRefs?.length && { ref: Math.round(Math.max(...r.clipRefs) * 1000) / 1000 }), ...(r.clipText !== undefined && { text: Math.round(r.clipText * 1000) / 1000 }) })),
    });
    (deps.log ?? console.log)(
      `[picture-check] ${batch.pictures.length} picture(s), ${batch.refs?.length ?? 0} ref(s) on ${t.device}: load ${t.loadS}s, ${per.toFixed(2)}s per picture, unload ${t.unloadS}s` +
        `${t.peakVramMb !== undefined ? `, peak ${t.peakVramMb} MB, after ${t.vramAfterMb ?? 0} MB` : ''} — ${((Date.now() - t0) / 1000).toFixed(1)}s in all`,
    );
    return out;
  } finally {
    current = undefined;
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
export function runWorker(job: PictureCheckBatch & { device: 'cuda' | 'cpu'; models: string; gpu?: string }, o: { signal: AbortSignal; note(t: string): void }): Promise<PictureCheckOut> {
  const py = python();
  const file = script();
  if (!py || !file || !pictureCheckInstalled()) return Promise.reject(new Error('The picture checker is not in this image (needs the HiveMind Docker image)'));
  return new Promise((done, fail) => {
    const env = { ...process.env, PYTHONPATH: [...LIBS, process.env.PYTHONPATH].filter(Boolean).join(':'), PYTHONUNBUFFERED: '1', TOKENIZERS_PARALLELISM: 'false', ...(job.gpu && { CUDA_VISIBLE_DEVICES: job.gpu }) };
    const child = spawn(py, [file], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out: PictureCheckOut | undefined;
    let err = '';
    let tail = '';
    let buf = '';
    let vram: { freeMb?: number } | undefined;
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
          const m = JSON.parse(line) as { event: string; text?: string; code?: string; freeMb?: number } & Partial<PictureCheckOut>;
          if (m.event === 'log' && m.text) o.note(m.text);
          else if (m.event === 'error') {
            err = m.text ?? 'failed';
            if (m.code === 'vram') vram = { freeMb: m.freeMb };
          }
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
      if (vram) return fail(new VramError(err, vram.freeMb));
      fail(new Error(`Picture check failed: ${err || tail.trim().split('\n').slice(-3).join(' ') || `exit ${code}`}`.slice(0, 700)));
    });
    child.stdin.end(JSON.stringify(job) + '\n');
  });
}
