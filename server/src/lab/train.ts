import type { TrainBase, TrainJob, TrainOverview, TrainState } from '@hivemind/shared';
import { personHere, personWhy } from '../services/personFirst.js';
import { createHash } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, copyFileSync, createReadStream, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { config } from '../config.js';
import { newId, randomToken } from '../crypto.js';
import { db, getSetting } from '../db/index.js';
import { withHostLock, type ResolvedProvider } from '../engine/run.js';
import { logError } from '../errors.js';
import { isPackaged } from '../packaging.js';
import { DM_DATASET, exportDataset, findDataset, getDataset, trainableCount } from './datasets.js';
import { checkComfyDir, comfyDir, IMAGE_SEC_PER_STEP, runComfyJob, validCheckpoint, type ImageJobSettings } from './imageLora.js';
import { datasetSources } from './hfImport.js';
import { estimateCloud, hfHardware, hfRun, hfSettings, modelCard, requireHfToken, spentToday } from './hf.js';
import { trainingWindow } from './window.js';
import { nightGpuUser } from '../services/nightGpu.js';

/**
 * "Make a new model": a LoRA fine-tune of a base model on the Lab dataset, done by the trainer (Unsloth) on the
 * same GPU, then imported into Ollama as a new model. HiveMind holds that GPU's lock for the whole job, so Ollama
 * and ComfyUI wait ("Training — local AI paused"). Nightly jobs wait for the training window (window.ts).
 *
 * The trainer is built into the HiveMind image: HiveMind copies its scripts into the Lab folder (/data/lab/trainer)
 * and runs it as a child process on localhost. TRAINER_URL can point at a trainer elsewhere instead; the token
 * in that folder is the shared secret between the two.
 */

export const LAB_DIR = join(config.dataDir, 'lab');
const TRAINER_DIR = join(LAB_DIR, 'trainer');
const TRAIN_DIR = join(LAB_DIR, 'train');
export const MIN_ROWS = 20;
/** How often the trainer is asked for progress (TRAIN_POLL_MS for tests). */
const pollMs = () => Number(process.env.TRAIN_POLL_MS) || 5000;
/** Training starts only when the GPU has at most this much in use (desktop and other small programs). */
const gpuFreeMb = () => Number(process.env.TRAIN_GPU_FREE_MB) || 1536;

// Speeds are for a Tesla T4, which has no bfloat16: Qwen3.5 trains in float32 there (slow), Qwen3 in float16.
export const BASES: TrainBase[] = [
  { id: 'unsloth/Qwen3-8B', name: 'Qwen3 8B', note: 'Smartest that fits a 16 GB T4 (4-bit, text-only). Slow: hours for a few hundred examples.', secPerStep: 40, vramGb: 14 },
  { id: 'unsloth/Qwen3.5-4B', name: 'Qwen3.5 4B', note: 'Newer and multilingual; fits a T4 in 4-bit, in float32 there, so slow.', secPerStep: 60, vramGb: 12 },
  { id: 'unsloth/Qwen3.5-2B', name: 'Qwen3.5 2B', note: 'Fits a T4 comfortably; good balance for small tasks.', secPerStep: 15, vramGb: 8 },
  { id: 'unsloth/Qwen3.5-0.8B', name: 'Qwen3.5 0.8B', note: 'Tiny: fast, for testing that training works end to end.', secPerStep: 6, vramGb: 4 },
  { id: 'unsloth/Qwen3.5-9B', name: 'Qwen3.5 9B', note: "Doesn't fit a 16 GB T4 in float32: train it on Hugging Face (an L4 or A10G) instead.", secPerStep: 120, vramGb: 22 },
];

/** The trainer built into this HiveMind (started by startBuiltinTrainer), when there is one. */
let builtin: string | undefined;

/** Where the trainer listens: TRAINER_URL, else Settings, else the built-in one. */
export const trainerUrl = () => (process.env.TRAINER_URL || getSetting('lab.trainerUrl') || builtin || '').trim().replace(/\/+$/, '') || undefined;

/** Python of the training stack inside the HiveMind image (unsloth/unsloth:core). */
const trainerPython = () => [process.env.TRAINER_PYTHON, '/opt/unsloth-venv/bin/python'].find((p) => p && existsSync(p));

/**
 * Starts the trainer inside this container (the HiveMind image carries the training stack), on localhost only,
 * and starts it again when it stops. Without the training stack (a dev machine) nothing happens.
 */
export function startBuiltinTrainer(): ChildProcess | undefined {
  const python = trainerPython();
  if (!python || process.env.TRAINER_URL) return;
  const port = Number(process.env.TRAINER_PORT) || 8765;
  builtin = `http://127.0.0.1:${port}`;
  const log = join(TRAINER_DIR, 'server.log');
  let child: ChildProcess | undefined;
  let stopping = false;
  let restarts = 0;
  const start = () => {
    const out = openSync(log, 'a');
    child = spawn(python, [join(TRAINER_DIR, 'server.py')], {
      env: { ...process.env, LAB_DIR, TRAINER_HOST: '127.0.0.1', TRAINER_PORT: String(port), HF_HOME: process.env.HF_HOME || join(config.dataDir, 'trainer-cache', 'huggingface'), HF_HUB_DOWNLOAD_TIMEOUT: process.env.HF_HUB_DOWNLOAD_TIMEOUT || '60', HF_HUB_ETAG_TIMEOUT: process.env.HF_HUB_ETAG_TIMEOUT || '30' },
      stdio: ['ignore', out, out],
    });
    child.once('exit', (code) => {
      if (stopping) return;
      // A crash loop is reported once, and slows down instead of spinning.
      if (++restarts === 3) logError({ source: 'server', message: `The built-in trainer keeps stopping (exit code ${code}); see ${log}` });
      setTimeout(start, Math.min(60_000, 2000 * restarts)).unref();
    });
  };
  start();
  process.once('exit', () => {
    stopping = true;
    child?.kill('SIGTERM');
  });
  return child;
}

const tokenFile = join(TRAINER_DIR, 'token');
const trainerToken = () => readFileSync(tokenFile, 'utf8').trim();

