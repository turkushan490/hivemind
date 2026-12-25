import { spawn, type ChildProcess } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { setPriority } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../config.js';
import { getSetting, setSetting } from '../db/index.js';
import { logError } from '../errors.js';

/**
 * V1a: Piper voices on the CPU. A voice is /data/voices/piper/<name>.onnx + <name>.onnx.json; apps ask for it as
 * "piper:<name>". The ONNX files run directly with the onnxruntime that is already in the image (server/piper/serve.py,
 * no Piper package: Piper's code is not needed to speak, only its voice format), in ONE resident process that keeps the
 * voices loaded, so a sentence takes ~0.1–0.3 s and costs no GPU at all.
 */

const state = {
  /** onnxruntime, phonemizer and espeakng-loader: installed for Kokoro in /opt/kokoro-lib. */
  lib: process.env.PIPER_LIB || process.env.KOKORO_LIB || '/opt/kokoro-lib',
  dir: process.env.PIPER_DIR || join(config.dataDir, 'voices', 'piper'),
  port: Number(process.env.PIPER_PORT) || 8882,
  /** Tests: a stand-in for the Python process. */
  launch: undefined as undefined | ((port: number, dir: string) => { cmd: string; args: string[] }),
};
export function configurePiper(o: Partial<typeof state>) {
  Object.assign(state, o);
}
export const piperDir = () => state.dir;

const here = dirname(fileURLToPath(import.meta.url));
const script = () => [resolve(here, '../piper/serve.py'), resolve(here, '../../piper/serve.py')].find((p) => existsSync(p));
const python = () => [process.env.PIPER_PYTHON, process.env.KOKORO_PYTHON, '/opt/unsloth-venv/bin/python', '/usr/bin/python3'].find((p) => p && existsSync(p)) ?? 'python3';

/** The image can speak Piper voices (or a test stands in). */
export const piperAvailable = () => !!state.launch || (existsSync(join(state.lib, 'onnxruntime')) && existsSync(join(state.lib, 'phonemizer')) && !!script());

/** A Piper voice name: it is a file name, so only a-z, 0-9, - and _ (at most 40), starting with a letter or digit. */
export function piperName(raw: string): string {
  const n = raw.trim().replace(/^piper:/i, '').toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(n)) throw new Error(`"${raw.slice(0, 60)}" is not a valid Piper voice name (a-z, 0-9, - and _, at most 40)`);
  return n;
}
export const isPiperVoice = (voice: string) => /^piper:/i.test(voice.trim());

const files = (name: string) => ({ onnx: join(state.dir, `${name}.onnx`), json: join(state.dir, `${name}.onnx.json`), meta: join(state.dir, `${name}.hivemind.json`) });

export const piperVoiceExists = (raw: string): boolean => {
  try {
    const f = files(piperName(raw));
    return existsSync(f.onnx) && existsSync(f.json);
  } catch {
    return false;
  }
};

/** What HiveMind knows about a voice it made (minutes of speech it learned from, the base it was trained from). */
export interface PiperMeta {
  minutes?: number;
  quality?: string;
  base?: string;
  trainedAt?: string;
  steps?: number;
}

export interface PiperVoice {
  id: string;
  name: string;
  engine: 'piper';
  created: string;
  minutes?: number;
  quality?: string;
  sampleRate?: number;
  language?: string;
  settings: PiperVoiceSettings;
}

