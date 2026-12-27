// R184: conversation mode, a full view over the chat. It listens, hears the pause, writes down what you said, sends it
// into this chat (same turn, so tools and history work), reads the answer while it is written and listens again.
// Talk through the voice to stop it. The text stays in the chat underneath.
import { useEffect, useRef, useState } from 'react';
import { reportProblem } from '../../notify';
import { speech, transcribe, useVoice } from '../../voice';
import { audioContext, contextRunning, micErrorProblem, micSupport, MIN_RECORDING_BYTES, pickRecordType, recordingType, rmsOf, unlockAudio, VOICE_MESSAGE } from '../../voiceCore';
import { TalkLoop, type TalkState } from './talkLoop';

const LABEL: Record<TalkState, string> = {
  listening: 'Listening…',
  hearing: 'Hearing you…',
  transcribing: 'Writing down what you said…',
  thinking: 'Thinking…',
  speaking: 'Speaking — talk to interrupt',
  muted: 'Muted',
  ended: 'Ended',
};

/** Why conversation mode can't start here, in one plain sentence (undefined: it can). */
export function talkProblem(o: { sttReady?: boolean; mic: ReturnType<typeof micSupport> }): string | undefined {
  if (o.sttReady === false) return 'Speech to text is not set up yet. An admin can set it up in Settings → Voice.';
  if (!o.mic.ok) return o.mic.problem === 'insecure' ? 'The browser only allows the microphone on https. Open HiveMind over https to talk with it.' : 'This browser can’t listen to the microphone here. Try Chrome, Edge, Firefox or Safari.';
  return undefined;
}

