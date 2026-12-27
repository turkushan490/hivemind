// R144: voice on a phone. Fakes stand in for the browser: no mediaDevices (plain http), a suspended AudioContext
// (iPhone), a recorder that only makes mp4 (Safari), a play() the browser refuses (autoplay), an empty recording.
import { afterEach, describe, expect, it } from 'vitest';
import {
  contextRunning,
  fileAudioType,
  levelEnvelope,
  MIN_RECORDING_BYTES,
  micErrorProblem,
  micSupport,
  pickRecordType,
  playUrl,
  recordingType,
  rmsOf,
  setPlayerFactory,
  talkDetector,
  talkPress,
  transcribeProblem,
  unlockAudio,
  useRecorderInstead,
  VOICE_MESSAGE,
  type PlayerLike,
} from './voiceCore';

const gum = { getUserMedia: () => Promise.resolve() };
function MR() {}

describe('can this page record', () => {
  it('plain http on a LAN address: no mediaDevices, says https and offers the recorder', () => {
    const r = micSupport({ isSecureContext: false, location: { hostname: '192.0.2.1' }, navigator: {}, MediaRecorder: MR });
    expect(r).toEqual({ ok: false, problem: 'insecure' });
    expect(VOICE_MESSAGE.insecure).toMatch(/https/);
    expect(VOICE_MESSAGE.insecure).toMatch(/recorder/);
  });

  it('https with a microphone and a recorder works; https without MediaRecorder is "unsupported", not "https"', () => {
    expect(micSupport({ isSecureContext: true, navigator: { mediaDevices: gum }, MediaRecorder: MR })).toEqual({ ok: true });
    expect(micSupport({ isSecureContext: true, navigator: { mediaDevices: gum } })).toEqual({ ok: false, problem: 'unsupported' });
    // localhost counts as secure when the browser does not say
    expect(micSupport({ location: { hostname: 'localhost' }, navigator: {} })).toEqual({ ok: false, problem: 'unsupported' });
  });

  it('turns microphone errors into plain problems, never the raw error name', () => {
    expect(micErrorProblem({ name: 'NotAllowedError' }, { isSecureContext: true })).toBe('denied');
    expect(micErrorProblem({ name: 'NotAllowedError' }, { isSecureContext: false })).toBe('insecure');
    expect(micErrorProblem({ name: 'NotFoundError' }, { isSecureContext: true })).toBe('no-mic');
    expect(micErrorProblem({ name: 'NotReadableError' }, { isSecureContext: true })).toBe('busy');
    expect(micErrorProblem(new TypeError('x'), { isSecureContext: true })).toBe('unsupported');
    // the mic held by another app: try again, not the recorder
    expect(useRecorderInstead('busy')).toBe(false);
    expect(useRecorderInstead('denied')).toBe(true);
    for (const m of Object.values(VOICE_MESSAGE)) expect(m).not.toMatch(/Error\b|NotAllowed|DOMException/);
  });
});

describe('recording', () => {
  it('iPhone: only mp4 is supported, so mp4 is picked and sent as audio/mp4', () => {
    const safari = { isTypeSupported: (t: string) => t.startsWith('audio/mp4') };
    expect(pickRecordType(safari)).toMatch(/^audio\/mp4/);
    expect(recordingType([{ type: '' }], 'audio/mp4', 'audio/mp4;codecs=mp4a.40.2')).toBe('audio/mp4');
  });

  it('Chrome / Android pick webm opus; a browser that throws on the question lets the recorder choose', () => {
    expect(pickRecordType({ isTypeSupported: () => true })).toBe('audio/webm;codecs=opus');
    expect(pickRecordType({ isTypeSupported: () => { throw new Error('no'); } })).toBeUndefined();
    expect(pickRecordType(undefined)).toBeUndefined();
    expect(recordingType([{ type: 'audio/webm;codecs=opus' }])).toBe('audio/webm');
    expect(recordingType([])).toBe('audio/webm');
  });

  it('an empty blob is below the minimum, and its message says what to do', () => {
    expect(new Blob([]).size < MIN_RECORDING_BYTES).toBe(true);
    expect(VOICE_MESSAGE.empty).toMatch(/Hold the button|tap once/);
  });

  it('a file from the phone recorder gets a type the server takes; unknown stays unknown', () => {
    expect(fileAudioType({ name: 'Voice 001.m4a', type: '' })).toBe('audio/mp4');
    expect(fileAudioType({ name: 'rec.amr', type: '' })).toBe('audio/amr');
    expect(fileAudioType({ name: 'rec.3gp', type: 'application/octet-stream' })).toBe('audio/3gpp');
    expect(fileAudioType({ name: 'x.ogg', type: 'audio/ogg' })).toBe('audio/ogg');
    expect(fileAudioType({ name: 'noext', type: '' })).toBe('audio/x-unknown');
  });

  it('server answers become plain messages', () => {
    expect(transcribeProblem(422, { code: 'unreadable_audio', error: 'x' })).toBe(VOICE_MESSAGE.unreadable);
    expect(transcribeProblem(422, { code: 'no_speech' })).toBe(VOICE_MESSAGE['no-speech']);
    expect(transcribeProblem(502, { error: 'Speech to text is not set up', problemId: 4 })).toBe('Speech to text is not set up (problem #4)');
  });
});

describe('hold or tap to talk', () => {
  it('hold and let go sends', () => {
    let s = { recording: false, latched: false };
    expect(talkPress(s, 'down', 0).action).toBe('start');
    s = { recording: true, latched: false };
    expect(talkPress(s, 'up', 1200)).toEqual({ action: 'finish', latched: false });
  });

  it('a quick tap keeps recording; the next tap sends', () => {
    const up = talkPress({ recording: true, latched: false }, 'up', 120);
    expect(up).toEqual({ action: 'none', latched: true });
    expect(talkPress({ recording: true, latched: true }, 'down', 0)).toEqual({ action: 'finish', latched: false });
  });

  it('Android touchcancel (scroll, long-press menu) does not lose or send the recording', () => {
    expect(talkPress({ recording: true, latched: false }, 'cancel', 2000)).toEqual({ action: 'none', latched: true });
  });
});

