import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bearer, testApp } from './helpers.js';

/**
 * R178 V1b: the Piper training job, with a stand-in trainer (and Piper process) on one local HTTP server. Checks the
 * order of things: clips → minutes → the trainer job → it gives way when something else waits for the GPU (checkpoint,
 * pause) → it goes on from the checkpoint → the voice is installed and says its test sentences.
 */

let app: FastifyInstance;
let server: Server;
let port = 0;
const posts: Record<string, any>[] = [];
let pauseAsked = false;
let polls = 0;
let tmp = '';

function fakeTrainer() {
  return createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const send = (o: unknown, type = 'application/json') => {
        res.setHeader('content-type', type);
        res.end(typeof o === 'string' ? o : JSON.stringify(o));
      };
      const url = req.url ?? '';
      // The Piper process (same stand-in).
      if (url === '/load') return send({ ok: true });
      if (url === '/speak') return send(`WAV:${JSON.parse(body).text}`, 'audio/wav');
      if (url === '/health') return send({ ok: true, busy: null, gpu: { name: 'Fake', usedMb: 0, totalMb: 16000 } });
      if (url === '/jobs' && req.method === 'POST') {
        posts.push(JSON.parse(body));
        polls = 0;
        pauseAsked = false;
        return send({ ok: true });
      }
      if (/\/jobs\/[^/]+\/pause$/.test(url)) {
        pauseAsked = true;
        return send({ ok: true });
      }
      const m = url.match(/^\/jobs\/([^/]+)$/);
      if (m) {
        polls++;
        if (pauseAsked) {
          // A checkpoint, like hm_piper_callback.py writes on SIGUSR1.
          const dir = join(process.env.DATA_DIR!, 'lab', 'train', m[1], 'ckpt');
          mkdirSync(dir, { recursive: true });
          writeFileSync(join(dir, 'last.ckpt'), 'ckpt');
          return send({ state: 'paused', step: 40 });
        }
        // The second run (after the pause) finishes.
        if (posts.length >= 2 && polls > 3) {
          const onnx = join(tmp, 'out.onnx');
          const json = join(tmp, 'out.onnx.json');
          writeFileSync(onnx, Buffer.alloc(1_100_000));
          writeFileSync(json, JSON.stringify({ audio: { sample_rate: 22050 }, phoneme_id_map: { _: [0] } }));
          return send({ state: 'done', step: 100, totalSteps: 100, onnx, json, ckpt: join(tmp, 'none.ckpt') });
        }
        return send({ state: 'training', step: polls, totalSteps: 100, loss: 1.5, etaS: 60 });
      }
      res.statusCode = 404;
      send({ error: 'not found' });
    });
  });
}

beforeAll(async () => {
  process.env.TRAIN_POLL_MS = '20';
  process.env.PIPER_QUIET_MS = '60';
  server = fakeTrainer();
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as { port: number }).port;
  process.env.TRAINER_URL = `http://127.0.0.1:${port}`;
  ({ app } = await testApp('r178train', [['u1', 'admin'], ['u2', 'user']]));
  tmp = mkdtempSync(join(tmpdir(), 'hm-piper-train-'));
  const piper = await import('../src/services/piper.js');
  piper.configurePiper({ dir: join(tmp, 'voices'), port, launch: () => ({ cmd: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] }) });
});
afterAll(async () => {
  delete process.env.TRAINER_URL;
  await (await import('../src/services/piper.js')).stopPiper();
  server?.close();
  await app?.close();
});

/** Stand-ins for Audio prep / Voice dataset: 30 clips of 8 s (4 minutes). */
function deps(saved: string[]) {
  const clipDir = join(tmp, 'clips');
  mkdirSync(clipDir, { recursive: true });
  const rows = Array.from({ length: 30 }, (_, i) => {
    const file = join(clipDir, `clip_${String(i + 1).padStart(4, '0')}.wav`);
    writeFileSync(file, 'RIFF');
    return { file, text: 'This is a clear sentence that someone said out loud here.', seconds: 8 };
  });
  return {
    prep: async () => ({ clips: [] }),
    dataset: async () => ({ dataset: 'hivebot-voice-jarvis', minutes: 4, clips: 30 }),
    rows: () => rows,
    hostKey: async () => 'gpu-test',
    freeGpu: async () => {},
    saveAudio: (name: string) => {
      saved.push(name);
      return `outputs/${name}`;
    },
  };
}

