import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { FINISHED, jobLine, newNotices, type Job } from '../hivebotJobs';
import { toast } from '../notify';
import { useStored } from '../stored';
import { transcribe } from '../voice';
import { HIVEBOT_LOOK, HiveBotChatList, type HiveBotChat, type HiveBotMessage, HiveBotNightSettings } from './HiveBotChatList';
import { HiveBotCloudSwitch, HiveBotLiveWork, HiveBotToolSettings } from '../chat/HiveBotChatView';
import {
  audioContext,
  contextRunning,
  envelopeOf,
  micErrorProblem,
  micSupport,
  MIN_RECORDING_BYTES,
  pickRecordType,
  playUrl,
  recordingType,
  rmsOf,
  talkDetector,
  talkPress,
  unlockAudio,
  useRecorderInstead,
  VOICE_MESSAGE,
  type Playing,
  type VoiceProblem,
} from '../voiceCore';

/**
 * HiveBot in the browser (H33): talk to the HiveBot workflow like to the robot — a face, open conversation (the
 * microphone stays on and a pause ends a question), hold to talk, or type. HiveMind picks who answers (character
 * "auto"), each tab is its own session, and the answer is spoken in that character's voice.
 */

const LOOK = HIVEBOT_LOOK;
type Mode = 'idle' | 'listening' | 'hearing' | 'thinking' | 'speaking' | 'muted' | 'locked';
const MODE_TEXT: Record<Mode, string> = {
  idle: 'READY',
  listening: 'LISTENING - JUST TALK',
  hearing: 'HEARING YOU…',
  thinking: 'THINKING',
  speaking: 'SPEAKING',
  muted: 'MUTED',
  locked: 'LOCKED (GUEST)',
};

const touchScreen = () => typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;

/** This tab's own session (H30): kept in sessionStorage, so a reload keeps the conversation. */
function sessionId(): string {
  try {
    let id = sessionStorage.getItem('hivebot.session');
    if (!id) {
      id = `tab-${Math.random().toString(36).slice(2, 10)}`;
      sessionStorage.setItem('hivebot.session', id);
    }
    return id;
  } catch {
    return `tab-${Math.random().toString(36).slice(2, 10)}`;
  }
}

