import { nightOffUntil } from './personFirst.js';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { newId } from '../crypto.js';
import { getSetting, setSetting } from '../db/index.js';
import { hostQueue, hostWaiter, withHostLock } from '../engine/run.js';
import { logError } from '../errors.js';
import { LAB_DIR, trainer } from '../lab/train.js';
import { trainingWindow } from '../lab/window.js';
import { installPiperVoice, piperDir, piperName, speakPiper } from './piper.js';
import { badTranscript, type Clip } from './voiceTraining.js';

/**
 * V1b: a Piper voice trained from any audio or video files, inside HiveMind. Steps 1–5 are the existing voice blocks'
 * services (Audio prep: ffmpeg → clean clips; Voice dataset: speech to text → metadata.csv, minutes of speech); then
 * the built-in trainer fine-tunes a pretrained Piper checkpoint (server/trainer/piper_train.py), exports ONNX into
 * /data/voices/piper and HiveMind speaks three test sentences with it.
 *
 * GPU: the LOWEST priority there is. It starts only when nothing in HiveMind uses or waits for that GPU, holds the GPU
 * lock at priority 200, and the moment a chat, a ComfyUI picture or anything else waits for the GPU it saves a
 * checkpoint, lets go and goes on later from there. On the CPU (no GPU, or chosen) it runs in the training window only.
 *
 * NOT TESTED on real hardware yet: hidden behind the "Piper training (not tested yet)" switch (Lab → Voices).
 */

export interface PiperTrainSettings {
  /** The "not tested yet" switch: off = no training button, no block. */
  enabled: boolean;
}
const SETTINGS = 'voice.piperTrain';
export function piperTrainSettings(): PiperTrainSettings {
  try {
    return { enabled: (JSON.parse(getSetting(SETTINGS) ?? '{}') as { enabled?: boolean }).enabled === true };
  } catch {
    return { enabled: false };
  }
}
export function savePiperTrainSettings(p: { enabled?: unknown }): PiperTrainSettings {
  const next = { enabled: p.enabled === true };
  setSetting(SETTINGS, JSON.stringify(next));
  return next;
}

/** Pretrained checkpoints to start from (rhasspy/piper-checkpoints on Hugging Face, the folder of one voice). */
export const PIPER_BASES = [
  { id: 'en_US-lessac-medium', folder: 'en/en_US/lessac/medium', name: 'American English (lessac, medium)', note: 'The usual start for a new English voice.' },
  { id: 'en_GB-alan-medium', folder: 'en/en_GB/alan/medium', name: 'British English (alan, medium)', note: 'For a British voice.' },
  { id: 'en_US-ljspeech-medium', folder: 'en/en_US/ljspeech/medium', name: 'American English (LJSpeech, medium)', note: 'Trained on public-domain recordings.' },
] as const;

/** Minutes of clear speech: below MIN it does not start; below GOOD it warns (works, sounds thinner). */
export const MIN_MINUTES = 2;
export const GOOD_MINUTES = 10;

export type PiperJobState = 'preparing' | 'waiting' | 'training' | 'yielded' | 'paused' | 'exporting' | 'testing' | 'done' | 'error' | 'cancelled';
const FINAL: PiperJobState[] = ['done', 'error', 'cancelled'];

export interface PiperJob {
  id: string;
  ownerId: string;
  voice: string;
  files: string[];
  base: string;
  providerId?: string;
  device: 'gpu' | 'cpu';
  /** Extra training epochs on top of the checkpoint it starts from. */
  epochs: number;
  state: PiperJobState;
  /** prep: clips and text still to make; train: the dataset is ready. */
  phase: 'prep' | 'train';
  note?: string;
  warning?: string;
  error?: string;
  minutes?: number;
  clips?: number;
  step?: number;
  totalSteps?: number;
  epoch?: number;
  loss?: number;
  etaS?: number;
  /** Files path of the newest test sentence from a checkpoint. */
  sample?: string;
  /** The trainer's file that sample was copied from (copied once). */
  sampleFrom?: string;
  /** Files paths of the three test sentences of the finished voice. */
  tests?: string[];
  startedAt: string;
  finishedAt?: string;
}