const until = async (ok: () => boolean, ms = 8000) => {
  const t0 = Date.now();
  while (!ok()) {
    if (Date.now() - t0 > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 15));
  }
};

describe('V1b: Piper training job', () => {
  it('is off until the "not tested yet" switch is on, and admins only', async () => {
    const off = await app.inject({ method: 'POST', url: '/api/voice/piper/train', headers: bearer(), payload: { voice: 'jarvis', files: ['a.mp3'] } });
    expect(off.statusCode).toBe(403);
    const user = await app.inject({ method: 'PUT', url: '/api/voice/piper-training', headers: bearer('u2'), payload: { enabled: true } });
    expect(user.statusCode).toBe(403);
    const on = await app.inject({ method: 'PUT', url: '/api/voice/piper-training', headers: bearer(), payload: { enabled: true } });
    expect(on.json()).toEqual({ enabled: true });
    const bad = await app.inject({ method: 'POST', url: '/api/voice/piper/train', headers: bearer(), payload: { voice: 'jarvis', files: ['notes.txt'] } });
    expect(bad.statusCode).toBe(400);
  });

  it('trains at the lowest priority: gives the GPU to a chat (checkpoint, pause), goes on from the checkpoint, installs the voice', async () => {
    const { startPiperTrain, getPiperJob } = await import('../src/services/piperTrain.js');
    const { withHostLock } = await import('../src/engine/run.js');
    const saved: string[] = [];
    const job = startPiperTrain('u1', { voice: 'Jarvis', files: ['voices/x.mp4'], providerId: 'p1' }, deps(saved));
    expect(job.voice).toBe('jarvis');
    await until(() => posts.length === 1 && polls > 1);
    expect(posts[0]).toMatchObject({ kind: 'piper', voice: 'jarvis', resume: false, device: 'gpu', base: 'en/en_US/lessac/medium' });
    // A chat asks for the GPU while the voice trains: it gets it once the training saved a checkpoint and paused.
    let chatRan = 0;
    await withHostLock('gpu-test', async () => void (chatRan = Date.now()), { label: 'Chat: llama', priority: 1 });
    expect(pauseAsked).toBe(true);
    await until(() => getPiperJob(job.id, 'u1')!.state === 'done', 10_000);
    const done = getPiperJob(job.id, 'u1')!;
    expect(chatRan).toBeGreaterThan(0);
    expect(posts).toHaveLength(2);
    expect(posts[1].resume).toBe(true);
    expect(done).toMatchObject({ minutes: 4, clips: 30, note: 'Ready: piper:jarvis' });
    expect(done.warning).toMatch(/thinner/);
    expect(done.tests).toHaveLength(3);
    expect(saved.filter((s) => s.startsWith('jarvis-test-'))).toHaveLength(3);
    const list = await app.inject({ method: 'GET', url: '/api/voice/voices', headers: bearer() });
    expect(list.json().piper.map((v: { id: string }) => v.id)).toEqual(['piper:jarvis']);
    expect(existsSync(join(tmp, 'voices', 'jarvis.onnx'))).toBe(true);
  });

  it('refuses too little speech', async () => {
    const { startPiperTrain, getPiperJob } = await import('../src/services/piperTrain.js');
    const job = startPiperTrain('u1', { voice: 'tiny', files: ['voices/y.mp3'] }, { ...deps([]), rows: () => [] });
    await until(() => getPiperJob(job.id, 'u1')!.state === 'error');
    expect(getPiperJob(job.id, 'u1')!.error).toMatch(/at least 2/);
  });
});
