import type { VoiceSettings } from '@hivemind/shared';
import { useEffect, useRef, useState } from 'react';
import { api } from './api';
import { reportProblem, toast } from './notify';
import { SpeechQueue, type PieceSound, type SpeechState } from './chat/talk/speechQueue';
import {
  fileAudioType,
  micErrorProblem,
  micSupport,
  MIN_RECORDING_BYTES,
  pickRecordType,
  playUrl,
  recordingType,
  transcribeProblem,
  unlockAudio,
  useRecorderInstead,
  VOICE_MESSAGE,
  type Playing,
} from './voiceCore';

// ---- Settings, shared by every mic and speak button ----

let cached: Promise<VoiceSettings | null> | null = null;
const listeners = new Set<(s: VoiceSettings | null) => void>();

export function loadVoice(fresh = false): Promise<VoiceSettings | null> {
  if (!cached || fresh) {
    cached = api<VoiceSettings>('/api/settings/voice', { quiet: true }).catch(() => null);
    cached.then((s) => listeners.forEach((l) => l(s)));
  }
  return cached;
}

export function useVoice(): VoiceSettings | null {
  const [s, setS] = useState<VoiceSettings | null>(null);
  useEffect(() => {
    listeners.add(setS);
    loadVoice().then(setS);
    return () => void listeners.delete(setS);
  }, []);
  return s;
}

// ---- Speech to text ----

/**
 * Decodes a recording and re-encodes it as a 16 kHz mono 16-bit WAV — what the built-in whisper.cpp engine needs, and
 * what every speech server also accepts. Done in the browser so the server needs no ffmpeg. Returns null if the
 * browser can't decode this audio (then the original is sent as-is).
 */
export async function toWav16k(audio: Blob): Promise<Blob | null> {
  try {
    if (typeof OfflineAudioContext === 'undefined') return null;
    const buf = await audio.arrayBuffer();
    // An offline context decodes without a tap and without using up one of the few live contexts a phone allows.
    const decoded = await new OfflineAudioContext(1, 1, 44100).decodeAudioData(buf);
    const rate = 16000;
    const frames = Math.ceil(decoded.duration * rate);
    const off = new OfflineAudioContext(1, frames, rate);
    const src = off.createBufferSource();
    src.buffer = decoded;
    src.connect(off.destination);
    src.start();
    const out = await off.startRendering();
    const pcm = out.getChannelData(0);
    // 16-bit PCM WAV: 44-byte header + samples.
    const ab = new ArrayBuffer(44 + pcm.length * 2);
    const dv = new DataView(ab);
    const str = (o: number, s: string) => [...s].forEach((c, i) => dv.setUint8(o + i, c.charCodeAt(0)));
    str(0, 'RIFF');
    dv.setUint32(4, 36 + pcm.length * 2, true);
    str(8, 'WAVE');
    str(12, 'fmt ');
    dv.setUint32(16, 16, true);
    dv.setUint16(20, 1, true);
    dv.setUint16(22, 1, true);
    dv.setUint32(24, rate, true);
    dv.setUint32(28, rate * 2, true);
    dv.setUint16(32, 2, true);
    dv.setUint16(34, 16, true);
    str(36, 'data');
    dv.setUint32(40, pcm.length * 2, true);
    for (let i = 0; i < pcm.length; i++) {
      const s = Math.max(-1, Math.min(1, pcm[i]));
      dv.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }
    return new Blob([ab], { type: 'audio/wav' });
  } catch {
    return null;
  }
}

/** Sends a recording to the server and returns the text. Shows a toast and throws on failure. */
export async function transcribe(audio: Blob): Promise<string> {
  // Convert to 16 kHz mono WAV first (for the built-in engine); send the original if the browser can't decode it.
  const wav = await toWav16k(audio);
  // A file from a phone's recorder often has no type: name it by its extension, or let the server read the bytes.
  const body = wav ?? audio;
  const type = wav ? 'audio/wav' : fileAudioType(audio as Blob & { name?: string });
  let res: Response;
  try {
    res = await fetch('/api/voice/transcribe', { method: 'POST', headers: { 'content-type': type }, body });
  } catch {
    toast(VOICE_MESSAGE.offline);
    throw new Error('offline');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = transcribeProblem(res.status, data);
    toast(msg, res.status === 422 ? 'info' : undefined);
    throw new Error(msg);
  }
  return data.text as string;
}

const MAX_SECONDS = 60;
type MicState = 'idle' | 'recording' | 'busy';

/**
 * Click to record, click again to stop; the text goes to onText.
 * Without microphone access (plain http on a LAN address) it falls back to picking or recording an audio file.
 */