export function TalkView({ onSend, answering, answer, onClose }: { onSend: (text: string) => void; answering: boolean; /** The answer being written (shown short). */ answer: string; onClose: () => void }) {
  const voice = useVoice();
  const [state, setState] = useState<TalkState>('listening');
  const [problem, setProblem] = useState<string>();
  const [heard, setHeard] = useState('');
  const [level, setLevel] = useState(0);
  const [needTap, setNeedTap] = useState(false);
  const answeringRef = useRef(answering);
  answeringRef.current = answering;
  const sendRef = useRef(onSend);
  sendRef.current = onSend;
  const loopRef = useRef<TalkLoop | null>(null);
  const startedRef = useRef(false);
  const [noSound, setNoSound] = useState(false);

  const start = async () => {
    if (startedRef.current) return;
    const why = talkProblem({ sttReady: voice?.sttReady, mic: micSupport() });
    if (why) return setProblem(why);
    startedRef.current = true;
    let stream: MediaStream;
    try {
      // Echo cancellation keeps the voice's own sound out of the microphone (so it does not interrupt itself).
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    } catch (err) {
      startedRef.current = false;
      const p = micErrorProblem(err);
      return setProblem(p === 'denied' ? 'The microphone is blocked for this site. Allow it in the browser’s site settings and try again.' : VOICE_MESSAGE[p]);
    }
    const ctx = audioContext();
    if (!ctx || !(await contextRunning(ctx))) {
      // A phone keeps sound asleep until a tap: ask for one.
      stream.getTracks().forEach((t) => t.stop());
      startedRef.current = false;
      return setNeedTap(true);
    }
    setNeedTap(false);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    const src = ctx.createMediaStreamSource(stream);
    src.connect(analyser);
    const buf = new Float32Array(analyser.fftSize);
    const type = pickRecordType(typeof MediaRecorder === 'undefined' ? undefined : MediaRecorder);
    let rec: MediaRecorder | null = null;
    let parts: Blob[] = [];
    const lock = await (navigator as Navigator & { wakeLock?: { request: (t: 'screen') => Promise<{ release: () => Promise<void> }> } }).wakeLock?.request('screen').catch(() => undefined);
    const loop = new TalkLoop({
      level: () => {
        analyser.getFloatTimeDomainData(buf);
        return rmsOf(buf);
      },
      startRecording: () => {
        parts = [];
        try {
          rec = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
        } catch {
          rec = new MediaRecorder(stream);
        }
        rec.ondataavailable = (e) => {
          if (e.data.size) parts.push(e.data);
        };
        rec.start(250);
      },
      stopRecording: () =>
        new Promise<Blob | null>((resolve) => {
          const r = rec;
          rec = null;
          if (!r || r.state === 'inactive') return resolve(null);
          r.onstop = () => {
            const blob = new Blob(parts, { type: recordingType(parts, r.mimeType, type) });
            resolve(blob.size < MIN_RECORDING_BYTES ? null : blob);
          };
          r.stop();
        }),
      transcribe: (b) => transcribe(b),
      send: (t) => sendRef.current(t),
      speaking: () => speech.state === 'speaking',
      stopSpeaking: () => speech.stop(),
      answering: () => answeringRef.current,
      now: () => Date.now(),
      onState: setState,
      onHeard: setHeard,
    });
    loopRef.current = loop;
    let n = 0;
    // R215: allowed, but not one sample of sound comes in (another app holds it, or the phone blocks the browser).
    // Only until the first sound: a phone's noise filter also gives pure silence between two sentences.
    let silentSince = Date.now();
    let told = false;
    let heardSound = false;
    const timer = setInterval(() => {
      loop.tick();
      const now = Date.now();
      if (rmsOf(buf) > 0.0002) heardSound = true;
      if (loop.state === 'muted' || heardSound) {
        silentSince = now;
        if (told) setNoSound(false);
        told = false;
      } else if (!told && now - silentSince > 6000) {
        told = true;
        setNoSound(true);
        reportProblem(`Microphone allowed but silent for 6 s (sound: ${ctx.state}, track: ${stream.getAudioTracks().map((t) => `${t.readyState}${t.muted ? ', muted' : ''}`).join() || 'none'}, ${navigator.userAgent})`);
      }
      if (++n % 3 === 0) setLevel(Math.min(1, rmsOf(buf) * 8));
    }, 50);
    cleanup.current = () => {
      clearInterval(timer);
      loop.end();
      try {
        src.disconnect();
      } catch {
        /* already gone */
      }
      stream.getTracks().forEach((t) => t.stop());
      void lock?.release().catch(() => undefined);
    };
  };
  const cleanup = useRef<() => void>(() => undefined);

  // Starts once the voice settings are known (or after 2 s without them); stops everything when the view closes.
  const loaded = voice !== null;
  useEffect(() => {
    if (loaded) void start();
    const t = loaded ? undefined : setTimeout(() => void start(), 2000);
    return () => {
      if (t) clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded]);
  useEffect(
    () => () => {
      cleanup.current();
    },
    [],
  );

  const close = () => {
    cleanup.current();
    onClose();
  };
  const muted = state === 'muted';
  const short = answer.length > 400 ? `…${answer.slice(-400)}` : answer;
  return (
    <div className="fixed inset-0 z-50 flex flex-col items-center justify-between gap-4 bg-[#0d1117]/95 px-4 py-6 max-md:pb-[calc(var(--hm-bar)+1rem)] text-slate-100" role="dialog" aria-label="Conversation mode">
      <div className="w-full max-w-xl text-center text-xs text-slate-400">Conversation — speak, pause, and it answers out loud. Everything stays in this chat.</div>
      <div className="flex flex-col items-center gap-4">
        <button
          type="button"
          aria-label={state === 'hearing' ? 'Send what I said' : 'Talk'}
          disabled={!!problem || needTap}
          onClick={() => {
            unlockAudio();
            loopRef.current?.tap();
          }}
          className={`flex touch-manipulation h-36 w-36 items-center justify-center rounded-full border-4 transition-all ${state === 'speaking' ? 'border-indigo-400 bg-indigo-500/20' : state === 'hearing' ? 'border-emerald-400 bg-emerald-500/20' : state === 'thinking' || state === 'transcribing' ? 'hm-breathe border-amber-400 bg-amber-500/10' : muted ? 'border-slate-600 bg-slate-800' : 'border-slate-500 bg-[#161b22]'}`}
          style={{ boxShadow: state === 'hearing' || state === 'listening' ? `0 0 0 ${Math.round(level * 24)}px rgba(52,211,153,0.25)` : undefined }}
        >
          <span className="text-4xl" aria-hidden>{state === 'speaking' ? '🔊' : state === 'thinking' || state === 'transcribing' ? '…' : muted ? '🔇' : '🎙'}</span>
        </button>
        <div className="text-lg font-medium" aria-live="polite">
          {problem ? 'Can’t listen' : needTap ? 'Tap to start' : LABEL[state]}
        </div>
        {!problem && !needTap && (state === 'listening' || state === 'hearing') && <div className="text-center text-sm text-slate-400">{state === 'hearing' ? 'Pause, or tap the circle to send.' : 'Just talk, or tap the circle first.'}</div>}
        {noSound && !problem && <div className="max-w-md text-center text-sm text-amber-300">No sound has come in from this microphone yet. If you are talking: close other apps that use it (a call, a recorder), check that your phone lets this browser use the microphone, then end and open this again.</div>}
        {problem && <div className="max-w-md text-center text-sm text-amber-300">{problem}</div>}
        {needTap && (
          <button
            type="button"
            className="btn min-h-12 px-6"
            onClick={() => {
              unlockAudio();
              void start();
            }}
          >
            Tap to start listening
          </button>
        )}
        {heard && <div className="max-w-xl text-center text-sm text-slate-300">You: “{heard}”</div>}
        {short && (state === 'thinking' || state === 'speaking') && <div className="max-h-40 max-w-xl overflow-hidden whitespace-pre-wrap text-center text-sm text-slate-400">{short}</div>}
      </div>
      <div className="flex w-full max-w-xs gap-3">
        <button type="button" className="btn-ghost min-h-12 flex-1" disabled={!!problem || needTap} onClick={() => loopRef.current?.mute(!muted)}>
          {muted ? '🎙 Unmute' : '🔇 Mute'}
        </button>
        <button type="button" className="min-h-12 flex-1 rounded-md border border-red-700 bg-red-900/40 text-red-100 hover:bg-red-800/60" onClick={close}>
          ✕ End
        </button>
      </div>
    </div>
  );
}
