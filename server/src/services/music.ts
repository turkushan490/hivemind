// R338: music from a description, with ACE-Step 1.5 in the owner's ComfyUI, under the same GPU turn as pictures.
// Only music: asked for one sword hit, one explosion or a coin, the model made five or six hits and noise (2027-01-01),
// so there is no tool for short sound effects.
import { randomInt } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FFMPEG, inTmp, run } from '../agent/boxKit.js';
import { baseUrlOf, comfyError, freeComfy } from '../agent/chatImages.js';
import { getChatModelSettings } from '../agent/chatModelSettings.js';
import type { User } from '../api/auth.js';
import { gpuFreerFor, resolverFor } from '../api/providers.js';
import { withHostLock } from '../engine/run.js';
import { makeRoomForComfy, withComfyRoom } from './comfyRoom.js';
import { talkActive } from './gpuPriority.js';
import { comfyClient } from './usageLog.js';

const RATE = 48_000;
/** The model file is 10 GB; ComfyUI loads its parts one after another. */
const MUSIC_ROOM = 8 * 1024 ** 3;
export const MAX_SECONDS = 240;
const KEYS = /^([A-G])(#|b)? (major|minor)$/;

export interface MusicWish {
  description: string;
  seconds: number;
  bpm: number;
  key: string;
  loop: boolean;
}

/** What was asked, checked and filled in. */
export function musicWish(a: Record<string, unknown>): MusicWish {
  const description = String(a.description ?? '').trim();
  if (!description) throw new Error('Give a description of the music');
  const n = (v: unknown, or: number, min: number, max: number, what: string) => {
    const x = v === undefined || v === null || v === '' ? or : Number(v);
    if (!Number.isFinite(x) || x < min || x > max) throw new Error(`${what} goes from ${min} to ${max}`);
    return x;
  };
  // R345: a small model fills in any words: a wrong key or "seamless" is no reason to make nothing.
  const asked = String(a.key || 'A minor').trim().replace(/^[a-g]/, (c) => c.toUpperCase()).replace(/\s*(major|minor)$/i, (m) => ` ${m.trim().toLowerCase()}`);
  const key = KEYS.test(asked) && !/^(Cb|Fb|E#|B#)/.test(asked) ? asked : 'A minor';
  return { description: description.slice(0, 1000), seconds: n(a.seconds, 60, 10, MAX_SECONDS, 'seconds'), bpm: Math.round(n(a.bpm, 120, 40, 220, 'bpm')), key, loop: !!a.loop && !/^(?:false|no|none|off|0)$/i.test(String(a.loop).trim()) };
}

/** A loop is cut out of the middle of a longer song: the model starts softly and ends its songs. */
const songSeconds = (w: MusicWish) => Math.ceil(w.loop ? w.seconds + (2 * 240) / w.bpm + 20 : w.seconds);

export function musicGraph(w: MusicWish, model: string, seed: number): Record<string, { class_type: string; inputs: Record<string, unknown> }> {
  const seconds = songSeconds(w);
  return {
    '1': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: model } },
    '2': {
      class_type: 'TextEncodeAceStepAudio1.5',
      inputs: { clip: ['1', 1], tags: w.description, lyrics: '[Instrumental]', seed, bpm: w.bpm, duration: seconds, timesignature: '4', language: 'en', keyscale: w.key, generate_audio_codes: true, cfg_scale: 2, temperature: 0.85, top_p: 0.9, top_k: 0, min_p: 0 },
    },
    '3': { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['2', 0] } },
    '4': { class_type: 'EmptyAceStep1.5LatentAudio', inputs: { seconds, batch_size: 1 } },
    '5': { class_type: 'ModelSamplingAuraFlow', inputs: { model: ['1', 0], shift: 3 } },
    '6': { class_type: 'KSampler', inputs: { model: ['5', 0], positive: ['2', 0], negative: ['3', 0], latent_image: ['4', 0], seed, steps: 8, cfg: 1, sampler_name: 'euler', scheduler: 'simple', denoise: 1 } },
    '7': { class_type: 'VAEDecodeAudio', inputs: { samples: ['6', 0], vae: ['1', 2] } },
    // Temp folder: HiveMind fetches it right away.
    out: { class_type: 'PreviewAudio', inputs: { audio: ['7', 0] } },
  };
}

