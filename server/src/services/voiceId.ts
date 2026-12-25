import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { User } from '../api/auth.js';
import { decrypt, encrypt, newId } from '../crypto.js';
import { db, getSetting, setSetting } from '../db/index.js';
import { logError } from '../errors.js';
import { appendLog } from '../logfile.js';
import { audioToWav16k, isWav16k } from './whisper.js';
import {
  decide,
  learnFrom,
  mayLearn,
  meanPrint,
  modelInput,
  printOf,
  readWav,
  resampleTo16k,
  SAMPLE_RATE,
  sampleQuality,
  SAMPLES_NEEDED,
  SPEECH_NEEDED,
  writeWav16k,
  type LearnedPrint,
  type Print,
  type SpeakerResult,
} from './voiceIdDsp.js';
import { ensureVoiceIdModel, voiceIdModelReady, voiceIdModelStatus } from './voiceIdModel.js';
import { LineWorker, trackWorker, voiceIdPython, voiceIdScript, type Launch } from './voiceIdWorker.js';

/**
 * Voice ID (HiveBot S1-S3): who is talking, checked beside speech to text. HiveMind only reports (`speaker` in the
 * transcription); HiveBot decides what a sentence may do. It keeps out the TV and visitors; it is NOT a lock (a recording
 * or a cloned voice of the owner can pass), so nothing here ever unlocks anything.
 *
 * Voiceprints are biometric data: stored encrypted per HiveMind user (crypto.ts), bound to their row, never in logs,
 * exports, memory or API answers. Learning samples are deleted at finish, at cancel, and after 24 hours at the latest.
 */

// ---- settings ----

export interface VoiceIdSettings {
  enabled: boolean;
  /** Scores at or above it are a match (start 0.35, set it from the owner's own recordings). */
  threshold: number;
  /** R182: a voice that was taught gets better by itself from sentences that are surely of that person. */
  learn: boolean;
}
const KEY = 'voiceId';
export const DEFAULT_THRESHOLD = 0.35;

export function voiceIdSettings(): VoiceIdSettings {
  try {
    const s = JSON.parse(getSetting(KEY) ?? '{}') as Partial<VoiceIdSettings>;
    return { enabled: s.enabled === true, threshold: clampThreshold(s.threshold), learn: s.learn !== false };
  } catch {
    return { enabled: false, threshold: DEFAULT_THRESHOLD, learn: true };
  }
}
const clampThreshold = (t: unknown) => (typeof t === 'number' && Number.isFinite(t) ? Math.round(Math.min(0.95, Math.max(0.05, t)) * 1000) / 1000 : DEFAULT_THRESHOLD);

export function saveVoiceIdSettings(p: { enabled?: unknown; threshold?: unknown; learn?: unknown }): VoiceIdSettings {
  const was = voiceIdSettings();
  const next: VoiceIdSettings = {
    enabled: typeof p.enabled === 'boolean' ? p.enabled : was.enabled,
    learn: typeof p.learn === 'boolean' ? p.learn : was.learn,
    threshold: p.threshold !== undefined ? clampThreshold(Number(p.threshold)) : was.threshold,
  };
  setSetting(KEY, JSON.stringify(next));
  if (next.enabled && !was.enabled) startVoiceId();
  if (!next.enabled && was.enabled) void stopVoiceId();
  return next;
}

// ---- the worker ----

const conf = {
  lib: process.env.VOICEID_LIB ?? process.env.KOKORO_LIB ?? '/opt/kokoro-lib',
  threads: Math.max(1, Math.min(2, Number(process.env.VOICEID_THREADS) || 2)),
  /** How long the answer may wait for the check after the transcription is done. */
  lateMs: 300,
  /** Tests: a stand-in worker process, or an embedding function instead of any process. */
  launch: undefined as undefined | ((model: string) => Launch),
  embed: undefined as undefined | ((feats: Float32Array, frames: number) => Promise<number[]>),
};
export function configureVoiceId(o: Partial<typeof conf>) {
  Object.assign(conf, o);
}

