import type { VoiceSettings } from '@hivemind/shared';
import { cleanLanguages, inMyLanguages, type Heard } from './voiceLanguages.js';
import { decrypt, encrypt } from '../crypto.js';
import { db, getSetting, setSetting } from '../db/index.js';
import { ensureKokoro, KOKORO_VOICES, kokoroAvailable } from './kokoro.js';
import { isCloneVoice, listClonedVoices, speakClone } from './voiceTraining.js';
import { isPiperVoice, piperVoiceExists, speakPiper } from './piper.js';
import { audioToWav16k, whisperAvailable, whisperTranscribe } from './whisper.js';
import { downloadFastWhisperModel, FAST_WHISPER_MODELS, fastWhisperFailed, fastWhisperReady, fastWhisperTranscribe } from './fastWhisper.js';
import { fastSttAvailable, voiceEngineSettings } from './voiceTraining.js';
import { logError } from '../errors.js';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../config.js';

/**
 * Voice, pluggable like providers: speech to text through any OpenAI-compatible /audio/transcriptions
 * (Groq Whisper, OpenAI, a local speaches / faster-whisper server), text to speech through the browser
 * or any OpenAI-compatible /audio/speech (OpenAI, Kokoro, Piper).
 */
interface Stored {
  /** builtin: whisper.cpp (CPU, one process per recording); fast: faster-whisper in the voice worker (GPU when free). */
  sttEngine?: 'server' | 'builtin' | 'fast';
  whisperModel?: string;
  fastWhisperModel?: string;
  /** builtin engine: faster-whisper model tried first on the GPU (default large-v3-turbo); "off" = never. */
  sttGpuModel?: string;
  /** User word hints, comma separated. */
  sttWords?: string;
  sttUrl?: string;
  sttKey?: string;
  sttModel?: string;
  sttLanguage?: string;
  languages?: string[];
  ttsMode?: 'browser' | 'server' | 'builtin';
  ttsUrl?: string;
  ttsKey?: string;
  ttsModel?: string;
  ttsVoice?: string;
  /** Voices for apps: "jarvis" → a voice id of the speech server. */
  appVoices?: Record<string, string>;
}

const KEY = 'voice';
/** The fast engine's model when none was picked yet. */
const FAST_DEFAULT = 'large-v3-turbo';

/** Names Whisper tends to mishear ("Nidoking" → "Neo King"), always passed as a hint. */
export const DEFAULT_STT_WORDS = ['Nidoking', 'Gengar', 'Pokémon', 'ComfyUI', 'Comfy', 'LoRA', 'WAI', 'Illustrious', 'HiveMind', 'Ollama', 'Flux'];
/**
 * Whisper reads at most 223 prompt tokens (half its text context); names cost 2-3 letters a token, so 350 letters stay
 * well under it. The user's own words come first, so they are the ones kept when the list is long.
 */
const PROMPT_MAX = 350;

/** The word hint for speech to text (initial_prompt / --prompt / prompt): "Nidoking, Gengar, …." */
export function sttPrompt(userWords?: string): string {
  const seen = new Set<string>();
  let out = '';
  for (const raw of [...(userWords ?? '').split(/[,;\n]/), ...DEFAULT_STT_WORDS]) {
    const w = raw.replace(/\s+/g, ' ').trim().slice(0, 40);
    if (!w || seen.has(w.toLowerCase())) continue;
    seen.add(w.toLowerCase());
    const next = out ? `${out}, ${w}` : w;
    if (next.length > PROMPT_MAX) break;
    out = next;
  }
  return out && `${out}.`;
}

/** Learned once: this container has no GPU, so the GPU model is not tried again (until a restart). */
let noGpu = false;

/**
 * With the built-in engine: the better faster-whisper model on the GPU first (float16, in the voice worker, which
 * unloads it after Voice engine → keep minutes). undefined = not used this time (no GPU, no room, or not downloaded
 * yet: the download starts in the background), and whisper.cpp with its model answers as before.
 */