/** What a job needs from the rest of HiveMind (the route wires the real ones; tests use stand-ins). */
export interface PiperTrainDeps {
  /** Audio prep: files → clean clips in files/voices/<name>/. */
  prep(files: string[], name: string): Promise<{ clips: Clip[] }>;
  /** Voice dataset: what is said in each clip; returns the dataset name and minutes. */
  dataset(name: string, clips: Clip[], progress: (note: string) => void, signal: AbortSignal): Promise<{ dataset: string; minutes: number; clips: number }>;
  /** The dataset's usable rows: the clip's full path on disk and its text. */
  rows(dataset: string): { file: string; text: string; seconds: number }[];
  /** The GPU host of the provider whose GPU it shares. */
  hostKey(providerId?: string): Promise<string | undefined>;
  freeGpu(hostKey: string): Promise<void>;
  /** Writes a test sentence into the owner's Files; returns its path there. */
  saveAudio(name: string, audio: Buffer): string;
}

const TRAIN_DIR = () => join(LAB_DIR, 'train');
const jobFile = (id: string) => join(TRAIN_DIR(), id, 'voice-job.json');
/** The checkpoint a finished voice keeps, so "train more" goes on from it. */
export const voiceCkpt = (name: string) => join(piperDir(), 'train', name, 'last.ckpt');

const pollMs = () => Number(process.env.TRAIN_POLL_MS) || 5000;
/** How long the GPU must be quiet (nobody holding or waiting) before the training takes it. */
const quietMs = () => Number(process.env.PIPER_QUIET_MS) || 60_000;

function save(job: PiperJob) {
  mkdirSync(dirname(jobFile(job.id)), { recursive: true });
  writeFileSync(`${jobFile(job.id)}.tmp`, JSON.stringify(job, null, 2));
  renameSync(`${jobFile(job.id)}.tmp`, jobFile(job.id));
}
function load(id: string): PiperJob | undefined {
  try {
    return JSON.parse(readFileSync(jobFile(id), 'utf8')) as PiperJob;
  } catch {
    return undefined;
  }
}
function patch(id: string, p: Partial<PiperJob>): PiperJob {
  const job = { ...load(id)!, ...p };
  if (FINAL.includes(job.state) && !job.finishedAt) job.finishedAt = new Date().toISOString();
  save(job);
  return job;
}

/** This owner's voice training jobs, newest first. */
export function listPiperJobs(ownerId: string): PiperJob[] {
  if (!existsSync(TRAIN_DIR())) return [];
  return readdirSync(TRAIN_DIR())
    .filter((d) => /^[A-Za-z0-9_-]{4,64}$/.test(d) && existsSync(jobFile(d)))
    .map(load)
    .filter((j): j is PiperJob => !!j && j.ownerId === ownerId)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
    .slice(0, 20);
}
export const getPiperJob = (id: string, ownerId: string): PiperJob | undefined => {
  if (!/^[A-Za-z0-9_-]{4,64}$/.test(id)) return undefined;
  const j = load(id);
  return j && j.ownerId === ownerId ? j : undefined;
};

const running = new Map<string, AbortController>();
const pausing = new Set<string>();

const fail = (msg: string, statusCode = 400) => Object.assign(new Error(msg), { statusCode });