/** The image can run the model: onnxruntime next to Kokoro and the worker script (or a test stands in). */
export const voiceIdAvailable = () => !!conf.launch || !!conf.embed || ((!!process.env.VOICEID_PYTHON || existsSync(join(conf.lib, 'onnxruntime'))) && !!voiceIdScript());

const worker = trackWorker(
  new LineWorker(
    'The voice ID worker',
    async () => {
      const model = await ensureVoiceIdModel();
      if (conf.launch) return conf.launch(model);
      return {
        cmd: voiceIdPython(),
        args: [voiceIdScript()!, '--role', 'embed', '--model', model, '--threads', String(conf.threads)],
        env: { ...(conf.lib && { PYTHONPATH: conf.lib }), OMP_NUM_THREADS: String(conf.threads) },
      };
    },
    { maxQueue: 4 },
  ),
);
export const voiceIdWorkerStatus = () => worker.status();
/** Tests: the worker's process id. */
export const voiceIdWorkerPid = () => worker.pid();

async function embed(feats: Float32Array, frames: number, timeoutMs: number): Promise<number[]> {
  if (conf.embed) return conf.embed(feats, frames);
  const b64 = Buffer.from(feats.buffer, feats.byteOffset, feats.byteLength).toString('base64');
  const r = await worker.request('embed', { frames, feats: b64 }, timeoutMs);
  if (!Array.isArray(r.emb)) throw new Error('the voice ID worker sent no embedding');
  return r.emb as number[];
}

/** An embedding for background work (HiveBot's own voices): a longer wait, same worker and queue. */
export const embedFeats = (feats: Float32Array, frames: number) => embed(feats, frames, 30_000);

/** On (at start and when switched on): the model is fetched and checked, then the worker loads it and stays loaded. */
export function startVoiceId() {
  if (!voiceIdSettings().enabled || !voiceIdAvailable()) return;
  worker.keepAlive = true;
  if (conf.embed) return;
  worker.start().catch((err) => logError({ source: 'voice', message: `Voice ID could not start: ${(err as Error).message}` }));
}

export async function stopVoiceId() {
  await worker.stop();
}

// ---- names, devices, permissions ----

const RESERVED = new Set(['check', 'enrol', 'enroll', 'history', 'self', 'burst']);
/** A person's name: 'owner', or letters, digits, - and _. Undefined when it isn't one. */
export function speakerName(raw: unknown): string | undefined {
  const n = String(raw ?? '').trim().toLowerCase();
  return /^[a-z0-9_-]{1,40}$/.test(n) && !RESERVED.has(n) ? n : undefined;
}
export const roleOf = (name: string): 'owner' | 'known' => (name === 'owner' ? 'owner' : 'known');
export const cleanDevice = (raw: unknown): string | undefined => {
  const d = String(raw ?? '').trim().toLowerCase();
  return /^[a-z0-9_-]{1,24}$/.test(d) ? d : undefined;
};

/** Where a recording comes from, for the voiceprint and the list of checks: ?device=, else robot / browser / app. */
export function deviceOf(user: User, query?: unknown): string {
  return cleanDevice(query) ?? (user.scope?.robot ? 'robot' : user.tokenId ? 'app' : 'browser');
}

/** A web login of an admin (not an API token): only that may change settings, open learning and delete voices. */
export const isAdminLogin = (user: User | undefined) => !!user && user.role === 'admin' && !user.tokenId;

/** Learning windows an admin opened: "<owner>:robot:<id>" or "<owner>:pc" → until (ms). */
const windows = new Map<string, number>();
export const ENROL_MINUTES = 10;
const windowKey = (ownerId: string, robot?: string) => (robot ? `${ownerId}:robot:${robot}` : `${ownerId}:pc`);

