import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { config } from '../config.js';
import { newId } from '../crypto.js';
import type { Clip, VoiceDef } from './voiceTraining.js';
import { listClonedVoices, voiceName } from './voiceTraining.js';

/**
 * Lab → Voices → "Make a new voice" (R183): recordings → clips → what is said → a cloned voice → a test sentence, as ONE
 * job on the server, without a workflow. It reuses the Voice trainer's functions (prepAudio, addToVoiceDataset,
 * buildVoice, speakClone) through `MakeDeps`, so tests can stand in for the voice engine.
 *
 * One job at a time (the voice engine does one thing at a time). The job's state is a file, so leaving the page does
 * not stop it; a server restart in the middle marks it failed ("press Try again"). Each voice keeps `sources.json`
 * beside its voice.json: the recordings it was made from and who confirmed the consent, so "Make it better" and a
 * Piper training can start from the same recordings.
 */

export type MakeStepId = 'prep' | 'transcribe' | 'build' | 'test';
export interface MakeStep {
  id: MakeStepId;
  label: string;
  state: 'todo' | 'doing' | 'done' | 'error' | 'skipped';
  note?: string;
}
export interface MakeJob {
  id: string;
  ownerId: string;
  voice: string;
  files: string[];
  /** Adds recordings to a voice that exists ("Make it better"). */
  better: boolean;
  state: 'running' | 'done' | 'error' | 'cancelled';
  steps: MakeStep[];
  note?: string;
  error?: string;
  warning?: string;
  /** The test sentence in the owner's Files. */
  test?: string;
  minutes?: number;
  clips?: number;
  startedAt: string;
  finishedAt?: string;
}

export interface MakeDeps {
  prep(files: string[], name: string): Promise<{ clips: Clip[] }>;
  dataset(name: string, clips: Clip[], progress: (note: string) => void, signal: AbortSignal): Promise<{ added: number; failed: number; clips: number; minutes: number }>;
  build(name: string): VoiceDef;
  /** Says the test sentence in the new voice and saves it in the owner's Files: its path there. */
  test(name: string, text: string): Promise<string>;
}

export interface VoiceSources {
  files: string[];
  consent: { by: string; at: string };
  updatedAt: string;
}

export const TEST_SENTENCE = 'Hello! This is my new voice. How does it sound to you?';
const LABELS: Record<MakeStepId, string> = {
  prep: 'Cutting the recordings into clean clips',
  transcribe: 'Writing down what is said in each clip',
  build: 'Making the voice',
  test: 'Saying a test sentence',
};
const MAX_JOBS = 20;

const state = { dir: resolve(config.dataDir, 'voices') };
/** Tests: another folder. */
export function configureVoiceMake(o: Partial<typeof state>) {
  Object.assign(state, o);
}
const jobsFile = () => join(state.dir, '.lab-jobs.json');
const sourcesFile = (name: string) => join(state.dir, voiceName(name), 'sources.json');

function readJobs(): MakeJob[] {
  try {
    return JSON.parse(readFileSync(jobsFile(), 'utf8')) as MakeJob[];
  } catch {
    return [];
  }
}
function writeJobs(jobs: MakeJob[]) {
  mkdirSync(state.dir, { recursive: true });
  writeFileSync(`${jobsFile()}.tmp`, JSON.stringify(jobs.slice(0, MAX_JOBS), null, 2));
  renameSync(`${jobsFile()}.tmp`, jobsFile());
}
function patch(id: string, p: Partial<MakeJob> | ((j: MakeJob) => Partial<MakeJob>)): MakeJob | undefined {
  const jobs = readJobs();
  const i = jobs.findIndex((j) => j.id === id);
  if (i < 0) return undefined;
  const next = { ...jobs[i], ...(typeof p === 'function' ? p(jobs[i]) : p) };
  if (next.state !== 'running' && !next.finishedAt) next.finishedAt = new Date().toISOString();
  jobs[i] = next;
  writeJobs(jobs);
  return next;
}
const stepPatch = (id: string, step: MakeStepId, s: Partial<MakeStep>) => patch(id, (j) => ({ steps: j.steps.map((x) => (x.id === step ? { ...x, ...s } : x)) }));

