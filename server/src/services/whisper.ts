// Built-in local speech-to-text with whisper.cpp — the same engine in the Docker image and the Windows .exe.
// HiveMind ships a whisper binary (Docker: /opt/whisper; exe: unpacked next to the data dir), downloads the ggml model
// files on demand (the owner picks which one to use, like the model library), and runs it per transcription.
import type { Heard } from './voiceLanguages.js';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { availableParallelism, tmpdir } from 'node:os';
import { config } from '../config.js';
import { newId } from '../crypto.js';
import { logError } from '../errors.js';
import { appendLog } from '../logfile.js';
import { downloadFile, partBytes, type DownloadProgress } from './download.js';

/** Hard limit on one transcription (STT_TIMEOUT_S, default 20 s): longer and the robot is told to say it again (H10). */
const STT_TIMEOUT_MS = Math.max(5, Number(process.env.STT_TIMEOUT_S) || 20) * 1000;
/** Seconds of 16 kHz mono 16-bit audio in a WAV, from its byte length (for the timing log). */
const wavSeconds = (b: Buffer) => Math.max(0, (b.length - 44) / (16000 * 2));

/** One Whisper model the owner can download and use. Sizes are the ggml download size. */
export interface WhisperModel {
  id: string;
  name: string;
  /** Rough download size, for the UI. */
  sizeMb: number;
  note: string;
  url: string;
}

const HF = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main';
/** The models offered in the GUI (download any, use one at a time). ".en" models are English-only and a bit sharper on English. */
export const WHISPER_MODELS: WhisperModel[] = [
  { id: 'tiny', name: 'Tiny', sizeMb: 75, note: 'Fastest, lowest quality. Many languages.', url: `${HF}/ggml-tiny.bin` },
  { id: 'tiny.en', name: 'Tiny (English)', sizeMb: 75, note: 'Fastest, English only.', url: `${HF}/ggml-tiny.en.bin` },
  { id: 'base', name: 'Base', sizeMb: 142, note: 'Fast, good for clear speech. Many languages.', url: `${HF}/ggml-base.bin` },
  { id: 'base.en', name: 'Base (English)', sizeMb: 142, note: 'Fast, English only.', url: `${HF}/ggml-base.en.bin` },
  { id: 'small', name: 'Small', sizeMb: 466, note: 'More accurate, still OK on CPU. Many languages.', url: `${HF}/ggml-small.bin` },
  { id: 'small.en', name: 'Small (English)', sizeMb: 466, note: 'More accurate, English only.', url: `${HF}/ggml-small.en.bin` },
  { id: 'medium', name: 'Medium', sizeMb: 1530, note: 'Best accuracy that still runs on CPU. Slower, big download.', url: `${HF}/ggml-medium.bin` },
  { id: 'medium.en', name: 'Medium (English)', sizeMb: 1530, note: 'Best English accuracy on CPU. Slower, big download.', url: `${HF}/ggml-medium.en.bin` },
];

const here = dirname(fileURLToPath(import.meta.url));
/** Where the models live (per install), and the temp dir for a request's wav/json. */
const modelsDir = () => join(config.dataDir, 'whisper', 'models');
const modelFile = (id: string) => join(modelsDir(), `ggml-${id}.bin`);

/**
 * The whisper binary: WHISPER_BIN, else the Docker image's /opt/whisper, else next to the exe's data dir (unpacked by
 * exe-env), else a local build. Undefined when no build ships with this install.
 */
export function whisperBin(): string | undefined {
  const exe = process.platform === 'win32' ? 'whisper-cli.exe' : 'whisper-cli';
  const candidates = [
    process.env.WHISPER_BIN,
    join('/opt/whisper', exe),
    join(config.dataDir, 'whisper', exe),
    resolve(here, '../whisper', exe),
    resolve(here, '../../whisper', exe),
  ].filter((p): p is string => !!p);
  return candidates.find((p) => existsSync(p));
}

/** Is the built-in engine present in this build (a binary ships here)? */
export const whisperAvailable = () => !!whisperBin();

const downloads = new Map<string, DownloadProgress>();
const running = new Map<string, { abort: AbortController; ended: Promise<void> }>();
/** Why the last download of a model failed (shown until the next try). */
const failures = new Map<string, string>();

/** Which models are downloaded, which is downloading (with progress), and whether the engine ships here. */
export function whisperStatus(selected?: string) {
  return {
    available: whisperAvailable(),
    models: WHISPER_MODELS.map((m) => ({
      ...m,
      downloaded: existsSync(modelFile(m.id)),
      ...(downloads.has(m.id) && { downloading: downloads.get(m.id)! }),
      ...(failures.has(m.id) && !downloads.has(m.id) && { error: failures.get(m.id)! }),
      ...(!downloads.has(m.id) && partBytes(modelFile(m.id)) > 0 && { partBytes: partBytes(modelFile(m.id)) }),
      selected: m.id === selected,
    })),
  };
}

/**
 * Downloads a model file into the data dir (to a .part, then renamed), with progress for the status endpoint.
 * Breaks, stalls, 5xx and 429 are tried again and resume where they stopped (services/download.ts).
 */
