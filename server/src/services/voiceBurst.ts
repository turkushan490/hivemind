import { existsSync } from 'node:fs';
import { inMyLanguages, type Heard } from './voiceLanguages.js';
import { join } from 'node:path';
import { config } from '../config.js';
import { logError } from '../errors.js';
import { appendLog } from '../logfile.js';
import { downloadFastWhisperModel, fastWhisperFailed, fastWhisperReady } from './fastWhisper.js';
import { cleanLanguage, sttPrompt, transcribe, voiceSettings } from './voice.js';
import { SAMPLE_RATE } from './voiceIdDsp.js';
import { LineWorker, trackWorker, voiceIdPython, voiceIdScript, type Launch } from './voiceIdWorker.js';
import { fastSttAvailable } from './voiceTraining.js';
import { whisperAvailable, whisperTranscribe } from './whisper.js';

/**
 * S4, interrupting: "Ultron, wait..." is 0.8-2 s of sound that must be read in a few hundred ms, also while a big model
 * keeps the CPU busy. The smallest faster-whisper model there is (tiny, else base, else small) stays loaded on the CPU
 * (int8, 2 threads) in a worker of its own, so it never queues behind normal transcriptions or the GPU. Without
 * faster-whisper (the Windows .exe) the smallest downloaded whisper.cpp model answers; without any small model, normal
 * speech to text does, so the call always answers when speech to text works.
 */

const FAST_SMALLEST = ['tiny', 'base', 'small'];
const CPP_SMALLEST = ['tiny.en', 'tiny', 'base.en', 'base'];
/** Longest clip read: an interruption is a few words. */
const MAX_SECONDS = 15;

const conf = {
  lib: process.env.VOICE_LIB || '/opt/voice-lib',
  extraLib: process.env.KOKORO_LIB || '/opt/kokoro-lib',
  threads: Math.max(1, Math.min(2, Number(process.env.VOICEID_THREADS) || 2)),
  /** Tests: a stand-in worker, or the engine choice / transcription without any process. */
  launch: undefined as undefined | ((modelDir: string) => Launch),
  fastReady: undefined as undefined | ((id: string) => boolean),
};
export function configureVoiceBurst(o: Partial<typeof conf>) {
  Object.assign(conf, o);
}

const fastDir = (id: string) => join(config.dataDir, 'whisper', 'fast', id);
const cppFile = (id: string) => join(config.dataDir, 'whisper', 'models', `ggml-${id}.bin`);

/** Which engine answers a burst now. Starts downloading the tiny model when faster-whisper has no small one yet. */
export function burstEngine(): { engine: 'fast' | 'cpp' | 'normal'; model?: string } {
  const fastOk = !!conf.launch || fastSttAvailable();
  if (fastOk) {
    const ready = conf.fastReady ?? fastWhisperReady;
    const m = FAST_SMALLEST.find((id) => ready(id));
    if (m) return { engine: 'fast', model: m };
    if (!conf.launch && !fastWhisperFailed('tiny')) downloadFastWhisperModel('tiny').catch((err) => logError({ source: 'voice', message: `Quick speech model (tiny) download: ${(err as Error).message}` }));
  }
  if (whisperAvailable()) {
    const lang = voiceSettings().sttLanguage ?? '';
    const order = lang && !lang.startsWith('en') ? CPP_SMALLEST.filter((id) => !id.endsWith('.en')) : CPP_SMALLEST;
    const m = order.find((id) => existsSync(cppFile(id)));
    if (m) return { engine: 'cpp', model: m };
  }
  return { engine: 'normal' };
}

let loaded: string | undefined;
const worker = trackWorker(
  new LineWorker(
    'The quick speech worker',
    () => {
      const model = loaded!;
      if (conf.launch) return conf.launch(fastDir(model));
      return {
        cmd: voiceIdPython(),
        args: [voiceIdScript()!, '--role', 'burst', '--model', fastDir(model), '--threads', String(conf.threads)],
        env: { PYTHONPATH: [conf.lib, conf.extraLib].join(':'), OMP_NUM_THREADS: String(conf.threads), HF_HUB_DISABLE_PROGRESS_BARS: '1' },
      };
    },
    { maxQueue: 3, startTimeoutMs: 120_000 },
  ),
);
export const burstWorkerStatus = () => ({ ...worker.status(), model: loaded });

async function fastStt(model: string, samples: Float32Array, language: string | undefined, prompt: string, heard: (h: Heard) => void): Promise<string> {
  if (loaded !== model) {
    await worker.stop();
    loaded = model;
  }
  worker.keepAlive = true; // once used, it stays loaded
  const pcm = samples.length > MAX_SECONDS * SAMPLE_RATE ? samples.subarray(0, MAX_SECONDS * SAMPLE_RATE) : samples;
  const r = await worker.request('stt', { pcm: Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).toString('base64'), ...(language && { language }), ...(prompt && { prompt }) }, 8000);
  heard({ language: r.language as string | undefined, probability: r.probability as number | undefined, all: r.languages as Record<string, number> | undefined });
  return String(r.text ?? '').replace(/\s+/g, ' ').trim();
}

/** Loads the quick model ahead of the first interruption (when voice ID is switched on). */
export function warmBurst() {
  const e = burstEngine();
  if (e.engine !== 'fast') return;
  loaded = e.model;
  worker.keepAlive = true;
  worker.start().catch((err) => logError({ source: 'voice', message: `The quick speech worker could not start: ${(err as Error).message}` }));
}

/** The text of a short clip (16 kHz WAV and its samples, decoded once by the caller). */
export async function burstTranscribe(wav: Buffer, samples: Float32Array, userId: string, lang?: string): Promise<string> {
  const s = voiceSettings();
  const language = cleanLanguage(lang) ?? s.sttLanguage;
  const prompt = sttPrompt(s.sttWords);
  const e = burstEngine();
  const t0 = Date.now();
  if (e.engine === 'fast') {
    try {
      const text = await inMyLanguages(language, (l, heard) => fastStt(e.model!, samples, l, prompt, heard));
      appendLog('voice', `Burst fast ${e.model}: ${(samples.length / SAMPLE_RATE).toFixed(1)}s audio, ${Date.now() - t0}ms`);
      return text;
    } catch (err) {
      logError({ source: 'voice', message: `Quick speech to text (${e.model}) failed, used normal speech to text: ${(err as Error).message}` });
      return transcribe(wav, 'audio/wav', userId, lang);
    }
  }
  if (e.engine === 'cpp') return inMyLanguages(language, (l, heard) => whisperTranscribe(wav, e.model!, l, prompt, heard));
  return transcribe(wav, 'audio/wav', userId, lang);
}

export async function stopBurst() {
  await worker.stop();
}