/** Puts the trainer scripts (this HiveMind's version) and a token into the Lab folder. */
export function installTrainerScripts() {
  mkdirSync(TRAINER_DIR, { recursive: true });
  mkdirSync(TRAIN_DIR, { recursive: true });
  if (!existsSync(tokenFile)) writeFileSync(tokenFile, randomToken(), { mode: 0o600 });
  const here = dirname(fileURLToPath(import.meta.url));
  // Bundled: server/dist/main.js → server/trainer; from source: server/src/lab → server/trainer.
  const src = [resolve(here, '../trainer'), resolve(here, '../../trainer')].find((d) => existsSync(join(d, 'server.py')));
  // The Windows .exe is the core app: local training (Python/CUDA) is container-only, so missing scripts there are expected, not a problem.
  if (!src) return void (isPackaged() || logError({ source: 'server', message: 'Lab: the trainer scripts are missing from this HiveMind build' }));
  for (const f of ['server.py', 'train.py', 'hf.py', 'piper_train.py', 'hm_piper_callback.py']) if (existsSync(join(src, f))) copyFileSync(join(src, f), join(TRAINER_DIR, f));
}

/** A request to the trainer (also used by the Piper voice training, services/piperTrain.ts). */
export async function trainer(path: string, init: RequestInit = {}, timeoutMs = 15_000): Promise<any> {
  const url = trainerUrl();
  if (!url) throw new Error('The trainer is not set up: add its address in Lab → New model (or TRAINER_URL)');
  let res: Response;
  try {
    res = await fetch(`${url}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${trainerToken()}`, 'content-type': 'application/json', ...init.headers },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const cause = (err as { cause?: { code?: string } }).cause;
    throw new Error(`Can't reach the trainer at ${url}: ${cause?.code ?? (err as Error).message} — is the hivemind-trainer container running?`);
  }
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new Error(`Trainer: ${data.error ?? `HTTP ${res.status}`}`);
  return data;
}

interface TrainRow {
  id: string;
  owner_id: string;
  base: string;
  name: string;
  provider_id: string;
  settings: string;
  rows: number;
  state: TrainState;
  progress: string | null;
  error: string | null;
  started_at: string;
  finished_at: string | null;
  kind?: string;
  backend?: string;
  dataset_id?: string | null;
  token_id?: string | null;
}

const toJob = (r: TrainRow): TrainJob => {
  const set = JSON.parse(r.settings || '{}') as { flavor?: string; estimateUsd?: number; jobUrl?: string; publishedUrl?: string; lora?: string; nightly?: boolean };
  return {
    ...baseJob(r),
    ...((r.kind === 'decision' || r.kind === 'image') && { kind: r.kind }),
    backend: r.backend === 'hf-jobs' || r.backend === 'comfyui' ? r.backend : 'local',
    ...(set.lora && { lora: set.lora }),
    ...(set.flavor && { flavor: set.flavor }),
    ...(set.estimateUsd !== undefined && { estimateUsd: set.estimateUsd }),
    ...(set.jobUrl && { jobUrl: set.jobUrl }),
    ...(set.publishedUrl && { publishedUrl: set.publishedUrl }),
    ...(set.nightly && { nightly: true }),
  };
};

/** Merges fields into a job's settings (cloud job id, published address). */
const saveSettings = (id: string, patch: Record<string, unknown>) => {
  const r = db.prepare('SELECT settings FROM lab_trains WHERE id = ?').get(id) as { settings: string } | undefined;
  if (r) db.prepare('UPDATE lab_trains SET settings = ? WHERE id = ?').run(JSON.stringify({ ...JSON.parse(r.settings), ...patch }), id);
};

const baseJob = (r: TrainRow): TrainJob => ({
  id: r.id,
  base: r.base,
  name: r.name,
  providerId: r.provider_id,
  rows: r.rows,
  state: r.state,
  ...(r.progress ? JSON.parse(r.progress) : {}),
  ...(r.error && { error: r.error }),
  startedAt: r.started_at,
  ...(r.finished_at && { finishedAt: r.finished_at }),
});

/** States a job never leaves. */
export const FINAL_STATES: readonly TrainState[] = ['done', 'error', 'cancelled', 'interrupted'];

const update = (id: string, state: TrainState, progress?: Record<string, unknown>, error?: string) => {
  db.prepare(`UPDATE lab_trains SET state = ?, progress = COALESCE(?, progress), error = ?, finished_at = CASE WHEN ? THEN datetime('now') ELSE finished_at END WHERE id = ?`).run(
    state,
    progress ? JSON.stringify(progress) : null,
    error ?? null,
    FINAL_STATES.includes(state) ? 1 : 0,
    id,
  );
  const note = typeof progress?.note === 'string' ? progress.note : undefined;
  if (error) jobLog(id, `${state}: ${error}`);
  else if (note && note !== lastNote.get(id)) jobLog(id, note);
  if (note) lastNote.set(id, note);
  if (FINAL_STATES.includes(state)) lastNote.delete(id);
};

/** HiveMind's own log lines of a job (waiting, GPU, Ollama import), next to the trainer's train.log. */
const lastNote = new Map<string, string>();
export const jobLogFile = (id: string) => join(TRAIN_DIR, id, 'hivemind.log');
export const trainerLogFile = (id: string) => join(TRAIN_DIR, id, 'train.log');
function jobLog(id: string, line: string) {
  try {
    mkdirSync(join(TRAIN_DIR, id), { recursive: true });
    appendFileSync(jobLogFile(id), `${new Date().toLocaleTimeString('en-GB', { hour12: false })} ${line.replace(/\s+/g, ' ').slice(0, 2000)}\n`);
  } catch {}
}

/** "dungeonmind-dm:v1": lowercase, no spaces; the tag is optional. */
export const validName = (name: string) => /^[a-z0-9][a-z0-9._-]{0,60}(:[a-z0-9][a-z0-9._-]{0,40})?$/.test(name);

export interface TrainDeps {
  resolve(providerId: string): Promise<ResolvedProvider>;
  freeGpu(hostKey: string, exceptProviderId?: string): Promise<void>;
  /** Base URL of the Ollama server the new model goes to. */
  ollamaUrl(providerId: string): string | undefined;
  /** Base URL of the ComfyUI that trains image LoRAs. */
  comfyUrl?(providerId: string): string | undefined;
}

const running = new Map<string, AbortController>();
/** Jobs asked to pause; the run loop sends the pause to the trainer. */
const pausing = new Set<string>();
/** R176: local jobs that want or hold this server's GPU: the Model and agent tests wait for them (nightGpu.ts). */
const onGpu = new Set<string>();
nightGpuUser('a training job', () => onGpu.size > 0);

/** The dataset a job trains on: the one asked for, else (older clients) the "DungeonMind DM" dataset when there is one. */
function datasetFor(ownerId: string, datasetId?: string) {
  const ds = datasetId ? getDataset(ownerId, datasetId) : findDataset(ownerId, DM_DATASET);
  if (!ds) throw Object.assign(new Error(datasetId ? 'Dataset not found' : 'Pick the dataset to train on (datasetId)'), { statusCode: datasetId ? 404 : 400 });
  return ds;
}