const running = new Map<string, AbortController>();

export const fail = (msg: string, statusCode = 400) => Object.assign(new Error(msg), { statusCode });

/** This owner's jobs, newest first. */
export const listMakeJobs = (ownerId: string): MakeJob[] => readJobs().filter((j) => j.ownerId === ownerId);
export const getMakeJob = (id: string, ownerId: string): MakeJob | undefined => readJobs().find((j) => j.id === id && j.ownerId === ownerId);

export function voiceSources(name: string): VoiceSources | undefined {
  try {
    return JSON.parse(readFileSync(sourcesFile(name), 'utf8')) as VoiceSources;
  } catch {
    return undefined;
  }
}

/**
 * Starts making (or improving) a voice. `consent` must be true: the person confirmed it is their own voice, or that
 * they have the speaker's permission. Throws with a statusCode for the route.
 */
export function startMakeVoice(ownerId: string, opts: { name: string; files: string[]; consent: unknown; better?: boolean }, deps: MakeDeps): MakeJob {
  if (opts.consent !== true) throw fail('Tick "This is my own voice, or I have permission from this person" first', 400);
  const voice = voiceName(opts.name);
  const files = [...new Set(opts.files.map(String).filter(Boolean))].slice(0, 50);
  if (!files.length) throw fail('Add at least one recording (record, upload or pick from Files)');
  const exists = listClonedVoices().some((v) => v.name === voice);
  if (opts.better && !exists) throw fail(`There is no voice "${voice}" to make better`, 404);
  if (!opts.better && exists) throw fail(`There is already a voice called "${voice}". Pick another name, or use "Make it better" on it.`, 409);
  if (running.size || readJobs().some((j) => j.state === 'running')) throw fail('A voice is being made right now. Wait until it is ready, or cancel it.', 409);
  const job: MakeJob = {
    id: newId().replace(/[^A-Za-z0-9_-]/g, ''),
    ownerId,
    voice,
    files,
    better: !!opts.better,
    state: 'running',
    steps: (Object.keys(LABELS) as MakeStepId[]).map((id) => ({ id, label: LABELS[id], state: 'todo' })),
    note: LABELS.prep,
    startedAt: new Date().toISOString(),
  };
  writeJobs([job, ...readJobs()]);
  const ctl = new AbortController();
  running.set(job.id, ctl);
  void run(job, ctl.signal, deps).finally(() => running.delete(job.id));
  return job;
}

export function cancelMakeJob(id: string, ownerId: string): boolean {
  if (!getMakeJob(id, ownerId)) return false;
  const c = running.get(id);
  if (!c) return false;
  c.abort();
  return true;
}

/** After a restart: a job that was running can't go on (the engine's state is gone). */
export function markInterruptedJobs() {
  const jobs = readJobs();
  if (!jobs.some((j) => j.state === 'running' && !running.has(j.id))) return;
  writeJobs(
    jobs.map((j) =>
      j.state === 'running' && !running.has(j.id)
        ? { ...j, state: 'error' as const, error: 'The server restarted while this voice was being made. Press Try again.', finishedAt: new Date().toISOString(), steps: j.steps.map((s) => (s.state === 'doing' ? { ...s, state: 'error' as const } : s)) }
        : j,
    ),
  );
}

