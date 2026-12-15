// Heretic (github.com/p-e-w/heretic, AGPL-3.0): removes a model's refusals ("uncensors" it) by directional ablation with
// an automatic parameter search. It runs as a background job INSIDE this container in its own Python environment
// (/opt/heretic-venv, which reuses the image's PyTorch — see the Dockerfile), under /data/heretic/<job>:
//   1. wait until no chat runs and the GPU is free (the shared GPU lock: ComfyUI, training, chats keep their turn);
//   2. heretic <model> → a merged Hugging Face model (safetensors) in model/;
//   3. llama.cpp's convert_hf_to_gguf.py → one GGUF (q8_0) — the merged safetensors are removed after that;
//   4. the GGUF goes into the chosen Ollama server under the new name, so it can be picked like any other model.
// What Heretic cannot do: it needs a transformers (safetensors) model — no GGUF in — and all weights must fit in VRAM +
// RAM together (no disk offload); 4-bit loading (bitsandbytes) is its only quantized mode.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { config } from '../config.js';
import { hhmm, minutesOf, validTime } from '../clock.js';

export const HERETIC_DIR = join(config.dataDir, 'heretic');
/** Heretic's own Python (its newer transformers stay out of the training stack). */
const PYTHON = () => [process.env.HERETIC_PYTHON, '/opt/heretic-venv/bin/python'].find((p) => p && existsSync(p));
/** The training stack's Python runs llama.cpp's converter (the transformers it was written for). */
const CONVERT_PYTHON = () => [process.env.TRAINER_PYTHON, '/opt/unsloth-venv/bin/python'].find((p) => p && existsSync(p));
const CONVERT = () => [process.env.LLAMA_CPP_CONVERT, '/opt/unsloth/llama.cpp/convert_hf_to_gguf.py'].find((p) => p && existsSync(p));

export type HereticState = 'waiting' | 'running' | 'paused' | 'converting' | 'importing' | 'done' | 'error' | 'cancelled' | 'interrupted';
const ACTIVE: HereticState[] = ['waiting', 'running', 'paused', 'converting', 'importing'];
/** R96: the hours a job may use the GPU (local time; 22:00–07:00 crosses midnight). */
export interface HereticHours {
  start: string;
  end: string;
}
export interface HereticJob {
  id: string;
  ownerId: string;
  owner: string;
  /** Hugging Face model id ("org/name") or a folder under the data folder with a transformers model. */
  model: string;
  /** The Ollama name of the result. */
  name: string;
  /** The model picked in the dropdown (an Ollama name like qwen3.5:9b), when model is the repo found for it. */
  source?: string;
  /** How the repo was found ("Qwen's repo for qwen3.5:9b"). */
  via?: string;
  providerId: string;
  trials: number;
  /** Load in 4 bits (bitsandbytes): about a quarter of the memory, a little less exact. */
  fourBit: boolean;
  state: HereticState;
  note: string;
  trial?: number;
  /** When the first trial began (for the ETA: the time per trial so far). */
  trialsStartedAt?: string;
  /** R96: the trials done before that start (after a pause), so the pace counts only the trials since. */
  trialBase?: number;
  createdAt: string;
  startedAt?: string;
  endedAt?: string;
  error?: string;
  /** R96: only works in these hours (unset: any time). */
  hours?: HereticHours;
  /** R96: why it is paused right now (a chat, another GPU job, outside its hours). */
  pausedWhy?: string;
  /** R98: paused with the Pause button: it waits until Resume. */
  heldByUser?: boolean;
  /** R98: Resume was pressed: go on at once (no 3-minute quiet wait). */
  resumeNow?: boolean;
  /** R96: the last sign of life while it ran: a job that was alive shortly before a restart goes on by itself. */
  beatAt?: string;
}

/** R96: whether a moment is inside the job's hours (always, without hours). */
export function inHours(h: HereticHours | undefined, at: Date): boolean {
  if (!h) return true;
  const m = minutesOf(hhmm(at));
  const s = minutesOf(h.start);
  const e = minutesOf(h.end);
  return s < e ? m >= s && m < e : m >= s || m < e;
}

/** R96: valid hours, undefined for "any time", or an error. */
export function parseHours(h: unknown): HereticHours | undefined {
  if (h === undefined || h === null || h === '') return undefined;
  const o = h as { start?: unknown; end?: unknown };
  if (!validTime(o.start) || !validTime(o.end)) throw Object.assign(new Error('Hours look like 22:00 and 07:00 (24-hour clock)'), { statusCode: 400 });
  if (o.start === o.end) throw Object.assign(new Error('Start and end must differ'), { statusCode: 400 });
  return { start: o.start, end: o.end };
}

