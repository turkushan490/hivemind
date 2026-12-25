// R174: voice ID. The model is a stand-in: an embedding made from the pitch of the test tone, or a small Node process
// instead of the Python worker. The real model is measured with server/voiceid/bench.mjs.
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { decide, dot, fbank, learnFrom, mayLearn, meanPrint, normalise, printOf, type LearnedPrint, MEL_BINS, readWav, resampleTo16k, sampleQuality, writeWav16k, type Print } from '../src/services/voiceIdDsp.js';

const stt = vi.hoisted(() => ({ text: 'turn on the lamp', ms: 0 }));
vi.mock('../src/services/voice.js', async (orig) => ({
  ...(await orig<typeof import('../src/services/voice.js')>()),
  transcribe: async () => {
    if (stt.ms) await new Promise((r) => setTimeout(r, stt.ms));
    return stt.text;
  },
}));

/** Speech-like sound: a tone with overtones in bursts, with quiet noise between them. */
function voice(hz: number, seconds: number, gain = 0.2): Float32Array {
  const x = new Float32Array(Math.round(seconds * 16000));
  for (let i = 0; i < x.length; i++) {
    const t = i / 16000;
    const on = t % 0.6 < 0.45;
    x[i] = (on ? gain * (Math.sin(2 * Math.PI * hz * t) + 0.5 * Math.sin(4 * Math.PI * hz * t)) : 0) + 0.0005 * Math.sin(i * 12.9898);
  }
  return x;
}
const wav = (hz: number, seconds = 3) => writeWav16k(voice(hz, seconds));
/** Stand-in for the model: which band is loudest. */
const bandOf = (feats: Float32Array, frames: number) => {
  const v = new Array<number>(8).fill(0);
  const sum = new Float64Array(MEL_BINS);
  for (let f = 0; f < frames; f++) for (let m = 0; m < MEL_BINS; m++) sum[m] += feats[f * MEL_BINS + m] ** 2;
  v[Math.floor(sum.indexOf(Math.max(...sum)) / 10)] = 1;
  return v;
};

describe('R174 the sound maths', () => {
  it('the filterbank matches a plain, separately written one', () => {
    const x = voice(440, 0.1);
    const { feats, frames } = fbank(x);
    expect(frames).toBe(8);
    // Frame 3, computed the slow way: a direct Fourier sum and mel triangles from the formula.
    const f = Array.from(x.subarray(480, 880), (s) => s * 32768);
    const mean = f.reduce((a, b) => a + b, 0) / 400;
    const d = f.map((s) => s - mean);
    const w = d.map((s, i) => (s - 0.97 * (i ? d[i - 1] : d[0])) * (0.54 - 0.46 * Math.cos((2 * Math.PI * i) / 399)));
    const mel = (h: number) => 1127 * Math.log(1 + h / 700);
    const step = (mel(8000) - mel(20)) / 81;
    const power = Array.from({ length: 256 }, (_, k) => {
      let re = 0;
      let im = 0;
      w.forEach((s, n) => ((re += s * Math.cos((2 * Math.PI * k * n) / 512)), (im -= s * Math.sin((2 * Math.PI * k * n) / 512))));
      return re * re + im * im;
    });
    for (const m of [0, 7, 20, 41, 79]) {
      const c = mel(20) + (m + 1) * step;
      const e = power.reduce((a, p, k) => a + p * Math.max(0, 1 - Math.abs(mel(k * 31.25) - c) / step), 0);
      expect(feats[3 * MEL_BINS + m]).toBeCloseTo(Math.log(Math.max(e, 1.1920928955078125e-7)), 2);
    }
  });
  it('reads WAVs, also at another rate, and refuses other files', () => {
    const r = readWav(wav(300, 1));
    expect(r).toMatchObject({ rate: 16000 });
    expect(resampleTo16k(new Float32Array(24000), 24000)).toHaveLength(16000);
    expect(() => readWav(Buffer.alloc(100))).toThrow('not a WAV');
  });
  it('refuses learning samples that are short, clipped or noisy', () => {
    expect(sampleQuality(voice(300, 3)).usable).toBe(true);
    expect(sampleQuality(voice(300, 0.5)).reason).toContain('too short');
    expect(sampleQuality(voice(300, 3).map((s) => Math.max(-1, Math.min(1, s * 9)))).reason).toContain('clipped');
    expect(sampleQuality(new Float32Array(48000).map((_, i) => 0.1 * Math.sin(i))).reason).toContain('noisy');
  });
  it('decides: best device counts, own voice before the owner when it scores higher, short is unknown', () => {
    const p = (name: string, role: Print['role'], vector: number[], device = 'pc'): Print => ({ name, role, device, vector });
    const prints = [p('owner', 'owner', [0, 1, 0], 'robot'), p('owner', 'owner', [1, 0, 0]), p('jarvis', 'self', meanPrint([[1, 1, 0]]))];
    expect(decide([1, 0, 0], prints, 0.35, 2)).toMatchObject({ decision: 'owner', score: 1 });
    expect(decide([1, 1, 0], prints, 0.35, 2)).toMatchObject({ decision: 'self', name: 'jarvis' });
    expect(decide([0, 0, 1], prints, 0.35, 2)).toMatchObject({ decision: 'other', score: 0 });
    expect(decide([1, 0, 0], prints, 0.35, 0.5)).toMatchObject({ decision: 'unknown' });
  });
});

