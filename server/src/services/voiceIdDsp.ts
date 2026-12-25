// Voice ID, the plain-number part (no model, no files): 16 kHz PCM from a WAV, the 80-band Kaldi log-mel filterbank the
// WeSpeaker model reads, an energy-based voice activity check (seconds of real speech), sample quality, and the decision
// from the scores. Everything here is pure, so it is tested against known values.
// The filterbank follows Kaldi's compute-fbank (as torchaudio.compliance.kaldi.fbank with WeSpeaker's settings: 25 ms
// frames every 10 ms, dither 0, Hamming window, pre-emphasis 0.97, DC removed, 512-point FFT, power spectrum, 80 mel
// bands from 20 Hz to 8 kHz, natural log); the idea comes from OpenUltron's voice_id.py (Apache-2.0).

export const SAMPLE_RATE = 16000;
const FRAME_LEN = 400; // 25 ms
const FRAME_SHIFT = 160; // 10 ms
const FFT_N = 512;
export const MEL_BINS = 80;
const LOW_HZ = 20;
const PREEMPH = 0.97;
/** torch.finfo(torch.float).eps, the floor under each band before the log. */
const EPS = 1.1920928955078125e-7;

/** What a speaker check decides (the field HiveBot reads). */
export type SpeakerDecision = 'owner' | 'known' | 'self' | 'other' | 'unknown';
export interface SpeakerResult {
  decision: SpeakerDecision;
  name?: string;
  score?: number;
  threshold?: number;
  speechSeconds?: number;
  reason?: string;
}

/** Below this much real speech a voice can't be judged (OpenUltron: "yes" alone gives random scores). */
export const MIN_CHECK_SPEECH = 0.8;

// ---- WAV ----

/**
 * The samples of a PCM WAV (16-bit or 32-bit float, any channel count: mixed to mono) and its rate. Throws on anything
 * else, so the caller can convert it with ffmpeg first.
 */
export function readWav(b: Buffer): { samples: Float32Array; rate: number } {
  if (b.length < 44 || b.toString('latin1', 0, 4) !== 'RIFF' || b.toString('latin1', 8, 12) !== 'WAVE') throw new Error('not a WAV file');
  let at = 12;
  let fmt: { format: number; channels: number; rate: number; bits: number } | undefined;
  while (at + 8 <= b.length) {
    const id = b.toString('latin1', at, at + 4);
    const size = b.readUInt32LE(at + 4);
    const body = at + 8;
    if (id === 'fmt ' && body + 16 <= b.length) {
      let format = b.readUInt16LE(body);
      // WAVE_FORMAT_EXTENSIBLE: the real format is the first two bytes of the sub-format GUID.
      if (format === 0xfffe && body + 26 <= b.length) format = b.readUInt16LE(body + 24);
      fmt = { format, channels: b.readUInt16LE(body + 2), rate: b.readUInt32LE(body + 4), bits: b.readUInt16LE(body + 14) };
    } else if (id === 'data') {
      if (!fmt) throw new Error('WAV without a fmt chunk');
      // Streams written while recording often say 0 or 0xffffffff here: then the data runs to the end of the file.
      const end = size === 0 || size === 0xffffffff || body + size > b.length ? b.length : body + size;
      const { format, channels, rate, bits } = fmt;
      if (channels < 1 || rate < 1000) throw new Error('WAV with a broken fmt chunk');
      const width = bits / 8;
      if (!((format === 1 && bits === 16) || (format === 3 && bits === 32))) throw new Error(`WAV format ${format}/${bits}-bit is not read here`);
      const frames = Math.floor((end - body) / (width * channels));
      const out = new Float32Array(frames);
      for (let i = 0; i < frames; i++) {
        let s = 0;
        for (let c = 0; c < channels; c++) {
          const p = body + (i * channels + c) * width;
          s += format === 1 ? b.readInt16LE(p) / 32768 : b.readFloatLE(p);
        }
        out[i] = s / channels;
      }
      return { samples: out, rate };
    }
    at = body + size + (size % 2);
  }
  throw new Error('WAV without a data chunk');
}