/** Examples ready in the "DungeonMind DM" dataset (0 without it); the page shows each dataset's own count. */
export function overviewRows(ownerId: string): number {
  const ds = findDataset(ownerId, DM_DATASET);
  return ds ? trainableCount(ds.id) : 0;
}

/** One job of this owner (a limited token: only the ones it started). */
export function getTrain(id: string, ownerId: string): TrainJob | undefined {
  const r = db.prepare('SELECT * FROM lab_trains WHERE id = ? AND owner_id = ?').get(id, ownerId) as unknown as TrainRow | undefined;
  return r && toJob(r);
}

export async function overview(ownerId: string, tokenId?: string): Promise<TrainOverview> {
  let t: TrainOverview['trainer'] = { url: trainerUrl(), ok: false };
  if (t.url) {
    try {
      const h = await trainer('/health');
      t = { ...t, ok: true, gpu: h.gpu?.name ? h.gpu : undefined, busy: h.busy ?? null };
      // The trainer runs, but the container was started without the GPU (--gpus=all on the HiveMind container).
      if (!t.gpu) t = { ...t, ok: false, error: 'No NVIDIA GPU visible: give the HiveMind container the GPU (Extra Parameters: --gpus=all)' };
    } catch (err) {
      t.error = builtin && !process.env.TRAINER_URL ? `The built-in trainer is starting or stopped (see lab/trainer/server.log): ${(err as Error).message}` : (err as Error).message;
    }
  } else t.error = 'Training needs the HiveMind image with the training stack and an NVIDIA GPU';
  const jobs = (
    (tokenId
      ? db.prepare('SELECT * FROM lab_trains WHERE owner_id = ? AND token_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 20').all(ownerId, tokenId)
      : db.prepare('SELECT * FROM lab_trains WHERE owner_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 20').all(ownerId)) as unknown as TrainRow[]
  ).map(toJob);
  return { trainer: t, rows: overviewRows(ownerId), minRows: MIN_ROWS, bases: BASES, jobs, hf: hfSettings(), images: { ready: !!comfyDir(), secPerStep: IMAGE_SEC_PER_STEP }, window: trainingWindow() };
}

/** Time and price of training this dataset on a Hugging Face machine (shown before a cloud job starts). */
export async function cloudEstimate(ownerId: string, opts: { flavor?: string; base: string; datasetId?: string; epochs?: number; maxSteps?: number }) {
  requireHfToken();
  const hw = (await hfHardware()).find((h) => h.name === opts.flavor);
  if (!hw) throw Object.assign(new Error(`Hugging Face has no single-GPU machine "${opts.flavor}"`), { statusCode: 400 });
  const ds = datasetFor(ownerId, opts.datasetId);
  const rows = exportDataset(ds.id).split('\n').filter(Boolean).length;
  const decision = ds.kind === 'decision';
  const epochs = Math.max(1, Math.min(10, opts.epochs ?? (decision ? 3 : 2)));
  // A decision example is trained in both option orders.
  const steps = opts.maxSteps || Math.ceil((rows * (decision ? 2 : 1)) / 4) * epochs;
  return { flavor: hw.name, label: hw.label, ...estimateCloud(steps, BASES.find((b) => b.id === opts.base)?.secPerStep ?? 60, hw) };
}

/** Starts a job: the dataset is written now, the training waits for the GPU and then runs in the background. */
export async function startTrain(
  ownerId: string,
  opts: {
    base: string;
    name: string;
    providerId: string;
    datasetId?: string;
    epochs?: number;
    maxSeqLength?: number;
    maxSteps?: number;
    allowSmall?: boolean;
    /** Train on Hugging Face Jobs on this machine (e.g. "l4x1") instead of this server's GPU. */
    flavor?: string;
    /** The estimate (dollars) the user agreed to; a cloud job needs it. */
    confirmUsd?: number;
    /** Image LoRAs: training steps and the trigger word put before every caption. */
    steps?: number;
    trigger?: string;
    /** Wait as "queued" until the training window opens, and pause when it closes. */
    nightly?: boolean;
    /** R100: load the base in 4 bits (QLoRA); unset = the trainer decides from the name. */
    load4bit?: boolean;
    /** The API token that started it (a limited token sees only its own jobs). */
    tokenId?: string;
  },
  deps: TrainDeps,
): Promise<TrainJob> {
  if (opts.datasetId && getDataset(ownerId, opts.datasetId)?.kind === 'image') return startImageTrain(ownerId, { ...opts, datasetId: opts.datasetId }, deps);
  if (!/^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*$/.test(opts.base)) throw Object.assign(new Error('The base model must be a Hugging Face repo, e.g. unsloth/Qwen3.5-9B'), { statusCode: 400 });
  if (!validName(opts.name)) throw Object.assign(new Error('Name the new model like dungeonmind-dm:v1 (lowercase letters, digits, . _ -)'), { statusCode: 400 });
  if (!deps.ollamaUrl(opts.providerId)) throw Object.assign(new Error('Pick the Ollama server the new model goes to'), { statusCode: 400 });
  // Several jobs may be started: they queue for the GPU lock and run one after another on the same GPU.
  const ds = datasetFor(ownerId, opts.datasetId);
  if (ds.kind !== 'text' && ds.kind !== 'decision') throw Object.assign(new Error(`Training ${ds.kind} models comes in a later step; this dataset is "${ds.kind}"`), { statusCode: 400 });
  const dataset = exportDataset(ds.id);
  const rows = dataset.split('\n').filter(Boolean).length;
  if (rows < (opts.allowSmall ? 1 : MIN_ROWS))
    throw Object.assign(
      new Error(
        ds.kind === 'decision' && trainableCount(ds.id) > rows
          ? `Only ${rows} usable decision examples in "${ds.name}": give the dataset its question, and answers that are one of its options`
          : `Only ${rows} training examples in "${ds.name}": collect at least ${MIN_ROWS} (a few hundred is better)`,
      ),
      { statusCode: 400 },
    );
  // Cloud: the estimate must be agreed to, and today's cloud training must stay within the daily limit.
  let cloud: { flavor: string; estimateUsd: number; hours: number } | undefined;
  if (opts.flavor) {
    const est = await cloudEstimate(ownerId, opts);
    if (opts.confirmUsd === undefined || opts.confirmUsd + 0.005 < est.usd)
      throw Object.assign(new Error(`Training on ${est.label} takes about ${est.hours} h and costs about $${est.usd.toFixed(2)}: confirm that amount to start`), {
        statusCode: 402,
      });
    const limit = hfSettings().dailyBudgetUsd;
    if (spentToday() + est.usd > limit)
      throw Object.assign(
        new Error(`That would go over today's cloud limit of $${limit.toFixed(2)} ($${spentToday().toFixed(2)} already started today; an admin can raise it in Settings → Hugging Face)`),
        { statusCode: 402 },
      );
    cloud = { flavor: est.flavor, estimateUsd: est.usd, hours: est.hours };
  }
  const id = newId().replace(/[^A-Za-z0-9_-]/g, '');
  const dir = join(TRAIN_DIR, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'dataset.jsonl'), `${dataset}\n`);
  // A decision model learns one letter per example: more passes over the data, and short prompts.
  const decision = ds.kind === 'decision';
  const settings = {
    base: opts.base,
    ...(decision && { kind: 'decision' }),
    epochs: Math.max(1, Math.min(10, opts.epochs ?? (decision ? 3 : 2))),
    maxSeqLength: Math.max(1024, Math.min(16384, opts.maxSeqLength ?? (decision ? 2048 : 4096))),
    ...(opts.maxSteps && { maxSteps: Math.max(1, Math.min(100_000, opts.maxSteps)) }),
    quant: 'q4_k_m',
    ...(cloud && { flavor: cloud.flavor, estimateUsd: cloud.estimateUsd, hours: cloud.hours }),
    ...(opts.nightly && { nightly: true }),
    ...(opts.load4bit !== undefined && { load4bit: opts.load4bit }),
    // The newest example in it: "new examples since the last training" counts from here (Train block, minNewExamples).
    maxItemId: maxItemId(ds.id),
  };
  db.prepare("INSERT INTO lab_trains (id, owner_id, base, name, provider_id, settings, rows, state, dataset_id, kind, backend, token_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    id,
    ownerId,
    opts.base,
    opts.name,
    opts.providerId,
    JSON.stringify(settings),
    rows,
    opts.nightly && !trainingWindow().open ? 'queued' : 'waiting',
    ds.id,
    ds.kind,
    cloud ? 'hf-jobs' : 'local',
    opts.tokenId ?? null,
  );
  jobLog(id, `Job for ${opts.name}: ${rows} examples from "${ds.name}", base ${opts.base}${cloud ? `, on Hugging Face ${cloud.flavor}` : ''}${opts.nightly ? ', in the training window' : ''}`);
  void run(id, ownerId, deps, 'new');
  return toJob(db.prepare('SELECT * FROM lab_trains WHERE id = ?').get(id) as unknown as TrainRow);
}