/** Starts a voice training job: the clips and text are made now, the training waits for a quiet GPU. */
export function startPiperTrain(
  ownerId: string,
  opts: { voice: string; files: string[]; base?: string; providerId?: string; device?: 'gpu' | 'cpu'; epochs?: number },
  deps: PiperTrainDeps,
): PiperJob {
  if (!piperTrainSettings().enabled) throw fail('Piper training is not switched on (Lab → Voices → "Piper training (not tested yet)")', 403);
  const voice = piperName(opts.voice);
  const files = [...new Set((opts.files ?? []).map((f) => String(f)).filter(Boolean))].slice(0, 50);
  if (!files.length && !existsSync(voiceCkpt(voice))) throw fail('Pick one or more audio or video files (mp3, wav, m4a, flac, ogg, mp4, mkv, webm, mov)');
  const base = PIPER_BASES.find((b) => b.id === (opts.base ?? PIPER_BASES[0].id));
  if (!base) throw fail(`No checkpoint "${opts.base}" to start from`);
  if (listPiperJobs(ownerId).some((j) => j.voice === voice && !FINAL.includes(j.state) && j.state !== 'paused')) throw fail(`The voice ${voice} is already being trained`, 409);
  const job: PiperJob = {
    id: newId().replace(/[^A-Za-z0-9_-]/g, ''),
    ownerId,
    voice,
    files,
    base: base.id,
    ...(opts.providerId && { providerId: opts.providerId }),
    device: opts.device === 'cpu' ? 'cpu' : 'gpu',
    epochs: Math.max(10, Math.min(5000, Math.round(opts.epochs ?? 1000))),
    state: 'preparing',
    phase: 'prep',
    note: 'Cutting the recordings into clips',
    startedAt: new Date().toISOString(),
  };
  save(job);
  void run(job.id, deps);
  return job;
}

export function pausePiperJob(id: string, ownerId: string): boolean {
  const j = getPiperJob(id, ownerId);
  if (!j || !running.has(id) || j.phase !== 'train') return false;
  pausing.add(id);
  return true;
}
export function resumePiperJob(id: string, ownerId: string, deps: PiperTrainDeps): boolean {
  const j = getPiperJob(id, ownerId);
  if (!j || running.has(id) || !['paused', 'error', 'cancelled'].includes(j.state)) return false;
  patch(id, { state: 'waiting', note: 'Waiting for a quiet GPU to go on', error: undefined, finishedAt: undefined });
  void run(id, deps);
  return true;
}
export function cancelPiperJob(id: string, ownerId: string): boolean {
  if (!getPiperJob(id, ownerId)) return false;
  const c = running.get(id);
  if (!c) return false;
  c.abort();
  return true;
}

/** After a restart: jobs that were going on continue (from their checkpoint). */
export function resumePiperJobs(depsFor: (ownerId: string) => PiperTrainDeps) {
  if (!existsSync(TRAIN_DIR())) return;
  for (const d of readdirSync(TRAIN_DIR())) {
    const j = existsSync(jobFile(d)) ? load(d) : undefined;
    if (!j || FINAL.includes(j.state) || j.state === 'paused') continue;
    void run(j.id, depsFor(j.ownerId));
  }
}