/** Whether this image carries Heretic (its packages and llama.cpp's converter). */
export function hereticAvailable(): { ok: boolean; why?: string } {
  if (!PYTHON()) return { ok: false, why: 'Heretic is not installed in this HiveMind (/opt/heretic-venv is missing): the Docker image has it, the Windows app does not — update to the latest image.' };
  if (!CONVERT() || !CONVERT_PYTHON()) return { ok: false, why: "llama.cpp's convert_hf_to_gguf.py is missing, so the result can't become a GGUF." };
  return { ok: true };
}

/** "org/name" on Hugging Face, or a folder inside the data folder. */
export function validModelSource(model: string): boolean {
  if (model.includes('..')) return false;
  if (/^[A-Za-z0-9][\w.-]{0,95}\/[\w.-]{1,95}$/.test(model)) return true;
  return model.startsWith(`${config.dataDir}/`) && existsSync(join(model, 'config.json'));
}

const jobs = new Map<string, HereticJob>();
/** The output of running jobs (the last 400 lines); finished jobs have it in heretic.log. */
const liveLogs = new Map<string, string[]>();
const aborts = new Map<string, AbortController>();
const dirOf = (id: string) => join(HERETIC_DIR, id);
const save = (j: HereticJob) => {
  mkdirSync(dirOf(j.id), { recursive: true });
  writeFileSync(join(dirOf(j.id), 'job.json'), JSON.stringify(j, null, 2));
};
const set = (j: HereticJob, patch: Partial<HereticJob>) => {
  Object.assign(j, patch);
  save(j);
};

/**
 * Jobs from earlier runs of the server. R96: one that was alive shortly before the restart (an update) is returned,
 * to go on where it stopped (Heretic's checkpoint keeps the trials); an older one is "interrupted".
 */
export function loadHereticJobs(nowMs = Date.now()): HereticJob[] {
  const resume: HereticJob[] = [];
  if (!existsSync(HERETIC_DIR)) return resume;
  for (const id of readdirSync(HERETIC_DIR)) {
    try {
      const j = JSON.parse(readFileSync(join(dirOf(id), 'job.json'), 'utf8')) as HereticJob;
      if (ACTIVE.includes(j.state)) {
        const alive = j.beatAt && nowMs - Date.parse(j.beatAt) < 30 * 60_000 && !resume.length;
        if (alive) {
          Object.assign(j, { state: 'paused', pausedWhy: 'HiveMind restarted', note: 'HiveMind restarted — it goes on where it stopped…' });
          resume.push(j);
        } else Object.assign(j, { state: 'interrupted', note: 'HiveMind restarted while it ran — start it again (it begins anew).' });
      }
      jobs.set(j.id, j);
    } catch {
      /* not a job folder */
    }
  }
  return resume;
}

/** R96: change a job's hours (also while it runs or is paused); undefined = any time. */
export function setHereticHours(id: string, ownerId: string, hours: HereticHours | undefined): HereticJob | undefined {
  const j = jobs.get(id);
  if (!j || j.ownerId !== ownerId) return undefined;
  set(j, { hours });
  return j;
}

/**
 * R97: run a stopped job again (failed, cancelled or interrupted), same settings. When it got as far as a checkpoint,
 * it goes on from there instead of starting over.
 */
export function retryHeretic(id: string, ownerId: string, deps: HereticDeps): HereticJob | undefined {
  const j = jobs.get(id);
  if (!j || j.ownerId !== ownerId) return undefined;
  if (ACTIVE.includes(j.state) || j.state === 'done') throw Object.assign(new Error('This job is not stopped'), { statusCode: 409 });
  if (activeHereticJobs().length) throw Object.assign(new Error('An uncensor job is already running — one at a time (it needs the whole GPU).'), { statusCode: 409 });
  const ckpt = join(dirOf(j.id), 'checkpoints');
  const resume = existsSync(ckpt) && readdirSync(ckpt).length > 0;
  set(j, { state: 'waiting', note: resume ? 'Trying again — it goes on from its checkpoint…' : 'Trying again…', error: undefined, endedAt: undefined, pausedWhy: undefined });
  const abort = new AbortController();
  aborts.set(j.id, abort);
  void runHeretic(j, deps, abort.signal, resume).finally(() => aborts.delete(j.id));
  return j;
}