export function openEnrolWindow(ownerId: string, target: { robot?: string }, now = Date.now()): number {
  const until = now + ENROL_MINUTES * 60_000;
  windows.set(windowKey(ownerId, target.robot), until);
  return until;
}
export function closeEnrolWindow(ownerId: string, target: { robot?: string }) {
  windows.delete(windowKey(ownerId, target.robot));
}
export function enrolWindows(ownerId: string, now = Date.now()): { robot?: string; device: string; until: number }[] {
  const out: { robot?: string; device: string; until: number }[] = [];
  for (const [k, until] of windows) {
    if (until <= now) {
      windows.delete(k);
      continue;
    }
    const [owner, kind, robot] = k.split(':');
    if (owner !== ownerId) continue;
    out.push(kind === 'robot' ? { robot, device: 'robot', until } : { device: 'pc', until });
  }
  return out;
}

/**
 * May this caller add samples (or finish / cancel) now, and for which device? An admin login always (any device it
 * names, default 'browser'); a robot's token only while learning is open for that robot (device 'robot'); any other
 * API token of the user (the Windows app) only while learning is open for the PC (device 'pc').
 */
export function enrolAccess(user: User, deviceQuery: unknown, now = Date.now()): { ok: true; device: string } | { ok: false; status: 401 | 403; error: string; code: string } {
  if (isAdminLogin(user)) return { ok: true, device: cleanDevice(deviceQuery) ?? 'browser' };
  const closed = { ok: false as const, status: 403 as const, code: 'enrol_closed', error: 'Voice learning is not open. Open it in HiveMind first (Settings → Voice → Who is talking).' };
  if (!user.tokenId) return { ok: false, status: 403, code: 'admin_only', error: 'Only an admin can teach HiveMind a voice' };
  const until = windows.get(windowKey(user.id, user.scope?.robot));
  if (!until || until <= now) return closed;
  return { ok: true, device: user.scope?.robot ? 'robot' : 'pc' };
}

// ---- audio ----

/** At most this much of a recording is used (a check needs a few seconds; a learning sample one sentence). */
const MAX_SECONDS = 30;

/**
 * The recording as 16 kHz samples and as a 16 kHz WAV, decoded once: a 16 kHz WAV is read as is, another WAV is
 * resampled here, anything else goes through ffmpeg (whisper.ts). The WAV is what speech to text then gets.
 */
export async function decodeRecording(audio: Buffer): Promise<{ wav: Buffer; samples: Float32Array }> {
  let wav = audio;
  let samples: Float32Array;
  try {
    const r = readWav(audio);
    samples = resampleTo16k(r.samples, r.rate);
    if (!isWav16k(audio)) wav = writeWav16k(samples);
  } catch {
    wav = await audioToWav16k(audio);
    samples = readWav(wav).samples;
  }
  return { wav, samples };
}
const capped = (s: Float32Array) => (s.length > MAX_SECONDS * SAMPLE_RATE ? s.subarray(0, MAX_SECONDS * SAMPLE_RATE) : s);

// ---- the store (encrypted, bound to its row) ----

interface PrintRow {
  owner_id: string;
  name: string;
  device: string;
  role: string;
  print_enc: string;
  samples: number;
  speech_seconds: number;
  created_at: number;
}

/** The plain vector of a stored print, only when it really belongs to this row (a row copied elsewhere is ignored). */
function openPrint(enc: string, bind: string): number[] | undefined {
  try {
    const v = JSON.parse(decrypt(enc)) as { b?: string; v?: number[] };
    return v.b === bind && Array.isArray(v.v) ? v.v : undefined;
  } catch {
    return undefined;
  }
}
const sealPrint = (vector: number[], bind: string) => encrypt(JSON.stringify({ b: bind, v: vector.map((x) => Math.round(x * 1e6) / 1e6) }));
const bindOf = (ownerId: string, name: string, device: string) => `${ownerId}|${name}|${device}`;

/** Someone (the owner or a known person) is enrolled for this user: only then does a transcription get `speaker`. */
export const hasEnrolled = (ownerId: string) => !!db.prepare('SELECT 1 FROM voice_prints WHERE owner_id = ? LIMIT 1').get(ownerId);