export function MicButton({ onText, disabled, className = '', size = 'md' }: { onText: (text: string) => void; disabled?: boolean; className?: string; size?: 'sm' | 'md' }) {
  const voice = useVoice();
  const [state, setState] = useState<MicState>('idle');
  // Once live microphone access is blocked (plain http, a refused permission, or an iOS home-screen app that can't reach
  // the mic), fall back to the phone's own voice recorder: the next tap opens the file input instead of getUserMedia.
  const [needFile, setNeedFile] = useState(false);
  const [secs, setSecs] = useState(0);
  const rec = useRef<MediaRecorder | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const timer = useRef<ReturnType<typeof setInterval>>(undefined);

  useEffect(() => () => {
    clearInterval(timer.current);
    rec.current?.stream.getTracks().forEach((t) => t.stop());
  }, []);

  const handle = async (audio: Blob) => {
    setState('busy');
    try {
      const text = await transcribe(audio);
      onText(text);
    } catch {
    } finally {
      setState('idle');
    }
  };

  const start = async () => {
    if (!voice?.sttReady) return toast('Speech to text is not set up yet: Settings → Voice', 'info');
    const can = micSupport();
    if (!can.ok) {
      // Browsers only allow the microphone on https:// or localhost; a phone can still record an audio file. This runs
      // inside the tap (no await yet), so the phone's recorder opens straight away.
      setNeedFile(true);
      toast(VOICE_MESSAGE[can.problem], 'info');
      return file.current?.click();
    }
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      // On a phone the microphone is often refused even over https (permission denied, or an installed home-screen app
      // that can't reach it). Switch this button to the phone's own voice recorder so the user can still dictate.
      const problem = micErrorProblem(err);
      toast(VOICE_MESSAGE[problem], 'info');
      if (useRecorderInstead(problem)) setNeedFile(true);
      if (problem === 'unsupported') reportProblem(`Microphone error: ${(err as Error).name}: ${(err as Error).message}`, (err as Error).stack);
      return;
    }
    const type = pickRecordType(MediaRecorder);
    let r: MediaRecorder;
    try {
      r = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
    } catch {
      r = new MediaRecorder(stream);
    }
    const parts: Blob[] = [];
    r.ondataavailable = (e) => e.data.size && parts.push(e.data);
    r.onerror = (e) => {
      const msg = `Recording failed: ${(e as ErrorEvent).message ?? 'unknown error'}`;
      toast('The recording stopped by itself. Try again.');
      reportProblem(msg);
    };
    r.onstop = () => {
      clearInterval(timer.current);
      stream.getTracks().forEach((t) => t.stop());
      rec.current = null;
      const blob = new Blob(parts, { type: recordingType(parts, r.mimeType, type) });
      if (blob.size < MIN_RECORDING_BYTES) {
        setState('idle');
        return toast(VOICE_MESSAGE.empty, 'info');
      }
      handle(blob);
    };
    rec.current = r;
    r.start(250);
    setSecs(0);
    setState('recording');
    const t0 = Date.now();
    timer.current = setInterval(() => {
      const s = Math.floor((Date.now() - t0) / 1000);
      setSecs(s);
      if (s >= MAX_SECONDS) r.state === 'recording' && r.stop();
    }, 250);
  };

  const click = () => {
    if (state === 'recording') return rec.current?.state === 'recording' && rec.current.stop();
    if (state !== 'idle') return;
    // This tap may be the only one before an answer is read aloud: let the phone play sound from now on.
    unlockAudio();
    // Live mic blocked earlier: this tap is a real user gesture, so the file-capture recorder opens reliably.
    if (needFile) return file.current?.click();
    start();
  };

  // A finger needs more room than a mouse: the small button grows on a touch screen only.
  const dim = size === 'sm' ? 'h-7 min-w-7 text-xs pointer-coarse:h-10 pointer-coarse:min-w-10' : 'h-12 min-w-12';
  return (
    <>
      <button
        type="button"
        disabled={disabled || state === 'busy'}
        onClick={click}
        title={state === 'recording' ? 'Stop and use what you said' : needFile ? 'Record a voice clip with your phone' : voice?.sttReady ? 'Speak your question' : 'Speech to text: set it up in Settings → Voice'}
        aria-label={state === 'recording' ? 'Stop recording' : 'Speak'}
        onContextMenu={(e) => e.preventDefault()}
        style={{ WebkitTouchCallout: 'none' }}
        className={`nodrag relative inline-flex shrink-0 touch-manipulation select-none items-center justify-center gap-1 rounded-md border px-2 transition ${dim} ${
          state === 'recording' ? 'hm-breathe border-red-500 bg-red-500/20 text-red-200' : 'border-[#30363d] bg-[#161b22] text-slate-300 hover:border-indigo-500 hover:text-white'
        } ${voice && !voice.sttReady ? 'opacity-60' : ''} ${className}`}
      >
        {state === 'busy' ? <span className="animate-pulse">…</span> : <MicIcon />}
        {state === 'recording' && <span className="text-xs tabular-nums">{secs}s</span>}
      </button>
      <input
        ref={file}
        type="file"
        accept="audio/*"
        capture
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (f) handle(f);
        }}
      />
    </>
  );
}