async function tryGpuModel(audio: Buffer, s: Stored, lang: string | undefined, prompt: string, heard: (h: Heard) => void): Promise<string | undefined> {
  const id = s.sttGpuModel || FAST_DEFAULT;
  if (id === 'off' || noGpu || !fastSttAvailable() || voiceEngineSettings().device === 'cpu') return;
  if (!FAST_WHISPER_MODELS.some((m) => m.id === id)) return;
  if (!fastWhisperReady(id)) {
    if (!fastWhisperFailed(id)) downloadFastWhisperModel(id).catch((err) => logError({ source: 'voice', message: `Fast Whisper download (${id}): ${(err as Error).message}` }));
    return;
  }
  try {
    return await fastWhisperTranscribe(audio, id, lang, { prompt, gpuOnly: true, heard });
  } catch (err) {
    const msg = (err as Error).message;
    if (/no GPU in this container/.test(msg)) noGpu = true;
    else if (!/no GPU room/.test(msg)) logError({ source: 'voice', message: `Speech to text on the GPU (${id}) failed, used whisper.cpp: ${msg}` });
    return;
  }
}

function load(): Stored {
  try {
    return JSON.parse(getSetting(KEY) ?? '{}');
  } catch {
    return {};
  }
}

/** The built-in engine is ready when a model is downloaded and chosen (default base once downloaded). */
function builtinSttReady(s: Stored): boolean {
  if (!whisperAvailable()) return false;
  const model = s.whisperModel || 'base';
  return existsSync(join(config.dataDir, 'whisper', 'models', `ggml-${model}.bin`));
}

export function voiceSettings(): VoiceSettings {
  const s = load();
  const engine = s.sttEngine ?? (whisperAvailable() ? 'builtin' : 'server');
  return {
    sttEngine: engine,
    whisperModel: s.whisperModel,
    builtinStt: whisperAvailable(),
    fastStt: fastSttAvailable(),
    fastWhisperModel: s.fastWhisperModel,
    sttGpuModel: s.sttGpuModel || FAST_DEFAULT,
    sttWords: s.sttWords,
    sttWordsDefault: DEFAULT_STT_WORDS,
    sttUrl: s.sttUrl,
    sttModel: s.sttModel,
    sttLanguage: s.sttLanguage,
    languages: cleanLanguages(s.languages),
    hasSttKey: !!s.sttKey,
    sttReady: engine === 'builtin' ? builtinSttReady(s) : engine === 'fast' ? fastWhisperReady(s.fastWhisperModel || FAST_DEFAULT) : !!s.sttUrl,
    ttsMode: s.ttsMode ?? 'browser',
    ttsUrl: s.ttsUrl,
    ttsModel: s.ttsModel,
    ttsVoice: s.ttsVoice,
    hasTtsKey: !!s.ttsKey,
    appVoices: s.appVoices ?? {},
    builtinTts: kokoroAvailable(),
    ...(kokoroAvailable() && { builtinVoices: KOKORO_VOICES }),
  };
}

/** Voices for apps as a clean map: names of letters, digits, - and _ (at most 50), voice ids of at most 100 characters. */
function cleanVoices(v: unknown): Record<string, string> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('Voices for apps must be a list of name → voice');
  const out: Record<string, string> = {};
  for (const [name, voice] of Object.entries(v as Record<string, unknown>)) {
    const n = name.trim().toLowerCase();
    const id = String(voice ?? '').trim();
    if (!n || !id) continue;
    if (!/^[a-z0-9_-]{1,40}$/.test(n)) throw new Error(`"${name}" is not a valid voice name (letters, digits, - and _)`);
    out[n] = id.slice(0, 100);
    if (Object.keys(out).length > 50) throw new Error('At most 50 voices for apps');
  }
  return out;
}