/** Every Piper voice: GET /api/voice/voices → piper. */
export function listPiperVoices(): PiperVoice[] {
  if (!existsSync(state.dir)) return [];
  const all = piperSettingsAll();
  return readdirSync(state.dir)
    .filter((f) => f.endsWith('.onnx'))
    .flatMap((f) => {
      const name = f.slice(0, -'.onnx'.length);
      if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(name)) return [];
      const p = files(name);
      if (!existsSync(p.json)) return [];
      try {
        const cfg = JSON.parse(readFileSync(p.json, 'utf8')) as { audio?: { sample_rate?: number; quality?: string }; espeak?: { voice?: string }; language?: { code?: string } };
        let meta: PiperMeta = {};
        try {
          meta = JSON.parse(readFileSync(p.meta, 'utf8')) as PiperMeta;
        } catch {}
        return [
          {
            id: `piper:${name}`,
            name,
            engine: 'piper' as const,
            created: (meta.trainedAt ?? statSync(p.onnx).mtime.toISOString()),
            ...(meta.minutes !== undefined && { minutes: meta.minutes }),
            ...((meta.quality ?? cfg.audio?.quality) && { quality: meta.quality ?? cfg.audio?.quality }),
            ...(cfg.audio?.sample_rate && { sampleRate: cfg.audio.sample_rate }),
            ...((cfg.language?.code ?? cfg.espeak?.voice) && { language: cfg.language?.code ?? cfg.espeak?.voice }),
            settings: all[name] ?? {},
          },
        ];
      } catch {
        return [];
      }
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

// ---- per-voice speed and variation (like Kokoro's speed) ----

export interface PiperVoiceSettings {
  /** Slower > 1 > faster (Piper's length_scale). */
  lengthScale?: number;
  /** Variation in the voice (noise_scale) and in the timing (noise_w). */
  noiseScale?: number;
  noiseW?: number;
}
const SETTINGS = 'voice.piper';
function piperSettingsAll(): Record<string, PiperVoiceSettings> {
  try {
    return (JSON.parse(getSetting(SETTINGS) ?? '{}') as { voices?: Record<string, PiperVoiceSettings> }).voices ?? {};
  } catch {
    return {};
  }
}
export const piperVoiceSettings = (name: string): PiperVoiceSettings => piperSettingsAll()[piperName(name)] ?? {};

const clampNum = (v: unknown, lo: number, hi: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(Math.min(hi, Math.max(lo, v)) * 1000) / 1000 : undefined);

/** Saves a voice's settings; a value of null (or missing) goes back to the voice's own default. */
export function savePiperVoiceSettings(raw: string, patch: Record<string, unknown>): PiperVoiceSettings {
  const name = piperName(raw);
  if (!piperVoiceExists(name)) throw Object.assign(new Error(`There is no Piper voice "${name}"`), { statusCode: 404 });
  const next: PiperVoiceSettings = {
    ...(clampNum(patch.lengthScale, 0.5, 2) !== undefined && { lengthScale: clampNum(patch.lengthScale, 0.5, 2) }),
    ...(clampNum(patch.noiseScale, 0, 1.5) !== undefined && { noiseScale: clampNum(patch.noiseScale, 0, 1.5) }),
    ...(clampNum(patch.noiseW, 0, 1.5) !== undefined && { noiseW: clampNum(patch.noiseW, 0, 1.5) }),
  };
  const all = piperSettingsAll();
  if (Object.keys(next).length) all[name] = next;
  else delete all[name];
  setSetting(SETTINGS, JSON.stringify({ voices: all }));
  return next;
}

// ---- the resident process ----

let proc: ChildProcess | undefined;
let starting: Promise<string> | undefined;
const base = () => `http://127.0.0.1:${state.port}`;

async function healthy(): Promise<boolean> {
  try {
    return (await fetch(`${base()}/health`, { signal: AbortSignal.timeout(2000) })).ok;
  } catch {
    return false;
  }
}

/** Starts the Piper process when it is not running (it then stays: no idle stop, the voices stay loaded). */
export function ensurePiper(): Promise<string> {
  if (!piperAvailable()) return Promise.reject(new Error('This HiveMind image cannot speak Piper voices (onnxruntime / phonemizer missing)'));
  if (proc && proc.exitCode === null && proc.signalCode === null) return starting ?? Promise.resolve(base());
  if (starting) return starting;
  starting = (async () => {
    mkdirSync(state.dir, { recursive: true });
    const { cmd, args } = state.launch ? state.launch(state.port, state.dir) : { cmd: python(), args: [script()!, String(state.port), state.dir] };
    let out = '';
    const child = spawn(cmd, args, { env: { ...process.env, PYTHONPATH: state.lib, PYTHONUNBUFFERED: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
    proc = child;
    // A2: speech goes before big background models on the CPU (raising it needs CAP_SYS_NICE; without it, no change).
    try {
      if (child.pid && process.platform === 'linux') setPriority(child.pid, -5);
    } catch {}
    const keep = (d: Buffer) => (out = (out + d.toString()).slice(-4000));
    child.stdout?.on('data', keep);
    child.stderr?.on('data', keep);
    child.once('exit', (code) => {
      if (proc === child) proc = undefined;
      if (code) logError({ source: 'voice', message: `The Piper voice process stopped with exit code ${code}`, detail: out.slice(-1500) });
    });
    const t0 = Date.now();
    while (Date.now() - t0 < 60_000) {
      if (child.exitCode !== null) throw new Error(`The Piper voice process would not start: ${out.trim().split('\n').slice(-3).join(' ').slice(0, 400) || 'no output'}`);
      if (await healthy()) return base();
      await new Promise((r) => setTimeout(r, 200));
    }
    child.kill('SIGKILL');
    throw new Error('The Piper voice process took more than a minute to start');
  })().finally(() => {
    starting = undefined;
  });
  return starting;
}

export async function stopPiper() {
  const p = proc;
  proc = undefined;
  if (p && p.exitCode === null) {
    const gone = new Promise((r) => p.once('exit', r));
    p.kill('SIGTERM');
    await Promise.race([gone, new Promise((r) => setTimeout(r, 5000))]);
  }
}
process.once('exit', () => proc?.kill('SIGTERM'));

async function post(path: string, body: unknown, timeoutMs: number, signal?: AbortSignal): Promise<Response> {
  const url = await ensurePiper();
  let res: Response;
  try {
    res = await fetch(`${url}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (signal?.aborted) throw new Error('Cancelled');
    throw new Error(`The Piper voice process did not answer: ${(err as Error).message}`);
  }
  if (!res.ok) throw new Error(`Piper: ${((await res.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP ${res.status}`}`);
  return res;
}

/** One text in a Piper voice: WAV (or MP3). speed > 1 is faster, on top of the voice's own setting. */
export async function speakPiper(text: string, voice: string, opts: { speed?: number; format?: 'wav' | 'mp3'; signal?: AbortSignal } = {}): Promise<{ audio: Buffer; type: string; ms?: number }> {
  const name = piperName(voice);
  if (!piperVoiceExists(name)) throw new Error(`There is no Piper voice "${name}" (Lab → Voices)`);
  const s = piperSettingsAll()[name] ?? {};
  const speed = opts.speed !== undefined && Number.isFinite(opts.speed) ? Math.min(4, Math.max(0.25, opts.speed)) : 1;
  let lengthScale = s.lengthScale;
  if (speed !== 1) {
    // The voice's own length_scale (its .onnx.json) when no setting was saved.
    let own = 1;
    try {
      own = Number((JSON.parse(readFileSync(files(name).json, 'utf8')) as { inference?: { length_scale?: number } }).inference?.length_scale) || 1;
    } catch {}
    lengthScale = (s.lengthScale ?? own) / speed;
  }
  const res = await post(
    '/speak',
    { voice: name, text, format: opts.format === 'mp3' ? 'mp3' : 'wav', ...(lengthScale !== undefined && { lengthScale }), ...(s.noiseScale !== undefined && { noiseScale: s.noiseScale }), ...(s.noiseW !== undefined && { noiseW: s.noiseW }) },
    60_000,
    opts.signal,
  );
  const audio = Buffer.from(await res.arrayBuffer());
  if (!audio.length) throw new Error('Piper sent no audio');
  return { audio, type: res.headers.get('content-type') || 'audio/wav', ...(res.headers.get('x-piper-ms') && { ms: Number(res.headers.get('x-piper-ms')) }) };
}

/** Loads the voices that apps use, so even the first sentence of the day is fast (called at start, in the background). */
export async function warmPiper(names: string[]): Promise<void> {
  const want = [...new Set(names.filter(piperVoiceExists).map(piperName))].slice(0, 6);
  if (!want.length || !piperAvailable()) return;
  for (const voice of want) await post('/load', { voice }, 120_000).catch((err) => logError({ source: 'voice', message: `Piper: loading ${voice} failed: ${(err as Error).message}` }));
}

// ---- adding and removing voices ----

/** A finished voice into /data/voices/piper (from the trainer, or files picked in Files). The old one is kept as <name>.previous. */
export function installPiperVoice(raw: string, onnxFile: string, jsonFile: string, meta: PiperMeta = {}): PiperVoice {
  const name = piperName(raw);
  const size = statSync(onnxFile).size;
  if (size < 1e6 || size > 600e6) throw Object.assign(new Error('That is not a Piper voice model (.onnx of 1–600 MB)'), { statusCode: 400 });
  let cfg: { phoneme_id_map?: unknown; audio?: { sample_rate?: number } };
  try {
    cfg = JSON.parse(readFileSync(jsonFile, 'utf8'));
  } catch {
    throw Object.assign(new Error('The voice settings file (.onnx.json) is not JSON'), { statusCode: 400 });
  }
  if (!cfg.phoneme_id_map || typeof cfg.phoneme_id_map !== 'object') throw Object.assign(new Error('The .onnx.json has no phoneme_id_map: it is not a Piper voice'), { statusCode: 400 });
  mkdirSync(state.dir, { recursive: true });
  const f = files(name);
  if (existsSync(f.onnx)) {
    renameSync(f.onnx, `${f.onnx}.previous`);
    if (existsSync(f.json)) renameSync(f.json, `${f.json}.previous`);
  }
  // Copy to a temporary name first: the speaking process never sees half a file.
  copyFileSync(onnxFile, `${f.onnx}.tmp`);
  renameSync(`${f.onnx}.tmp`, f.onnx);
  copyFileSync(jsonFile, f.json);
  writeFileSync(f.meta, JSON.stringify({ ...meta, trainedAt: meta.trainedAt ?? new Date().toISOString() }, null, 2));
  return listPiperVoices().find((v) => v.name === name)!;
}

/** Removes a voice (and its saved settings). */
export function deletePiperVoice(raw: string): boolean {
  const name = piperName(raw);
  const f = files(name);
  if (!existsSync(f.onnx)) return false;
  for (const p of [f.onnx, f.json, f.meta, `${f.onnx}.previous`, `${f.json}.previous`]) rmSync(p, { force: true });
  const all = piperSettingsAll();
  delete all[name];
  setSetting(SETTINGS, JSON.stringify({ voices: all }));
  if (proc && proc.exitCode === null) void fetch(`${base()}/unload`, { method: 'POST', body: JSON.stringify({ voice: name }) }).catch(() => {});
  return true;
}
