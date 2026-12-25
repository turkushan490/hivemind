import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bearer, testApp } from './helpers.js';

/** R183: Lab → Voices → "Make a new voice" as a server job, without a workflow. */

let app: FastifyInstance;
let dataDir: string;
const port = 20381 + Math.floor(Math.random() * 400);
const admin = { cookie: '' };
const guest = { cookie: '' };

/** Stand-in for the voice worker and speech to text: /prep makes 2 clips per recording (slowly for "slow" files). */
const FAKE = `
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
http.createServer((req, res) => {
  if (req.url === '/health') return res.end('{"ok":true}');
  const chunks = [];
  req.on('data', (d) => chunks.push(d));
  req.on('end', () => {
    const raw = Buffer.concat(chunks);
    if (req.url === '/v1/audio/transcriptions') return res.end(JSON.stringify({ text: 'hello from the clip' }));
    const b = JSON.parse(raw.toString() || '{}');
    if (req.url === '/prep') {
      const go = () => {
        fs.mkdirSync(b.outDir, { recursive: true });
        const clips = [];
        let n = b.start;
        for (const src of b.inputs) for (let i = 0; i < 2; i++) {
          const p = path.join(b.outDir, b.prefix + '_' + String(n++).padStart(4, '0') + '.wav');
          fs.writeFileSync(p, path.basename(src) + ':' + i + ':' + 'x'.repeat(300));
          clips.push({ path: p, seconds: 6, db: -20, source: path.basename(src) });
        }
        res.end(JSON.stringify({ clips, dropped: {}, files: [] }));
      };
      return b.inputs.some((f) => /slow/.test(f)) ? setTimeout(go, 1500) : go();
    }
    if (req.url === '/speak') { res.setHeader('content-type', 'audio/wav'); return res.end('WAV:' + b.text); }
    res.statusCode = 404; res.end('{}');
  });
}).listen(Number(process.argv[2]), '127.0.0.1');
`;

const file = async (rel: string, owner = 'u1') => {
  mkdirSync(join(dataDir, 'files', rel, '..'), { recursive: true });
  writeFileSync(join(dataDir, 'files', rel), `audio ${rel}`);
  (await import('../src/services/files.js')).setOwner(rel, owner);
};

async function waitJob(id: string) {
  for (let i = 0; i < 100; i++) {
    const j = (await app.inject({ method: 'GET', url: `/api/voice/lab/jobs/${id}`, headers: admin })).json();
    if (j.state !== 'running') return j;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('job did not finish');
}

beforeAll(async () => {
  ({ app } = await testApp('voicelab', [
    ['u1', 'admin'],
    ['u2', 'user'],
  ]));
  dataDir = process.env.DATA_DIR!;
  const { db } = await import('../src/db/index.js');
  const { sha256 } = await import('../src/crypto.js');
  const name = /COOKIE = '([^']+)'/.exec(readFileSync(new URL('../src/api/auth.ts', import.meta.url), 'utf8'))![1];
  for (const [u, h] of [['u1', admin], ['u2', guest]] as const) {
    db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)').run(sha256(`s-${u}`), u, Date.now() + 1e7);
    h.cookie = `${name}=s-${u}`;
  }
  const fake = join(mkdtempSync(join(tmpdir(), 'hm-voicelabfake-')), 'fake.cjs');
  writeFileSync(fake, FAKE);
  (await import('../src/services/voiceTraining.js')).configureVoiceTraining({ port, launch: (p) => ({ cmd: process.execPath, args: [fake, String(p)] }) });
  await app.inject({ method: 'PUT', url: '/api/settings/voice', headers: bearer(), payload: { sttUrl: `http://127.0.0.1:${port}/v1`, sttModel: 'whisper-large-v3' } });
  await file('uploads/me.mp3');
  await file('uploads/me2.mp3');
  await file('uploads/slow.mp3');
  await file('uploads/notes.txt');
});
afterAll(async () => {
  await (await import('../src/services/voiceTraining.js')).stopVoiceWorker();
  await app?.close();
});