/** A person's print with what it learned since: taught = `a` (older rows: the vector itself). */
function openLearned(enc: string, bind: string): LearnedPrint | undefined {
  try {
    const v = JSON.parse(decrypt(enc)) as { b?: string; v?: number[] } & LearnedPrint;
    if (v.b !== bind) return undefined;
    return { a: v.a ?? v.v, l: v.l, n: v.n };
  } catch {
    return undefined;
  }
}
const short = (v?: number[]) => v?.map((x) => Math.round(x * 1e6) / 1e6);
const sealLearned = (p: LearnedPrint, bind: string) => encrypt(JSON.stringify({ b: bind, a: short(p.a), l: short(p.l), n: p.n }));

/**
 * R182: this recording was surely `name`: their voiceprint for this device gets a little better (only the voice
 * numbers are kept, never the sound). A device that was not taught gets its own voiceprint after 5 such recordings.
 */
function learnMore(ownerId: string, name: string, device: string, emb: ArrayLike<number>, speechSeconds: number) {
  const { threshold, learn } = voiceIdSettings();
  if (!learn || !mayLearn(emb, printsFor(ownerId, true), name, threshold, speechSeconds)) return;
  const bind = bindOf(ownerId, name, device);
  const row = db.prepare('SELECT print_enc FROM voice_prints WHERE owner_id = ? AND name = ? AND device = ?').get(ownerId, name, device) as { print_enc: string } | undefined;
  const was = row ? openLearned(row.print_enc, bind) : {};
  if (!was) return;
  const enc = sealLearned(learnFrom(was, emb), bind);
  if (row) db.prepare('UPDATE voice_prints SET print_enc = ? WHERE owner_id = ? AND name = ? AND device = ?').run(enc, ownerId, name, device);
  else db.prepare('INSERT INTO voice_prints (owner_id, name, device, role, print_enc, samples, speech_seconds, created_at) VALUES (?, ?, ?, ?, ?, 0, 0, ?)').run(ownerId, name, device, roleOf(name), enc, Date.now());
}

/** The voiceprints to compare with; `taught` = only what people taught, without what was learned by itself. */
function printsFor(ownerId: string, taught = false): Print[] {
  const rows = db.prepare('SELECT * FROM voice_prints WHERE owner_id = ?').all(ownerId) as unknown as PrintRow[];
  const learn = !taught && voiceIdSettings().learn;
  const own: Print[] = rows.flatMap((r) => {
    const p = openLearned(r.print_enc, bindOf(r.owner_id, r.name, r.device));
    const v = p && (learn ? printOf(p) : p.a);
    return v ? [{ name: r.name, role: r.role === 'owner' ? ('owner' as const) : ('known' as const), device: r.device, vector: v }] : [];
  });
  const self = db.prepare('SELECT voice, print_enc FROM voice_self_prints WHERE print_enc IS NOT NULL').all() as { voice: string; print_enc: string }[];
  return [
    ...own,
    ...self.flatMap((s) => {
      const v = openPrint(s.print_enc, `self|${s.voice}`);
      return v ? [{ name: s.voice, role: 'self' as const, device: 'self', vector: v }] : [];
    }),
  ];
}

/** Stores a print of HiveBot's own voice (voiceIdSelf.ts). */
export function saveSelfPrint(voice: string, fingerprint: string, vector: number[] | undefined, error?: string) {
  db.prepare(
    `INSERT INTO voice_self_prints (voice, fingerprint, print_enc, error, created_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(voice) DO UPDATE SET fingerprint = excluded.fingerprint, print_enc = COALESCE(excluded.print_enc, voice_self_prints.print_enc), error = excluded.error, created_at = excluded.created_at`,
  ).run(voice, fingerprint, vector ? sealPrint(vector, `self|${voice}`) : null, error ?? null, Date.now());
}