const MicIcon = () => (
  <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <rect x="9" y="3" width="6" height="11" rx="3" />
    <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
  </svg>
);

// ---- Text to speech ----

/** Markdown, code and links read badly aloud. skipCode (R184): code blocks, tables and bare links are left out in words. */
export function speakable(md: string, o: { skipCode?: boolean } = {}): string {
  const base = o.skipCode
    ? md
        .replace(/```[\s\S]*?(```|$)/g, ' ')
        .split('\n')
        .filter((l) => !/^\s*\|/.test(l))
        .join('\n')
        .replace(/\bhttps?:\/\/\S+/gi, ' ')
    : md;
  return base
    .replace(/```[\s\S]*?```/g, ' (code) ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    // R155: "> [!WARNING]" is read as "Warning:", a task "- [x]" without its box.
    .replace(/^(\s*>\s*)\[!(note|tip|important|warning|caution)\][^\S\n]*/gim, (_, q: string, t: string) => `${q}${t[0].toUpperCase()}${t.slice(1).toLowerCase()}: `)
    .replace(/^(\s*[-*+]\s+)\[[ xX]\]\s+/gm, '$1')
    .replace(/^#+\s*/gm, '')
    .replace(/[*_~>|]+/g, '')
    .replace(/^\s*[-+]\s+/gm, '')
    .trim()
    .slice(0, 4096);
}

// R184: every read-aloud goes through one queue, piece by piece (sound within ~2 s for a long answer, one voice at a
// time): the 🔊 button, reading answers while they are written, the agent's read_aloud tool and conversation mode.

/** One piece from the text-to-speech server: fetched now, played when its turn comes. */
async function serverPiece(text: string, voiceId: string | undefined, signal: AbortSignal): Promise<() => Promise<PieceSound>> {
  const res = await fetch('/api/voice/speak', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text, ...(voiceId && { voice: voiceId }) }), signal }).catch((e: Error) => {
    if (e.name === 'AbortError') throw e;
    return null;
  });
  if (!res) throw new Error("Can't reach the HiveMind server");
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.problemId ? `${data.error} (problem #${data.problemId})` : (data.error ?? `HTTP ${res.status}`));
  }
  const blob = await res.blob();
  return async () => {
    const url = URL.createObjectURL(blob);
    // The shared <audio> element that the last tap unlocked: a new Audio() here, after the wait, stays mute on a phone.
    const p = await playUrl(url);
    if (p.blocked) setBlocked(p);
    const done = p.done.then((end) => {
      URL.revokeObjectURL(url);
      if (blockedPlay === p) setBlocked(null);
      if (end === 'error') toast('This browser could not play the audio from the text-to-speech server');
    });
    return { done, stop: () => p.stop() };
  };
}

/** One piece in the browser's own voice. */
function browserPiece(text: string): () => Promise<PieceSound> {
  return async () => {
    if (!('speechSynthesis' in window)) throw new Error('This browser has no built-in voice. Choose a text-to-speech server in Settings → Voice.');
    const u = new SpeechSynthesisUtterance(text);
    u.lang = document.documentElement.lang || navigator.language;
    let stopped = false;
    const done = new Promise<void>((resolve) => {
      u.onend = () => resolve();
      u.onerror = (e) => {
        if (e.error === 'not-allowed') toast('The browser held back the voice. Tap 🔊 Read aloud to hear it.', 'info');
        else if (!stopped && e.error !== 'canceled' && e.error !== 'interrupted') toast(`The browser voice failed (${e.error}). Try again, or choose a text-to-speech server in Settings → Voice.`);
        resolve();
      };
    });
    speechSynthesis.speak(u);
    return {
      done,
      stop: () => {
        stopped = true;
        speechSynthesis.cancel();
      },
    };
  };
}

/** The page's one speech queue. */
export const speech = new SpeechQueue({
  clean: (piece) => speakable(piece, { skipCode: true }),
  prepare: async (text, voiceId, signal) => {
    const v = await loadVoice();
    if (v?.ttsMode === 'server' || v?.ttsMode === 'builtin') return serverPiece(text, voiceId, signal);
    return browserPiece(text);
  },
  onError: (e) => toast(`Could not read aloud: ${e.message}`),
});

/** 'speaking' while the queue reads something. */
export function useSpeechState(): SpeechState {
  const [s, setS] = useState<SpeechState>(speech.state);
  useEffect(() => speech.subscribe(setS), []);
  return s;
}