/** An image LoRA: base = a ComfyUI checkpoint, providerId = the ComfyUI that trains it (see imageLora.ts). */
function startImageTrain(
  ownerId: string,
  opts: { base: string; name: string; providerId: string; datasetId: string; steps?: number; trigger?: string; allowSmall?: boolean; nightly?: boolean; tokenId?: string },
  deps: TrainDeps,
): TrainJob {
  checkComfyDir();
  if (!validCheckpoint(opts.base)) throw Object.assign(new Error('Pick the ComfyUI checkpoint to train on (an SDXL one works best on a 16 GB GPU)'), { statusCode: 400 });
  if (!validName(opts.name)) throw Object.assign(new Error('Name the LoRA like my-style:v1 (lowercase letters, digits, . _ -)'), { statusCode: 400 });
  if (!deps.comfyUrl?.(opts.providerId)) throw Object.assign(new Error('Pick the ComfyUI that trains it (Settings → Providers)'), { statusCode: 400 });
  const ds = getDataset(ownerId, opts.datasetId)!;
  const rows = (db.prepare("SELECT COUNT(*) AS n FROM dataset_items WHERE dataset_id = ? AND files IS NOT NULL AND (review IS NULL OR review = 'accepted')").get(ds.id) as { n: number }).n;
  if (rows < (opts.allowSmall ? 1 : 5)) throw Object.assign(new Error(`Only ${rows} pictures in "${ds.name}": 10 to 30 good ones work best`), { statusCode: 400 });
  const settings: ImageJobSettings = {
    kind: 'image',
    checkpoint: opts.base,
    // About 100 steps per picture, within 300–3000 (2000 steps is about 2 hours on a T4).
    steps: Math.max(10, Math.min(5000, opts.steps ?? Math.max(300, Math.min(3000, rows * 100)))),
    rank: 32,
    learningRate: 1e-4,
    resolution: 512,
    ...(opts.trigger?.trim() && { trigger: opts.trigger.trim().slice(0, 60) }),
  };
  const id = newId().replace(/[^A-Za-z0-9_-]/g, '');
  db.prepare("INSERT INTO lab_trains (id, owner_id, base, name, provider_id, settings, rows, state, dataset_id, kind, backend, token_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'image', 'comfyui', ?)").run(
    id,
    ownerId,
    opts.base,
    opts.name,
    opts.providerId,
    JSON.stringify({ ...settings, ...(opts.nightly && { nightly: true }), maxItemId: maxItemId(ds.id) }),
    rows,
    opts.nightly && !trainingWindow().open ? 'queued' : 'waiting',
    ds.id,
    opts.tokenId ?? null,
  );
  void run(id, ownerId, deps, 'new');
  return toJob(db.prepare('SELECT * FROM lab_trains WHERE id = ?').get(id) as unknown as TrainRow);
}

/** new: start on the trainer; follow: it already runs there (after a restart); resume: continue a paused job. */
type RunMode = 'new' | 'follow' | 'resume';