describe('Lab → Voices: make a voice (R183)', () => {
  it('needs the consent box, an admin web login and audio files in Files', async () => {
    const no = await app.inject({ method: 'POST', url: '/api/voice/lab/make', headers: admin, payload: { name: 'me', files: ['uploads/me.mp3'] } });
    expect(no.statusCode).toBe(400);
    expect(no.json().code).toBe('consent_required');
    const notAdmin = await app.inject({ method: 'POST', url: '/api/voice/lab/make', headers: guest, payload: { name: 'me', files: ['uploads/me.mp3'], consent: true } });
    expect(notAdmin.statusCode).toBe(403);
    const token = await app.inject({ method: 'POST', url: '/api/voice/lab/make', headers: bearer(), payload: { name: 'me', files: ['uploads/me.mp3'], consent: true } });
    expect(token.statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/voice/lab/make', headers: admin, payload: { name: 'me', files: ['uploads/notes.txt'], consent: true } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/voice/lab/make', headers: admin, payload: { name: 'me', files: ['../../etc/x.mp3'], consent: true } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/voice/lab/make', headers: admin, payload: { name: 'me', files: ['uploads/missing.mp3'], consent: true } })).statusCode).toBe(404);
    const list = (await app.inject({ method: 'GET', url: '/api/voice/lab', headers: guest })).json();
    expect(list).toMatchObject({ canManage: false, jobs: [] });
  });

  it('a browser recording is saved in Files under the voice', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/voice/lab/recordings?name=Me', headers: { ...admin, 'content-type': 'audio/wav' }, payload: Buffer.alloc(400, 1) });
    expect(res.statusCode).toBe(200);
    expect(res.json().path).toMatch(/^voices\/me\/recordings\/recording.*\.wav$/);
    const bad = await app.inject({ method: 'POST', url: '/api/voice/lab/recordings?name=..', headers: { ...admin, 'content-type': 'audio/wav' }, payload: Buffer.alloc(400, 1) });
    expect(bad.statusCode).toBe(400);
  });

  it('runs every step, says a test sentence, and lists the voice with its recordings', async () => {
    const start = await app.inject({ method: 'POST', url: '/api/voice/lab/make', headers: admin, payload: { name: 'Me', files: ['uploads/me.mp3'], consent: true } });
    expect(start.statusCode).toBe(200);
    const job = await waitJob(start.json().id);
    expect(job.state).toBe('done');
    expect(job.steps.map((s: { state: string }) => s.state)).toEqual(['done', 'done', 'done', 'done']);
    expect(readFileSync(join(dataDir, 'files', job.test), 'utf8')).toMatch(/^WAV:Hello!/);
    expect(JSON.parse(readFileSync(join(dataDir, 'voices', 'me', 'sources.json'), 'utf8'))).toMatchObject({ files: ['uploads/me.mp3'], consent: { by: 'u1' } });
    const lab = (await app.inject({ method: 'GET', url: '/api/voice/lab', headers: admin })).json();
    expect(lab.voices).toEqual([expect.objectContaining({ id: 'clone:me', recordings: 1, usedFor: [] })]);
    // The list r184's voice picker uses keeps its shape.
    expect((await app.inject({ method: 'GET', url: '/api/voice/voices', headers: bearer() })).json().cloned[0]).toMatchObject({ id: 'clone:me', name: 'me' });
  });

  it('the same name again is refused; "Make it better" adds recordings and keeps the previous version', async () => {
    expect((await app.inject({ method: 'POST', url: '/api/voice/lab/make', headers: admin, payload: { name: 'me', files: ['uploads/me2.mp3'], consent: true } })).statusCode).toBe(409);
    const start = await app.inject({ method: 'POST', url: '/api/voice/lab/make', headers: admin, payload: { name: 'me', files: ['uploads/me2.mp3'], consent: true, better: true } });
    expect((await waitJob(start.json().id)).state).toBe('done');
    expect(existsSync(join(dataDir, 'voices', 'me', 'voice.v1.json'))).toBe(true);
    expect(JSON.parse(readFileSync(join(dataDir, 'voices', 'me', 'sources.json'), 'utf8')).files).toEqual(['uploads/me.mp3', 'uploads/me2.mp3']);
  });

  it('one job at a time, and cancel stops it', async () => {
    const start = await app.inject({ method: 'POST', url: '/api/voice/lab/make', headers: admin, payload: { name: 'slowpoke', files: ['uploads/slow.mp3'], consent: true } });
    expect(start.statusCode).toBe(200);
    const id = start.json().id;
    expect((await app.inject({ method: 'POST', url: '/api/voice/lab/make', headers: admin, payload: { name: 'other', files: ['uploads/me.mp3'], consent: true } })).statusCode).toBe(409);
    // Someone else can't cancel it.
    expect((await app.inject({ method: 'POST', url: `/api/voice/lab/jobs/${id}/cancel`, headers: guest })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `/api/voice/lab/jobs/${id}/cancel`, headers: admin })).statusCode).toBe(200);
    const job = await waitJob(id);
    expect(job.state).toBe('cancelled');
    expect(existsSync(join(dataDir, 'voices', 'slowpoke', 'voice.json'))).toBe(false);
  });

  it('use, rename (only when unused) and delete', async () => {
    expect((await app.inject({ method: 'POST', url: '/api/voice/lab/voices/me/use', headers: admin, payload: { for: 'character', character: 'Jarvis' } })).json().usedFor).toEqual(['"jarvis"']);
    expect((await app.inject({ method: 'POST', url: '/api/voice/lab/voices/me/rename', headers: admin, payload: { to: 'myself' } })).statusCode).toBe(409);
    await app.inject({ method: 'PUT', url: '/api/settings/voice', headers: bearer(), payload: { appVoices: {} } });
    const ren = await app.inject({ method: 'POST', url: '/api/voice/lab/voices/me/rename', headers: admin, payload: { to: 'myself' } });
    expect(ren.statusCode).toBe(200);
    const def = JSON.parse(readFileSync(join(dataDir, 'voices', 'myself', 'voice.json'), 'utf8'));
    expect(def.id).toBe('clone:myself');
    expect(existsSync(def.refs[0].audio)).toBe(true);
    expect((await app.inject({ method: 'POST', url: '/api/voice/lab/voices/myself/use', headers: admin, payload: { for: 'default' } })).json().usedFor).toEqual(['the default voice (chat)']);
    expect((await app.inject({ method: 'DELETE', url: '/api/voice/lab/voices/myself', headers: guest })).statusCode).toBe(403);
    expect((await app.inject({ method: 'DELETE', url: '/api/voice/lab/voices/myself', headers: admin })).statusCode).toBe(200);
    expect(existsSync(join(dataDir, 'voices', 'myself'))).toBe(false);
  });
});