/** A 16 kHz mono 16-bit WAV of these samples (what Whisper reads as is). */
export function writeWav16k(samples: Float32Array): Buffer {
  const b = Buffer.alloc(44 + samples.length * 2);
  b.write('RIFF', 0, 'latin1');
  b.writeUInt32LE(36 + samples.length * 2, 4);
  b.write('WAVEfmt ', 8, 'latin1');
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(SAMPLE_RATE, 24);
  b.writeUInt32LE(SAMPLE_RATE * 2, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write('data', 36, 'latin1');
  b.writeUInt32LE(samples.length * 2, 40);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    b.writeInt16LE(Math.round(s < 0 ? s * 32768 : s * 32767), 44 + i * 2);
  }
  return b;
}

/** Linear resampling to 16 kHz (only for WAVs at another rate; ffmpeg does everything else). */
export function resampleTo16k(x: Float32Array, rate: number): Float32Array {
  if (rate === SAMPLE_RATE) return x;
  const n = Math.floor((x.length * SAMPLE_RATE) / rate);
  const out = new Float32Array(n);
  const step = rate / SAMPLE_RATE;
  for (let i = 0; i < n; i++) {
    const p = i * step;
    const j = Math.floor(p);
    const f = p - j;
    out[i] = (x[j] ?? 0) * (1 - f) + (x[j + 1] ?? x[j] ?? 0) * f;
  }
  return out;
}

// ---- filterbank ----

const melOf = (hz: number) => 1127 * Math.log(1 + hz / 700);

let melBanks: Float64Array[] | undefined;
/** The 80 triangular mel filters over the 256 FFT bins below Nyquist (Kaldi leaves the Nyquist bin out). */
export function melFilters(): Float64Array[] {
  if (melBanks) return melBanks;
  const bins = FFT_N / 2;
  const width = SAMPLE_RATE / FFT_N;
  const lo = melOf(LOW_HZ);
  const hi = melOf(SAMPLE_RATE / 2);
  const delta = (hi - lo) / (MEL_BINS + 1);
  melBanks = [];
  for (let m = 0; m < MEL_BINS; m++) {
    const left = lo + m * delta;
    const center = left + delta;
    const right = center + delta;
    const w = new Float64Array(bins);
    for (let k = 0; k < bins; k++) {
      const mel = melOf(width * k);
      const up = (mel - left) / (center - left);
      const down = (right - mel) / (right - center);
      w[k] = Math.max(0, Math.min(up, down));
    }
    melBanks.push(w);
  }
  return melBanks;
}

let twiddle: { cos: Float64Array; sin: Float64Array; rev: Uint16Array } | undefined;
function fftTables() {
  if (twiddle) return twiddle;
  const cos = new Float64Array(FFT_N / 2);
  const sin = new Float64Array(FFT_N / 2);
  for (let i = 0; i < FFT_N / 2; i++) {
    cos[i] = Math.cos((2 * Math.PI * i) / FFT_N);
    sin[i] = -Math.sin((2 * Math.PI * i) / FFT_N);
  }
  const bits = Math.log2(FFT_N);
  const rev = new Uint16Array(FFT_N);
  for (let i = 0; i < FFT_N; i++) {
    let r = 0;
    for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
    rev[i] = r;
  }
  twiddle = { cos, sin, rev };
  return twiddle;
}

/** In-place radix-2 FFT of a 512-point frame (re, im). */
function fft512(re: Float64Array, im: Float64Array) {
  const { cos, sin, rev } = fftTables();
  for (let i = 0; i < FFT_N; i++) {
    const j = rev[i];
    if (j > i) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let size = 2; size <= FFT_N; size <<= 1) {
    const half = size >> 1;
    const step = FFT_N / size;
    for (let start = 0; start < FFT_N; start += size) {
      for (let k = 0; k < half; k++) {
        const wr = cos[k * step];
        const wi = sin[k * step];
        const a = start + k;
        const b = a + half;
        const tr = re[b] * wr - im[b] * wi;
        const ti = re[b] * wi + im[b] * wr;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
      }
    }
  }
}

let hamming: Float64Array | undefined;
const hammingWindow = () => (hamming ??= Float64Array.from({ length: FRAME_LEN }, (_, i) => 0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (FRAME_LEN - 1))));