async function run(id: string, ownerId: string, deps: TrainDeps, mode: RunMode) {
  const row = db.prepare('SELECT * FROM lab_trains WHERE id = ?').get(id) as unknown as TrainRow;
  const abort = new AbortController();
  running.set(id, abort);
  const nightly = !!(JSON.parse(row.settings || '{}') as { nightly?: boolean }).nightly;
  try {
    for (;;) {
      if (nightly && !(await waitForWindow(id, abort.signal))) return update(id, 'cancelled', { note: 'Cancelled while waiting for the training window' });
      if (row.backend === 'hf-jobs') return await runCloud(row, deps, mode, abort.signal);
      if (row.backend === 'comfyui') {
        const comfyUrl = deps.comfyUrl?.(row.provider_id);
        if (!comfyUrl) throw new Error('The ComfyUI that trains this LoRA is gone (Settings → Providers)');
        const target = await deps.resolve(row.provider_id);
        return await runComfyJob(
          {
            id,
            name: row.name,
            settings: row.settings,
            datasetId: (db.prepare('SELECT dataset_id FROM lab_trains WHERE id = ?').get(id) as { dataset_id: string }).dataset_id,
            comfyUrl,
            hostKey: target.hostKey,
            freeGpu: () => deps.freeGpu(target.hostKey, row.provider_id),
            save: (patch) => saveSettings(id, patch),
          },
          mode,
          abort.signal,
          update,
        );
      }
      const r = await runLocal(row, deps, mode, abort.signal, nightly);
      if (!r) return;
      // The window closed: wait for the next one, then go on from the checkpoint (or start, if it never began).
      if (r === 'paused') mode = 'resume';
    }
  } catch (err) {
    const message = (err as Error).message;
    update(id, 'error', undefined, message);
    logError({ source: 'server', message: `Lab: making ${row.name} failed: ${message}`, userId: ownerId });
  } finally {
    running.delete(id);
    pausing.delete(id);
  }
}

/** A nightly job: "queued" until the training window opens. False when it was cancelled meanwhile. */
async function waitForWindow(id: string, signal: AbortSignal): Promise<boolean> {
  for (let first = true; ; first = false) {
    if (signal.aborted) return false;
    const w = trainingWindow();
    // R194: a nightly job waits for five quiet minutes too.
    const person = w.open ? personWhy() : undefined;
    if (w.open && !person) {
      if (!first) update(id, 'waiting', { note: `The training window opened (${w.start}–${w.end})` });
      return true;
    }
    const cur = db.prepare('SELECT state, progress FROM lab_trains WHERE id = ?').get(id) as { state: TrainState; progress: string | null };
    if (first) update(id, 'queued', { ...(cur.progress ? JSON.parse(cur.progress) : {}), note: person ? `Waits: ${person}` : `Waits for the training window (${w.start}–${w.end})`, etaS: undefined });
    // Cancel wakes it right away.
    await new Promise<void>((r) => {
      const t = setTimeout(done, pollMs() * 6);
      function done() {
        clearTimeout(t);
        signal.removeEventListener('abort', done);
        r();
      }
      signal.addEventListener('abort', done, { once: true });
    });
  }
}

/**
 * This server's GPU: waits for the lock, starts (or continues) the job on the trainer and follows it. Returns
 * "paused" or "not-started" when a nightly job's window closed, so run() waits for the next window.
 */
async function runLocal(row: TrainRow, deps: TrainDeps, mode: RunMode, signal: AbortSignal, nightly: boolean): Promise<'paused' | 'not-started' | void> {
  const id = row.id;
  const target = await deps.resolve(row.provider_id);
  update(id, 'waiting', { note: 'Waiting for the GPU' });
  onGpu.add(id);
  return withHostLock(target.hostKey, async (): Promise<'paused' | 'not-started' | void> => {
    if (signal.aborted) return update(id, 'cancelled', { note: 'Cancelled while waiting for the GPU' });
    if (nightly && (!trainingWindow().open || personHere())) return 'not-started';
    update(id, 'starting', { note: 'Freeing the GPU (Ollama, ComfyUI)' });
    await deps.freeGpu(target.hostKey).catch(() => {});
    if (mode !== 'follow') {
      // Something outside HiveMind (an image still being made in ComfyUI) can keep the memory: wait until it's free.
      for (;;) {
        if (signal.aborted) return update(id, 'cancelled', { note: 'Cancelled while waiting for the GPU' });
        const gpu = (await trainer('/health').catch(() => undefined))?.gpu as { usedMb?: number; totalMb?: number } | undefined;
        if (!gpu?.usedMb || gpu.usedMb <= gpuFreeMb()) break;
        update(id, 'waiting', { note: `The GPU is busy (${(gpu.usedMb / 1024).toFixed(1)} GB in use, e.g. an image in ComfyUI) — training starts when it's free` });
        await new Promise((r) => setTimeout(r, pollMs() * 6));
        await deps.freeGpu(target.hostKey).catch(() => {});
      }
      jobLog(id, mode === 'resume' ? 'Continuing on the trainer from the last checkpoint' : 'Starting on the trainer');
      await trainer('/jobs', { method: 'POST', body: JSON.stringify({ id, ...JSON.parse(row.settings), ...(mode === 'resume' && { resume: true }) }) });
    }
    let pauseSent = false;
    let byWindow = false;
    let byPerson = false;
    let state = row.state;
    // Poll until the trainer is done; the lock stays held, so local AI on this GPU waits.
    for (;;) {
      if (signal.aborted) {
        await trainer(`/jobs/${id}/cancel`, { method: 'POST' }, 30_000).catch(() => {});
        update(id, 'cancelled', { note: 'Cancelled' });
        return;
      }
      // The training window closed: same as Pause (a checkpoint, the GPU is free), and it continues in the next window.
      // R194: the same when a person uses a chat or HiveBot (not while it only writes the finished model).
      if (nightly && !pauseSent && (!trainingWindow().open || (personHere() && ['starting', 'loading', 'training'].includes(state)))) {
        byWindow = true;
        byPerson = trainingWindow().open;
        pausing.add(id);
      }
      if (pausing.has(id) && !pauseSent) {
        pauseSent = true;
        update(id, state, { note: byPerson ? 'You use the chat or HiveBot: pausing after the current step (saving a checkpoint)…' : byWindow ? 'The training window closed: pausing after the current step (saving a checkpoint)…' : 'Pausing after the current step (saving a checkpoint)…' });
        await trainer(`/jobs/${id}/pause`, { method: 'POST' }).catch(() => {});
      }
      let s: Record<string, any>;
      try {
        s = await trainer(`/jobs/${id}`);
      } catch (err) {
        // A short hiccup (trainer busy writing a checkpoint) is not the end of the job.
        update(id, state, { note: (err as Error).message });
        await new Promise((r) => setTimeout(r, pollMs() * 3));
        continue;
      }
      const progress = { step: s.step, totalSteps: s.totalSteps, loss: s.loss, etaS: s.etaS, note: s.note, log: s.log, ...(s.losses && { losses: s.losses }), ...(s.sample && { sample: s.sample }) };
      if (s.state === 'error') throw new Error(s.error || 'The trainer failed (see the log)');
      if (s.state === 'cancelled') return update(id, 'cancelled', progress);
      // Paused: the checkpoint is saved and the GPU lock is given back when this returns.
      if (s.state === 'paused') {
        pausing.delete(id);
        if (!byWindow) return update(id, 'paused', progress);
        saveSettings(id, { windowPaused: true });
        update(id, 'queued', { ...progress, etaS: undefined, note: byPerson ? 'Paused for your chat; it goes on after five quiet minutes' : 'Paused at the end of the training window; it continues when the window opens again' });
        return 'paused';
      }
      if (s.state === 'done') {
        update(id, 'importing', { ...progress, note: `Importing ${s.gguf} into Ollama` });
        await importGguf(join(TRAIN_DIR, id, s.gguf), row.name, deps.ollamaUrl(row.provider_id)!, signal);
        return update(id, 'done', { ...progress, etaS: 0, note: `Ready: ${row.name}` });
      }
      state = (['loading', 'training', 'exporting'].includes(s.state) ? s.state : 'starting') as TrainState;
      update(id, state, progress);
      await new Promise((r) => setTimeout(r, pollMs()));
    }
  }, { label: `Training: ${row.name}` }).finally(() => onGpu.delete(id));
}

