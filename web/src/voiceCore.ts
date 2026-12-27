/**
 * The voice plumbing that the chat microphone (voice.tsx) and the HiveBot page share (R144): can this page use the
 * microphone at all, which recording type this browser makes, plain messages for every failure, and sound that still
 * plays on a phone. No React here, and every browser object can be passed in, so the tests run with fakes.
 *
 * What phones need, in short:
 * - The microphone only works on https:// or localhost. On plain http `navigator.mediaDevices` is missing: then the
 *   phone's own recorder (<input type="file" accept="audio/*" capture>) is the way in.
 * - iPhone Safari records audio/mp4, not webm; an AudioContext starts "suspended" until it is resumed inside a tap;
 *   audio.play() after a network wait is refused unless that same <audio> element was played during a tap.
 * - Android Chrome refuses to play an answer that arrives without a tap, and a quick tap may record nothing at all.
 */

// ---- Can this page record? ----

export type VoiceProblem = 'insecure' | 'unsupported' | 'denied' | 'no-mic' | 'busy' | 'empty' | 'unreadable' | 'no-speech' | 'offline' | 'blocked-sound';

/** One short plain sentence per failure, with what to do. Never a raw error name. */
export const VOICE_MESSAGE: Record<VoiceProblem, string> = {
  insecure: 'The browser only allows the microphone on https. Tap the mic again to record with your phone’s recorder, or open HiveMind over https.',
  unsupported: 'This browser can’t record here. Tap the mic again to record with your phone’s recorder.',
  denied: 'The microphone is blocked for this site. Allow it in the browser’s site settings, or tap the mic again to use your phone’s recorder.',
  'no-mic': 'No microphone was found. Plug one in, or tap the mic again to use your phone’s recorder.',
  busy: 'The microphone is in use by another app or tab. Close that and try again.',
  empty: 'Nothing was recorded. Hold the button while you talk, or tap once to start and once to send.',
  unreadable: 'The server could not read this recording. Record it again, or use another recorder app.',
  'no-speech': 'No speech was heard in the recording. Speak a little louder or closer, and try again.',
  offline: 'Can’t reach the HiveMind server. Check the connection and try again.',
  'blocked-sound': 'The browser held back the sound. Tap “Tap to hear” to play it.',
};

export interface MicEnv {
  isSecureContext?: boolean;
  location?: { hostname: string };
  navigator?: { mediaDevices?: { getUserMedia?: unknown } };
  MediaRecorder?: unknown;
}

const browserEnv = (): MicEnv => (typeof window === 'undefined' ? {} : (window as unknown as MicEnv));
const LOCAL = /^(localhost|127\.\d+\.\d+\.\d+|\[?::1\]?)$/;

/** Whether live recording can work on this page, and if not, why (so the page says it and offers the phone recorder). */
export function micSupport(env: MicEnv = browserEnv()): { ok: true } | { ok: false; problem: 'insecure' | 'unsupported' } {
  const secure = env.isSecureContext ?? LOCAL.test(env.location?.hostname ?? '');
  const gum = typeof env.navigator?.mediaDevices?.getUserMedia === 'function';
  if (gum && typeof env.MediaRecorder === 'function') return { ok: true };
  return { ok: false, problem: secure ? 'unsupported' : 'insecure' };
}

/** What a failed getUserMedia means for the user. */
export function micErrorProblem(err: unknown, env: MicEnv = browserEnv()): VoiceProblem {
  const name = (err as { name?: string } | null)?.name ?? '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') return env.isSecureContext === false ? 'insecure' : 'denied';
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'OverconstrainedError') return 'no-mic';
  if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') return 'busy';
  return 'unsupported';
}

/** A failed microphone (except "in use") is a reason to switch the button to the phone's own recorder. */
export const useRecorderInstead = (p: VoiceProblem) => p !== 'busy';

// ---- Recording ----

/** Recording types in order of preference: webm/opus (Chrome, Firefox, Android), mp4/aac (iPhone Safari), ogg. */
export const RECORD_TYPES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/aac', 'audio/ogg;codecs=opus', 'audio/ogg'];