export const frameCount = (n: number) => (n < FRAME_LEN ? 0 : 1 + Math.floor((n - FRAME_LEN) / FRAME_SHIFT));

/**
 * Kaldi log-mel filterbank of 16 kHz samples in -1..1 (scaled to 16-bit range first, as WeSpeaker does). Returns
 * frames × 80 values, row by row, and each frame's energy in dBFS (for voice activity). No mean normalisation here.
 */
export function fbank(samples: Float32Array): { feats: Float32Array; frames: number; energyDb: Float32Array } {
  const frames = frameCount(samples.length);
  const feats = new Float32Array(frames * MEL_BINS);
  const energyDb = new Float32Array(frames);
  const filters = melFilters();
  const win = hammingWindow();
  const re = new Float64Array(FFT_N);
  const im = new Float64Array(FFT_N);
  const frame = new Float64Array(FRAME_LEN);
  const power = new Float64Array(FFT_N / 2);
  for (let f = 0; f < frames; f++) {
    const off = f * FRAME_SHIFT;
    let mean = 0;
    for (let i = 0; i < FRAME_LEN; i++) {
      frame[i] = samples[off + i] * 32768;
      mean += frame[i];
    }
    mean /= FRAME_LEN;
    let energy = 0;
    for (let i = 0; i < FRAME_LEN; i++) {
      frame[i] -= mean;
      energy += frame[i] * frame[i];
    }
    energyDb[f] = 10 * Math.log10(energy / FRAME_LEN / (32768 * 32768) + 1e-10);
    // Pre-emphasis from the end backwards; the first sample is scaled by itself (Kaldi's "replicate" edge).
    for (let i = FRAME_LEN - 1; i > 0; i--) frame[i] -= PREEMPH * frame[i - 1];
    frame[0] -= PREEMPH * frame[0];
    re.fill(0);
    im.fill(0);
    for (let i = 0; i < FRAME_LEN; i++) re[i] = frame[i] * win[i];
    fft512(re, im);
    for (let k = 0; k < FFT_N / 2; k++) power[k] = re[k] * re[k] + im[k] * im[k];
    for (let m = 0; m < MEL_BINS; m++) {
      const w = filters[m];
      let e = 0;
      for (let k = 0; k < FFT_N / 2; k++) if (w[k]) e += w[k] * power[k];
      feats[f * MEL_BINS + m] = Math.log(Math.max(e, EPS));
    }
  }
  return { feats, frames, energyDb };
}

/** Subtracts each band's mean over the frames (what WeSpeaker does before the model). */
export function meanNormalise(feats: Float32Array, frames: number): Float32Array {
  const out = new Float32Array(feats.length);
  for (let m = 0; m < MEL_BINS; m++) {
    let s = 0;
    for (let f = 0; f < frames; f++) s += feats[f * MEL_BINS + m];
    const mean = frames ? s / frames : 0;
    for (let f = 0; f < frames; f++) out[f * MEL_BINS + m] = feats[f * MEL_BINS + m] - mean;
  }
  return out;
}

// ---- voice activity ----

const percentile = (xs: Float32Array | number[], p: number) => {
  if (!xs.length) return -100;
  const s = Array.from(xs).sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.round((p / 100) * (s.length - 1))))];
};

/**
 * Which 10 ms frames hold speech, from their energy alone: louder than the quiet parts by 12 dB (or within 20 dB of the
 * loud parts when there is no quiet part), above -55 dBFS. Gaps under 0.2 s inside speech count as speech, blips under
 * 50 ms don't. Returns the frame mask and the seconds of speech.
 */