/** Pause: the trainer saves a checkpoint after the current step and the GPU is free until Resume. */
export function pauseTrain(id: string, ownerId: string): boolean {
  const row = db.prepare('SELECT backend, state FROM lab_trains WHERE id = ? AND owner_id = ?').get(id, ownerId) as { backend: string; state: TrainState } | undefined;
  // A cloud machine is paid while it runs: there is no pause, only cancel. A job still waiting has nothing to pause.
  if (!row || row.backend === 'hf-jobs' || row.backend === 'comfyui' || !running.has(id) || row.state === 'queued') return false;
  pausing.add(id);
  return true;
}

/** Resume a paused job: it queues for the GPU again and continues from its checkpoint. */
export function resumeTrain(id: string, ownerId: string, deps: TrainDeps): boolean {
  const row = db.prepare('SELECT state FROM lab_trains WHERE id = ? AND owner_id = ?').get(id, ownerId) as { state: TrainState } | undefined;
  if (!row || row.state !== 'paused' || running.has(id)) return false;
  update(id, 'waiting', { note: 'Waiting for the GPU to continue' });
  void run(id, ownerId, deps, 'resume');
  return true;
}

/**
 * R100: Retry a job that failed, was cancelled or was cut off by a restart: from its last checkpoint when it has
 * one, else from the start. Its dataset and settings stay the same.
 */
export function retryTrain(id: string, ownerId: string, deps: TrainDeps): boolean {
  const row = db.prepare('SELECT state, backend FROM lab_trains WHERE id = ? AND owner_id = ?').get(id, ownerId) as { state: TrainState; backend: string } | undefined;
  if (!row || running.has(id) || row.backend !== 'local' || !['error', 'cancelled', 'interrupted'].includes(row.state)) return false;
  if (!existsSync(join(TRAIN_DIR, id, 'dataset.jsonl'))) return false;
  let fromCheckpoint = false;
  try {
    fromCheckpoint = readdirSync(join(TRAIN_DIR, id, 'checkpoints')).some((d) => d.startsWith('checkpoint-'));
  } catch {
    /* no checkpoints yet */
  }
  db.prepare('UPDATE lab_trains SET error = NULL WHERE id = ?').run(id);
  update(id, 'waiting', { note: fromCheckpoint ? 'Retrying from the last checkpoint' : 'Retrying from the start' });
  jobLog(id, fromCheckpoint ? 'Retry: going on from the last checkpoint' : 'Retry: starting again');
  void run(id, ownerId, deps, fromCheckpoint ? 'resume' : 'new');
  return true;
}

export function cancelTrain(id: string, ownerId: string): boolean {
  const row = db.prepare('SELECT id FROM lab_trains WHERE id = ? AND owner_id = ?').get(id, ownerId);
  const job = running.get(id);
  if (!row || !job) return false;
  job.abort();
  return true;
}

/** After a restart: jobs that were running keep going on the trainer, so HiveMind follows them again. */
export function resumeTrains(depsFor: (ownerId: string) => TrainDeps) {
  const rows = db.prepare("SELECT id, owner_id, state, settings FROM lab_trains WHERE state NOT IN ('done', 'error', 'cancelled', 'interrupted', 'paused')").all() as {
    id: string;
    owner_id: string;
    state: TrainState;
    settings: string;
  }[];
  for (const r of rows) {
    // Nightly jobs waiting for their window wait again (a window-paused one continues from its checkpoint).
    if (r.state === 'queued') {
      void run(r.id, r.owner_id, depsFor(r.owner_id), (JSON.parse(r.settings || '{}') as { windowPaused?: boolean }).windowPaused ? 'resume' : 'new');
      continue;
    }
    if (r.state === 'waiting' || r.state === 'importing') {
      update(r.id, 'interrupted', undefined, 'HiveMind restarted before this step finished; start it again');
      continue;
    }
    void run(r.id, r.owner_id, depsFor(r.owner_id), 'follow');
  }
}

/**
 * A job on Hugging Face Jobs: hf.py uploads the job folder to a private dataset repo and starts the same trainer on
 * a rented GPU; the job uploads its progress there, and the GGUF when it's done. No GPU lock: it runs beside local
 * jobs. Cancel stops the machine (and its bill).
 */