async function sleep(ms: number, signal: AbortSignal) {
  await new Promise<void>((r) => {
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal.removeEventListener('abort', done);
      r();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

async function run(id: string, deps: PiperTrainDeps) {
  const abort = new AbortController();
  running.set(id, abort);
  try {
    let job = load(id)!;
    if (job.phase === 'prep') job = await prepare(job, deps, abort.signal);
    if (abort.signal.aborted) return void patch(id, { state: 'cancelled', note: 'Cancelled' });
    const done = await train(job, deps, abort.signal);
    if (done === 'cancelled') return void patch(id, { state: 'cancelled', note: 'Cancelled' });
    if (done === 'paused') return void patch(id, { state: 'paused', etaS: undefined, note: 'Paused (a checkpoint is saved): Resume goes on from there' });
    await finish(load(id)!, done, deps);
  } catch (err) {
    const message = (err as Error).message;
    patch(id, { state: abort.signal.aborted ? 'cancelled' : 'error', ...(abort.signal.aborted ? { note: 'Cancelled' } : { error: message }) });
    if (!abort.signal.aborted) logError({ source: 'voice', message: `Piper training of ${load(id)?.voice}: ${message}` });
  } finally {
    running.delete(id);
    pausing.delete(id);
  }
}

/** Steps 1–5: clips, text, minutes; then the training set (dataset.csv) in the job folder. */
async function prepare(job: PiperJob, deps: PiperTrainDeps, signal: AbortSignal): Promise<PiperJob> {
  const id = job.id;
  let clips: Clip[] = [];
  if (job.files.length) {
    patch(id, { state: 'preparing', note: `Cutting ${job.files.length} file${job.files.length === 1 ? '' : 's'} into clips` });
    clips = (await deps.prep(job.files, job.voice)).clips;
  }
  if (signal.aborted) return job;
  patch(id, { note: `Writing down what is said in ${clips.length} clips` });
  const ds = await deps.dataset(job.voice, clips, (note) => patch(id, { note }), signal);
  const rows = deps.rows(ds.dataset).filter((r) => existsSync(r.file) && !badTranscript(r.text, r.seconds));
  const minutes = Math.round((rows.reduce((n, r) => n + r.seconds, 0) / 60) * 10) / 10;
  if (minutes < MIN_MINUTES) throw new Error(`Only ${minutes} minutes of clear speech: a voice needs at least ${MIN_MINUTES} (10 or more is better, 30–60 is good)`);
  // Piper reads "<file>|<text>" lines with the clips in one folder.
  const audioDir = dirname(rows[0].file);
  const lines = rows.filter((r) => dirname(r.file) === audioDir).map((r) => `${basename(r.file)}|${r.text.replace(/[|\r\n]+/g, ' ').trim()}`);
  writeFileSync(join(TRAIN_DIR(), id, 'dataset.csv'), `${lines.join('\n')}\n`);
  writeFileSync(join(TRAIN_DIR(), id, 'audio-dir.txt'), audioDir);
  return patch(id, {
    phase: 'train',
    state: 'waiting',
    minutes,
    clips: lines.length,
    ...(minutes < GOOD_MINUTES && { warning: `${minutes} minutes of speech: it works, but the voice sounds thinner than with 10 or more (30–60 is good)` }),
    note: `${minutes} minutes in ${lines.length} clips: waiting for a quiet GPU`,
  });
}

/** Waits until nothing in HiveMind holds or waits for this GPU for quietMs (lowest priority of all). */
async function waitQuiet(id: string, hostKey: string, signal: AbortSignal): Promise<boolean> {
  let quietSince = 0;
  for (;;) {
    if (signal.aborted) return false;
    if (pausing.has(id)) return false;
    const q = hostQueue(hostKey);
    if (q.holder || q.waiting.length) {
      quietSince = 0;
      patch(id, { state: 'yielded', note: `Waiting: the GPU is used by ${q.holder?.label ?? q.waiting[0]?.label ?? 'another job'}; voice training goes last` });
    } else if (!quietSince) quietSince = Date.now();
    else if (Date.now() - quietSince >= quietMs()) return true;
    await sleep(Math.min(pollMs(), quietMs()), signal);
  }
}

type TrainResult = { onnx: string; json: string; ckpt?: string; steps?: number } | 'paused' | 'cancelled';

/** Step 6: the trainer job, given up whenever the GPU is wanted, and continued from its checkpoint. */
async function train(job: PiperJob, deps: PiperTrainDeps, signal: AbortSignal): Promise<TrainResult> {
  const id = job.id;
  const hostKey = job.device === 'gpu' ? await deps.hostKey(job.providerId) : undefined;
  if (job.device === 'gpu' && !hostKey) throw new Error('Pick the AI provider on the GPU this voice trains on (its Ollama)');
  for (let round = 0; ; round++) {
    if (signal.aborted) return 'cancelled';
    if (pausing.has(id)) return 'paused';
    if (job.device === 'cpu') {
      // The CPU is shared with the chat models: only in the training window (at night).
      if (!trainingWindow().open || nightOffUntil()) {
        patch(id, { state: 'yielded', note: `Training on the CPU waits for the training window (${trainingWindow().start}–${trainingWindow().end})` });
        await sleep(pollMs() * 6, signal);
        continue;
      }
      const r = await follow(id, deps, signal, () => (!trainingWindow().open ? 'the training window closed' : nightOffUntil() ? 'you chose "No night work today"' : undefined));
      if (r !== 'yield') return r;
      continue;
    }
    if (!(await waitQuiet(id, hostKey!, signal))) continue;
    const r = await withHostLock(
      hostKey!,
      async () => {
        patch(id, { state: 'waiting', note: 'Freeing the GPU for voice training' });
        await deps.freeGpu(hostKey!).catch(() => {});
        return follow(id, deps, signal, () => {
          const w = hostWaiter(hostKey!);
          return w ? `${w} needs the GPU` : undefined;
        });
      },
      { signal, label: `Voice training: ${job.voice}`, priority: 200 },
    ).catch((err) => {
      if (signal.aborted) return 'cancelled' as const;
      throw err;
    });
    if (r !== 'yield') return r;
  }
}

/** Starts (or continues) the job on the trainer and follows it; 'yield' = it paused because something else needs the GPU. */
async function follow(id: string, deps: PiperTrainDeps, signal: AbortSignal, yieldFor: () => string | undefined): Promise<TrainResult | 'yield'> {
  const job = load(id)!;
  const dir = join(TRAIN_DIR(), id);
  const resume = existsSync(join(dir, 'ckpt', 'last.ckpt'));
  const init = existsSync(voiceCkpt(job.voice)) ? voiceCkpt(job.voice) : undefined;
  const body = {
    id,
    kind: 'piper',
    voice: job.voice,
    csv: join(dir, 'dataset.csv'),
    audioDir: readFileSync(join(dir, 'audio-dir.txt'), 'utf8').trim(),
    base: PIPER_BASES.find((b) => b.id === job.base)!.folder,
    ...(init && { initCkpt: init }),
    keepCkpt: voiceCkpt(job.voice),
    epochs: job.epochs,
    device: job.device,
    resume,
  };
  for (let tries = 0; ; tries++) {
    if (signal.aborted) return 'cancelled';
    try {
      await trainer('/jobs', { method: 'POST', body: JSON.stringify(body) });
      break;
    } catch (err) {
      const msg = (err as Error).message;
      // Already running there (HiveMind restarted while it trained): follow it.
      if (/still training/.test(msg) && msg.includes(id)) break;
      // The trainer is starting (right after a restart): a few tries before giving up.
      const starting = /Can't reach the trainer/.test(msg) && tries < 12;
      if (!/still training/.test(msg) && !starting) throw err;
      patch(id, { state: 'waiting', note: starting ? 'Waiting for the trainer to start' : 'The trainer is busy with another job: waiting' });
      await sleep(pollMs() * 6, signal);
    }
  }
  patch(id, { state: 'training', note: resume ? 'Going on from the last checkpoint' : init ? 'Training more from the voice it has' : 'Starting from the pretrained voice' });
  let pauseSent = false;
  let yielding = '';
  for (;;) {
    if (signal.aborted) {
      await trainer(`/jobs/${id}/cancel`, { method: 'POST' }, 30_000).catch(() => {});
      return 'cancelled';
    }
    const why = pausing.has(id) ? 'you paused it' : yieldFor();
    if (why && !pauseSent) {
      pauseSent = true;
      yielding = why;
      patch(id, { note: `Saving a checkpoint: ${why}` });
      await trainer(`/jobs/${id}/pause`, { method: 'POST' }).catch(() => {});
    }
    let s: Record<string, any>;
    try {
      s = await trainer(`/jobs/${id}`);
    } catch (err) {
      patch(id, { note: (err as Error).message });
      await sleep(pollMs() * 3, signal);
      continue;
    }
    const progress: Partial<PiperJob> = {
      ...(typeof s.step === 'number' && { step: s.step }),
      ...(typeof s.totalSteps === 'number' && { totalSteps: s.totalSteps }),
      ...(typeof s.epoch === 'number' && { epoch: s.epoch }),
      ...(typeof s.loss === 'number' && { loss: Math.round(s.loss * 1000) / 1000 }),
      ...(typeof s.etaS === 'number' && { etaS: Math.round(s.etaS) }),
      ...(typeof s.note === 'string' && s.note && { note: s.note.slice(0, 300) }),
    };
    // A test sentence from the newest checkpoint (the trainer renders one now and then): into the owner's Files.
    if (typeof s.sample === 'string' && s.sample && s.sample !== load(id)?.sampleFrom && existsSync(s.sample)) {
      try {
        Object.assign(progress, { sample: deps.saveAudio(`${job.voice}-training-sample.wav`, readFileSync(s.sample)), sampleFrom: s.sample });
      } catch {}
    }
    if (s.state === 'error') throw new Error(s.error || 'The trainer failed (see lab/train/<job>/train.log)');
    if (s.state === 'cancelled') return 'cancelled';
    if (s.state === 'paused') {
      if (pausing.has(id)) {
        patch(id, progress);
        return 'paused';
      }
      patch(id, { ...progress, state: 'yielded', etaS: undefined, note: `Paused because ${yielding || 'the GPU was needed'}; it goes on when the GPU is free` });
      return 'yield';
    }
    if (s.state === 'done') {
      if (!s.onnx || !existsSync(s.onnx) || !s.json || !existsSync(s.json)) throw new Error('The trainer finished without the voice files (.onnx / .onnx.json)');
      patch(id, { ...progress, state: 'exporting', note: 'Installing the voice' });
      return { onnx: s.onnx, json: s.json, ...(s.ckpt && { ckpt: s.ckpt }), ...(typeof s.step === 'number' && { steps: s.step }) };
    }
    patch(id, { ...progress, state: s.state === 'exporting' ? 'exporting' : 'training' });
    await sleep(pollMs(), signal);
  }
}

/** The test sentences a finished voice says (step 7). */
export const TEST_SENTENCES = [
  'Hello, this is my new voice. How does it sound?',
  'The quick brown fox jumps over the lazy dog, and nobody seems to mind.',
  'Give me a moment while I look that up for you.',
];

/** Step 7: the voice goes into /data/voices/piper, and says the test sentences. */
async function finish(job: PiperJob, r: Exclude<TrainResult, 'paused' | 'cancelled'>, deps: PiperTrainDeps) {
  installPiperVoice(job.voice, r.onnx, r.json, { minutes: job.minutes, base: job.base, ...(r.steps !== undefined && { steps: r.steps }), quality: 'medium' });
  if (r.ckpt && existsSync(r.ckpt) && r.ckpt !== voiceCkpt(job.voice)) {
    mkdirSync(dirname(voiceCkpt(job.voice)), { recursive: true });
    copyFileSync(r.ckpt, voiceCkpt(job.voice));
  }
  patch(job.id, { state: 'testing', note: 'Speaking the test sentences' });
  const tests: string[] = [];
  for (const [i, text] of TEST_SENTENCES.entries()) {
    try {
      const out = await speakPiper(text, job.voice, { format: 'wav' });
      tests.push(deps.saveAudio(`${job.voice}-test-${i + 1}.wav`, out.audio));
    } catch (err) {
      logError({ source: 'voice', message: `Piper: test sentence of ${job.voice} failed: ${(err as Error).message}` });
    }
  }
  patch(job.id, { state: 'done', etaS: 0, tests, note: `Ready: piper:${job.voice}` });
}