async function run(job: MakeJob, signal: AbortSignal, deps: MakeDeps) {
  const id = job.id;
  let step: MakeStepId = 'prep';
  const check = () => {
    if (signal.aborted) throw new Error('Cancelled');
  };
  try {
    stepPatch(id, 'prep', { state: 'doing' });
    const prep = await deps.prep(job.files, job.voice);
    check();
    if (!prep.clips.length) throw new Error('No clear speech was found in the recordings. Record somewhere quiet, close to the microphone, and try again.');
    stepPatch(id, 'prep', { state: 'done', note: `${prep.clips.length} clips` });

    step = 'transcribe';
    stepPatch(id, 'transcribe', { state: 'doing' });
    patch(id, { note: LABELS.transcribe });
    const ds = await deps.dataset(job.voice, prep.clips, (note) => void stepPatch(id, 'transcribe', { note }), signal);
    check();
    if (!ds.clips) throw new Error('Speech to text heard no usable words in the clips. Check Settings → Voice → Speech to text, or try clearer recordings.');
    stepPatch(id, 'transcribe', { state: 'done', note: `${ds.clips} clips with text${ds.failed ? `, ${ds.failed} left out` : ''}` });
    patch(id, { minutes: ds.minutes, clips: ds.clips });

    step = 'build';
    stepPatch(id, 'build', { state: 'doing' });
    patch(id, { note: LABELS.build });
    deps.build(job.voice);
    check();
    const old = voiceSources(job.voice);
    const sources: VoiceSources = { files: [...new Set([...(old?.files ?? []), ...job.files])].slice(-200), consent: { by: job.ownerId, at: new Date().toISOString() }, updatedAt: new Date().toISOString() };
    writeFileSync(sourcesFile(job.voice), JSON.stringify(sources, null, 2));
    stepPatch(id, 'build', { state: 'done' });

    step = 'test';
    stepPatch(id, 'test', { state: 'doing' });
    patch(id, { note: LABELS.test });
    try {
      const test = await deps.test(job.voice, TEST_SENTENCE);
      stepPatch(id, 'test', { state: 'done' });
      patch(id, { test });
    } catch (err) {
      // The voice is there; only the test could not be said (engine busy or off). It can be played later.
      stepPatch(id, 'test', { state: 'error', note: (err as Error).message.slice(0, 300) });
      patch(id, { warning: `The voice is ready, but the test sentence could not be said: ${(err as Error).message.slice(0, 300)}` });
    }
    patch(id, { state: 'done', note: 'Ready' });
  } catch (err) {
    const cancelled = signal.aborted;
    stepPatch(id, step, { state: cancelled ? 'skipped' : 'error' });
    patch(id, cancelled ? { state: 'cancelled', note: 'Cancelled' } : { state: 'error', error: (err as Error).message.slice(0, 600), note: undefined });
  }
}

/** Renames a cloned voice (folder, voice.json, its reference clips). The caller checks it is not in use. */
export function renameClonedVoice(from: string, to: string) {
  const a = voiceName(from);
  const b = voiceName(to);
  if (a === b) return;
  const src = join(state.dir, a);
  const dst = join(state.dir, b);
  if (!existsSync(join(src, 'voice.json'))) throw fail(`There is no voice "${a}"`, 404);
  if (existsSync(dst)) throw fail(`There is already a voice called "${b}"`, 409);
  if (readJobs().some((j) => j.state === 'running' && j.voice === a)) throw fail('This voice is being made right now', 409);
  renameSync(src, dst);
  for (const f of readdirSync(dst).filter((x) => /^voice(\.v\d+)?\.json$/.test(x))) {
    const def = JSON.parse(readFileSync(join(dst, f), 'utf8')) as VoiceDef;
    def.id = `clone:${b}`;
    def.name = b;
    def.refs = def.refs.map((r) => ({ ...r, audio: r.audio.startsWith(src) ? join(dst, r.audio.slice(src.length)) : r.audio }));
    writeFileSync(join(dst, f), JSON.stringify(def, null, 2));
  }
}

export function deleteClonedVoice(name: string) {
  const n = voiceName(name);
  const dir = join(state.dir, n);
  if (!existsSync(join(dir, 'voice.json'))) throw fail(`There is no voice "${n}"`, 404);
  if (readJobs().some((j) => j.state === 'running' && j.voice === n)) throw fail('This voice is being made right now', 409);
  rmSync(dir, { recursive: true, force: true });
}
