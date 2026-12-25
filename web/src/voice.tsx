import type { VoiceSettings } from '@hivemind/shared';
import { useEffect, useRef, useState } from 'react';
import { api } from './api';
import { reportProblem, toast } from './notify';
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

/** Markdown, code and links read badly aloud. */
export function speakable(md: string): string {
  return md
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

let current: { stop: () => void } | null = null;

/** Reads text aloud with the browser voice or the text-to-speech server; resolves when done. */
export async function speak(text: string, voice: VoiceSettings | null, onEnd?: () => void): Promise<void> {
  current?.stop();
  const say = speakable(text);
  if (!say) return;
  if (voice?.ttsMode === 'server' || voice?.ttsMode === 'builtin') {
    const res = await fetch('/api/voice/speak', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: say }) }).catch(() => null);
    if (!res) throw new Error("Can't reach the HiveMind server");
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.problemId ? `${data.error} (problem #${data.problemId})` : (data.error ?? `HTTP ${res.status}`));
    }
    const url = URL.createObjectURL(await res.blob());
    // The shared <audio> element that the last tap unlocked: a new Audio() here, after the wait, stays mute on a phone.
    const p = await playUrl(url);
    const stop = () => p.stop();
    current = { stop };
    if (p.blocked) setBlocked(p);
    void p.done.then((end) => {
      URL.revokeObjectURL(url);
      if (current?.stop === stop) current = null;
      if (blockedPlay === p) setBlocked(null);
      if (end === 'error') toast('This browser could not play the audio from the text-to-speech server');
      onEnd?.();
    });
    return;
  }
  if (!('speechSynthesis' in window)) throw new Error('This browser has no built-in voice. Choose a text-to-speech server in Settings → Voice.');
  const u = new SpeechSynthesisUtterance(say);
  u.lang = document.documentElement.lang || navigator.language;
  const stop = () => {
    speechSynthesis.cancel();
    onEnd?.();
  };
  current = { stop };
  u.onend = () => {
    if (current?.stop === stop) current = null;
    onEnd?.();
  };
  u.onerror = (e) => {
    if (e.error === 'not-allowed') toast('The browser held back the voice. Tap 🔊 Read aloud to hear it.', 'info');
    else if (e.error !== 'canceled' && e.error !== 'interrupted') toast(`The browser voice failed (${e.error}). Try again, or choose a text-to-speech server in Settings → Voice.`);
    onEnd?.();
  };
  speechSynthesis.cancel();
  speechSynthesis.speak(u);
}

export const stopSpeaking = () => current?.stop();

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
export function SpeakButton({ text, className = '' }: { text: string; className?: string }) {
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
          await speak(text, voice, () => setOn(false));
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