const cleanUrl = (u: string) => {
  const url = u.trim().replace(/\/+$/, '').replace(/\/audio\/(transcriptions|speech)$/, '');
  if (url && !/^https?:\/\//i.test(url)) throw new Error('Voice server addresses must start with http:// or https://');
  return url || undefined;
};
const text = (v: string | undefined, old: string | undefined) => (v !== undefined ? v.trim() || undefined : old);
/** A key in plain text is stored encrypted; "" removes it, undefined keeps it. */
const key = (v: string | undefined, old: string | undefined) => (v !== undefined ? (v.trim() ? encrypt(v.trim()) : undefined) : old);

export function saveVoiceSettings(patch: Partial<Omit<VoiceSettings, 'hasSttKey' | 'hasTtsKey' | 'sttReady'>> & { sttKey?: string; ttsKey?: string }) {
  const voices = patch.appVoices !== undefined ? cleanVoices(patch.appVoices) : undefined;
  const s = load();
  const next: Stored = {
    sttEngine: patch.sttEngine === 'server' || patch.sttEngine === 'builtin' || patch.sttEngine === 'fast' ? patch.sttEngine : s.sttEngine,
    whisperModel: text(patch.whisperModel, s.whisperModel),
    fastWhisperModel: text(patch.fastWhisperModel, s.fastWhisperModel),
    sttGpuModel: patch.sttGpuModel === 'off' || FAST_WHISPER_MODELS.some((m) => m.id === patch.sttGpuModel) ? patch.sttGpuModel : s.sttGpuModel,
    sttWords: patch.sttWords !== undefined ? patch.sttWords.slice(0, 2000).trim() || undefined : s.sttWords,
    sttUrl: patch.sttUrl !== undefined ? cleanUrl(patch.sttUrl) : s.sttUrl,
    sttKey: key(patch.sttKey, s.sttKey),
    sttModel: text(patch.sttModel, s.sttModel),
    sttLanguage: text(patch.sttLanguage, s.sttLanguage),
    languages: patch.languages !== undefined ? cleanLanguages(patch.languages) : s.languages,
    ttsMode: patch.ttsMode === 'server' || patch.ttsMode === 'browser' || patch.ttsMode === 'builtin' ? patch.ttsMode : s.ttsMode,
    ttsUrl: patch.ttsUrl !== undefined ? cleanUrl(patch.ttsUrl) : s.ttsUrl,
    ttsKey: key(patch.ttsKey, s.ttsKey),
    ttsModel: text(patch.ttsModel, s.ttsModel),
    ttsVoice: text(patch.ttsVoice, s.ttsVoice),
    appVoices: voices ?? s.appVoices,
  };
  setSetting(KEY, JSON.stringify(next));
}

/** The voice key, or else the key of an AI provider on the same address (your Groq or OpenAI key works for voice too). */
function keyFor(url: string, enc: string | undefined, userId: string): string | undefined {
  if (enc) return decrypt(enc);
  const rows = db
    .prepare('SELECT base_url, api_key_enc FROM providers WHERE api_key_enc IS NOT NULL AND enabled = 1 AND (owner_id IS NULL OR owner_id = ?)')
    .all(userId) as { base_url: string; api_key_enc: string }[];
  const row = rows.find((r) => r.base_url.replace(/\/+$/, '') === url);
  return row ? decrypt(row.api_key_enc) : undefined;
}

const EXT: Record<string, string> = {
  'audio/webm': 'webm',
  'audio/ogg': 'ogg',
  'audio/mp4': 'mp4',
  'audio/m4a': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/aac': 'm4a',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/flac': 'flac',
  'video/webm': 'webm',
  'video/mp4': 'mp4',
  'video/quicktime': 'mp4',
  // What a phone's own voice recorder makes (Android: .3gp / .amr; iPhone: .m4a, sometimes .caf).
  'audio/3gpp': '3gp',
  'audio/3gpp2': '3gp',
  'video/3gpp': '3gp',
  'video/3gpp2': '3gp',
  'audio/amr': 'amr',
  'audio/amr-wb': 'amr',
  'audio/x-caf': 'caf',
  'audio/adts': 'aac',
};
/** Whisper servers pick the decoder from the file name, so it needs the right extension. */
export const audioExt = (mime: string) => EXT[mime.split(';')[0].trim().toLowerCase()] ?? 'webm';

/** What an OpenAI-compatible speech server reads as is; anything else is made a WAV with ffmpeg first. */
const SERVER_READS = new Set(['webm', 'ogg', 'mp4', 'm4a', 'mp3', 'wav', 'flac']);

/**
 * The real type of a recording, from its first bytes. Phones often send a wrong or empty type (a file picked from the
 * recorder app, an iPhone that says audio/mp4 for a .caf), so the bytes win over the header. undefined = not known.
 */
export function sniffAudio(b: Buffer): string | undefined {
  if (b.length < 12) return undefined;
  const at = (s: number, e: number) => b.toString('latin1', s, e);
  if (at(0, 4) === 'RIFF' && at(8, 12) === 'WAVE') return 'audio/wav';
  if (at(0, 4) === 'OggS') return 'audio/ogg';
  if (b.readUInt32BE(0) === 0x1a45dfa3) return 'audio/webm';
  if (at(0, 4) === 'fLaC') return 'audio/flac';
  if (at(0, 5) === '#!AMR') return 'audio/amr';
  if (at(0, 4) === 'caff') return 'audio/x-caf';
  if (at(4, 8) === 'ftyp') return at(8, 11) === '3gp' || at(8, 11) === '3g2' ? 'audio/3gpp' : 'audio/mp4';
  if (at(0, 3) === 'ID3') return 'audio/mpeg';
  // Raw AAC (ADTS) starts with 0xFFF, layer 00; an MP3 frame with 0xFFE and a layer that is not 00.
  if (b[0] === 0xff && (b[1] & 0xf6) === 0xf0) return 'audio/adts';
  if (b[0] === 0xff && (b[1] & 0xe0) === 0xe0 && (b[1] & 0x06) !== 0) return 'audio/mpeg';
  return undefined;
}

/** The recording could not be read (an empty clip, or a format ffmpeg can't decode): the user should record again. */
export class UnreadableAudio extends Error {
  readonly code = 'unreadable_audio';
}

async function call(url: string, init: RequestInit, what: string): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(120_000)]) : AbortSignal.timeout(120_000) });
  } catch (err) {
    const cause = (err as { cause?: { code?: string } }).cause;
    throw new Error(`Can't reach the ${what} server at ${url}: ${cause?.code ?? (err as Error).message}`);
  }
  if (!res.ok) {
    const body = (await res.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 300);
    const hint = res.status === 401 ? ' — check the API key' : res.status === 404 ? ' — check the address and model' : '';
    throw new Error(`The ${what} server answered HTTP ${res.status}${hint}${body ? `: ${body}` : ''}`);
  }
  return res;
}