export async function downloadWhisperModel(id: string): Promise<void> {
  const m = WHISPER_MODELS.find((x) => x.id === id);
  if (!m) throw new Error(`No Whisper model "${id}"`);
  if (existsSync(modelFile(id)) || downloads.has(id)) return;
  mkdirSync(modelsDir(), { recursive: true });
  failures.delete(id);
  downloads.set(id, { got: 0, total: m.sizeMb * 1024 * 1024 });
  const abort = new AbortController();
  let end = () => {};
  running.set(id, { abort, ended: new Promise<void>((r) => (end = r)) });
  try {
    await downloadFile({
      signal: abort.signal,
      url: m.url,
      dest: modelFile(id),
      what: `Whisper ${m.name}`,
      onProgress: (p) => downloads.set(id, { ...p, total: p.total || m.sizeMb * 1024 * 1024 }),
    });
  } catch (err) {
    if (abort.signal.aborted) return;
    failures.set(id, (err as Error).message);
    throw err;
  } finally {
    downloads.delete(id);
    running.delete(id);
    end();
  }
}

/** Stops a download; what is there stays, to go on later. */
export async function stopWhisperDownload(id: string): Promise<void> {
  const r = running.get(id);
  r?.abort.abort();
  await r?.ended;
}

/** Deletes a model, or what a download of it left. */
export async function deleteWhisperModel(id: string): Promise<void> {
  if (!WHISPER_MODELS.some((m) => m.id === id)) return;
  await stopWhisperDownload(id);
  failures.delete(id);
  try {
    rmSync(modelFile(id), { force: true });
    rmSync(`${modelFile(id)}.part`, { force: true });
  } catch {}
}

/**
 * Transcribes a 16 kHz mono WAV (the browser resamples before upload) with the chosen model. Returns the text.
 * Spawns whisper-cli with a per-request output file, reads its JSON, cleans up.
 */