// ---- the sound itself (stereo, 16 bit) ----

/** How loud each hundredth of a second is. */
function levels(pcm: Int16Array): Float32Array {
  const step = (RATE / 100) * 2;
  const out = new Float32Array(Math.floor(pcm.length / step));
  for (let i = 0; i < out.length; i++) {
    let s = 0;
    for (let j = i * step; j < (i + 1) * step; j += 4) s += pcm[j] * pcm[j];
    out[i] = Math.sqrt(s / (step / 4));
  }
  return out;
}
/** How alike n values from a and from b are (-1 to 1). */
function alike(x: Float32Array | Int16Array, a: number, b: number, n: number, step = 1): number {
  let [sa, sb, saa, sbb, sab, c] = [0, 0, 0, 0, 0, 0];
  for (let i = 0; i < n; i += step) {
    const [p, q] = [x[a + i], x[b + i]];
    sa += p; sb += q; saa += p * p; sbb += q * q; sab += p * q; c++;
  }
  const d = Math.sqrt((saa - (sa * sa) / c) * (sbb - (sb * sb) / c));
  return d > 0 ? (sab - (sa * sb) / c) / d : 0;
}

/**
 * The piece that repeats best: whole bars, about `seconds` long, where the music behind the end sounds like the music at
 * the start. The end is blended into what comes before the first sample, so the last sample runs on into the first.
 */
export function cutLoop(pcm: Int16Array, seconds: number, bpm: number): Int16Array {
  const lv = levels(pcm);
  const loud = [...lv].sort((a, b) => a - b)[Math.floor(lv.length * 0.6)] * 0.5;
  const sec = (from: number) => lv.subarray(from, from + 100).reduce((n, x) => n + x, 0) / 100;
  let first = 0;
  while (first + 200 < lv.length && sec(first) < loud) first += 10;
  let last = lv.length - 100;
  while (last > first && sec(last) < loud) last -= 10;
  last += 100;
  const bar = 24_000 / bpm;
  const LOOK = 300;
  const mean = (from: number) => lv.subarray(from, from + LOOK).reduce((n, x) => n + x, 0) / LOOK;
  let best = { score: -2, at: first, long: 0 };
  // Fewer bars when the loud part is shorter than asked.
  for (let bars = Math.max(1, Math.round((seconds * 100) / bar) + 1), tries = 0; bars >= 1 && (tries < 3 || !best.long); bars--) {
    const long = Math.round(bars * bar);
    if (first + long + LOOK > last) continue;
    tries++;
    for (let at = first; at + long + LOOK <= last; at += 5) {
      // As loud on both sides too: a loud end before a soft start is heard as a step.
      const [x, y] = [mean(at), mean(at + long)];
      const score = alike(lv, at, at + long, LOOK) * (Math.min(x, y) / Math.max(x, y, 1));
      if (score > best.score) best = { score, at, long };
    }
  }
  if (!best.long) throw new Error('This song is too short to loop: ask for more seconds');
  // To the sample: the beats fall on each other within 30 ms.
  const start = best.at * (RATE / 100) * 2;
  const about = start + best.long * (RATE / 100) * 2;
  let end = about;
  let top = -2;
  const n = RATE;
  for (let shift = -1440; shift <= 1440; shift += 4) {
    const e = about + shift * 2;
    if (e + n > pcm.length) break;
    const s = alike(pcm, start, e, n, 16);
    if (s > top) [top, end] = [s, e];
  }
  const blend = Math.round(RATE * 0.1) * 2;
  const out = pcm.slice(start + blend, end + blend);
  // The last tenth of a second goes from the music behind the end to the music before the first sample.
  for (let i = 0; i < blend; i++) {
    const t = Math.floor(i / 2) / (blend / 2);
    out[out.length - blend + i] = Math.round(pcm[end + i] * (1 - t) + pcm[start + i] * t);
  }
  return out;
}