/**
 * A per-request language hint (ISO code like `nl`, `en`, `pt-BR`) that an app, robot or the HiveBot page can pass
 * when it already knows the language. Empty or malformed → ignored, so the saved Settings → Voice language is used.
 */
export function cleanLanguage(language?: unknown): string | undefined {
  if (typeof language !== 'string') return undefined;
  const l = language.trim().toLowerCase();
  return /^[a-z]{2,3}(-[a-z0-9]{2,8})?$/.test(l) ? l : undefined;
}

/**
 * Speech to text: returns the transcript. `language` overrides the saved Settings → Voice language for this call; without
 * either it is heard in one of "Languages I speak" (R302).
 */
export const transcribe = (audio: Buffer, headerMime: string, userId: string, language?: string): Promise<string> =>
  inMyLanguages(cleanLanguage(language) ?? load().sttLanguage, (lang, heard) => hearOnce(audio, headerMime, userId, lang, heard));

async function hearOnce(audio: Buffer, headerMime: string, userId: string, lang: string | undefined, heard: (h: Heard) => void): Promise<string> {
  const s = load();
  if (audio.length < 100) throw new UnreadableAudio('The recording is empty');
  let mime = sniffAudio(audio) ?? headerMime;
  const prompt = sttPrompt(s.sttWords);
  // Built-in whisper.cpp: the browser sends a 16 kHz mono WAV; run it locally with the chosen model.
  const engine = s.sttEngine ?? (whisperAvailable() ? 'builtin' : 'server');
  if (engine === 'fast') {
    const model = s.fastWhisperModel || FAST_DEFAULT;
    try {
      return await fastWhisperTranscribe(audio, model, lang, { prompt, heard });
    } catch (err) {
      // A recording that took too long is not tried again (it would take even longer); anything else falls back to
      // whisper.cpp when it has a model, and the reason is logged so the fast engine's problem stays visible.
      const cpp = s.whisperModel || 'base';
      if (/took too long/.test((err as Error).message) || !builtinSttReady(s)) throw err;
      logError({ source: 'voice', message: `Fast speech to text failed, used whisper.cpp (${cpp}) instead: ${(err as Error).message}` });
      return whisperTranscribe(audio, cpp, lang, prompt, heard);
    }
  }
  if (engine === 'builtin') {
    if (!whisperAvailable()) throw new Error('The built-in speech engine is not in this build — pick a server in Settings → Voice');
    const model = s.whisperModel || 'base';
    const onGpu = await tryGpuModel(audio, s, lang, prompt, heard);
    if (onGpu !== undefined) return onGpu;
    return whisperTranscribe(audio, model, lang, prompt, heard);
  }
  if (!s.sttUrl) throw new Error('Speech to text is not set up: pick the built-in engine or a server in Settings → Voice');
  // A speech server picks its decoder from the file name and reads only the common types: a phone recorder's .amr,
  // .3gp or .caf (or a type we can't tell) is made a 16 kHz WAV with the ffmpeg in the image first.
  if (!SERVER_READS.has(EXT[mime.split(';')[0].trim().toLowerCase()] ?? '')) {
    try {
      audio = await audioToWav16k(audio);
    } catch (err) {
      throw new UnreadableAudio(`The recording could not be read (${mime.split(';')[0] || 'unknown type'}): ${(err as Error).message}`);
    }
    mime = 'audio/wav';
  }
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(audio)], { type: mime.split(';')[0] }), `speech.${audioExt(mime)}`);
  form.append('model', s.sttModel || 'whisper-1');
  if (lang) form.append('language', lang);
  if (prompt) form.append('prompt', prompt);
  // Only the long answer names the language; OpenAI's newer models do not know it.
  const names = !lang && !/gpt/i.test(s.sttModel ?? '');
  form.append('response_format', names ? 'verbose_json' : 'json');
  const apiKey = keyFor(s.sttUrl, s.sttKey, userId);
  const send = () => call(`${s.sttUrl}/audio/transcriptions`, { method: 'POST', headers: apiKey ? { authorization: `Bearer ${apiKey}` } : undefined, body: form }, 'speech-to-text');
  const res = await send().catch((err: Error) => {
    // A server without verbose_json: the short answer, as before.
    if (!names || !/\b(?:400|415|422)\b|verbose|response_format/i.test(err.message)) throw err;
    form.set('response_format', 'json');
    return send();
  });
  const raw = await res.text();
  let out: string;
  try {
    const j = JSON.parse(raw) as { text?: string; language?: string };
    out = String(j.text ?? '');
    if (j.language) heard({ language: j.language });
  } catch {
    out = raw;
  }
  return out.trim();
}