describe('listening for a pause', () => {
  it('a suspended context (all zeros) never starts; contextRunning says a tap is needed', async () => {
    const step = talkDetector({ silenceMs: 1000, maxMs: 10_000 });
    for (let t = 0; t < 5000; t += 50) expect(step(rmsOf(new Float32Array(512)), t, 'listening')).toBeNull();
    const suspended = { state: 'suspended', resume: () => Promise.resolve() };
    expect(await contextRunning(suspended, 10)).toBe(false);
    const resumes = { state: 'suspended', resume() { this.state = 'running'; return Promise.resolve(); } };
    expect(await contextRunning(resumes, 10)).toBe(true);
    expect(await contextRunning(null)).toBe(false);
  });

  it('R215: a quiet microphone starts too, steady room noise does not, and a pause in noise still ends it', () => {
    const run = (noise: number, voice: number) => {
      const step = talkDetector({ silenceMs: 1000, maxMs: 45_000 });
      let mode = 'listening';
      const got: string[] = [];
      for (let t = 0; t < 14_000; t += 50) {
        const act = step(t >= 8000 && t < 10_000 ? voice : noise, t, mode);
        if (act === 'start') mode = 'hearing';
        if (act === 'finish') mode = 'listening';
        if (act) got.push(`${act}@${Math.round(t / 1000)}`);
      }
      return got;
    };
    expect(run(0.001, 0.012)).toEqual(['start@8', 'finish@11']);
    expect(run(0.015, 0.12)).toEqual(['start@8', 'finish@11']);
    expect(run(0.003, 0.003)).toEqual([]);
  });

  it('talk starts a question, a pause ends it, the longest question ends it too', () => {
    const step = talkDetector({ silenceMs: 1000, maxMs: 5000 });
    expect(step(0.2, 0, 'listening')).toBeNull();
    expect(step(0.2, 200, 'listening')).toBe('start');
    expect(step(0.2, 600, 'hearing')).toBeNull();
    expect(step(0.0, 700, 'hearing')).toBeNull();
    expect(step(0.0, 1800, 'hearing')).toBe('finish');
    expect(step(0.2, 2000, 'listening')).toBeNull();
    expect(step(0.2, 2300, 'listening')).toBe('start');
    expect(step(0.2, 7400, 'hearing')).toBe('finish');
    expect(step(0.5, 0, 'speaking')).toBe('barge');
  });
});

/** A fake <audio> element: play() resolves, or rejects like a browser that blocks autoplay. */
function fakePlayer(rules: { block?: () => boolean; broken?: boolean }) {
  const p: PlayerLike & { plays: string[] } = {
    src: '',
    muted: false,
    currentTime: 0,
    onended: null,
    onerror: null,
    plays: [],
    play() {
      p.plays.push(p.src);
      if (rules.broken && p.src.startsWith('blob:')) return Promise.reject(Object.assign(new Error('decode'), { name: 'NotSupportedError' }));
      if (rules.block?.()) return Promise.reject(Object.assign(new Error('blocked'), { name: 'NotAllowedError' }));
      return Promise.resolve();
    },
    pause() {},
  };
  return p;
}

describe('the answer is heard', () => {
  afterEach(() => setPlayerFactory(() => null));

  it('plays on the same element the tap unlocked', async () => {
    const p = fakePlayer({});
    setPlayerFactory(() => p);
    unlockAudio();
    expect(p.plays[0]).toMatch(/^data:audio\/wav/);
    const h = await playUrl('blob:answer');
    expect(h.blocked).toBe(false);
    expect(p.plays.at(-1)).toBe('blob:answer');
    p.onended!();
    expect(await h.done).toBe('ended');
  });

  it('play() rejected: blocked, not silent; a tap retries and it plays', async () => {
    let allowed = false;
    const p = fakePlayer({ block: () => !allowed });
    setPlayerFactory(() => p);
    const h = await playUrl('blob:answer');
    expect(h.blocked).toBe(true);
    // a tap elsewhere must not replace the waiting answer with the silent unlock clip
    unlockAudio();
    expect(p.src).toBe('blob:answer');
    allowed = true;
    expect(await h.retry()).toBe(true);
    expect(h.blocked).toBe(false);
    h.stop();
    expect(await h.done).toBe('stopped');
  });

  it('a file the browser cannot play ends with "error" at once (the page says so)', async () => {
    setPlayerFactory(() => fakePlayer({ broken: true }));
    const h = await playUrl('blob:bad');
    expect(h.blocked).toBe(false);
    expect(await h.done).toBe('error');
  });

  it('a new answer stops the one still playing', async () => {
    setPlayerFactory(() => fakePlayer({}));
    const a = await playUrl('blob:one');
    await playUrl('blob:two');
    expect(await a.done).toBe('stopped');
  });

  it('no audio at all: done = error, never hangs', async () => {
    setPlayerFactory(() => null);
    expect(await (await playUrl('blob:x')).done).toBe('error');
  });

  it('the level meter comes from the decoded sound, not from live routing', () => {
    const rate = 1000;
    const samples = new Float32Array(rate).map((_, i) => (i < 500 ? 0 : 0.2));
    const env = levelEnvelope(samples, rate, 100);
    expect(env).toHaveLength(10);
    expect(env[0]).toBe(0);
    expect(env[9]).toBeGreaterThan(0.5);
  });
});