async function runCloud(row: TrainRow, deps: TrainDeps, mode: RunMode, signal: AbortSignal) {
  const id = row.id;
  const dir = join(TRAIN_DIR, id);
  let set = JSON.parse(row.settings) as { flavor: string; hours: number; jobId?: string; repo?: string };
  if (mode === 'new' || !set.jobId) {
    update(id, 'starting', { note: `Starting a ${set.flavor} machine on Hugging Face` });
    writeFileSync(join(dir, 'job.json'), JSON.stringify({ id, ...set }));
    copyFileSync(join(TRAINER_DIR, 'train.py'), join(dir, 'train.py'));
    const r = await hfRun('job-start', [dir, set.flavor, String(Math.max(1, set.hours * 2 + 1))]);
    saveSettings(id, { jobId: r.jobId, repo: r.repo, ...(r.url && { jobUrl: r.url }) });
    set = { ...set, jobId: r.jobId, repo: r.repo };
  }
  for (;;) {
    if (signal.aborted) {
      await hfRun('job-cancel', [set.jobId!]).catch(() => {});
      return update(id, 'cancelled', { note: 'Cancelled (the cloud machine is stopped)' });
    }
    let r: Record<string, any>;
    try {
      r = await hfRun('job-status', [set.jobId!, set.repo!, dir]);
    } catch (err) {
      update(id, row.state, { note: (err as Error).message });
      await new Promise((res) => setTimeout(res, pollMs() * 6));
      continue;
    }
    const s = (r.status ?? {}) as Record<string, any>;
    const stage = String(r.stage ?? '').toUpperCase();
    const progress = { step: s.step, totalSteps: s.totalSteps, loss: s.loss, etaS: s.etaS, note: s.note ?? `Hugging Face: ${stage.toLowerCase() || 'starting'}`, log: s.log };
    if (s.state === 'error') throw new Error(s.error || 'The cloud trainer failed (see the log)');
    if (s.state === 'done' && s.gguf) {
      update(id, 'importing', { ...progress, note: `Importing ${s.gguf} into Ollama` });
      await importGguf(join(dir, s.gguf), row.name, deps.ollamaUrl(row.provider_id)!, signal);
      return update(id, 'done', { ...progress, etaS: 0, note: `Ready: ${row.name} (trained on Hugging Face)` });
    }
    if (['ERROR', 'CANCELED', 'DELETED'].includes(stage)) throw new Error(`The Hugging Face job ended: ${stage.toLowerCase()}${r.message ? ` — ${r.message}` : ''}`);
    if (stage === 'COMPLETED' && s.state !== 'done') throw new Error('The Hugging Face job finished without a model (see the log)');
    update(id, (['loading', 'training', 'exporting'].includes(s.state) ? s.state : 'starting') as TrainState, progress);
    await new Promise((res) => setTimeout(res, pollMs() * 6));
  }
}

/** Puts a finished model (its GGUF and a model card) on the Hugging Face Hub, private unless asked otherwise. */
export async function publishTrain(id: string, ownerId: string, opts: { repo?: string; private?: boolean }): Promise<{ url: string }> {
  const row = db.prepare('SELECT * FROM lab_trains WHERE id = ? AND owner_id = ?').get(id, ownerId) as unknown as (TrainRow & { dataset_id: string | null }) | undefined;
  if (!row) throw Object.assign(new Error('Job not found'), { statusCode: 404 });
  if (row.state !== 'done') throw Object.assign(new Error('Only a finished model can be published'), { statusCode: 409 });
  requireHfToken();
  const name = String(opts.repo ?? '').trim() || row.name.replace(/:/g, '-');
  const repo = name.includes('/') ? name : `${hfSettings().user}/${name}`;
  if (!/^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]{0,95}$/.test(repo)) throw Object.assign(new Error('Name the repo like my-model or user/my-model'), { statusCode: 400 });
  const gguf = jobFiles(id)
    .filter((f) => !/mmproj/i.test(f))
    .map((f) => join(TRAIN_DIR, id, 'gguf', f))
    .sort((a, b) => statSync(b).size - statSync(a).size)[0];
  if (!gguf) throw Object.assign(new Error("This job's GGUF is no longer in the Lab folder"), { statusCode: 410 });
  const ds = row.dataset_id ? (db.prepare('SELECT name FROM datasets WHERE id = ?').get(row.dataset_id) as { name: string } | undefined) : undefined;
  const card = join(TRAIN_DIR, id, 'README.md');
  const sources = row.dataset_id ? datasetSources(row.dataset_id).map(({ repo, license, url }) => ({ repo, license, url })) : [];
  writeFileSync(card, modelCard({ name: row.name, repo, base: row.base, dataset: ds?.name ?? 'Lab', rows: row.rows, kind: row.kind ?? 'text', file: basename(gguf), sources }));
  const r = await hfRun('publish', [gguf, repo, opts.private === false ? '0' : '1', card]);
  saveSettings(id, { publishedUrl: r.url });
  return { url: String(r.url) };
}

/** The GGUF into Ollama: upload it as a blob, then create the model from it (Ollama reads the chat template from the GGUF). */
export async function importGguf(file: string, name: string, ollamaUrl: string, signal?: AbortSignal) {
  if (!existsSync(file)) throw new Error(`The trainer said it made ${basename(file)}, but HiveMind can't find it in the Lab folder`);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  const digest = `sha256:${hash.digest('hex')}`;
  const base = ollamaUrl.replace(/\/+$/, '');
  const head = await fetch(`${base}/api/blobs/${digest}`, { method: 'HEAD', signal: AbortSignal.timeout(30_000) });
  if (!head.ok) {
    const up = await fetch(`${base}/api/blobs/${digest}`, {
      method: 'POST',
      body: Readable.toWeb(createReadStream(file)) as unknown as RequestInit['body'],
      headers: { 'content-length': String(statSync(file).size) },
      duplex: 'half',
      signal,
    } as RequestInit);
    if (!up.ok) throw new Error(`Ollama refused the model file: HTTP ${up.status} ${(await up.text().catch(() => '')).slice(0, 200)}`);
  }
  const res = await fetch(`${base}/api/create`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: name, files: { [basename(file)]: digest }, stream: false }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30 * 60_000)]) : AbortSignal.timeout(30 * 60_000),
  });
  const data = (await res.json().catch(() => ({}))) as { error?: string; status?: string };
  if (!res.ok || data.error) throw new Error(`Ollama could not create ${name}: ${data.error ?? `HTTP ${res.status}`}`);
}

/** Every GGUF a job made (for a manual import or download). */
export const jobFiles = (id: string) => {
  const dir = join(TRAIN_DIR, id, 'gguf');
  return existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.gguf')) : [];
};

/** The newest example id of a dataset (0 when empty). */
const maxItemId = (datasetId: string) => (db.prepare('SELECT MAX(id) AS n FROM dataset_items WHERE dataset_id = ?').get(datasetId) as { n: number | null }).n ?? 0;

/**
 * Trainable examples in a dataset that the last finished training of this model name (the part before ":", so
 * "my-model:20261030" and "my-model:20261031" count as one model) did not have yet. Without such a training: all.
 */
export function newExamples(ownerId: string, datasetId: string, name: string): number {
  const family = name.split(':')[0];
  const rows = db
    .prepare("SELECT name, dataset_id, settings, started_at FROM lab_trains WHERE owner_id = ? AND state = 'done' ORDER BY finished_at DESC, rowid DESC")
    .all(ownerId) as { name: string; dataset_id: string | null; settings: string; started_at: string }[];
  const prev = rows.find((r) => r.name.split(':')[0] === family);
  const ok = "(review IS NULL OR review = 'accepted')";
  if (!prev || prev.dataset_id !== datasetId) return trainableCount(datasetId);
  const since = (JSON.parse(prev.settings || '{}') as { maxItemId?: number }).maxItemId;
  if (since !== undefined) return (db.prepare(`SELECT COUNT(*) AS n FROM dataset_items WHERE dataset_id = ? AND id > ? AND ${ok}`).get(datasetId, since) as { n: number }).n;
  return (db.prepare(`SELECT COUNT(*) AS n FROM dataset_items WHERE dataset_id = ? AND at > ? AND ${ok}`).get(datasetId, prev.started_at) as { n: number }).n;
}