/** The people and devices of a user (never a vector). */
export function listSpeakers(ownerId: string) {
  const rows = db.prepare('SELECT * FROM voice_prints WHERE owner_id = ? ORDER BY name, device').all(ownerId) as unknown as PrintRow[];
  const byName = new Map<string, { name: string; role: 'owner' | 'known'; devices: { device: string; samples: number; learned: number; speechSeconds: number; createdAt: string }[]; createdAt: string }>();
  for (const r of rows) {
    const at = new Date(r.created_at).toISOString();
    const p = byName.get(r.name) ?? { name: r.name, role: roleOf(r.name), devices: [], createdAt: at };
    p.devices.push({ device: r.device, samples: r.samples, learned: openLearned(r.print_enc, bindOf(ownerId, r.name, r.device))?.n ?? 0, speechSeconds: Math.round(r.speech_seconds * 10) / 10, createdAt: at });
    if (at > p.createdAt) p.createdAt = at;
    byName.set(r.name, p);
  }
  return [...byName.values()];
}

/** Learning in progress: per name and device, how many samples and seconds (never the audio). */
export function pendingSamples(ownerId: string) {
  return (
    db
      .prepare('SELECT name, device, COUNT(*) AS samples, SUM(speech_seconds) AS speech, MIN(created_at) AS since FROM voice_samples WHERE owner_id = ? GROUP BY name, device ORDER BY name, device')
      .all(ownerId) as { name: string; device: string; samples: number; speech: number; since: number }[]
  ).map((r) => ({ name: r.name, device: r.device, samples: r.samples, speechSeconds: Math.round(r.speech * 10) / 10, needed: { samples: SAMPLES_NEEDED, speechSeconds: SPEECH_NEEDED }, expiresAt: new Date(r.since + SAMPLE_TTL_MS).toISOString() }));
}

// ---- learning ----

const MAX_PENDING = 20;
export const SAMPLE_TTL_MS = 24 * 3600_000;

export class VoiceIdError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    readonly detail?: Record<string, unknown>,
  ) {
    super(message);
  }
}

/** One learning recording: checked (length, clipping, noise); a usable one is kept encrypted until finish. */
export async function addSample(ownerId: string, name: string, device: string, audio: Buffer) {
  const n = (db.prepare('SELECT COUNT(*) AS n FROM voice_samples WHERE owner_id = ? AND name = ? AND device = ?').get(ownerId, name, device) as { n: number }).n;
  if (n >= MAX_PENDING) throw new VoiceIdError(`There are already ${MAX_PENDING} samples waiting: finish or cancel first`, 409, 'too_many_samples');
  let samples: Float32Array;
  try {
    samples = capped((await decodeRecording(audio)).samples);
  } catch (err) {
    throw new VoiceIdError(`The recording could not be read: ${(err as Error).message}`, 422, 'unreadable_audio');
  }
  const q = sampleQuality(samples);
  if (q.usable) {
    const pcm = Buffer.alloc(samples.length * 2);
    for (let i = 0; i < samples.length; i++) pcm.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767), i * 2);
    const id = newId();
    db.prepare('INSERT INTO voice_samples (id, owner_id, name, device, speech_seconds, pcm_enc, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      id, ownerId, name, device, q.speechSeconds, encrypt(`${bindOf(ownerId, name, device)}|${pcm.toString('base64')}`), Date.now(),
    );
  }
  const total = db.prepare('SELECT COUNT(*) AS samples, COALESCE(SUM(speech_seconds), 0) AS speech FROM voice_samples WHERE owner_id = ? AND name = ? AND device = ?').get(ownerId, name, device) as { samples: number; speech: number };
  return {
    speechSeconds: q.speechSeconds,
    usable: q.usable,
    ...(q.reason && { reason: q.reason }),
    device,
    samples: total.samples,
    totalSpeechSeconds: Math.round(total.speech * 10) / 10,
    ready: total.samples >= SAMPLES_NEEDED && total.speech >= SPEECH_NEEDED,
  };
}

function samplePcm(enc: string, bind: string): Float32Array | undefined {
  try {
    const plain = decrypt(enc);
    if (!plain.startsWith(`${bind}|`)) return undefined;
    const b = Buffer.from(plain.slice(bind.length + 1), 'base64');
    const out = new Float32Array(b.length >> 1);
    for (let i = 0; i < out.length; i++) out[i] = b.readInt16LE(i * 2) / 32768;
    return out;
  } catch {
    return undefined;
  }
}