export async function whisperTranscribe(wav: Buffer, modelId: string, language?: string, prompt?: string, heard?: (h: Heard) => void): Promise<string> {
  const bin = whisperBin();
  if (!bin) throw new Error('The built-in speech engine is not in this build');
  if (!existsSync(modelFile(modelId))) throw new Error(`The "${modelId}" model is not downloaded yet (Settings → Voice)`);
  const base = join(tmpdir(), `hm-stt-${newId()}`);
  const wavPath = `${base}.wav`;
  const jsonPath = `${base}.json`;
  mkdirSync(dirname(wavPath), { recursive: true });
  const { writeFileSync } = await import('node:fs');
  // whisper.cpp reads only 16 kHz WAV. The browser sends one, but the robot, Home Assistant and /v1 clients may send
  // webm, ogg, mp3, m4a or a WAV at another rate (Kokoro / cloned voices are 24 kHz): ffmpeg makes those 16 kHz mono.
  const ready = isWav16k(wav);
  const inPath = ready ? wavPath : `${base}.in`;
  writeFileSync(inPath, wav);
  // English-only models (".en") ignore "auto"; all cores (whisper-cli uses 4 by default), at most 16.
  const lang = modelId.endsWith('.en') ? 'en' : language || 'auto';
  const threads = String(Math.max(1, Math.min(16, availableParallelism())));
  // -mc 0: each 30 s window starts fresh instead of building on the text before it — that is what made whisper get
  // stuck repeating one phrase ("a photo of a photo of …") on longer recordings.
  const args = ['-m', modelFile(modelId), '-f', wavPath, '-oj', '-of', base, '-nt', '-l', lang, '-t', threads, '-mc', '0'];
  // A short word list (names like Nidoking, ComfyUI) steers the spelling of words whisper would otherwise mishear.
  if (prompt) args.push('--prompt', prompt);
  const t0 = Date.now();
  let convertMs = 0;
  try {
    if (!ready) {
      await toWav(inPath, wavPath);
      convertMs = Date.now() - t0;
    }
    const engineStart = Date.now();
    let errText: string;
    try {
      // The hard limit covers conversion already spent, so a slow box still fails within ~STT_TIMEOUT.
      errText = await runBin(bin, args, Math.max(3000, STT_TIMEOUT_MS - convertMs));
    } catch (err) {
      if (/timed out/.test((err as Error).message)) throw new Error(`Speech to text took too long (over ${Math.round(STT_TIMEOUT_MS / 1000)} s) — say it again`);
      throw err;
    }
    const engineMs = Date.now() - engineStart;
    // whisper-cli ends with exit code 0 even when it could not read the audio: then there is no JSON.
    if (!existsSync(jsonPath)) {
      const why = errText.split('\n').filter((l) => /^error/i.test(l.trim())).join(' ').trim();
      throw new Error(`Whisper could not read the recording${why ? `: ${why.slice(0, 300)}` : ''}`);
    }
    const out = JSON.parse(readFileSync(jsonPath, 'utf8')) as { transcription?: { text?: string }[]; result?: { language?: string } };
    if (lang === 'auto') heard?.({ language: out.result?.language, probability: Number(/auto-detected language:[^(]*\(p = ([\d.]+)\)/.exec(errText)?.[1]) || undefined });
    const text = dropRepeats((out.transcription ?? []).map((t) => t.text ?? '').join(' ').replace(/\s+/g, ' ').trim());
    // Per-call timing (H10): always to the log file; a Problem when it was slow (> 10 s), so a busy CPU shows up.
    const totalMs = Date.now() - t0;
    const audioSec = ready ? wavSeconds(wav) : wavSeconds(readFileSync(wavPath));
    const line = `STT ${modelId}: ${audioSec.toFixed(1)}s audio, ${text.length} letters, convert ${convertMs}ms, engine ${engineMs}ms, total ${totalMs}ms (cpu, ${threads} threads)`;
    appendLog('voice', line);
    if (totalMs > 10_000) logError({ source: 'voice', level: 'notice', message: `Speech to text was slow: ${(totalMs / 1000).toFixed(1)} s`, detail: `${line}. A busy CPU (Unmanic/HandBrake/T3 Code/training) or a big model slows it down; a smaller model (small.en) is faster.` });
    return text;
  } finally {
    for (const f of [wavPath, jsonPath, `${base}.in`]) {
      try {
        rmSync(f, { force: true });
      } catch {}
    }
  }
}

/** A WAV whisper.cpp can read as is: RIFF/WAVE, PCM 16-bit, mono, 16000 Hz (the fmt chunk is checked). */
export function isWav16k(b: Buffer): boolean {
  if (b.length < 44 || b.toString('latin1', 0, 4) !== 'RIFF' || b.toString('latin1', 8, 12) !== 'WAVE') return false;
  let at = 12;
  while (at + 8 <= b.length) {
    const id = b.toString('latin1', at, at + 4);
    const size = b.readUInt32LE(at + 4);
    if (id === 'fmt ' && at + 24 <= b.length) {
      const format = b.readUInt16LE(at + 8);
      const channels = b.readUInt16LE(at + 10);
      const rate = b.readUInt32LE(at + 12);
      const bits = b.readUInt16LE(at + 22);
      return format === 1 && channels === 1 && rate === 16000 && bits === 16;
    }
    at += 8 + size + (size % 2);
  }
  return false;
}

/** The same conversion for a recording in memory (a phone's .amr / .3gp / .caf for a speech server that can't read it). */
export async function audioToWav16k(audio: Buffer): Promise<Buffer> {
  const base = join(tmpdir(), `hm-conv-${newId()}`);
  const { writeFileSync } = await import('node:fs');
  mkdirSync(dirname(base), { recursive: true });
  try {
    writeFileSync(`${base}.in`, audio);
    await toWav(`${base}.in`, `${base}.wav`);
    return readFileSync(`${base}.wav`);
  } finally {
    for (const f of [`${base}.in`, `${base}.wav`]) {
      try {
        rmSync(f, { force: true });
      } catch {}
    }
  }
}

/** Any audio file → 16 kHz mono 16-bit WAV with ffmpeg (in the Docker image; the exe needs ffmpeg on the PATH). */
async function toWav(src: string, dest: string): Promise<void> {
  try {
    await runBin('ffmpeg', ['-loglevel', 'error', '-y', '-i', src, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', dest], 60_000);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('This recording is not a WAV file, and ffmpeg is not installed to convert it — send a 16 kHz WAV');
    throw new Error(`Could not convert the recording to WAV: ${(err as Error).message.replace(/^whisper /, 'ffmpeg ')}`);
  }
}

/** Runs the binary, failing on a non-zero exit or a timeout; returns what it wrote to stderr. */
function runBin(bin: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve_, reject) => {
    const p = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr?.on('data', (c: Buffer) => (err += c.toString()));
    const timer = setTimeout(() => {
      p.kill('SIGKILL');
      reject(new Error(`whisper timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    p.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    p.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve_(err);
      else reject(new Error(`whisper exited with code ${code}${err ? `: ${err.replace(/\s+/g, ' ').slice(-300)}` : ''}`));
    });
  });
}

/**
 * Whisper sometimes loops on one phrase ("a photo of a photo of a photo of …"). Keeps a phrase of 1-8 words at most
 * twice in a row and drops the rest of the run.
 */
export function dropRepeats(text: string): string {
  const words = text.split(' ');
  const out: string[] = [];
  for (let i = 0; i < words.length; ) {
    let skipped = false;
    for (let n = 1; n <= 8 && !skipped; n++) {
      if (out.length < n * 2) continue;
      const key = (a: string[]) => a.join(' ').toLowerCase().replace(/[^\p{L}\p{N} ]/gu, '');
      const phrase = key(out.slice(-n));
      // The phrase is already there twice: skip every further copy of it.
      if (key(out.slice(-2 * n, -n)) !== phrase) continue;
      let j = i;
      while (j + n <= words.length && key(words.slice(j, j + n)) === phrase) j += n;
      if (j > i) {
        i = j;
        skipped = true;
      }
    }
    if (!skipped) out.push(words[i++]);
  }
  return out.join(' ');
}