/**
 * Reads text aloud with the browser voice or the text-to-speech server, in pieces. Resolves when it has started;
 * onEnd runs when it is over or stopped. voiceId: a voice from /api/voice/voices (the chat's choice).
 */
export async function speak(text: string, _voice: VoiceSettings | null, onEnd?: () => void, voiceId?: string): Promise<void> {
  const say = speakable(text, { skipCode: true });
  if (!say) {
    onEnd?.();
    return;
  }
  speech.voice = voiceId;
  speech.say(text, onEnd);
}

export const stopSpeaking = () => speech.stop();

// ---- The chat's voice (R184): a voice from /api/voice/voices, remembered per user in this browser ----

let meId: Promise<string> | null = null;
const userKey = () => (meId ??= api<{ id?: string }>('/api/auth/me', { quiet: true }).then((m) => m.id ?? 'me', () => 'me'));
const voiceListeners = new Set<(v: string) => void>();
let chosenVoice: string | null = null;

/** The chosen voice id ('' = the default from Settings → Voice). */
export async function loadChatVoice(): Promise<string> {
  if (chosenVoice !== null) return chosenVoice;
  const id = await userKey();
  try {
    chosenVoice = localStorage.getItem(`hm.chatVoice.${id}`) ?? '';
  } catch {
    chosenVoice = '';
  }
  return chosenVoice;
}

export async function saveChatVoice(v: string) {
  chosenVoice = v;
  voiceListeners.forEach((l) => l(v));
  const id = await userKey();
  try {
    localStorage.setItem(`hm.chatVoice.${id}`, v);
  } catch {
    /* a convenience only */
  }
}

export function useChatVoice(): [string, (v: string) => void] {
  const [v, setV] = useState(chosenVoice ?? '');
  useEffect(() => {
    voiceListeners.add(setV);
    void loadChatVoice().then(setV);
    return () => void voiceListeners.delete(setV);
  }, []);
  return [v, (x: string) => void saveChatVoice(x)];
}

// ---- An answer the browser would not play yet (no tap since the page opened): one "Tap to hear" ----

let blockedPlay: Playing | null = null;
const blockedListeners = new Set<(p: Playing | null) => void>();
function setBlocked(p: Playing | null) {
  blockedPlay = p;
  blockedListeners.forEach((l) => l(p));
}

/** The answer that waits for a tap, if any. */
export function useBlockedSound(): Playing | null {
  const [p, setP] = useState(blockedPlay);
  useEffect(() => {
    blockedListeners.add(setP);
    setP(blockedPlay);
    return () => void blockedListeners.delete(setP);
  }, []);
  return p;
}

/** Plays the waiting answer; must be called from the tap itself. */
export async function playBlocked(): Promise<void> {
  const p = blockedPlay;
  if (!p) return;
  unlockAudio();
  if (await p.retry()) setBlocked(null);
  else toast('The sound still would not play. Check that the phone is not on silent, and tap again.', 'info');
}

/** A big "Tap to hear" button, shown only while an answer waits because the browser held the sound back. */
export function TapToHear({ className = '' }: { className?: string }) {
  const p = useBlockedSound();
  if (!p) return null;
  return (
    <button type="button" className={`btn min-h-12 touch-manipulation select-none px-6 ${className}`} onClick={() => void playBlocked()}>
      ▶ Tap to hear the answer
    </button>
  );
}

/** 🔊 on answers: read aloud, click again to stop. */
export function SpeakButton({ text, className = '', voiceId }: { text: string; className?: string; /** R184: a voice from /api/voice/voices ('' / undefined = the default). */ voiceId?: string }) {
  const voice = useVoice();
  const [on, setOn] = useState(false);
  const waiting = !!useBlockedSound();
  useEffect(() => () => void (on && stopSpeaking()), []);
  return (
    <button
      type="button"
      className={`btn-ghost px-2 py-0.5 text-xs pointer-coarse:min-h-10 pointer-coarse:px-3 ${on ? 'border-indigo-500 text-indigo-200' : ''} ${className}`}
      title={on ? 'Stop reading' : 'Read the answer aloud'}
      onClick={async () => {
        // The answer waits for this very tap (the browser held it back): play it now.
        if (on && blockedPlay) return playBlocked();
        if (on) return stopSpeaking();
        unlockAudio(); // in the tap, before the voice is fetched: the phone may play it when it arrives
        setOn(true);
        try {
          await speak(text, voice, () => setOn(false), voiceId || undefined);
        } catch (err) {
          setOn(false);
          toast(`Could not read aloud: ${(err as Error).message}`);
        }
      }}
    >
      {on && waiting ? '▶ Tap to hear' : on ? '■ Stop' : '🔊 Read aloud'}
    </button>
  );
}