/** Silence at the end goes; as loud as it can be without distortion. */
export function tidy(pcm: Int16Array, loop: boolean): Int16Array {
  let peak = 0;
  for (const x of pcm) peak = Math.max(peak, Math.abs(x));
  if (peak < 300) throw new Error('The model made silence: try another description');
  let end = pcm.length - 1;
  if (!loop) while (end > 0 && Math.abs(pcm[end]) < 100) end--;
  const out = loop ? pcm.slice() : pcm.slice(0, (Math.floor(end / 2) + Math.round(RATE * 0.3)) * 2);
  const gain = 29_000 / peak;
  for (let i = 0; i < out.length; i++) out[i] = Math.round(out[i] * gain);
  return out;
}

export interface Song {
  data: Buffer;
  ext: 'ogg' | 'mp3';
  seconds: number;
}

/** ComfyUI's sound file as the song: cut, and packed. A loop is .ogg: mp3 adds silence at both ends, which is a gap. */
export function finishSong(raw: Buffer, w: MusicWish, signal: AbortSignal): Promise<Song> {
  return inTmp(async (dir) => {
    const at = (n: string) => join(dir, n);
    writeFileSync(at('in.flac'), raw);
    await run(FFMPEG(), ['-v', 'error', '-i', at('in.flac'), '-f', 's16le', '-ac', '2', '-ar', String(RATE), at('in.raw')], signal);
    const b = readFileSync(at('in.raw'));
    const all = new Int16Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length - (b.length % 4)));
    const pcm = tidy(w.loop ? cutLoop(all, w.seconds, w.bpm) : all, w.loop);
    writeFileSync(at('out.raw'), Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength));
    const ext = w.loop ? 'ogg' : 'mp3';
    await run(FFMPEG(), ['-v', 'error', '-f', 's16le', '-ac', '2', '-ar', String(RATE), '-i', at('out.raw'), ...(w.loop ? ['-c:a', 'libvorbis', '-q:a', '6'] : ['-c:a', 'libmp3lame', '-q:a', '2']), at(`x.${ext}`)], signal);
    return { data: readFileSync(at(`x.${ext}`)), ext, seconds: pcm.length / 2 / RATE } as Song;
  });
}

// ---- ComfyUI ----

/** The music model this ComfyUI has. */
export async function musicModelAt(base: string): Promise<string | undefined> {
  const res = await fetch(`${base}/object_info/CheckpointLoaderSimple`, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) return undefined;
  const info = (await res.json()) as { CheckpointLoaderSimple?: { input?: { required?: { ckpt_name?: [string[]] } } } };
  return info.CheckpointLoaderSimple?.input?.required?.ckpt_name?.[0]?.find((n) => /ace[_-]?step.*1\.5/i.test(n));
}