describe('R182 learning over time', () => {
  /** A voice as numbers: its own direction plus some of another one. */
  const mix = (own: number, other: number, noise = 0) => normalise([own, other, noise, 0]);
  const taught: Print[] = [{ name: 'owner', role: 'owner', device: 'pc', vector: mix(1, 0) }, { name: 'sam', role: 'known', device: 'pc', vector: mix(0, 1) }];
  it('learns only from long sentences that are surely this person', () => {
    expect(mayLearn(mix(1, 0.2), taught, 'owner', 0.35, 2)).toBe(true);
    expect(mayLearn(mix(1, 0.2), taught, 'owner', 0.35, 1)).toBe(false); // too short
    expect(mayLearn(mix(1, 0.9), taught, 'owner', 0.35, 2)).toBe(false); // could be sam
    expect(mayLearn(mix(0.4, 0, 1), taught, 'owner', 0.35, 2)).toBe(false); // not sure enough
    expect(mayLearn(mix(0.7, 0, 1), taught, 'owner', 0.6, 2)).toBe(false); // a stricter setting counts here too
  });
  it('gets better at how a voice sounds now, and can not be walked away from it step by step', () => {
    const now = mix(1, 0, 0.8);
    let p: LearnedPrint = { a: mix(1, 0) };
    const before = dot(now, printOf(p)!);
    for (let i = 0; i < 30; i++) p = learnFrom(p, now);
    expect(dot(now, printOf(p)!)).toBeGreaterThan(before + 0.05);
    // Someone who moves a little further every time: refused as soon as it is too far from what was taught.
    let far: LearnedPrint = { a: mix(1, 0) };
    for (let d = 0; d < 5; d += 0.02) if (mayLearn(mix(1, 0, d), taught, 'owner', 0.35, 2)) far = learnFrom(far, mix(1, 0, d));
    expect(dot(printOf(far)!, mix(1, 0))).toBeGreaterThan(0.8);
    expect(dot(printOf(far)!, mix(0, 0, 1))).toBeLessThan(0.6);
  });
  it('a device that was never taught counts after five sentences', () => {
    let p: LearnedPrint = {};
    for (let i = 0; i < 4; i++) p = learnFrom(p, mix(1, 0));
    expect(printOf(p)).toBeUndefined();
    expect(printOf(learnFrom(p, mix(1, 0)))![0]).toBeCloseTo(1);
  });
});

let app: FastifyInstance;
let db: typeof import('../src/db/index.js').db;
let vid: typeof import('../src/services/voiceId.js');
let robot: { id: string; auth: Record<string, string> };
const web = { cookie: '' };
const pc = { authorization: 'Bearer hm_pc174' };
const user2 = { cookie: '' };