/** The first type this browser's MediaRecorder can make, or undefined to let it choose. */
export function pickRecordType(MR: { isTypeSupported?: (t: string) => boolean } | undefined): string | undefined {
  if (!MR?.isTypeSupported) return undefined;
  return RECORD_TYPES.find((t) => {
    try {
      return MR.isTypeSupported!(t);
    } catch {
      return false;
    }
  });
}

/** The type to send a finished recording as: what the parts say, else what the recorder said, else webm. */
export function recordingType(parts: { type?: string }[], recorderType?: string, asked?: string): string {
  const t = parts.find((p) => p.type)?.type || recorderType || asked || 'audio/webm';
  return t.split(';')[0].trim();
}

/** Below this many bytes a recording holds no speech (a tap that was too quick, or a recorder that gave nothing). */
export const MIN_RECORDING_BYTES = 500;

const EXT_TYPE: Record<string, string> = {
  m4a: 'audio/mp4',
  mp4: 'audio/mp4',
  aac: 'audio/aac',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  webm: 'audio/webm',
  flac: 'audio/flac',
  amr: 'audio/amr',
  '3gp': 'audio/3gpp',
  '3gpp': 'audio/3gpp',
  caf: 'audio/x-caf',
};

/**
 * The content type to upload a file from the phone's recorder with. Android often gives such a file no type at all;
 * the server reads the real type from the bytes, so an unknown one is sent as audio/x-unknown (never a wrong guess).
 */