export function voiceActivity(energyDb: Float32Array): { mask: Uint8Array; speechSeconds: number; floorDb: number; loudDb: number } {
  const n = energyDb.length;
  const mask = new Uint8Array(n);
  if (!n) return { mask, speechSeconds: 0, floorDb: -100, loudDb: -100 };
  const floorDb = percentile(energyDb, 10);
  const loudDb = percentile(energyDb, 95);
  const gate = Math.max(-55, Math.min(floorDb + 12, loudDb - 20));
  for (let i = 0; i < n; i++) mask[i] = energyDb[i] > gate ? 1 : 0;
  // Fill short gaps between speech (a pause between words is still the same sentence).
  const fill = 20;
  let last = -1;
  for (let i = 0; i < n; i++) {
    if (!mask[i]) continue;
    if (last >= 0 && i - last > 1 && i - last <= fill) for (let j = last + 1; j < i; j++) mask[j] = 1;
    last = i;
  }
  // Drop blips (a click, a door).
  for (let i = 0; i < n; ) {
    if (!mask[i]) {
      i++;
      continue;
    }
    let j = i;
    while (j < n && mask[j]) j++;
    if (j - i < 5) for (let k = i; k < j; k++) mask[k] = 0;
    i = j;
  }
  let speech = 0;
  for (let i = 0; i < n; i++) speech += mask[i];
  return { mask, speechSeconds: Math.round(speech) / 100, floorDb, loudDb };
}

/**
 * The model's input: the filterbank of only the speech frames (silence says nothing about a voice), mean-normalised.
 * Too little speech found: all frames. Returns [frames, 80] row by row.
 */
export function modelInput(samples: Float32Array): { feats: Float32Array; frames: number; speechSeconds: number } {
  const fb = fbank(samples);
  const vad = voiceActivity(fb.energyDb);
  let keep = 0;
  for (let i = 0; i < fb.frames; i++) keep += vad.mask[i];
  let feats = fb.feats;
  let frames = fb.frames;
  if (keep >= 50 && keep < fb.frames) {
    feats = new Float32Array(keep * MEL_BINS);
    let o = 0;
    for (let i = 0; i < fb.frames; i++) {
      if (!vad.mask[i]) continue;
      feats.set(fb.feats.subarray(i * MEL_BINS, (i + 1) * MEL_BINS), o * MEL_BINS);
      o++;
    }
    frames = keep;
  }
  return { feats: meanNormalise(feats, frames), frames, speechSeconds: vad.speechSeconds };
}

// ---- learning: is this sample good enough? ----

/** Per sample: at least this much speech; per device: SAMPLES_NEEDED samples and SPEECH_NEEDED seconds. HiveBot's five
 *  learning sentences hold only 11-15 s of speech at a normal pace (measured), so 15 s could never be reached there. */
export const MIN_SAMPLE_SPEECH = 1.0;
export const SAMPLES_NEEDED = 5;
export const SPEECH_NEEDED = 10;

export function sampleQuality(samples: Float32Array): { speechSeconds: number; usable: boolean; reason?: string } {
  const fb = fbank(samples);
  const vad = voiceActivity(fb.energyDb);
  const speechSeconds = vad.speechSeconds;
  let clipped = 0;
  for (let i = 0; i < samples.length; i++) if (Math.abs(samples[i]) >= 0.999) clipped++;
  if (speechSeconds < MIN_SAMPLE_SPEECH) return { speechSeconds, usable: false, reason: `too short: ${speechSeconds.toFixed(1)} s of speech, say the whole sentence (at least ${MIN_SAMPLE_SPEECH} s)` };
  if (samples.length && clipped / samples.length > 0.002) return { speechSeconds, usable: false, reason: 'clipped: the recording is too loud, move back from the microphone a little' };
  if (vad.loudDb - vad.floorDb < 12) return { speechSeconds, usable: false, reason: 'noisy: there is too much background sound, try somewhere quieter' };
  if (vad.loudDb < -50) return { speechSeconds, usable: false, reason: 'too quiet: speak closer to the microphone' };
  return { speechSeconds, usable: true };
}

// ---- embeddings and the decision ----

export function normalise(v: ArrayLike<number>): number[] {
  let s = 0;
  for (let i = 0; i < v.length; i++) s += v[i] * v[i];
  const n = Math.sqrt(s) || 1;
  return Array.from(v, (x) => x / n);
}

export const dot = (a: ArrayLike<number>, b: ArrayLike<number>) => {
  let s = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) s += a[i] * b[i];
  return s;
};

/** The voiceprint of several samples: the mean of their unit embeddings, scaled to length 1 again. */
export function meanPrint(embs: ArrayLike<number>[]): number[] {
  if (!embs.length) throw new Error('no embeddings');
  const sum = new Array<number>(embs[0].length).fill(0);
  for (const e of embs) {
    const u = normalise(e);
    for (let i = 0; i < sum.length; i++) sum[i] += u[i] ?? 0;
  }
  return normalise(sum);
}