/**
 * Makes the voiceprints from the samples: one per device that has at least 5 samples and 10 s of speech. Afterwards
 * every sample of this person is deleted, also of a device that had too few (they are listed as skipped).
 */
export async function finishLearning(ownerId: string, name: string, devices?: string[]) {
  const rows = db.prepare('SELECT id, device, speech_seconds, pcm_enc FROM voice_samples WHERE owner_id = ? AND name = ?').all(ownerId, name) as { id: string; device: string; speech_seconds: number; pcm_enc: string }[];
  const groups = new Map<string, typeof rows>();
  for (const r of rows) if (!devices || devices.includes(r.device)) groups.set(r.device, [...(groups.get(r.device) ?? []), r]);
  const summary = [...groups].map(([device, rs]) => ({ device, samples: rs.length, speechSeconds: Math.round(rs.reduce((s, r) => s + r.speech_seconds, 0) * 10) / 10 }));
  const ready = summary.filter((s) => s.samples >= SAMPLES_NEEDED && s.speechSeconds >= SPEECH_NEEDED);
  if (!ready.length) {
    throw new VoiceIdError(
      rows.length ? `Not enough yet: each device needs ${SAMPLES_NEEDED} sentences and ${SPEECH_NEEDED} s of speech` : 'There are no samples to learn from',
      400,
      'not_enough',
      { devices: summary, needed: { samples: SAMPLES_NEEDED, speechSeconds: SPEECH_NEEDED } },
    );
  }
  if (!conf.embed && !voiceIdModelReady()) {
    try {
      await ensureVoiceIdModel();
    } catch (err) {
      throw new VoiceIdError((err as Error).message, 503, 'model_missing');
    }
  }
  const made: typeof summary = [];
  for (const s of ready) {
    const embs: number[][] = [];
    for (const r of groups.get(s.device)!) {
      const pcm = samplePcm(r.pcm_enc, bindOf(ownerId, name, s.device));
      if (!pcm) continue;
      const input = modelInput(pcm);
      try {
        embs.push(await embed(input.feats, input.frames, 30_000));
      } catch (err) {
        throw new VoiceIdError(`The voice ID model failed: ${(err as Error).message}`, 503, 'model_failed');
      }
    }
    if (embs.length < SAMPLES_NEEDED) continue;
    const vector = meanPrint(embs);
    db.prepare(
      `INSERT INTO voice_prints (owner_id, name, device, role, print_enc, samples, speech_seconds, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(owner_id, name, device) DO UPDATE SET role = excluded.role, print_enc = excluded.print_enc, samples = excluded.samples, speech_seconds = excluded.speech_seconds, created_at = excluded.created_at`,
    ).run(ownerId, name, s.device, roleOf(name), sealPrint(vector, bindOf(ownerId, name, s.device)), embs.length, s.speechSeconds, Date.now());
    made.push(s);
  }
  db.prepare('DELETE FROM voice_samples WHERE owner_id = ? AND name = ?').run(ownerId, name);
  if (!made.length) throw new VoiceIdError('The samples could not be read back; record them again', 400, 'not_enough', { devices: summary });
  appendLog('voice', `Voice ID: learned ${roleOf(name)} voice on ${made.map((m) => m.device).join(', ')}`);
  return { name, role: roleOf(name), devices: made, skipped: summary.filter((s) => !made.some((m) => m.device === s.device)) };
}

/** Stops learning: the samples are deleted. */
export function cancelLearning(ownerId: string, name: string, device?: string): number {
  return Number(
    (device
      ? db.prepare('DELETE FROM voice_samples WHERE owner_id = ? AND name = ? AND device = ?').run(ownerId, name, device)
      : db.prepare('DELETE FROM voice_samples WHERE owner_id = ? AND name = ?').run(ownerId, name)
    ).changes,
  );
}