/**
 * R98: the Pause / Resume buttons. Pause: a running job stops Heretic within a poll (checkpoint kept) and gives the
 * GPU back; it waits until Resume, then goes on at once.
 */
export function holdHeretic(id: string, ownerId: string, hold: boolean): HereticJob | undefined {
  const j = jobs.get(id);
  if (!j || j.ownerId !== ownerId) return undefined;
  if (!['waiting', 'running', 'paused'].includes(j.state)) throw Object.assign(new Error('Only a waiting, running or paused job can be paused or resumed'), { statusCode: 409 });
  set(j, hold ? { heldByUser: true, resumeNow: undefined, note: 'Pausing…' } : { heldByUser: undefined, resumeNow: true, note: 'Resuming…' });
  return j;
}

/** R96: go on with a job loaded by loadHereticJobs (its checkpoint continues). */
export function resumeHeretic(j: HereticJob, deps: HereticDeps) {
  const abort = new AbortController();
  aborts.set(j.id, abort);
  void runHeretic(j, deps, abort.signal, true).finally(() => aborts.delete(j.id));
}

export const listHereticJobs = (ownerId?: string) => [...jobs.values()].filter((j) => !ownerId || j.ownerId === ownerId).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
export const activeHereticJobs = (ownerId?: string) => listHereticJobs(ownerId).filter((j) => ACTIVE.includes(j.state));
export const getHereticJob = (id: string) => jobs.get(id);

/** A job's output so far: live while it runs, else its heretic.log. */
export function hereticLog(id: string): string | undefined {
  const live = liveLogs.get(id);
  if (live) return live.join('\n');
  const f = join(dirOf(id), 'heretic.log');
  return existsSync(f) ? readFileSync(f, 'utf8') : jobs.has(id) ? '' : undefined;
}

const PHASES: Partial<Record<HereticState, [number, string]>> = {
  waiting: [1, 'Waiting for a free GPU'],
  running: [2, 'Heretic: download, then the trial search'],
  paused: [2, 'Paused — goes on by itself'],
  converting: [3, 'Converting to GGUF'],
  importing: [4, 'Importing into Ollama'],
};

/** The progress bar: percent, the step ("2 of 4 …"), elapsed time and an ETA in seconds once the trials have a pace. */
export function hereticProgress(j: HereticJob, now = Date.now()): { pct: number; step?: string; elapsedSec?: number; etaSec?: number } {
  const started = j.startedAt ? Date.parse(j.startedAt) : undefined;
  const elapsedSec = started ? Math.round(((j.endedAt ? Date.parse(j.endedAt) : now) - started) / 1000) : undefined;
  if (j.state === 'done') return { pct: 100, elapsedSec };
  const phase = PHASES[j.state];
  if (!phase) return { pct: 0, elapsedSec };
  const step = `${phase[0]} of 4: ${phase[1]}`;
  // After the trials: converting and importing take a few minutes.
  const tail = 5 * 60;
  if (j.state === 'waiting') return { pct: 0, step, elapsedSec };
  if (j.state === 'converting') return { pct: 90, step, elapsedSec, etaSec: tail };
  if (j.state === 'importing') return { pct: 96, step, elapsedSec, etaSec: 60 };
  const done = j.trial ?? 0;
  const pct = Math.round(3 + (85 * Math.min(done, j.trials)) / j.trials);
  if (!done || !j.trialsStartedAt || j.state === 'paused') return { pct, step, elapsedSec };
  const since = done - (j.trialBase ?? 0);
  if (since <= 0) return { pct, step, elapsedSec };
  const per = (now - Date.parse(j.trialsStartedAt)) / 1000 / since;
  return { pct, step, elapsedSec, etaSec: Math.round(per * Math.max(0, j.trials - done) + tail) };
}