export function fileAudioType(f: { name?: string; type?: string }): string {
  if (f.type && /^(audio|video)\//.test(f.type)) return f.type;
  const ext = (f.name ?? '').toLowerCase().split('.').pop() ?? '';
  return EXT_TYPE[ext] ?? 'audio/x-unknown';
}

/** The plain message for a failed upload to /api/voice/transcribe (the server's own text when it has one). */
export function transcribeProblem(status: number, data: { error?: string; code?: string; problemId?: number }): string {
  if (data.code === 'unreadable_audio') return VOICE_MESSAGE.unreadable;
  if (data.code === 'no_speech' || (status === 422 && /no speech/i.test(data.error ?? ''))) return VOICE_MESSAGE['no-speech'];
  const msg = data.error ?? `Speech to text failed (HTTP ${status})`;
  return data.problemId ? `${msg} (problem #${data.problemId})` : msg;
}

// ---- Hold or tap to talk ----

/**
 * One talk button that works both ways: hold it while you talk and let go to send, or tap it once to start and once
 * more to send (a phone's quick tap, or a touch the browser cancelled). Pure state: the page feeds it presses.
 */
export const TAP_MS = 350;
export type TalkAction = 'start' | 'finish' | 'none';
export function talkPress(state: { recording: boolean; latched: boolean }, kind: 'down' | 'up' | 'cancel', heldMs: number): { action: TalkAction; latched: boolean } {
  if (kind === 'down') {
    // A second tap while a tapped recording runs sends it.
    if (state.recording && state.latched) return { action: 'finish', latched: false };
    if (state.recording) return { action: 'none', latched: state.latched };
    return { action: 'start', latched: false };
  }
  if (state.latched) return { action: 'none', latched: true };
  // A quick tap, or a touch the browser took away (scrolling, the long-press menu): keep recording until the next tap.
  if (kind === 'cancel' || heldMs < TAP_MS) return { action: 'none', latched: true };
  return { action: 'finish', latched: false };
}

// ---- Listening for a pause (open conversation) ----

/**
 * Decides from the microphone level when a question starts and ends. A suspended AudioContext reads only zeros, so
 * this would never start: the page must check `contextRunning` first and ask for a tap when it is not.
 */
export function talkDetector(o: { silenceMs: number; maxMs: number; startMs?: number; loud?: number; barge?: number }) {
  const startMs = o.startMs ?? 180;
  // R215: one fixed loudness did not fit every phone (a quiet microphone never started a question). The room's own level
  // is followed, and speech is what stands out above it.
  let floor = 0.008;
  let last: number | null = null;
  const loudAt = (rms: number, now: number, mode: string) => {
    if (o.loud !== undefined) return o.loud;
    const at = Math.min(0.06, Math.max(0.006, floor * 2.5));
    const dt = last === null ? 0 : Math.min(1, Math.max(0, now - last) / 1000);
    last = now;
    // Pure zeros are a microphone that is not running, not a quiet room. The voice itself is no room noise either.
    if (rms > 0 && mode !== 'speaking') {
      if (rms < floor) floor += (rms - floor) * Math.min(1, dt * 4);
      else if (rms <= at) floor += (rms - floor) * Math.min(1, dt / 3);
      else floor *= 1 + 0.12 * dt;
    }
    return at;
  };
  const bargeAt = o.barge ?? 0.08;
  let loudSince: number | null = null;
  let quietSince: number | null = null;
  let startedAt: number | null = null;
  return (rms: number, now: number, mode: string): 'start' | 'finish' | 'barge' | null => {
    const loud = rms > loudAt(rms, now, mode);
    if (mode === 'speaking') return rms > bargeAt ? 'barge' : null;
    if (mode === 'listening') {
      if (!loud) {
        loudSince = null;
        return null;
      }
      loudSince ??= now;
      if (now - loudSince <= startMs) return null;
      startedAt = now;
      quietSince = null;
      return 'start';
    }
    if (mode === 'hearing') {
      startedAt ??= now; // a recording this detector did not start (Enter, a tap) still has a longest time
      if (loud) quietSince = null;
      else quietSince ??= now;
      if ((quietSince !== null && now - quietSince > o.silenceMs) || now - startedAt > o.maxMs) {
        loudSince = quietSince = startedAt = null;
        return 'finish';
      }
    }
    return null;
  };
}

/** The loudness (0..1) of a chunk of samples. */
export const rmsOf = (buf: ArrayLike<number>) => {
  let n = 0;
  for (let i = 0; i < buf.length; i++) n += buf[i] * buf[i];
  return buf.length ? Math.sqrt(n / buf.length) : 0;
};

// ---- Sound that plays on a phone ----

type AC = typeof AudioContext;
const ctxClass = (): AC | undefined =>
  typeof window === 'undefined' ? undefined : window.AudioContext || (window as unknown as { webkitAudioContext?: AC }).webkitAudioContext;

let sharedCtx: AudioContext | null = null;

/** One AudioContext for the page, created (and resumed) during the first tap; iPhone keeps it suspended otherwise. */
export function audioContext(make: AC | undefined = ctxClass()): AudioContext | null {
  if (sharedCtx?.state === 'closed') sharedCtx = null;
  if (!sharedCtx && make) {
    try {
      sharedCtx = new make();
    } catch {
      return null;
    }
  }
  if (sharedCtx?.state === 'suspended') void sharedCtx.resume().catch(() => {});
  return sharedCtx;
}

/** Tries to resume a context; true when it runs. False = the page must ask for a tap ("Tap to start listening"). */
export async function contextRunning(ctx: { state: string; resume: () => Promise<void> } | null, waitMs = 300): Promise<boolean> {
  if (!ctx) return false;
  if (ctx.state === 'running') return true;
  await Promise.race([ctx.resume().catch(() => {}), new Promise((r) => setTimeout(r, waitMs))]);
  return ctx.state === 'running';
}

// A very short silent WAV: played on the shared <audio> element during a tap, it "unlocks" that element for later play().
const SILENT_WAV = 'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQQAAACAgICA';

export interface PlayerLike {
  src: string;
  muted: boolean;
  play: () => Promise<void>;
  pause: () => void;
  onended: (() => void) | null;
  onerror: (() => void) | null;
  currentTime: number;
  setAttribute?: (k: string, v: string) => void;
}
let sharedPlayer: PlayerLike | null = null;
let makePlayer: () => PlayerLike | null = () => (typeof Audio === 'undefined' ? null : (new Audio() as unknown as PlayerLike));

/** For tests: use a fake <audio> element and forget the shared one. */
export function setPlayerFactory(f: () => PlayerLike | null) {
  makePlayer = f;
  sharedPlayer = null;
  sharedCtx = null;
}

function player(): PlayerLike | null {
  if (!sharedPlayer) {
    sharedPlayer = makePlayer();
    sharedPlayer?.setAttribute?.('playsinline', '');
  }
  return sharedPlayer;
}

let playingNow = false;

/**
 * Call at the very start of a tap (before any await): resumes the shared AudioContext, plays a moment of silence on
 * the shared <audio> element so a later answer may play, and wakes the browser voice. Safe to call on every tap.
 */
export function unlockAudio(): void {
  audioContext();
  const p = player();
  if (p && !playingNow) {
    try {
      p.muted = true;
      p.src = SILENT_WAV;
      void p.play().then(
        () => {
          if (playingNow) return;
          p.pause();
          p.muted = false;
        },
        () => void (p.muted = false),
      );
    } catch {}
  }
  try {
    if (typeof speechSynthesis !== 'undefined' && !speechSynthesis.speaking) {
      const u = new SpeechSynthesisUtterance('');
      u.volume = 0;
      speechSynthesis.speak(u);
    }
  } catch {}
}

export type PlayEnd = 'ended' | 'error' | 'stopped';
export interface Playing {
  /** Resolves when the sound is over (or stopped, or could not be played). */
  done: Promise<PlayEnd>;
  /** True when the browser refused to start it: show a "Tap to hear" button that calls retry() inside the tap. */
  blocked: boolean;
  retry: () => Promise<boolean>;
  stop: () => void;
  /** Seconds played so far (for a level meter). */
  position: () => number;
}

let current: Playing | null = null;

/**
 * Plays audio from a URL on the shared, unlocked <audio> element (one sound at a time: a new one stops the last).
 * Never fails silently: a refused play() comes back as `blocked` (with retry for a tap), a broken file as 'error'.
 */
export async function playUrl(url: string): Promise<Playing> {
  current?.stop();
  const a = player();
  if (!a) return { done: Promise.resolve('error'), blocked: false, retry: async () => false, stop() {}, position: () => 0 };
  let finish!: (e: PlayEnd) => void;
  let over = false;
  const done = new Promise<PlayEnd>((r) => (finish = r));
  const end = (e: PlayEnd) => {
    if (over) return;
    over = true;
    playingNow = false;
    a.onended = null;
    a.onerror = null;
    if (current === out) current = null;
    finish(e);
  };
  playingNow = true;
  a.muted = false;
  a.src = url;
  a.onended = () => end('ended');
  a.onerror = () => end('error');
  const tryPlay = async (): Promise<'ok' | 'blocked' | 'error'> => {
    try {
      await a.play();
      return 'ok';
    } catch (err) {
      return (err as { name?: string })?.name === 'NotAllowedError' ? 'blocked' : 'error';
    }
  };
  const out: Playing = {
    done,
    blocked: false,
    retry: async () => {
      if (over) return false;
      const r = await tryPlay();
      if (r === 'ok') out.blocked = false;
      else if (r === 'error') end('error');
      return r === 'ok';
    },
    stop: () => {
      if (over) return;
      try {
        a.pause();
      } catch {}
      end('stopped');
    },
    position: () => a.currentTime || 0,
  };
  current = out;
  const first = await tryPlay();
  if (first === 'error') end('error');
  out.blocked = first === 'blocked';
  return out;
}

/** The loudness over time of decoded audio, one value (0..1) per `stepMs`: a level meter that needs no live routing. */
export function levelEnvelope(samples: ArrayLike<number>, rate: number, stepMs = 50): number[] {
  const step = Math.max(1, Math.round((rate * stepMs) / 1000));
  const out: number[] = [];
  for (let i = 0; i < samples.length; i += step) {
    let n = 0;
    const end = Math.min(samples.length, i + step);
    for (let j = i; j < end; j++) n += samples[j] * samples[j];
    out.push(Math.min(1, Math.sqrt(n / (end - i)) * 4));
  }
  return out;
}

/** Decodes audio for its level meter; [] when the browser can't (the sound still plays, just without the meter). */
export async function envelopeOf(audio: Blob, stepMs = 50): Promise<number[]> {
  try {
    if (typeof OfflineAudioContext === 'undefined') return [];
    const buf = await new OfflineAudioContext(1, 1, 44100).decodeAudioData(await audio.arrayBuffer());
    return levelEnvelope(buf.getChannelData(0), buf.sampleRate, stepMs);
  } catch {
    return [];
  }
}