/** Forgets a person: voiceprints and samples deleted for real (no copy is kept anywhere). */
export function forgetSpeaker(ownerId: string, name: string): number {
  const a = db.prepare('DELETE FROM voice_prints WHERE owner_id = ? AND name = ?').run(ownerId, name).changes;
  const b = db.prepare('DELETE FROM voice_samples WHERE owner_id = ? AND name = ?').run(ownerId, name).changes;
  return Number(a) + Number(b);
}

/** Samples older than 24 hours are deleted (at start and every half hour). */
export function sweepSamples(now = Date.now()): number {
  return Number(db.prepare('DELETE FROM voice_samples WHERE created_at < ?').run(now - SAMPLE_TTL_MS).changes);
}

// ---- checking ----

const unknown = (reason: string, extra: Partial<SpeakerResult> = {}): SpeakerResult => ({ decision: 'unknown', threshold: voiceIdSettings().threshold, ...extra, reason });

/**
 * Who is talking in these samples. Never throws: a missing model, a dead or slow worker give `unknown` with a reason.
 */
export async function checkSamples(ownerId: string, samples: Float32Array, device?: string): Promise<SpeakerResult> {
  const { threshold } = voiceIdSettings();
  try {
    const input = modelInput(capped(samples));
    if (input.speechSeconds < 0.8) return decide([], [], threshold, input.speechSeconds);
    if (!conf.embed && !voiceIdModelReady()) {
      if (voiceIdSettings().enabled) ensureVoiceIdModel().catch(() => {});
      const st = voiceIdModelStatus();
      return unknown(st.state === 'downloading' ? 'the voice ID model is still downloading' : st.state === 'error' ? 'the voice ID model is missing (see Settings → Voice → Who is talking)' : 'the voice ID model is not ready yet', { speechSeconds: input.speechSeconds });
    }
    const emb = await embed(input.feats, input.frames, 10_000);
    const r = decide(emb, printsFor(ownerId), threshold, input.speechSeconds);
    // Learned after the answer, so it never makes it later.
    if (device && r.name && (r.decision === 'owner' || r.decision === 'known')) {
      const { name } = r;
      setImmediate(() => {
        try {
          learnMore(ownerId, name, device, emb, input.speechSeconds);
        } catch (err) {
          logError({ source: 'voice', message: `Voice ID could not learn from a sentence: ${(err as Error).message}` });
        }
      });
    }
    return r;
  } catch (err) {
    return unknown(`the check failed: ${(err as Error).message.slice(0, 200)}`);
  }
}

function recordCheck(ownerId: string, device: string, r: SpeakerResult, ms: number) {
  try {
    db.prepare('INSERT INTO voice_checks (owner_id, at, device, decision, name, score, speech_seconds, ms, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      ownerId, Date.now(), device, r.decision, r.name ?? null, r.score ?? null, r.speechSeconds ?? null, Math.round(ms), r.reason?.slice(0, 200) ?? null,
    );
    db.prepare('DELETE FROM voice_checks WHERE owner_id = ? AND id NOT IN (SELECT id FROM voice_checks WHERE owner_id = ? ORDER BY id DESC LIMIT 20)').run(ownerId, ownerId);
  } catch {}
}

export function lastChecks(ownerId: string) {
  return (db.prepare('SELECT at, device, decision, name, score, speech_seconds, ms, reason FROM voice_checks WHERE owner_id = ? ORDER BY id DESC LIMIT 20').all(ownerId) as {
    at: number; device: string; decision: string; name: string | null; score: number | null; speech_seconds: number | null; ms: number | null; reason: string | null;
  }[]).map((r) => ({ at: new Date(r.at).toISOString(), device: r.device, decision: r.decision, ...(r.name && { name: r.name }), ...(r.score !== null && { score: r.score }), ...(r.speech_seconds !== null && { speechSeconds: r.speech_seconds }), ...(r.ms !== null && { ms: r.ms }), ...(r.reason && { reason: r.reason }) }));
}