/** Text to speech is not set up for this caller (no server, or the browser voice for the screen). */
export class TtsNotConfigured extends Error {
  readonly code = 'tts_not_configured';
}

/** What a caller may ask for per request: a voice (or an app voice name), the model, the speed and the format. */
export interface SpeakOptions {
  voice?: string;
  model?: string;
  speed?: number;
  format?: 'mp3' | 'wav';
  /** An app with an API token: it has no browser voice, so a configured server is used even in browser mode. */
  app?: boolean;
  /** Speak with the built-in voice (Kokoro) whatever the settings say: the fallback for a cloned voice. */
  builtin?: boolean;
  /** Stops the call (live speech whose client left). */
  signal?: AbortSignal;
}

/** The built-in voice of each HiveBot character, used when its cloned voice can't speak (H24). */
const CHARACTER_VOICES: Record<string, string> = { jev: 'am_puck', jarvis: 'bm_george', ultron: 'am_fenrir', vision: 'bm_fable', ghost: 'am_michael' };

/** An online speech server needs a key; a server on this machine or the LAN usually doesn't. */
const isLocalUrl = (url: string) => /^https?:\/\/(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1|[^./:]+(:\d+)?(\/|$))/i.test(url);

/** Text to speech on the server: returns the audio and its type. */
export async function speak(input: string, userId: string, opts: SpeakOptions = {}): Promise<{ audio: Buffer; type: string; note?: string }> {
  const s = load();
  // A cloned voice ("clone:jarvis", or a Voices-for-apps name that points to one): the voice engine. When it can't
  // speak (no voice yet, engine off), the built-in voice says it instead, and the answer says why.
  const wanted = opts.voice?.trim();
  const pinned = (wanted && s.appVoices?.[wanted.toLowerCase()]) || '';
  // A name with a cloned voice of its own ("jarvis" and clone:jarvis exists) speaks in it by itself, so a voice the
  // Voice trainer builds reaches the apps and robots without a setting; Voices for apps only picks another clone.
  const explicit = (v: string) => isCloneVoice(v) || isPiperVoice(v);
  // V1a/A3: a Piper voice of its own ("jarvis" and piper:jarvis exists) goes first: it runs on the CPU, so the clone
  // engine (GPU) is not loaded for it.
  const ownPiper = !!wanted && !wanted.includes(':') && !explicit(pinned) && piperVoiceExists(wanted);
  const own = !ownPiper && wanted && !isCloneVoice(wanted) && !explicit(pinned) && listClonedVoices().some((v) => v.id.toLowerCase() === `clone:${wanted.toLowerCase()}`);
  const mapped = ownPiper ? `piper:${wanted!.toLowerCase()}` : own ? `clone:${wanted!.toLowerCase()}` : pinned || wanted || s.ttsVoice || '';
  if (isPiperVoice(mapped)) {
    try {
      return await speakPiper(input, mapped, { ...(opts.speed !== undefined && { speed: opts.speed }), format: opts.format === 'mp3' ? 'mp3' : 'wav', ...(opts.signal && { signal: opts.signal }) });
    } catch (err) {
      const why = (err as Error).message;
      if (opts.signal?.aborted || !kokoroAvailable()) throw err;
      logError({ source: 'server', message: `Voice: ${mapped} could not speak, the built-in voice said it`, detail: why.slice(0, 1000) });
      const name = mapped.replace(/^piper:/i, '').toLowerCase();
      const r = await speak(input, userId, { ...opts, voice: CHARACTER_VOICES[name] || CHARACTER_VOICES[(wanted ?? '').toLowerCase()] || 'af_heart', builtin: true });
      return { ...r, note: `${mapped} could not speak (${why.slice(0, 160)}); the built-in voice said it` };
    }
  }
  if (isCloneVoice(mapped)) {
    try {
      // What it said is checked with speech to text (when set up): noises instead of words are made again.
      const check = s.sttUrl ? (wav: Buffer) => transcribe(wav, 'audio/wav', userId) : undefined;
      const out = await speakClone(input, mapped, { ...(opts.speed !== undefined && { speed: opts.speed }), ...(check && { check }) });
      return { audio: out.audio, type: out.type };
    } catch (err) {
      const why = (err as Error).message;
      // H24: say why, so it can be fixed (busy GPU, engine off, timeout).
      const name = mapped.replace(/^clone:/i, '').toLowerCase();
      // The character's Piper voice, when it has one, says it in a voice close to its own.
      if (piperVoiceExists(name))
        try {
          const r = await speakPiper(input, name, { ...(opts.speed !== undefined && { speed: opts.speed }), format: opts.format === 'mp3' ? 'mp3' : 'wav' });
          return { ...r, note: `${mapped} could not speak (${why.slice(0, 160)}); piper:${name} said it` };
        } catch {}
      logError({ source: 'server', message: `Voice: ${mapped} could not speak, the built-in voice said it`, detail: why.slice(0, 1000) });
      if (!kokoroAvailable()) throw err;
      // The character's own built-in voice (jarvis = bm_george…), never an online server without a key.
      const fallback = (pinned && !isCloneVoice(pinned) && pinned) || CHARACTER_VOICES[name] || CHARACTER_VOICES[(wanted ?? '').toLowerCase()] || 'af_heart';
      const r = await speak(input, userId, { ...opts, voice: fallback, builtin: true });
      return { ...r, note: `${mapped} could not speak (${why.slice(0, 160)}); the built-in voice said it` };
    }
  }
  // The built-in voice (Kokoro in this container): chosen in Settings, or for apps when no speech server is set.
  // H24: an online server without a key can only fail (HTTP 401): the built-in voice speaks instead.
  const keyless = !!s.ttsUrl && !isLocalUrl(s.ttsUrl) && !keyFor(s.ttsUrl, s.ttsKey, userId);
  const builtin = kokoroAvailable() && (!!opts.builtin || s.ttsMode === 'builtin' || (!!opts.app && s.ttsMode !== 'server' && !s.ttsUrl) || (keyless && (s.ttsMode === 'server' || !!opts.app)));
  if (!builtin) {
    if (!s.ttsUrl) throw new TtsNotConfigured('Text to speech has no server address (Settings → Voice)');
    if (s.ttsMode !== 'server' && !opts.app) throw new TtsNotConfigured('Text to speech uses the browser voice (Settings → Voice)');
  }
  const asked = opts.voice?.trim();
  // A name from Voices for apps ("jarvis"), else the voice id as given, else the stored voice.
  const mappedVoice = (asked && s.appVoices?.[asked.toLowerCase()]) || asked || s.ttsVoice || (builtin ? 'af_heart' : 'alloy');
  // A character name or a clone id has no Kokoro voice of its own: its built-in one.
  const voice = builtin && (isCloneVoice(mappedVoice) || CHARACTER_VOICES[mappedVoice.toLowerCase()]) ? CHARACTER_VOICES[mappedVoice.replace(/^clone:/i, '').toLowerCase()] ?? 'af_heart' : mappedVoice;
  if (builtin) {
    const base = await ensureKokoro();
    const format = opts.format === 'wav' ? 'wav' : 'mp3';
    const speed = opts.speed !== undefined && Number.isFinite(opts.speed) ? Math.min(4, Math.max(0.25, opts.speed)) : undefined;
    // Its voices are Kokoro's own (am_puck, bm_george…): an OpenAI name like "alloy" becomes the default.
    const id = KOKORO_VOICES.includes(voice) || /^[a-z][fm]_[a-z]+$/.test(voice) ? voice : 'af_heart';
    const res = await call(
      `${base}/audio/speech`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'kokoro', voice: id, input, response_format: format, ...(speed !== undefined && { speed }) }), ...(opts.signal && { signal: opts.signal }) },
      'built-in text-to-speech',
    );
    const audio = Buffer.from(await res.arrayBuffer());
    if (audio.length === 0) throw new Error('The built-in voice sent no audio');
    return { audio, type: res.headers.get('content-type') || (format === 'wav' ? 'audio/wav' : 'audio/mpeg') };
  }
  const format = opts.format === 'wav' ? 'wav' : 'mp3';
  const speed = opts.speed !== undefined && Number.isFinite(opts.speed) ? Math.min(4, Math.max(0.25, opts.speed)) : undefined;
  const apiKey = keyFor(s.ttsUrl!, s.ttsKey, userId);
  const res = await call(
    `${s.ttsUrl}/audio/speech`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(apiKey && { authorization: `Bearer ${apiKey}` }) },
      body: JSON.stringify({ model: opts.model?.trim() || s.ttsModel || 'tts-1', voice, input, response_format: format, ...(speed !== undefined && { speed }) }),
      ...(opts.signal && { signal: opts.signal }),
    },
    'text-to-speech',
  );
  const audio = Buffer.from(await res.arrayBuffer());
  if (audio.length === 0) throw new Error('The text-to-speech server sent no audio');
  return { audio, type: res.headers.get('content-type')?.startsWith('audio/') ? res.headers.get('content-type')! : format === 'wav' ? 'audio/wav' : 'audio/mpeg' };
}

/** Markdown, code and links read badly aloud: plain sentences only. */
export function speakable(md: string): string {
  return md
    .replace(/```[\s\S]*?```/g, ' (code) ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^#+\s*/gm, '')
    .replace(/[*_~>|]+/g, '')
    .replace(/^\s*[-+]\s+/gm, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n+ */g, '\n')
    .trim();
}