beforeAll(async () => {
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'hm-r174-'));
  ({ db } = await import('../src/db/index.js'));
  const { sha256 } = await import('../src/crypto.js');

  vid = await import('../src/services/voiceId.js');
  vid.configureVoiceId({ embed: async (f, n) => bandOf(f, n) });
  (await import('../src/services/voiceIdSelf.js')).configureVoiceIdSelf({ busy: () => true });
  db.prepare("INSERT INTO users (id, username, pw_hash, role) VALUES ('u1', 'boss', 'x', 'admin'), ('u2', 'guest', 'x', 'user')").run();
  db.prepare("INSERT INTO api_tokens (id, user_id, name, token_hash, prefix) VALUES ('t1', 'u1', 'pc', ?, 'hm_pc')").run(sha256('hm_pc174'));
  const name = /COOKIE = '([^']+)'/.exec(readFileSync(new URL('../src/api/auth.ts', import.meta.url), 'utf8'))![1];
  for (const [u, h] of [['u1', web], ['u2', user2]] as const) {
    db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)').run(sha256(`s-${u}`), u, Date.now() + 1e7);
    h.cookie = `${name}=s-${u}`;
  }
  const made = (await import('../src/services/robots.js')).createRobot('u1', { name: 'Desk' });
  robot = { id: made.robot.id, auth: { authorization: `Bearer ${made.token}` } };
  app = (await import('fastify')).default();
  await app.register((await import('@fastify/cookie')).default);
  app.addHook('preHandler', (await import('../src/api/scope.js')).scopeGuard);
  (await import('../src/api/voice.js')).voiceRoutes(app);
  await app.ready();

});
afterAll(async () => {
  await vid?.stopVoiceId();
  await app?.close();
});
beforeEach(() => {
  stt.ms = 0;
});

const post = (url: string, headers: Record<string, string>, body?: Buffer | object) => app.inject({ method: 'POST', url, headers: { ...headers, ...(Buffer.isBuffer(body) && { 'content-type': 'audio/wav' }) }, payload: body ?? {} });
const set = (headers: Record<string, string>, payload: object) => app.inject({ method: 'PUT', url: '/api/settings/voice-id', headers, payload });
const samples = (who: Record<string, string>, q = '') => post(`/api/voice/speakers/owner/samples${q}`, who, wav(300));