/** Voice ID answers for this user: it is on and someone is enrolled (otherwise `speaker` stays out of the answer). */
export const speakerCheckActive = (ownerId: string) => voiceIdSettings().enabled && hasEnrolled(ownerId);

/** The check alone (POST /api/voice/speakers/check): decoded, checked, and noted in the last checks. */
export async function checkRecording(ownerId: string, audio: Buffer, device: string): Promise<SpeakerResult> {
  const t0 = Date.now();
  let r: SpeakerResult;
  try {
    r = await checkSamples(ownerId, (await decodeRecording(audio)).samples, device);
  } catch (err) {
    r = unknown(`could not read the recording: ${(err as Error).message.slice(0, 160)}`);
  }
  recordCheck(ownerId, device, r, Date.now() - t0);
  return r;
}

/**
 * Speech to text with the speaker check beside it. The recording is decoded once; speech to text gets the 16 kHz WAV
 * while the check runs at the same time. The answer waits at most 300 ms for the check after the text is ready: later,
 * or failed, is `unknown` with a reason. Off, or nobody enrolled: no `speaker` at all, and the recording goes to speech
 * to text exactly as before. Errors of the transcription itself are thrown as before.
 */
export async function withSpeaker(
  ownerId: string,
  device: string,
  audio: Buffer,
  mime: string,
  run: (audio: Buffer, mime: string) => Promise<string>,
): Promise<{ text: string; speaker?: SpeakerResult }> {
  if (!speakerCheckActive(ownerId)) return { text: await run(audio, mime) };
  const t0 = Date.now();
  let decoded: { wav: Buffer; samples: Float32Array };
  try {
    decoded = await decodeRecording(audio);
  } catch (err) {
    // Not readable here: speech to text gets the original (it reports its own problem), the speaker stays unknown.
    const text = await run(audio, mime);
    const r = unknown(`could not read the recording: ${(err as Error).message.slice(0, 160)}`);
    recordCheck(ownerId, device, r, Date.now() - t0);
    return { text, speaker: r };
  }
  let done: SpeakerResult | undefined;
  const check = checkSamples(ownerId, decoded.samples, device).then((r) => (done = r));
  const text = await run(decoded.wav, 'audio/wav');
  let late: NodeJS.Timeout | undefined;
  const speaker =
    done ??
    (await Promise.race([
      check,
      new Promise<SpeakerResult>((r) => {
        late = setTimeout(() => r(unknown(`too late: the check took more than ${conf.lateMs} ms after the text was ready`)), conf.lateMs);
      }),
    ]));
  if (late) clearTimeout(late);
  recordCheck(ownerId, device, speaker, Date.now() - t0);
  return { text, speaker };
}

// ---- the status for the settings page ----

export function voiceIdStatus(ownerId: string) {
  const s = voiceIdSettings();
  const self = db.prepare('SELECT voice, print_enc IS NOT NULL AS made, error, created_at FROM voice_self_prints ORDER BY voice').all() as { voice: string; made: number; error: string | null; created_at: number }[];
  return {
    ...s,
    available: voiceIdAvailable(),
    model: voiceIdModelStatus(),
    worker: worker.status(),
    windows: enrolWindows(ownerId),
    self: self.map((r) => ({ voice: r.voice, made: !!r.made, ...(r.error && { error: r.error }), at: new Date(r.created_at).toISOString() })),
  };
}

// ---- start ----

let sweeper: NodeJS.Timeout | undefined;
/** Once, when the voice routes are registered: the 24-hour sweep, and voice ID itself when it is on. */
export function initVoiceId() {
  if (sweeper) return;
  try {
    sweepSamples();
  } catch {}
  sweeper = setInterval(() => {
    try {
      sweepSamples();
    } catch {}
  }, 30 * 60_000);
  sweeper.unref();
  if (voiceIdSettings().enabled) {
    if (voiceIdAvailable()) ensureVoiceIdModel().then(startVoiceId, (err) => logError({ source: 'voice', message: (err as Error).message }));
  }
}
