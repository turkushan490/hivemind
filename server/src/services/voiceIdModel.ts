import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../config.js';
import { downloadFile, partBytes } from './download.js';

/**
 * The voice ID model: WeSpeaker ResNet34-LM (VoxCeleb, ONNX, CC BY 4.0), downloaded once into <data>/voiceid when voice
 * ID is switched on. The download lands in a .part file, is checked against the known size and SHA-256 and only then
 * renamed (services/download.ts); the finished file is checked again before the worker loads it. A file with a wrong
 * checksum is deleted, never used.
 */
export const VOICE_ID_MODEL = {
  file: 'voxceleb_resnet34_LM.onnx',
  url: 'https://huggingface.co/Wespeaker/wespeaker-voxceleb-resnet34-LM/resolve/main/voxceleb_resnet34_LM.onnx',
  size: 26530309,
  sha256: '7bb2f06e9df17cdf1ef14ee8a15ab08ed28e8d0ef5054ee135741560df2ec068',
};

const state = { ...VOICE_ID_MODEL, dir: '' };
/** Tests: another address, checksum or folder. */
export function configureVoiceIdModel(o: Partial<typeof state>) {
  Object.assign(state, o);
  verified = undefined;
  failure = undefined;
}

const dir = () => state.dir || join(config.dataDir, 'voiceid');
export const voiceIdModelPath = () => join(dir(), state.file);

export interface ModelStatus {
  state: 'missing' | 'downloading' | 'checking' | 'ready' | 'error';
  got?: number;
  total?: number;
  error?: string;
  /** After an error: what is on the disk of it. */
  partBytes?: number;
}

let progress: { got: number; total: number; note?: string } | undefined;
let checking = false;
let failure: string | undefined;
/** The file that passed the checksum (size + time), so it is hashed once per change, not per sentence. */
let verified: { size: number; mtimeMs: number } | undefined;
let running: Promise<string> | undefined;

export function voiceIdModelStatus(): ModelStatus {
  if (progress) return { state: 'downloading', got: progress.got, total: progress.total, ...(progress.note && { error: progress.note }) };
  if (checking) return { state: 'checking' };
  if (failure) return { state: 'error', error: failure, ...(partBytes(voiceIdModelPath()) > 0 && { partBytes: partBytes(voiceIdModelPath()) }) };
  if (isVerified()) return { state: 'ready' };
  return { state: existsSync(voiceIdModelPath()) ? 'checking' : 'missing' };
}

function isVerified(): boolean {
  if (!verified) return false;
  try {
    const s = statSync(voiceIdModelPath());
    return s.size === verified.size && s.mtimeMs === verified.mtimeMs;
  } catch {
    return false;
  }
}

async function sha256Of(file: string): Promise<string> {
  const h = createHash('sha256');
  await new Promise<void>((res, rej) => createReadStream(file).on('data', (c) => h.update(c)).on('end', res).on('error', rej));
  return h.digest('hex');
}

/** The model is downloaded and checked: its path. Never waits (undefined while it is not ready). */
export const voiceIdModelReady = (): string | undefined => (isVerified() ? voiceIdModelPath() : undefined);

/**
 * Downloads (when missing) and checks the model; resolves with its path. One run at a time; a failure is kept for the
 * settings page until the next try.
 */
export function ensureVoiceIdModel(): Promise<string> {
  if (isVerified()) return Promise.resolve(voiceIdModelPath());
  running ??= (async () => {
    const file = voiceIdModelPath();
    failure = undefined;
    try {
      mkdirSync(dir(), { recursive: true });
      if (existsSync(file)) {
        checking = true;
        const ok = (await sha256Of(file)) === state.sha256.toLowerCase();
        checking = false;
        if (ok) {
          const s = statSync(file);
          verified = { size: s.size, mtimeMs: s.mtimeMs };
          return file;
        }
        // Damaged or replaced: never used. Downloaded again below.
        rmSync(file, { force: true });
      }
      progress = { got: 0, total: state.size };
      await downloadFile({
        url: state.url,
        dest: file,
        size: state.size,
        sha256: state.sha256,
        head: false,
        maxBytes: state.size + 1024,
        what: 'the voice ID model',
        onProgress: (p) => (progress = { got: p.got, total: p.total || state.size, ...(p.note && { note: p.note }) }),
      });
      progress = undefined;
      checking = true;
      const got = await sha256Of(file);
      checking = false;
      if (got !== state.sha256.toLowerCase()) {
        rmSync(file, { force: true });
        throw new Error(`the downloaded model has the wrong checksum (sha256 ${got.slice(0, 12)}…), it was deleted`);
      }
      const s = statSync(file);
      verified = { size: s.size, mtimeMs: s.mtimeMs };
      return file;
    } catch (err) {
      failure = `Could not get the voice ID model: ${(err as Error).message}`;
      throw new Error(failure);
    } finally {
      progress = undefined;
      checking = false;
      running = undefined;
    }
  })();
  return running;
}

/** Deletes the model (Settings: when voice ID is switched off for good, or to download it again). */
export function deleteVoiceIdModel() {
  rmSync(voiceIdModelPath(), { force: true });
  rmSync(`${voiceIdModelPath()}.part`, { force: true });
  verified = undefined;
  failure = undefined;
}