describe('R174 voice ID over the API', () => {
  it('off, or nobody learned: the answer is exactly as before', async () => {
    expect((await post('/api/voice/transcribe', pc, wav(300))).json()).toEqual({ text: stt.text });
    expect((await post('/api/voice/speakers/check', pc, wav(300))).statusCode).toBe(409);
    expect((await set(web, { enabled: true })).json()).toMatchObject({ enabled: true, threshold: 0.35 });
    expect((await post('/api/voice/transcribe', pc, wav(300))).json()).toEqual({ text: stt.text });
  });

  it('only an admin on the page changes settings, opens learning and forgets; a token never', async () => {
    for (const who of [pc, robot.auth, user2]) {
      expect((await set(who, { enabled: false })).statusCode).toBe(403);
      expect((await post('/api/voice/speakers/enrol/open', who, { device: 'pc' })).statusCode).toBe(403);
      expect((await app.inject({ method: 'DELETE', url: '/api/voice/speakers/owner', headers: who })).statusCode).toBe(403);
      expect((await samples(who)).statusCode).toBe(403);
    }
    expect((await samples({})).statusCode).toBe(401);
  });

  it('learning on the PC app: closed is 403 enrol_closed, open works, five sentences make a voiceprint', async () => {
    expect((await samples(pc)).json()).toMatchObject({ code: 'enrol_closed' });
    expect((await post('/api/voice/speakers/enrol/open', web, { device: 'pc' })).statusCode).toBe(200);
    expect((await samples(robot.auth)).statusCode).toBe(403); // open for the PC, not for the robot
    expect((await post('/api/voice/speakers/owner/finish', pc)).json()).toMatchObject({ code: 'not_enough' });
    for (let i = 1; i <= 5; i++) expect((await samples(pc, '?device=robot')).json()).toMatchObject({ usable: true, device: 'pc', samples: i, ready: i === 5 });
    const stored = db.prepare('SELECT pcm_enc FROM voice_samples LIMIT 1').get() as { pcm_enc: string };
    expect(stored.pcm_enc).not.toContain('|pc|');
    expect((await post('/api/voice/speakers/owner/finish', pc)).json()).toMatchObject({ ok: true, role: 'owner' });
    expect(db.prepare('SELECT COUNT(*) AS n FROM voice_samples').get()).toEqual({ n: 0 });
    expect((await samples(pc)).statusCode).toBe(403); // learning closed itself
    expect((db.prepare('SELECT print_enc FROM voice_prints').get() as { print_enc: string }).print_enc).not.toContain('[');
    const list = await app.inject({ method: 'GET', url: '/api/voice/speakers', headers: pc });
    expect(list.json().speakers).toMatchObject([{ name: 'owner', role: 'owner', devices: [{ device: 'pc', samples: 5 }] }]);
    expect(list.body).not.toMatch(/print|vector|enc/);
  });

  it('then knows the owner from someone else, also for the robot and in a burst, and keeps the last checks', async () => {
    expect((await post('/api/voice/transcribe', pc, wav(300))).json()).toMatchObject({ text: stt.text, speaker: { decision: 'owner', score: 1, threshold: 0.35 } });
    expect((await post('/api/voice/transcribe', robot.auth, wav(2500))).json().speaker).toMatchObject({ decision: 'other' });
    expect((await post('/api/voice/burst', robot.auth, wav(300, 1.6))).json()).toMatchObject({ text: stt.text, speaker: { decision: 'owner' } });
    expect((await post('/api/voice/transcribe', pc, wav(300, 0.6))).json().speaker).toMatchObject({ decision: 'unknown' });
    expect((await post('/api/voice/transcribe', user2, wav(300))).json()).toEqual({ text: stt.text }); // another user has nobody learned
    const h = (await app.inject({ method: 'GET', url: '/api/voice/speakers/history', headers: web })).json().checks;
    expect(h).toHaveLength(4);
    expect(h[2]).toMatchObject({ device: 'robot', decision: 'other' });
  });

  it('keeps learning by itself, also on a new device; off means off; a stranger teaches nothing', async () => {
    const devs = async () => Object.fromEntries(((await app.inject({ method: 'GET', url: '/api/voice/speakers', headers: web })).json().speakers[0].devices as { device: string; learned: number }[]).map((d) => [d.device, d.learned]));
    const start = await devs();
    await post('/api/voice/transcribe', robot.auth, wav(2500)); // a stranger
    await post('/api/voice/transcribe', pc, wav(300, 1)); // too short
    await new Promise((r) => setTimeout(r, 30));
    expect(await devs()).toEqual(start);
    for (let i = 0; i < 2; i++) await post('/api/voice/transcribe', { ...robot.auth }, wav(300));
    await new Promise((r) => setTimeout(r, 30));
    expect((await devs()).robot).toBe((start.robot ?? 0) + 2);
    expect((await set(web, { learn: false })).json()).toMatchObject({ enabled: true, learn: false });
    await post('/api/voice/transcribe', robot.auth, wav(300));
    await new Promise((r) => setTimeout(r, 30));
    expect((await devs()).robot).toBe((start.robot ?? 0) + 2);
    expect((await set(web, { learn: true })).json().learn).toBe(true);
  });

  it('a broken or slow check never holds up the text', async () => {
    vid.configureVoiceId({ embed: async () => Promise.reject(new Error('gone')) });
    expect((await post('/api/voice/transcribe', pc, wav(300))).json()).toMatchObject({ text: stt.text, speaker: { decision: 'unknown', reason: expect.stringContaining('gone') } });
    vid.configureVoiceId({ embed: () => new Promise(() => {}), lateMs: 60 });
    const t = Date.now();
    expect((await post('/api/voice/transcribe', pc, wav(300))).json().speaker).toMatchObject({ decision: 'unknown', reason: expect.stringContaining('too late') });
    expect(Date.now() - t).toBeLessThan(1500);
    vid.configureVoiceId({ embed: async (f, n) => bandOf(f, n), lateMs: 300 });
  });

  it('old samples are deleted after 24 hours; a copied voiceprint is worth nothing; forgetting is for real', async () => {
    await samples(web);
    expect(vid.sweepSamples()).toBe(0);
    expect(vid.sweepSamples(Date.now() + vid.SAMPLE_TTL_MS + 1000)).toBe(1);
    db.prepare("INSERT INTO voice_prints SELECT 'u2', name, device, role, print_enc, samples, speech_seconds, created_at FROM voice_prints WHERE owner_id = 'u1'").run();
    expect((await post('/api/voice/transcribe', user2, wav(300))).json().speaker.decision).not.toBe('owner');
    expect((await app.inject({ method: 'DELETE', url: '/api/voice/speakers/owner', headers: web })).json()).toMatchObject({ ok: true });
    expect((await post('/api/voice/transcribe', pc, wav(300))).json()).toEqual({ text: stt.text });
  });
});