/** What a job needs from the rest of HiveMind (tests pass fakes). */
export interface HereticDeps {
  /** Chats running right now: Heretic never starts next to one. */
  chatsBusy(): number;
  /** Take the shared GPU (waits while ComfyUI, training or a model has it); returns the release. */
  holdGpu(signal: AbortSignal): Promise<() => void>;
  /** Unload the models on that GPU before Heretic loads its model. */
  freeGpu(): Promise<void>;
  /** Run a program; every output line goes to onLine. Resolves with the exit code. */
  run(cmd: string, args: string[], o: { cwd: string; env: Record<string, string>; signal: AbortSignal; onLine: (line: string) => void }): Promise<number>;
  /** Put the GGUF into Ollama under this name. */
  importGguf(file: string, name: string, signal: AbortSignal): Promise<void>;
  /** After the import: refresh the model lists, so the new model can be picked everywhere right away. */
  imported?(name: string): void;
  /** Poll interval while it waits for chats to end (default 15 s). */
  pollMs?: number;
  /**
   * R96: what else wants the GPU right now (a workflow run, ComfyUI making a picture or video, a job waiting for the
   * GPU lock), or undefined. While it says something, Heretic pauses (checkpoint kept) and waits.
   */
  busyWhy?(): Promise<string | undefined>;
  /** R96: after a pause, everything must be quiet this long before it goes on (default 3 min). */
  quietMs?: number;
  now?(): Date;
  /** Which Python runs Heretic (default: /opt/heretic-venv). */
  python?: string;
  /** Which Python runs the converter (default: the training stack's). */
  convertPython?: string;
  /** llama.cpp's converter (default: the image's). */
  convert?: string;
}

/** R97: starts Heretic's own entry point (what its `heretic` command does). */
export const HERETIC_BOOT = 'import sys; from heretic.main import main; sys.argv[0] = "heretic"; sys.exit(main())';

/** The Heretic command line: fully non-interactive (every question it would ask is answered up front). */
export function hereticArgs(j: Pick<HereticJob, 'model' | 'trials' | 'fourBit'>, outDir: string, resume = false): string[] {
  return [
    // R97: Heretic 2.x has no __main__ ("python -m heretic" fails) and wants the model last or as --model.
    '-c', HERETIC_BOOT,
    '--model', j.model,
    '--n-trials', String(j.trials),
    '--n-startup-trials', String(Math.max(1, Math.min(30, Math.round(j.trials * 0.3)))),
    // GPU first, the rest in RAM (accelerate's device_map); Heretic can't use disk offload.
    '--device-map', 'auto',
    ...(j.fourBit ? ['--quantization', 'bnb_4bit'] : []),
    '--study-checkpoint-dir', 'checkpoints',
    // R96: after a pause it goes on from its checkpoint (the trials so far are kept).
    '--checkpoint-action', resume ? 'continue' : 'restart',
    '--trial-index', '0',
    '--export-strategy', 'merge',
    '--model-action', 'save',
    '--save-directory', outDir,
  ];
}

/** "Running trial 12 of 100" (and similar progress lines): the trial number, or undefined. */
export function trialOf(line: string): { n: number; of?: number } | undefined {
  const m = /\btrial\s*#?\s*(\d+)(?:\s*(?:of|\/)\s*(\d+))?/i.exec(line);
  return m ? { n: Number(m[1]), ...(m[2] && { of: Number(m[2]) }) } : undefined;
}

export function startHeretic(
  o: { ownerId: string; owner: string; model: string; name: string; providerId: string; trials?: number; fourBit?: boolean; source?: string; via?: string; hours?: HereticHours },
  deps: HereticDeps,
): HereticJob {
  const model = o.model.trim();
  if (!validModelSource(model))
    throw Object.assign(new Error('Give a Hugging Face model id like "Qwen/Qwen3-4B-Instruct-2507", or a model folder inside the data folder (with config.json). A GGUF can not be uncensored: Heretic needs the transformers (safetensors) model.'), { statusCode: 400 });
  if (!/^[a-z0-9][a-z0-9._-]{0,60}(:[a-z0-9][a-z0-9._-]{0,40})?$/.test(o.name)) throw Object.assign(new Error('The new model name may use a-z, 0-9, . _ - (and one :tag)'), { statusCode: 400 });
  if (activeHereticJobs().length) throw Object.assign(new Error('An uncensor job is already running — one at a time (it needs the whole GPU).'), { statusCode: 409 });
  const j: HereticJob = {
    id: randomUUID(),
    ownerId: o.ownerId,
    owner: o.owner,
    model,
    name: o.name,
    ...(o.source && o.source !== model && { source: o.source.slice(0, 200) }),
    ...(o.via && { via: o.via.slice(0, 200) }),
    providerId: o.providerId,
    trials: Math.max(10, Math.min(500, Math.round(o.trials ?? 100))),
    fourBit: !!o.fourBit,
    ...(o.hours && { hours: o.hours }),
    state: 'waiting',
    note: 'Waiting for a free GPU…',
    createdAt: new Date().toISOString(),
  };
  jobs.set(j.id, j);
  save(j);
  const abort = new AbortController();
  aborts.set(j.id, abort);
  void runHeretic(j, deps, abort.signal).finally(() => aborts.delete(j.id));
  return j;
}