export function HiveBotPage({ active, openRequest }: { active: boolean; openRequest?: { id: string; n: number } }) {
  const [character, setCharacter] = useState('vision');
  const [mode, setMode] = useState<Mode>('idle');
  const [log, setLog] = useState<{ who: string; text: string }[]>([]);
  const [typed, setTyped] = useState('');
  const [open, setOpen] = useStored('hivebot.open', true);
  const [voiceOn, setVoiceOn] = useStored('hivebot.voice', true);
  const [guest, setGuest] = useStored('hivebot.guest', false);
  const [level, setLevel] = useState(0);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [silenceMs, setSilenceMs] = useState(1800);
  const [maxSec, setMaxSec] = useState(60);
  // R173: the HiveBot chats list: the chat opened here, the list on a phone, and a refresh after each answer.
  const [chatId, setChatId] = useState<string | undefined>();
  const [listOpen, setListOpen] = useState(false);
  const [listKey, setListKey] = useState(0);
  // R190 (§9): work runs in the open chat (also started on the robot), and who answers it now.
  const [work, setWork] = useState<{ working: boolean; character?: string }>({ working: false });
  const session = useRef(sessionId());
  const abort = useRef<AbortController | null>(null);
  const busy = useRef(false);
  const busySince = useRef(0);
  const modeRef = useRef<Mode>('idle');
  modeRef.current = mode;
  // Kept current for callbacks made earlier (the job poller, the microphone loop), so they never use an old value.
  const openRef = useRef(open);
  openRef.current = open;
  const voiceOnRef = useRef(voiceOn);
  voiceOnRef.current = voiceOn;
  const characterRef = useRef(character);
  characterRef.current = character;
  const guestRef = useRef(guest);
  guestRef.current = guest;
  const rest = (): Mode => (openRef.current ? 'listening' : 'idle');

  // H35: every Stop (or barge-in) bumps this; anything started before it drops itself when it comes back.
  const gen = useRef(0);
  const playing = useRef<Playing | null>(null);
  const speakAbort = useRef<AbortController | null>(null);
  const voiceQueue = useRef<Promise<void>>(Promise.resolve());
  const voiceWarned = useRef(false);
  // A spoken answer the phone held back (no tap yet): the big "Tap to hear" button plays it.
  const [waiting, setWaiting] = useState<Playing | null>(null);
  // The microphone recorder (used by Stop too).
  const stream = useRef<MediaStream | null>(null);
  const rec = useRef<MediaRecorder | null>(null);
  const chunks = useRef<Blob[]>([]);
  const lastStop = useRef(0);
  // Why the live microphone can't be used (plain http, refused, in use): shown with the phone-recorder fallback.
  const [micProblem, setMicProblem] = useState<VoiceProblem | null>(null);
  // iPhone: the listening AudioContext waits for a tap; until then it would hear only silence.
  const [needTap, setNeedTap] = useState(false);
  // Bumped to open the microphone again (the screen locked, or "Try again").
  const [micKey, setMicKey] = useState(0);
  const file = useRef<HTMLInputElement>(null);
  // Hold or tap to talk: when the press began, whether a tap keeps it recording, and a start still on its way.
  const press = useRef({ at: 0, latched: false });
  const starting = useRef(false);
  const [latched, setLatched] = useState(false);

  // The listening settings from listening.md (H31): pause length and the longest question.
  useEffect(() => {
    if (!active) return;
    api<{ settings: Record<string, number | string> }>('/api/robot/rules', { quiet: true })
      .then((r) => {
        if (typeof r.settings.silenceMs === 'number') setSilenceMs(r.settings.silenceMs);
        if (typeof r.settings.maxQuestionSeconds === 'number') setMaxSec(r.settings.maxQuestionSeconds);
        if (typeof r.settings.defaultCharacter === 'string') setCharacter(r.settings.defaultCharacter);
      })
      .catch(() => {});
  }, [active]);

  /** Stops the voice now. A voice still being made never plays; a playing (or held back) one ends its promise. */
  const stopVoice = () => {
    speakAbort.current?.abort();
    speakAbort.current = null;
    const p = playing.current;
    playing.current = null;
    p?.stop(); // resolves its "done", so whoever waits on the voice goes on
    setWaiting(null);
    setLevel(0);
  };

  /** Speaks one line in the character's voice, after the lines before it (they wait for each other, never cut off). */
  const say = (text: string, who: string): Promise<void> => {
    const g = gen.current;
    const run = voiceQueue.current.then(() => (g === gen.current ? speakNow(text, who, g) : undefined));
    voiceQueue.current = run.catch(() => {});
    return run;
  };

  async function speakNow(text: string, who: string, g: number) {
    if (!voiceOnRef.current || !text.trim()) return;
    const ctl = new AbortController();
    speakAbort.current = ctl;
    let res: Response;
    try {
      res = await fetch('/api/voice/speak', { method: 'POST', signal: ctl.signal, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text, voice: who, format: 'mp3' }) });
    } catch {
      return; // stopped while the voice was being made
    }
    if (g !== gen.current) return;
    if (!res.ok) {
      // Never silent: say once why there is no voice (the answer is still shown as text).
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!voiceWarned.current) toast(`No voice for the answers: ${data.error ?? `HTTP ${res.status}`}. They are shown as text.`, 'info');
      voiceWarned.current = true;
      return;
    }
    voiceWarned.current = false;
    const blob = await res.blob();
    if (g !== gen.current) return;
    const url = URL.createObjectURL(blob);
    // The level meter comes from the decoded sound. Routing the <audio> through an AudioContext (as before) plays
    // nothing at all on an iPhone while that context is suspended.
    let env: number[] = [];
    void envelopeOf(blob).then((e) => (env = e));
    setMode('speaking');
    const p = await playUrl(url);
    playing.current = p;
    if (p.blocked) setWaiting(p);
    const tick = () => {
      if (playing.current !== p) return;
      setLevel(env[Math.floor(p.position() * 20)] ?? 0);
      requestAnimationFrame(tick);
    };
    tick();
    const end = await p.done;
    if (playing.current === p) playing.current = null;
    setWaiting((w) => (w === p ? null : w));
    setLevel(0);
    URL.revokeObjectURL(url);
    if (end === 'error' && g === gen.current) toast('This browser could not play the voice. The answer is shown as text.', 'info');
    if (modeRef.current === 'speaking' && !playing.current) setMode(rest());
  }

  /** "Tap to hear": plays the answer the phone held back. Runs inside the tap. */
  const hearNow = async () => {
    const p = waiting;
    if (!p) return;
    unlockAudio();
    if (await p.retry()) setWaiting(null);
    else toast('The sound still would not play. Check that the phone is not on silent, and tap again.', 'info');
  };

  /** Cancels a background job (an orb). */
  const cancelJob = async (j: Job) => {
    await api(`/api/robot/jobs/${j.jobId}/cancel`, { method: 'POST' }).catch(() => {});
    setJobs((list) => list.map((x) => (x.jobId === j.jobId ? { ...x, status: 'cancelled', finishedAt: new Date().toISOString() } : x)));
  };

  /** H37.5: pauses a background job, or goes on with it. */
  const pauseJob = async (j: Job) => {
    const paused = j.status === 'paused';
    await api(`/api/robot/jobs/${j.jobId}/${paused ? 'resume' : 'pause'}`, { method: 'POST' })
      .then(() => setJobs((list) => list.map((x) => (x.jobId === j.jobId ? { ...x, status: paused ? 'running' : 'paused' } : x))))
      .catch(() => {});
  };

  /** H37.8/H37.9: answers the question a job waits for. */
  const answerJob = async (j: Job, answer: string) => {
    if (!j.question || !answer.trim()) return;
    await api(`/api/robot/jobs/${j.jobId}/answer`, { method: 'POST', body: { answer, noticeId: j.question.id } })
      .then(() => setJobs((list) => list.map((x) => (x.jobId === j.jobId ? { ...x, question: undefined } : x))))
      .catch(() => {});
  };

  /**
   * Stop: the voice, the question that runs (the server cancels its run when the stream closes), a recording that is
   * still going (thrown away) and a transcription on its way. Never leaves the page stuck. Pressed twice within 3 s:
   * also the background jobs started in the last 2 minutes.
   */
  const stop = () => {
    gen.current++;
    stopVoice();
    abort.current?.abort();
    abort.current = null;
    const r = rec.current;
    if (r && r.state !== 'inactive') {
      r.onstop = null;
      r.stop();
    }
    rec.current = null;
    chunks.current = [];
    busy.current = false;
    press.current.latched = false;
    setLatched(false);
    if (!openRef.current && touchScreen()) releaseMic();
    const now = Date.now();
    if (now - lastStop.current < 3000) {
      for (const j of jobsRef.current) {
        if (!FINISHED.has(j.status) && j.createdAt && now - Date.parse(j.createdAt) < 120_000) void cancelJob(j);
      }
    }
    lastStop.current = now;
    setMode(rest());
  };

  // Background jobs as orbs (like the robot); "your website is done" is spoken when one finishes.
  const seen = useRef(new Set<string>());
  // H37.9: the jobs' notices this page has said (or shown) already.
  const noticed = useRef(new Set<string>());
  const jobsRef = useRef<Job[]>([]);
  jobsRef.current = jobs;
  useEffect(() => {
    if (!active) return;
    let first = true;
    const load = () =>
      api<Job[] | { jobs: Job[] }>('/api/robot/jobs', { quiet: true })
        .then((r) => {
          const list = (Array.isArray(r) ? r : r.jobs).slice(0, 12);
          for (const j of list) {
            if ((j.status === 'done' || j.status === 'failed') && !seen.current.has(j.jobId) && !first) void say(`${j.title ?? 'The job'}: ${j.status === 'done' ? 'done' : 'that failed'}.`, j.character ?? characterRef.current);
            if (FINISHED.has(j.status)) seen.current.add(j.jobId);
          }
          first = false;
          // What a job says or asks: said at once (an urgent one cuts off what is being said) and marked, so the robot
          // doesn't say it too. Not for a guest: it is the owner's.
          for (const n of guestRef.current ? [] : newNotices(list, noticed.current)) {
            noticed.current.add(n.id);
            const who = n.character ?? characterRef.current;
            setLog((l) => [...l, { who, text: n.text }]);
            if (n.speak) {
              if (n.urgent && modeRef.current === 'speaking') stopVoice();
              void say(n.text, who);
            }
            void api(`/api/robot/notices/${n.id}/seen`, { method: 'POST', quiet: true }).catch(() => {});
          }
          setJobs(list);
        })
        .catch(() => {});
    void load();
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  /** One question to the HiveBot workflow, streamed: who answers comes first, "say now" lines are spoken in order. */
  const ask = useCallback(
    async (question: string) => {
      const q = question.trim();
      if (!q) return;
      // A safety net: something stuck for 5 minutes never keeps the page deaf.
      if (busy.current && Date.now() - busySince.current > 5 * 60_000) stop();
      if (busy.current) return;
      const g = gen.current;
      busy.current = true;
      busySince.current = Date.now();
      stopVoice();
      setMode('thinking');
      const ctl = new AbortController();
      abort.current = ctl;
      let who = characterRef.current;
      let text = '';
      try {
        const res = await fetch('/v1/chat/completions', {
          method: 'POST',
          signal: ctl.signal,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model: guest ? 'hivebot-guest' : 'hivebot',
            stream: true,
            messages: [{ role: 'user', content: q }],
            hivemind_vars: { session: session.current, character: 'auto', locked: guest ? 'true' : 'false', progress: true },
          }),
        });
        if (!res.ok || !res.body) {
          const e = await res.json().catch(() => ({}));
          throw new Error(e.error?.message ?? `HTTP ${res.status}`);
        }
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        const says: Promise<void>[] = [];
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i: number;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const line = buf.slice(0, i).trim();
            buf = buf.slice(i + 2);
            if (!line.startsWith('data:') || line.endsWith('[DONE]')) continue;
            const d = JSON.parse(line.slice(5)) as {
              type?: string;
              character?: string;
              text?: string;
              choices?: { delta?: { content?: string } }[];
              hivemind?: { skip?: string; character?: string; question?: string };
            };
            if (g !== gen.current) continue; // stopped: nothing of this question is shown or spoken any more
            if (d.type === 'route' && d.character) {
              who = d.character;
              setCharacter(d.character);
            }
            if (d.type === 'say' && d.text) says.push(say(d.text, who));
            if (d.hivemind?.skip) setLog((l) => [...l, { who: 'skip', text: `(${d.hivemind!.skip}: "${q.slice(0, 60)}")` }]);
            if (d.hivemind?.character) {
              who = d.hivemind.character;
              setCharacter(who);
            }
            const c = d.choices?.[0]?.delta?.content;
            if (c) text += c;
          }
        }
        await Promise.all(says);
        if (g !== gen.current) return;
        if (text.trim()) {
          setLog((l) => [...l, { who: 'you', text: q }, { who, text: text.trim() }]);
          setListKey((k) => k + 1);
          await say(text.trim(), who);
        }
      } catch (err) {
        if ((err as Error).name !== 'AbortError' && g === gen.current) toast(`HiveBot: ${(err as Error).message}`);
      } finally {
        // Only when nothing newer started (Stop already reset it; an old question must not clear a new one's state).
        if (g === gen.current) {
          busy.current = false;
          abort.current = null;
          setMode((m) => (m === 'thinking' || m === 'speaking' ? rest() : m));
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [guest],
  );

  // ---- the microphone: open conversation (voice detection) or hold to talk ----
  const finishRecording = useCallback(async () => {
    const r = rec.current;
    if (!r || r.state === 'inactive') return;
    const g = gen.current;
    await new Promise<void>((res) => {
      r.onstop = () => res();
      r.stop();
    });
    if (g !== gen.current) return; // Stop during the recording: thrown away
    rec.current = null;
    press.current.latched = false;
    setLatched(false);
    const blob = new Blob(chunks.current, { type: recordingType(chunks.current, r.mimeType) });
    chunks.current = [];
    // Hold to talk on a phone: give the microphone back at once. While a page holds it, an iPhone plays the answer
    // quietly through the earpiece. (A computer keeps it open, as before, so the next press starts instantly.)
    if (!openRef.current && touchScreen()) releaseMic();
    // Open conversation: a short noise is no question. Hold or tap to talk: say that nothing was recorded.
    if (blob.size < (openRef.current ? 2000 : MIN_RECORDING_BYTES)) {
      if (!openRef.current) toast(VOICE_MESSAGE.empty, 'info');
      return setMode(rest());
    }
    await sendAudio(blob, g);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ask]);

  /** A recording (live, or a file from the phone's recorder) to text, then the question. */
  const sendAudio = async (audio: Blob, g = gen.current) => {
    setMode('thinking');
    try {
      const text = await transcribe(audio); // shows its own plain message when it fails
      if (g !== gen.current) return; // Stop while speech-to-text ran: no question
      if (text.trim()) await ask(text);
      else setMode(rest());
    } catch {
      if (g === gen.current) setMode(rest());
    }
  };

  const releaseMic = () => {
    stream.current?.getTracks().forEach((t) => t.stop());
    stream.current = null;
  };

  const startRecording = useCallback(() => {
    if (!stream.current || rec.current) return;
    chunks.current = [];
    const type = pickRecordType(MediaRecorder);
    let r: MediaRecorder;
    try {
      r = new MediaRecorder(stream.current, type ? { mimeType: type } : undefined);
    } catch {
      r = new MediaRecorder(stream.current);
    }
    r.ondataavailable = (e) => e.data.size && chunks.current.push(e.data);
    r.start(250);
    rec.current = r;
    setMode('hearing');
  }, []);

  // The microphone with echo cancellation, so it doesn't hear itself; the volume decides when you talk.
  useEffect(() => {
    if (!active || !open || guest === undefined) return;
    let stopped = false;
    let source: MediaStreamAudioSourceNode | undefined;
    const can = micSupport();
    if (!can.ok) {
      // Plain http (or a browser without recording): no live microphone. Say so; the phone's recorder still works.
      setMicProblem(can.problem);
      setMode('idle');
      return;
    }
    (async () => {
      let s: MediaStream;
      try {
        s = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      } catch (err) {
        if (!stopped) {
          setMicProblem(micErrorProblem(err));
          setMode('idle');
        }
        return;
      }
      if (stopped) return s.getTracks().forEach((t) => t.stop());
      setMicProblem(null);
      stream.current = s;
      // The screen locked or another app took the microphone: open it again (the effect runs anew).
      s.getAudioTracks().forEach((t) => t.addEventListener('ended', () => !stopped && setMicKey((k) => k + 1)));
      // One shared context for the page. On an iPhone it stays "suspended" until a tap and then hears only silence,
      // so a question would never start: ask for that tap instead of waiting forever.
      const ctx = audioContext();
      if (!ctx) {
        setMicProblem('unsupported');
        return;
      }
      const an = ctx.createAnalyser();
      an.fftSize = 1024;
      source = ctx.createMediaStreamSource(s);
      source.connect(an);
      const buf = new Float32Array(an.fftSize);
      if (!(await contextRunning(ctx))) setNeedTap(true);
      if (stopped) return;
      const step = talkDetector({ silenceMs, maxMs: maxSec * 1000 });
      setMode('listening');
      const tick = () => {
        if (stopped) return;
        if (ctx.state === 'running') {
          an.getFloatTimeDomainData(buf);
          const act = step(rmsOf(buf), Date.now(), modeRef.current);
          if (act === 'barge') stop(); // barge in: talking over it stops everything, then it listens
          else if (act === 'start') startRecording();
          else if (act === 'finish') void finishRecording();
        }
        requestAnimationFrame(tick);
      };
      tick();
    })();
    return () => {
      stopped = true;
      source?.disconnect();
      releaseMic();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, open, guest, silenceMs, maxSec, micKey, startRecording, finishRecording]);

  // While the listening context waits for a tap, any tap on the page wakes it (and lets answers play).
  useEffect(() => {
    if (!needTap) return;
    const wake = () => void contextRunning(audioContext()).then((ok) => ok && setNeedTap(false));
    document.addEventListener('click', wake);
    document.addEventListener('touchend', wake);
    return () => {
      document.removeEventListener('click', wake);
      document.removeEventListener('touchend', wake);
    };
  }, [needTap]);

  // Hold to talk: the button or the space bar. False when the microphone could not be opened (it says why).
  const holdStart = async (): Promise<boolean> => {
    if (open || busy.current) return false;
    unlockAudio(); // still inside the key press or tap: the answer may play later
    stopVoice();
    if (!stream.current) {
      const can = micSupport();
      if (!can.ok) {
        setMicProblem(can.problem);
        toast(VOICE_MESSAGE[can.problem], 'info');
        return false;
      }
      try {
        stream.current = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
      } catch (err) {
        const p = micErrorProblem(err);
        setMicProblem(p);
        toast(VOICE_MESSAGE[p], 'info');
        return false;
      }
      setMicProblem(null);
    }
    startRecording();
    return true;
  };

  /**
   * The talk button on a phone: hold it and let go to send, or tap once to start and once more to send. A touch the
   * browser takes away (scrolling, the long-press menu) keeps recording instead of losing it.
   */
  const onTalk = (kind: 'down' | 'up' | 'cancel') => {
    unlockAudio(); // a touch only counts as a tap on release: unlock on every event, so the answer may play
    const now = Date.now();
    const recording = !!rec.current || starting.current;
    const r = talkPress({ recording, latched: press.current.latched }, kind, now - press.current.at);
    if (kind === 'down') press.current.at = now;
    // Released while the microphone was still opening (the first time the phone asks for permission): keep
    // recording and let the next tap send, instead of sending nothing.
    const latch = r.latched || (r.action === 'finish' && starting.current);
    press.current.latched = latch;
    setLatched(latch);
    if (r.action === 'start') {
      starting.current = true;
      void holdStart()
        .then((ok) => {
          if (!ok) {
            press.current.latched = false;
            setLatched(false);
          }
        })
        .finally(() => (starting.current = false));
    } else if (r.action === 'finish' && !starting.current) void finishRecording();
  };
  // H36.4: while it hears you, Enter (with an empty text box) sends at once instead of waiting for the pause.
  useEffect(() => {
    if (!active) return;
    const enter = (e: KeyboardEvent) => {
      if (e.key !== 'Enter' || modeRef.current !== 'hearing') return;
      if (e.target instanceof HTMLInputElement && e.target.value.trim()) return;
      e.preventDefault();
      void finishRecording();
    };
    window.addEventListener('keydown', enter);
    return () => window.removeEventListener('keydown', enter);
  }, [active, finishRecording]);
  useEffect(() => {
    if (!active || open) return;
    const down = (e: KeyboardEvent) => e.code === 'Space' && !e.repeat && !(e.target instanceof HTMLInputElement) && (e.preventDefault(), void holdStart());
    const up = (e: KeyboardEvent) => e.code === 'Space' && !(e.target instanceof HTMLInputElement) && void finishRecording();
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
    };
  });

  // R190 (§9): the face of whoever answers now: the open chat's live answer names it (also after a switch halfway).
  const working = work.working && !!chatId;
  const face = (working && work.character) || character;
  const look = LOOK[face] ?? { color: '#94a3b8', title: face };
  // The face keeps moving while work runs in the chat, not only while it talks.
  const busyFace = mode === 'thinking' || (working && mode !== 'speaking' && mode !== 'hearing');
  // Running orbs, plus finished ones of the last 10 minutes (old failures don't pile up).
  const shownJobs = jobs
    .filter((j) => !FINISHED.has(j.status) || Date.now() - Date.parse(j.finishedAt ?? j.createdAt ?? '') < 10 * 60_000)
    .slice(0, 8);
  const shownMode: Mode = guest && mode === 'idle' ? 'locked' : mode;

  /** R173: an opened chat: its talk is shown, and the next question goes on with it (the server gives its history). */
  const openChat = (c: HiveBotChat, messages: HiveBotMessage[]) => {
    stop();
    setChatId(c.id);
    setGuest(c.guest);
    if (c.character) setCharacter(c.character);
    setLog(messages.map((m) => ({ who: m.role === 'user' ? 'you' : (m.character ?? c.character ?? 'vision'), text: [m.text, m.status === 'stopped' ? m.meta?.error : undefined].filter(Boolean).join('\n') })));
    setListOpen(false);
  };
  // R189: Activity asks to open this chat.
  useEffect(() => {
    if (!openRequest) return;
    void api<{ chat: HiveBotChat; messages: HiveBotMessage[] }>('/api/hivebot/chats/open', { body: { device: session.current, chatId: openRequest.id, last: 200 } })
      .then((r) => openChat(r.chat, r.messages))
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openRequest?.n]);
  /** R173: the next question starts a new chat. */
  const newChat = () => {
    stop();
    void api('/api/hivebot/chats/new', { body: { device: session.current } })
      .then(() => {
        setChatId(undefined);
        setLog([]);
        setListOpen(false);
      })
      .catch(() => {});
  };

  return (
    <div className="mx-auto flex w-full max-w-6xl gap-4">
      <aside
        className={`${listOpen ? 'fixed inset-x-0 top-[3.75rem] bottom-0 z-40 flex flex-col bg-[#0d1117] p-3 max-md:pb-[calc(var(--hm-bar)+1rem)]' : 'hidden'} md:sticky md:top-0 md:z-auto md:flex md:h-[calc(100vh-6rem)] md:w-72 md:shrink-0 md:bg-transparent md:p-0 md:py-4`}
        aria-label="HiveBot chats"
      >
        <HiveBotChatList device={session.current} look={LOOK} activeId={chatId} refreshKey={listKey} onOpen={openChat} onNew={newChat} onClose={() => setListOpen(false)} />
      </aside>
    <div className="mx-auto flex min-w-0 max-w-3xl flex-1 flex-col items-center gap-4 py-4">
      <div className="flex w-full max-md:-mb-10 md:hidden">
        <button type="button" className="btn-ghost min-h-10 px-3 text-xs" onClick={() => setListOpen(true)}>
          ☰ Chats
        </button>
      </div>
      <div
        className={`relative flex h-64 w-64 items-center justify-center max-md:h-44 max-md:w-44 ${mode === 'hearing' ? 'cursor-pointer' : ''}`}
        title={mode === 'hearing' ? 'Tap to send now' : undefined}
        onClick={() => {
          unlockAudio();
          if (mode === 'hearing') void finishRecording();
        }}
      >
        <div
          className="absolute inset-0 rounded-full transition-transform duration-75"
          style={{ background: `radial-gradient(circle, ${look.color}55 0%, ${look.color}11 60%, transparent 70%)`, transform: `scale(${1 + Math.min(0.35, level * 0.5)})` }}
        />
        <div
          className={`relative flex h-44 w-44 items-center justify-center rounded-full border-4 max-md:h-32 max-md:w-32 ${busyFace ? 'animate-pulse' : ''}`}
          style={{ borderColor: look.color, boxShadow: `0 0 ${20 + level * 60}px ${look.color}` }}
        >
          <div className="flex gap-6">
            {[0, 1].map((i) => (
              <div key={i} className="w-6 rounded-full transition-all duration-75" style={{ background: look.color, height: mode === 'hearing' ? 30 : 20 + level * 26 }} />
            ))}
          </div>
        </div>
      </div>
      <div className="text-center">
        <div className="text-2xl font-semibold" style={{ color: look.color }}>
          {look.title}
        </div>
        <div className="mt-1 text-xs tracking-widest text-slate-400">{working && shownMode !== 'speaking' && shownMode !== 'hearing' ? `WORKING ON IT · ${MODE_TEXT[shownMode]}` : MODE_TEXT[shownMode]}</div>
        {mode === 'hearing' && <div className="mt-1 text-xs text-slate-500">tap the face to send</div>}
      </div>

      {shownJobs.length > 0 && (
        <div className="flex flex-wrap justify-center gap-2">
          {shownJobs.map((j) => {
            const live = !FINISHED.has(j.status);
            const look =
              j.status === 'done'
                ? 'border-emerald-600 text-emerald-300'
                : j.status === 'cancelled'
                  ? 'border-slate-600 text-slate-400'
                  : j.status === 'failed'
                    ? 'border-red-600 text-red-300'
                    : j.status === 'paused'
                      ? 'border-amber-500 text-amber-200 hover:border-red-400'
                      : 'animate-pulse border-sky-500 text-sky-200 hover:border-red-400';
            return (
              <div key={j.jobId} className="flex items-center gap-1">
                <button
                  disabled={!live}
                  title={live ? `${j.title ?? 'Job'} · ${jobLine(j)} — click to cancel` : `${j.title ?? 'Job'} · ${j.status}`}
                  className={`flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs ${look}`}
                  onClick={() => live && confirm(`Cancel "${j.title ?? 'this job'}"?`) && void cancelJob(j)}
                >
                  <span className="h-2 w-2 rounded-full" style={{ background: LOOK[j.character ?? '']?.color ?? '#94a3b8' }} />
                  {(j.title ?? 'Job').slice(0, 32)}
                </button>
                {live && (
                  <button
                    type="button"
                    className="rounded-full border border-[#30363d] px-2 py-0.5 text-xs text-slate-300 hover:border-amber-400"
                    title={j.status === 'paused' ? 'Go on with this job' : 'Pause this job (the step that runs now finishes first)'}
                    aria-label={`${j.status === 'paused' ? 'Go on with' : 'Pause'} ${j.title ?? 'this job'}`}
                    onClick={() => void pauseJob(j)}
                  >
                    {j.status === 'paused' ? '▶' : '⏸'}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      {!guest &&
        jobs
          .filter((j) => j.question)
          .map((j) => (
            <div key={j.question!.id} className="w-full max-w-md rounded-lg border border-amber-700/60 bg-amber-900/20 p-3 text-sm text-amber-100">
              <p className="text-xs text-amber-200/80">{j.title ?? 'A job'} asks</p>
              <p className="mt-1 whitespace-pre-wrap">{j.question!.text}</p>
              <form
                className="mt-2 flex flex-wrap gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  void answerJob(j, String(new FormData(e.currentTarget).get('answer') ?? ''));
                }}
              >
                {(j.question!.kind === 'gpu' ? [['free', 'Free the GPU'], ['wait', 'Wait']] : [['yes', 'Yes'], ['no', 'No']]).map(([answer, label]) => (
                  <button key={answer} type="button" className="btn-ghost min-h-10 px-4" onClick={() => void answerJob(j, answer)}>
                    {label}
                  </button>
                ))}
                {j.question!.kind !== 'gpu' && <input name="answer" className="input flex-1 text-xs" placeholder="or type an answer, then Enter" />}
              </form>
            </div>
          ))}

      {waiting && (
        <button type="button" className="btn min-h-14 w-full max-w-sm touch-manipulation select-none px-6 text-base" onClick={() => void hearNow()}>
          ▶ Tap to hear the answer
        </button>
      )}
      {needTap && !micProblem && (
        <button
          type="button"
          className="btn min-h-14 w-full max-w-sm touch-manipulation select-none px-6 text-base"
          onClick={() => {
            unlockAudio();
            void contextRunning(audioContext()).then((ok) => (ok ? setNeedTap(false) : toast('The browser still keeps the microphone asleep. Tap once more.', 'info')));
          }}
        >
          🎤 Tap to start listening
        </button>
      )}
      {micProblem && (
        <div className="w-full max-w-md rounded-lg border border-amber-700/60 bg-amber-900/20 p-3 text-center text-sm text-amber-100">
          <p>{VOICE_MESSAGE[micProblem]}</p>
          <div className="mt-2 flex flex-wrap justify-center gap-2">
            {useRecorderInstead(micProblem) && (
              <button type="button" className="btn min-h-12 touch-manipulation px-5" onClick={() => (unlockAudio(), file.current?.click())}>
                🎙 Record with your phone
              </button>
            )}
            <button
              type="button"
              className="btn-ghost min-h-12 px-4"
              onClick={() => {
                setMicProblem(null);
                setMicKey((k) => k + 1);
              }}
            >
              Try the microphone again
            </button>
          </div>
          {micProblem === 'insecure' && <p className="mt-2 text-xs text-amber-200/80">Typing below always works.</p>}
        </div>
      )}
      <input
        ref={file}
        type="file"
        accept="audio/*"
        capture
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (f) void sendAudio(f);
        }}
      />

      <div className="flex flex-wrap items-center justify-center gap-2">
        {!open && (
          <button
            type="button"
            className={`btn min-h-14 touch-none select-none px-6 ${mode === 'hearing' ? 'border-red-500 bg-red-500/20' : ''}`}
            style={{ WebkitTouchCallout: 'none', WebkitUserSelect: 'none' }}
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              e.preventDefault();
              e.currentTarget.setPointerCapture?.(e.pointerId);
              onTalk('down');
            }}
            onPointerUp={() => onTalk('up')}
            onPointerCancel={() => onTalk('cancel')}
            onContextMenu={(e) => e.preventDefault()}
          >
            {latched ? '■ Tap to send' : mode === 'hearing' ? '🎤 Let go to send' : '🎤 Hold to talk (or space)'}
          </button>
        )}
        <button className="btn-ghost min-h-12 px-5 text-red-300" onClick={stop}>
          ■ Stop
        </button>
      </div>

      <form
        className="flex w-full gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          unlockAudio(); // the Send tap lets the spoken answer play on a phone
          void ask(typed);
          setTyped('');
        }}
      >
        <input className="input flex-1" placeholder='Type, e.g. "Jev, turn on the osan light" or "Ultron, make a website about cats"' value={typed} onChange={(e) => setTyped(e.target.value)} />
        <button className="btn" disabled={!typed.trim()}>
          Send
        </button>
      </form>

      <div className="flex flex-wrap justify-center gap-4 text-xs text-slate-300">
        <label className="flex items-center gap-1.5">
          <input type="checkbox" checked={open} onChange={(e) => setOpen(e.target.checked)} /> Open conversation (microphone stays on)
        </label>
        <label className="flex items-center gap-1.5">
          <input type="checkbox" checked={voiceOn} onChange={(e) => setVoiceOn(e.target.checked)} /> Speak the answers
        </label>
        <label className="flex items-center gap-1.5" title="Locked: the guest workflow, no home control, no rule changes">
          <input type="checkbox" checked={guest} onChange={(e) => setGuest(e.target.checked)} /> Guest (locked)
        </label>
        <HiveBotCloudSwitch />
      </div>
      {!guest && <HiveBotToolSettings />}
      {!guest && <HiveBotNightSettings />}

      <div className="w-full space-y-2">
        {log.slice(-60).map((l, i) => (
          <div key={i} className={`rounded-lg px-3 py-2 text-sm ${l.who === 'you' ? 'ml-auto max-w-[80%] bg-indigo-600/30 text-right' : l.who === 'skip' ? 'text-center text-xs text-slate-500' : 'max-w-[85%] bg-[#161b22]'}`}>
            {l.who !== 'you' && l.who !== 'skip' && (
              <div className="mb-0.5 text-xs font-semibold" style={{ color: LOOK[l.who]?.color }}>
                {LOOK[l.who]?.title ?? l.who}
              </div>
            )}
            <WithLinks text={l.text} />
          </div>
        ))}
      </div>
      {/* R181 (C6): the open chat's lock, what it is doing now (also when started by voice on the robot), its workflow jobs. */}
      {chatId && (
        <>
          <div className="w-full text-xs text-slate-400" title={guest ? 'Locked: a guest talk' : 'Unlocked: your own HiveBot talk'}>
            {guest ? '🔒 Locked chat' : '🔓 Unlocked chat'}
          </div>
          <HiveBotLiveWork chatId={chatId} onDone={() => setListKey((k) => k + 1)} onLive={setWork} />
        </>
      )}
      <p className="text-center text-xs text-slate-500">
        Each tab is its own conversation, and every talk is kept as a HiveBot chat (apart from your own chats). Say a name (Jev, Jarvis, Ultron, Vision,
        Ghost) first; without a name whoever answered goes on for a minute. The names and how they are misheard are in Memory → hivebot/rules/names.md.
      </p>
    </div>
    </div>
  );
}

/** R302: [words](link) in an answer as a link (an earlier talk, a page); only web links and HiveMind's own pages. */
function WithLinks({ text }: { text: string }) {
  return (
    <>
      {text.split(/(\[[^\]\n]+\]\((?:https?:\/\/|\/(?!\/))[^\s)]+\))/g).map((part, i) => {
        const m = i % 2 ? /^\[([^\]]+)\]\((.+)\)$/.exec(part) : undefined;
        return m ? (
          <a key={i} className="underline" href={m[2]} {...(m[2].startsWith('http') && { target: '_blank', rel: 'noreferrer' })}>
            {m[1]}
          </a>
        ) : (
          part
        );
      })}
    </>
  );
}