describe('R174 the whole app', () => {
  it('lets sound through to the voice routes only (other writes must be JSON)', async () => {
    const whole = await (await import('../src/app.js')).buildApp({ web: false } as never);
    try {
      for (const u of ['transcribe', 'burst', 'speakers/check?device=browser', 'speakers/owner/samples?device=browser'])
        expect([u, (await whole.inject({ method: 'POST', url: `/api/voice/${u}`, headers: { 'content-type': 'audio/wav' }, payload: wav(300) })).statusCode]).toEqual([u, 401]);
      expect((await whole.inject({ method: 'POST', url: '/api/voice/speakers/owner/finish', headers: { 'content-type': 'audio/wav' }, payload: wav(300) })).statusCode).toBe(415);
    } finally {
      await whole.close();
    }
  });
});

describe('R174 the model file and the worker', () => {
  it('a file with the wrong checksum is never used; the right one is', async () => {
    const m = await import('../src/services/voiceIdModel.js');
    const { createHash } = await import('node:crypto');
    const body = Buffer.alloc(5000, 7);
    const srv = createServer((_q, r) => r.setHeader('content-length', body.length).end(body));
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const dir = mkdtempSync(join(tmpdir(), 'hm-r174m-'));
    (await import('../src/services/download.js')).setDownloadWait(async () => {});
    m.configureVoiceIdModel({ dir, url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/m`, size: body.length, sha256: '0'.repeat(64) });
    try {
      await expect(m.ensureVoiceIdModel()).rejects.toThrow('Could not get the voice ID model');
      expect(m.voiceIdModelReady()).toBeUndefined();
      expect(m.voiceIdModelStatus().state).toBe('error');
      m.configureVoiceIdModel({ sha256: createHash('sha256').update(body).digest('hex') });
      expect(readFileSync(await m.ensureVoiceIdModel())).toHaveLength(5000);
      expect(m.voiceIdModelStatus().state).toBe('ready');
    } finally {
      srv.close();
    }
  }, 20_000);

  it('a worker that dies fails its request and starts again', async () => {
    const { LineWorker } = await import('../src/services/voiceIdWorker.js');
    const js = join(mkdtempSync(join(tmpdir(), 'hm-r174w-')), 'w.cjs');
    writeFileSync(js, "console.log(JSON.stringify({ready:true,loadMs:1}));require('readline').createInterface({input:process.stdin}).on('line',l=>{const m=JSON.parse(l);if(m.op==='die')process.exit(1);console.log(JSON.stringify({id:m.id,ok:true}))})");
    const w = new LineWorker('test worker', () => ({ cmd: process.execPath, args: [js] }));
    w.keepAlive = true;
    try {
      expect(await w.request('ping', {}, 5000)).toMatchObject({ ok: true });
      await expect(w.request('die', {}, 5000)).rejects.toThrow('stopped');
      await vi.waitFor(() => expect(w.status()).toMatchObject({ running: true, restarts: 1 }), { timeout: 8000 });
      expect(await w.request('ping', {}, 5000)).toMatchObject({ ok: true });
    } finally {
      await w.stop();
    }
  }, 20_000);
});