export async function runMusic(base: string, graph: unknown, signal: AbortSignal, onStatus?: (t: string) => void, everyMs = 1000): Promise<Buffer> {
  const ask = async <T>(path: string, init: RequestInit = {}) => {
    const r = await fetch(`${base}${path}`, { signal, ...init });
    const text = await r.text();
    if (!r.ok) throw new Error(`ComfyUI refused the music: ${text.slice(0, 300)}`);
    return (text ? JSON.parse(text) : {}) as T;
  };
  const post = (path: string, body: unknown, s = signal) => ask<{ prompt_id: string }>(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: s });
  const { prompt_id: id } = await post('/prompt', { prompt: graph, client_id: comfyClient('hivemind-music') });
  const MAX_MS = 15 * 60_000;
  let until = Date.now() + MAX_MS;
  let said = -1;
  try {
    for (;;) {
      if (Date.now() > until) throw new Error('ComfyUI took longer than 15 minutes for this song');
      await new Promise((r) => setTimeout(r, everyMs));
      if (signal.aborted) throw new Error('Stopped');
      const h = (await ask<Record<string, { status?: { status_str?: string; messages?: unknown }; outputs?: { out?: { audio?: { filename: string; subfolder: string; type: string }[] } } }>>(`/history/${id}`))[id];
      if (h?.status?.status_str === 'error') throw new Error(`ComfyUI failed: ${comfyError(h.status.messages)}`);
      const f = h?.outputs?.out?.audio?.[0];
      if (!f) {
        // R343: other programs' pictures go first: the 15 minutes start when it is this song's turn.
        const q = await ask<{ queue_running?: unknown[][]; queue_pending?: unknown[][] }>('/queue').catch(() => undefined);
        const mine = q?.queue_pending?.find((x) => x[1] === id);
        const before = mine ? (q!.queue_running?.length ?? 0) + q!.queue_pending!.filter((x) => Number(x[0]) < Number(mine[0])).length : 0;
        if (mine) until = Date.now() + MAX_MS;
        if (before !== said) onStatus?.(before ? `The music waits in line in ComfyUI: ${before} before it` : 'Making the music');
        said = before;
        continue;
      }
      const r = await fetch(`${base}/view?${new URLSearchParams({ filename: f.filename, subfolder: f.subfolder, type: f.type })}`, { signal });
      if (!r.ok) throw new Error(`The song could not be fetched (HTTP ${r.status})`);
      return Buffer.from(await r.arrayBuffer());
    }
  } catch (e) {
    const soon = () => AbortSignal.timeout(10_000);
    const q = await ask<{ queue_running?: unknown[][] }>('/queue', { signal: soon() }).catch(() => ({ queue_running: [] as unknown[][] }));
    if ((q.queue_running ?? []).some((x) => Array.isArray(x) && x[1] === id)) await post('/interrupt', { prompt_id: id }, soon()).catch(() => {});
    await post('/queue', { delete: [id] }, soon()).catch(() => {});
    throw e;
  }
}

/** One song, waiting its turn on the graphics card. */
export async function makeSong(user: User, w: MusicWish, o: { signal: AbortSignal; onStatus?: (t: string) => void; priority?: number; seed?: number; keepLoaded?: boolean }): Promise<Song> {
  const providerId = getChatModelSettings(user.id).images.providerId;
  if (!providerId) throw new Error('No ComfyUI is set (Settings → Chat → Pictures)');
  const provider = await resolverFor(user)(providerId);
  const base = baseUrlOf(providerId);
  const model = await musicModelAt(base);
  if (!model) throw new Error('ComfyUI has no music model: it needs ace_step_1.5_turbo_aio.safetensors (10 GB) in its checkpoints folder');
  o.onStatus?.('Waiting for the graphics card');
  const raw = await withHostLock(
    provider.hostKey,
    async () => {
      const room = async () => {
        const notes = await makeRoomForComfy(user.id, MUSIC_ROOM, 'background', { comfyProviderId: providerId, job: 'the music', signal: o.signal }).catch(() => [] as string[]);
        if (!talkActive()) await gpuFreerFor(user)(provider.hostKey, providerId).catch(() => {});
        return notes;
      };
      await room();
      o.onStatus?.('Making the music');
      try {
        return await withComfyRoom(() => runMusic(base, musicGraph(w, model, o.seed ?? randomInt(1, 2 ** 31)), o.signal, o.onStatus), room, { signal: o.signal, ...(o.onStatus && { onStatus: o.onStatus }) });
      } finally {
        if (!o.keepLoaded) await freeComfy(providerId).catch(() => {});
      }
    },
    { signal: o.signal, label: 'Music', model: 'comfyui', ...(o.priority && { priority: o.priority }) },
  );
  return finishSong(raw, w, o.signal);
}