export function cancelHeretic(id: string, ownerId: string): boolean {
  const j = jobs.get(id);
  if (!j || j.ownerId !== ownerId) return false;
  aborts.get(id)?.abort();
  if (ACTIVE.includes(j.state)) set(j, { state: 'cancelled', note: 'Cancelled', endedAt: new Date().toISOString() });
  return true;
}

export async function runHeretic(j: HereticJob, deps: HereticDeps, signal: AbortSignal, resumeFirst = false): Promise<void> {
  const dir = dirOf(j.id);
  const out = join(dir, 'model');
  const lines: string[] = [];
  liveLogs.set(j.id, lines);
  const log = (line: string) => {
    lines.push(line);
    if (lines.length > 400) lines.shift();
  };
  let release: (() => void) | undefined;
  const poll = deps.pollMs ?? 15_000;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const beat = () => new Date().toISOString();
  /** R96: why it may not use the GPU now (outside its hours, a chat, other GPU work), or undefined. */
  const why = async (): Promise<string | undefined> => {
    if (j.heldByUser) return 'paused by you (press Resume)';
    if (!inHours(j.hours, deps.now?.() ?? new Date())) return `outside its hours (${j.hours!.start}–${j.hours!.end})`;
    if (deps.chatsBusy() > 0) return 'a chat is running';
    return deps.busyWhy ? await deps.busyWhy().catch(() => undefined) : undefined;
  };
  const pausedNote = (w: string) => `Paused at trial ${j.trial ?? 0} of ${j.trials}: ${w}. It goes on by itself when that is over.`;
  let resume = resumeFirst;
  try {
    const python = deps.python ?? PYTHON();
    const convert = deps.convert ?? CONVERT();
    const convertPython = deps.convertPython ?? CONVERT_PYTHON() ?? python;
    if (!python || !convert) throw new Error(hereticAvailable().why ?? 'Heretic is not installed in this image');
    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      HF_HOME: process.env.HF_HOME || join(config.dataDir, 'trainer-cache', 'huggingface'),
      PYTHONUNBUFFERED: '1',
      TERM: 'dumb',
    };
    let code = 0;
    for (;;) {
      // 1. Wait for its hours, for running chats and other GPU work (ComfyUI, a workflow, training keep their turn).
      //    R96: after a pause everything must be quiet for a while first, so it doesn't stop and start on every message.
      let quietSince: number | undefined;
      for (;;) {
        if (signal.aborted) return;
        const w = await why();
        if (!w) {
          if (!resume || j.resumeNow) break;
          quietSince ??= Date.now();
          if (Date.now() - quietSince >= (deps.quietMs ?? 3 * 60_000)) break;
          set(j, { beatAt: beat() });
        } else {
          quietSince = undefined;
          set(j, resume ? { state: 'paused', pausedWhy: w, note: pausedNote(w), beatAt: beat() } : { note: `Waiting: ${w}…`, beatAt: beat() });
        }
        await sleep(poll);
      }
      set(j, { note: 'Waiting for a free GPU…', resumeNow: undefined });
      release = await deps.holdGpu(signal);
      await deps.freeGpu().catch(() => {});
      set(j, {
        state: 'running',
        pausedWhy: undefined,
        startedAt: j.startedAt ?? new Date().toISOString(),
        // The pace (ETA) is measured again from the first trial after this (re)start.
        trialsStartedAt: undefined,
        beatAt: beat(),
        note: resume ? `Going on from trial ${j.trial ?? 0} of ${j.trials} (loading the model again)…` : `Heretic is searching (0 of ${j.trials} trials)…`,
      });
      const base = j.trial ?? 0;
      // 2. Heretic; R96: every poll it checks whether something else needs the GPU, and pauses for it (checkpoint kept).
      const child = new AbortController();
      const stop = () => child.abort();
      signal.addEventListener('abort', stop, { once: true });
      let yielded: string | undefined;
      let checking = false;
      const watch = setInterval(() => {
        if (checking || yielded || child.signal.aborted) return;
        checking = true;
        void (async () => {
          set(j, { beatAt: beat() });
          // All trials done: it is exporting the model — let it finish.
          if ((j.trial ?? 0) >= j.trials) return;
          const w = await why();
          if (w && !child.signal.aborted) {
            yielded = w;
            log(`[HiveMind] pausing: ${w}`);
            child.abort();
          }
        })().finally(() => {
          checking = false;
        });
      }, poll);
      try {
        code = await deps.run(python, hereticArgs(j, out, resume), {
          cwd: dir,
          env,
          signal: child.signal,
          onLine: (line) => {
            log(line);
            const t = trialOf(line);
            if (t && t.n !== j.trial)
              set(j, {
                trial: t.n,
                ...(!j.trialsStartedAt && { trialsStartedAt: new Date().toISOString(), trialBase: Math.max(0, t.n - 1) }),
                note: `Heretic is searching (trial ${t.n} of ${t.of ?? j.trials})…`,
              });
          },
        });
      } finally {
        clearInterval(watch);
        signal.removeEventListener('abort', stop);
      }
      // The GPU is free again as soon as Heretic is done or paused: converting runs on the CPU.
      release();
      release = undefined;
      if (signal.aborted) return;
      if (yielded) {
        resume = true;
        if ((j.trial ?? 0) < base) set(j, { trial: base });
        set(j, { state: 'paused', pausedWhy: yielded, note: pausedNote(yielded), beatAt: beat() });
        continue;
      }
      break;
    }
    if (code !== 0 || !existsSync(join(out, 'config.json')))
      throw new Error(`Heretic stopped (exit ${code}): ${lines.filter((l) => /error|exception|out of memory|offload/i.test(l)).slice(-3).join(' | ') || lines.slice(-2).join(' | ') || 'no output'}`);

    // 3. One GGUF (q8_0: llama.cpp's converter writes it directly, close to the original quality).
    set(j, { state: 'converting', note: 'Converting the result to GGUF…' });
    const gguf = join(dir, `${j.name.replace(/[:/]/g, '-')}.q8_0.gguf`);
    const conv = await deps.run(convertPython || python, [convert, out, '--outfile', gguf, '--outtype', 'q8_0'], { cwd: dir, env, signal, onLine: log });
    if (signal.aborted) return;
    if (conv !== 0 || !existsSync(gguf)) throw new Error(`Converting to GGUF failed (exit ${conv}): ${lines.slice(-2).join(' | ')}`);
    rmSync(out, { recursive: true, force: true });

    // 4. Into Ollama: picked like any other model from now on.
    set(j, { state: 'importing', note: `Importing into Ollama as ${j.name}…` });
    await deps.importGguf(gguf, j.name, signal);
    deps.imported?.(j.name);
    set(j, { state: 'done', note: `Ready: ${j.name} — pick it like any other model.`, endedAt: new Date().toISOString() });
  } catch (e) {
    if (signal.aborted) return;
    set(j, { state: 'error', error: (e as Error).message.slice(0, 1000), note: (e as Error).message.slice(0, 300), endedAt: new Date().toISOString() });
  } finally {
    release?.();
    try {
      writeFileSync(join(dir, 'heretic.log'), lines.join('\n'));
    } catch {
      /* the folder is gone */
    }
    liveLogs.delete(j.id);
  }
}

/** The real "run a program": output lines (stdout + stderr, also \r progress lines) to onLine. */
export function runProcess(cmd: string, args: string[], o: { cwd: string; env: Record<string, string>; signal: AbortSignal; onLine: (line: string) => void }): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: o.cwd, env: o.env, stdio: ['ignore', 'pipe', 'pipe'] });
    const kill = () => child.kill('SIGTERM');
    o.signal.addEventListener('abort', kill, { once: true });
    let rest = '';
    const feed = (b: Buffer) => {
      rest += b.toString('utf8');
      const parts = rest.split(/[\r\n]+/);
      rest = parts.pop() ?? '';
      for (const p of parts) if (p.trim()) o.onLine(p.replace(/\x1b\[[0-9;]*[A-Za-z]/g, ''));
    };
    child.stdout.on('data', feed);
    child.stderr.on('data', feed);
    child.on('error', (e) => {
      o.onLine(`could not start: ${e.message}`);
      resolve(-1);
    });
    child.on('close', (code) => {
      if (rest.trim()) o.onLine(rest);
      o.signal.removeEventListener('abort', kill);
      resolve(code ?? -1);
    });
  });
}