/**
 * Deletes a job's record and its folder (dataset copy, checkpoints, GGUF). A job that is still running or waiting
 * must be cancelled first. With deleteModel the model it made is removed from its Ollama too (removeModel).
 */
export async function deleteTrain(
  id: string,
  ownerId: string,
  opts: { deleteModel?: boolean; removeModel?: (providerId: string, model: string) => Promise<void> } = {},
): Promise<{ ok: true; modelDeleted: boolean }> {
  const row = db.prepare('SELECT * FROM lab_trains WHERE id = ? AND owner_id = ?').get(id, ownerId) as unknown as TrainRow | undefined;
  if (!row) throw Object.assign(new Error('Job not found'), { statusCode: 404 });
  if (running.has(id) || !(FINAL_STATES.includes(row.state) || row.state === 'paused'))
    throw Object.assign(new Error('This job is still running or waiting: cancel it first'), { statusCode: 409 });
  let modelDeleted = false;
  if (opts.deleteModel && row.state === 'done' && row.backend !== 'comfyui' && opts.removeModel) {
    await opts.removeModel(row.provider_id, row.name);
    modelDeleted = true;
  }
  db.prepare('DELETE FROM lab_trains WHERE id = ?').run(id);
  rmSync(join(TRAIN_DIR, id), { recursive: true, force: true });
  return { ok: true, modelDeleted };
}

/** One message of GET /api/lab/train/:id/events. */
export type TrainEvent =
  | { event: 'state'; data: { state: TrainState; note?: string; error?: string } }
  | { event: 'progress'; data: { step?: number; totalSteps?: number; loss?: number; etaS?: number } }
  | { event: 'loss'; data: { step: number; loss: number } }
  | { event: 'log'; data: { source: 'trainer' | 'hivemind'; line: string } }
  | { event: 'sample'; data: { prompt: string; answer: string; expected?: string } }
  | { event: 'end'; data: { state: TrainState } };

/** New lines of a log file since the byte offset; returns them and the new offset (a cut-off last line waits). */
function readLines(file: string, from: number): { lines: string[]; next: number } {
  if (!existsSync(file)) return { lines: [], next: from };
  const size = statSync(file).size;
  if (size < from) from = 0;
  if (size === from) return { lines: [], next: from };
  const buf = readFileSync(file).subarray(from);
  const end = buf.lastIndexOf(10);
  if (end < 0) return { lines: [], next: from };
  // Progress bars (downloads) redraw with \r: every redraw is its own line.
  const lines = buf
    .subarray(0, end)
    .toString('utf8')
    .split(/\r\n|\r|\n/)
    .map((l) => l.trimEnd())
    .filter(Boolean);
  return { lines, next: from + end + 1 };
}

/**
 * The live view of a job: what changed since the last call. Call follow() again and again (the SSE route does it
 * every second); the first call replays everything so far.
 */
export function trainFollower(id: string, ownerId: string) {
  let last = { state: '', note: '', error: '', progress: '', sample: '' };
  let lossStep = -1;
  const offsets = { trainer: 0, hivemind: 0 };
  let logTail = '';
  return (): TrainEvent[] | undefined => {
    const r = db.prepare('SELECT * FROM lab_trains WHERE id = ? AND owner_id = ?').get(id, ownerId) as unknown as TrainRow | undefined;
    if (!r) return;
    const p = (r.progress ? JSON.parse(r.progress) : {}) as Record<string, any>;
    const out: TrainEvent[] = [];
    for (const source of ['hivemind', 'trainer'] as const) {
      const file = source === 'trainer' ? trainerLogFile(id) : jobLogFile(id);
      const got = readLines(file, offsets[source]);
      offsets[source] = got.next;
      for (const line of got.lines.slice(-500)) out.push({ event: 'log', data: { source, line } });
    }
    // Cloud jobs: the trainer's log only comes in the progress (its last lines).
    if (!existsSync(trainerLogFile(id)) && typeof p.log === 'string' && p.log !== logTail) {
      const lines = p.log.split(/\r\n|\r|\n/).filter((l: string) => l.trim());
      const known = new Set(logTail.split(/\r\n|\r|\n/));
      for (const line of lines.filter((l: string) => !known.has(l)).slice(-500)) out.push({ event: 'log', data: { source: 'trainer', line: line.trimEnd() } });
      logTail = p.log;
    }
    if (r.state !== last.state || (p.note ?? '') !== last.note || (r.error ?? '') !== last.error) {
      out.push({ event: 'state', data: { state: r.state, ...(p.note && { note: p.note }), ...(r.error && { error: r.error }) } });
      last = { ...last, state: r.state, note: p.note ?? '', error: r.error ?? '' };
    }
    const prog = { ...(p.step !== undefined && { step: p.step }), ...(p.totalSteps !== undefined && { totalSteps: p.totalSteps }), ...(typeof p.loss === 'number' && { loss: p.loss }), ...(p.etaS !== undefined && p.etaS !== null && { etaS: p.etaS }) };
    if (Object.keys(prog).length && JSON.stringify(prog) !== last.progress) {
      out.push({ event: 'progress', data: prog });
      last.progress = JSON.stringify(prog);
    }
    for (const l of (Array.isArray(p.losses) ? p.losses : []) as { step: number; loss: number }[]) {
      if (typeof l?.step !== 'number' || typeof l.loss !== 'number' || l.step <= lossStep) continue;
      out.push({ event: 'loss', data: { step: l.step, loss: l.loss } });
      lossStep = l.step;
    }
    if (p.sample?.answer !== undefined && JSON.stringify(p.sample) !== last.sample) {
      out.push({ event: 'sample', data: { prompt: String(p.sample.prompt ?? ''), answer: String(p.sample.answer), ...(p.sample.expected !== undefined && { expected: String(p.sample.expected) }) } });
      last.sample = JSON.stringify(p.sample);
    }
    if (FINAL_STATES.includes(r.state)) out.push({ event: 'end', data: { state: r.state } });
    return out;
  };
}
