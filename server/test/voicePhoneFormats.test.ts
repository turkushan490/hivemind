// R144: what a phone records reaches the speech server in a form it reads. The bytes decide the type (phones send
// wrong or empty types), and a recorder's .amr / .3gp / .caf is made a WAV first (ffmpeg is faked here).
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const converted = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVEfmt '), Buffer.alloc(2000, 2)]);
const toWav = vi.fn(async (_b: Buffer): Promise<Buffer> => converted);
vi.mock('../src/services/whisper.js', async (orig) => ({ ...(await orig<typeof import('../src/services/whisper.js')>()), audioToWav16k: (b: Buffer) => toWav(b) }));

let app: FastifyInstance;
const token = 'hm_phonetoken';
const auth = { authorization: `Bearer ${token}` };
const clip = (head: string | number[], size = 3000) => {
  const h = typeof head === 'string' ? Buffer.from(head, 'latin1') : Buffer.from(head);
  return Buffer.concat([h, Buffer.alloc(size - h.length, 7)]);
};
const AMR = clip('#!AMR\n');
const THREE_GP = clip('\0\0\0\x18ftyp3gp4\0\0\0\0');
const M4A = clip('\0\0\0\x20ftypM4A \0\0\0\0');
const WEBM = clip([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0, 0, 0, 0, 0]);
const OGG = clip('OggS\0\x02\0\0\0\0\0\0');
const CAF = clip('caff\0\x01\0\0\0\0\0\0');

beforeAll(async () => {
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'hm-voice-phone-'));
  const Fastify = (await import('fastify')).default;
  const cookie = (await import('@fastify/cookie')).default;
  const { db } = await import('../src/db/index.js');
  const { sha256 } = await import('../src/crypto.js');
  const { voiceRoutes } = await import('../src/api/voice.js');
  const { saveVoiceSettings } = await import('../src/services/voice.js');
  db.prepare("INSERT INTO users (id, username, pw_hash, role) VALUES ('u1', 'admin', 'x', 'admin')").run();
  db.prepare("INSERT INTO api_tokens (id, user_id, name, token_hash, prefix) VALUES ('t1', 'u1', 'test', ?, 'hm_phon')").run(sha256(token));
  saveVoiceSettings({ sttEngine: 'server', sttUrl: 'http://192.0.2.1:8000/v1', sttModel: 'whisper-1' } as Parameters<typeof saveVoiceSettings>[0]);
  app = Fastify();
  await app.register(cookie);
  voiceRoutes(app);
  await app.ready();
});
afterAll(() => app?.close());
afterEach(() => {
  vi.unstubAllGlobals();
  toWav.mockClear();
});

const send = (body: Buffer, type: string) => app.inject({ method: 'POST', url: '/api/voice/transcribe', headers: { ...auth, 'content-type': type }, payload: body });
const stubServer = () => {
  const fetch = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ text: 'hello' })));
  vi.stubGlobal('fetch', fetch);
  return () => fetch.mock.calls[0][1]!.body as FormData;
};

describe('speech to text from a phone', () => {
  it('tells the real type from the bytes', async () => {
    const { sniffAudio } = await import('../src/services/voice.js');
    expect(sniffAudio(AMR)).toBe('audio/amr');
    expect(sniffAudio(THREE_GP)).toBe('audio/3gpp');
    expect(sniffAudio(M4A)).toBe('audio/mp4');
    expect(sniffAudio(WEBM)).toBe('audio/webm');
    expect(sniffAudio(OGG)).toBe('audio/ogg');
    expect(sniffAudio(CAF)).toBe('audio/x-caf');
    expect(sniffAudio(clip('ID3\x04'))).toBe('audio/mpeg');
    expect(sniffAudio(clip([0xff, 0xf1, 0x50, 0x80]))).toBe('audio/adts');
    expect(sniffAudio(clip([0xff, 0xfb, 0x90, 0x00]))).toBe('audio/mpeg');
    expect(sniffAudio(Buffer.alloc(3000, 1))).toBeUndefined();
  });

  it('sends an iPhone recording (mp4/aac) and an Android one (webm/opus, ogg) as they are', async () => {
    for (const [body, type, name] of [
      [M4A, 'audio/mp4', 'speech.mp4'],
      [WEBM, 'audio/webm;codecs=opus', 'speech.webm'],
      [OGG, 'audio/ogg', 'speech.ogg'],
    ] as const) {
      const form = stubServer();
      const res = await send(body, type);
      expect(res.statusCode).toBe(200);
      expect((form().get('file') as File).name).toBe(name);
      vi.unstubAllGlobals();
    }
    expect(toWav).not.toHaveBeenCalled();
  });

  it('trusts the bytes over a wrong type: an m4a file the phone calls audio/x-unknown', async () => {
    const form = stubServer();
    const res = await send(M4A, 'audio/x-unknown');
    expect(res.statusCode).toBe(200);
    expect((form().get('file') as File).name).toBe('speech.mp4');
    expect(toWav).not.toHaveBeenCalled();
  });

  it('makes a recorder app’s .amr, .3gp and .caf a WAV first', async () => {
    for (const body of [AMR, THREE_GP, CAF]) {
      const form = stubServer();
      const res = await send(body, 'audio/x-unknown');
      expect(res.statusCode).toBe(200);
      expect((form().get('file') as File).name).toBe('speech.wav');
      expect((form().get('file') as File).size).toBe(converted.length);
      vi.unstubAllGlobals();
    }
    expect(toWav).toHaveBeenCalledTimes(3);
  });

  it('answers 422 with a plain message when the audio cannot be read', async () => {
    toWav.mockRejectedValueOnce(new Error('Could not convert the recording to WAV: Invalid data found'));
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const res = await send(clip('garbage-bytes'), 'audio/x-unknown');
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ code: 'unreadable_audio' });
    expect(res.json().error).toMatch(/could not read this recording/);
    expect(res.json().error).not.toMatch(/ffmpeg|Invalid data/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('answers 422 for an empty recording', async () => {
    const res = await send(Buffer.alloc(50, 1), 'audio/webm');
    expect(res.statusCode).toBe(422);
    expect(res.json().code).toBe('unreadable_audio');
  });
});