// ---- learning over time (R182) ----

/** A recording teaches only when it is this sure and long, and clearly nobody else (measured: same voice 0.83-0.91,
 *  others up to 0.37; the same person on another microphone 0.36-0.54). */
export const LEARN = { minScore: 0.5, overThreshold: 0.1, minSpeech: 1.5, margin: 0.2, newDevice: 5, full: 10, memory: 50 };

/** What was taught (`a`, never changes by itself) and the running mean of what was heard since (`l`, `n` sentences). */
export interface LearnedPrint {
  a?: number[];
  l?: number[];
  n?: number;
}

/**
 * May this recording teach the voiceprint of `name`? It is compared with the TAUGHT voiceprints only, never with what
 * was learned by itself, so the voice can't drift step by step towards someone else.
 */
export function mayLearn(emb: ArrayLike<number>, taught: Print[], name: string, threshold: number, speechSeconds: number): boolean {
  if (speechSeconds < LEARN.minSpeech) return false;
  const u = normalise(emb);
  let own = -1;
  let rest = -1;
  for (const p of taught) {
    const s = dot(u, p.vector);
    if (p.name === name && p.role !== 'self') own = Math.max(own, s);
    else rest = Math.max(rest, s);
  }
  return own >= Math.max(LEARN.minScore, threshold + LEARN.overThreshold) && own - rest >= LEARN.margin;
}

/** Adds one recording: the mean of the last 50 or so, so it follows a voice that slowly changes. */
export function learnFrom(p: LearnedPrint, emb: ArrayLike<number>): LearnedPrint {
  const u = normalise(emb);
  const n = p.n ?? 0;
  const w = 1 / (Math.min(n, LEARN.memory - 1) + 1);
  return { ...p, l: u.map((x, i) => (p.l?.[i] ?? 0) * (1 - w) + x * w), n: n + 1 };
}

/** The voiceprint to compare with: what was taught, for at most half what was learned. A device that was never taught
 *  has one after 5 recordings. */
export function printOf(p: LearnedPrint): number[] | undefined {
  const n = p.n ?? 0;
  if (!p.a) return p.l && n >= LEARN.newDevice ? normalise(p.l) : undefined;
  if (!p.l || !n) return p.a;
  const w = 0.5 * Math.min(1, n / LEARN.full);
  const l = normalise(p.l);
  return normalise(p.a.map((x, i) => x * (1 - w) + l[i] * w));
}

export interface Print {
  name: string;
  role: 'owner' | 'known' | 'self';
  device: string;
  vector: ArrayLike<number>;
}

/**
 * Who is talking: each person's best score over their devices; the highest score wins whatever its kind (so a robot
 * hearing its own voice is `self`, not the owner, when its own voice scores higher); `other` only when even the best
 * is below the threshold. Too little speech: `unknown`.
 */
export function decide(emb: ArrayLike<number>, prints: Print[], threshold: number, speechSeconds: number): SpeakerResult {
  const base = { threshold, speechSeconds };
  if (speechSeconds < MIN_CHECK_SPEECH) return { decision: 'unknown', ...base, reason: `too short: ${speechSeconds.toFixed(1)} s of speech (needs ${MIN_CHECK_SPEECH} s)` };
  const u = normalise(emb);
  const best = new Map<string, { p: Print; score: number }>();
  for (const p of prints) {
    const key = `${p.role}:${p.name}`;
    const score = dot(u, p.vector);
    const had = best.get(key);
    if (!had || score > had.score) best.set(key, { p, score });
  }
  let top: { p: Print; score: number } | undefined;
  for (const b of best.values()) if (!top || b.score > top.score) top = b;
  const round = (x: number) => Math.round(x * 1000) / 1000;
  if (!top) return { decision: 'other', ...base, reason: 'no voiceprints' };
  if (top.score < threshold) return { decision: 'other', score: round(top.score), ...base };
  return { decision: top.p.role, name: top.p.name, score: round(top.score), ...base };
}
