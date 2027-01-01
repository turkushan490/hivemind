// R338: music that loops, work asked by a program with its key, and model downloads. R339: a model stuck in a loop.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { bearer, testApp } from './helpers.js';

let app: FastifyInstance;
let db: typeof import('../src/db/index.js').db;
let jobs: typeof import('../src/services/outsideJobs.js');
let music: typeof import('../src/services/music.js');
let tools: typeof import('../src/agent/jobTools.js');
const until = async (ok: () => boolean) => { for (let i = 0; i < 300 && !ok(); i++) await new Promise((r) => setTimeout(r, 10)); expect(ok()).toBe(true); };
const as = (who: string) => ({ cookies: { hm_session: who } });
const ask = (payload: object, headers = bearer()) => app.inject({ method: 'POST', url: '/v1/jobs', headers, payload });
const look = (id: string, headers = bearer()) => app.inject({ method: 'GET', url: `/v1/jobs/${id}`, headers });
const statusOf = (id: string) => (db.prepare('SELECT status FROM outside_jobs WHERE id = ?').get(id) as { status: string }).status;
let myKey = '';
const may = (list: string[], who: object = as('u1'), id = myKey) => app.inject({ method: 'PUT', url: `/api/tokens/${id}/may`, ...who, payload: { may: list } });
let other: Record<string, string>;

beforeAll(async () => {
  ({ app, db } = await testApp('r338jobs', [['u1', 'admin'], ['u2', 'user']]));
  [jobs, music, tools] = await Promise.all([import('../src/services/outsideJobs.js'), import('../src/services/music.js'), import('../src/agent/jobTools.js')]);
  jobs.makers.picture = async ({ input }) => Array.from({ length: input.count }, (_, i) => ({ name: `picture-${i + 1}.png`, data: Buffer.from(`pic ${input.prompt}`) }));
  jobs.makers.music = ({ signal }) => new Promise((_, no) => signal.addEventListener('abort', () => no(new Error('Stopped'))));
  const { sha256 } = await import('../src/crypto.js');
  for (const id of ['u1', 'u2']) db.prepare("INSERT OR IGNORE INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, 9e15)").run(sha256(id), id);
  myKey = (db.prepare("SELECT id FROM api_tokens WHERE user_id = 'u1'").get() as { id: string }).id;
  const made = await app.inject({ method: 'POST', url: '/api/tokens', ...as('u1'), payload: { name: 'second' } });
  other = { authorization: `Bearer ${made.json().token}` };
  jobs.startOutsideJobs();
}, 60_000);
afterEach(() => vi.unstubAllGlobals());

describe('a job asked with a key', () => {
  it('is refused until the owner switches it on, and a key cannot do that itself', async () => {
    expect((await ask({ kind: 'picture', prompt: 'a cat' })).statusCode).toBe(403);
    expect((await may(['picture'], { headers: bearer() })).statusCode).toBe(403);
    expect((await may(['picture'], as('u2'))).statusCode).toBe(404);
    expect((await may(['everything'])).statusCode).toBe(400);
    expect((await may(['picture'])).statusCode).toBe(200);
    expect((await ask({ kind: 'music', description: 'x' })).statusCode).toBe(403);
    expect((await ask({ kind: 'picture', prompt: 'a cat' }, {} as never)).statusCode).toBe(401);
  });
  it('gives a number, the files, and shows in External; another key sees nothing of it', async () => {
    const r = await ask({ kind: 'picture', prompt: 'a red fox', count: 2 });
    expect(r.statusCode).toBe(202);
    const { id } = r.json();
    await until(() => statusOf(id) === 'done');
    const job = (await look(id)).json();
    expect(job.files.map((f: { name: string }) => f.name)).toEqual(['picture-1.png', 'picture-2.png']);
    expect((await app.inject({ method: 'GET', url: job.files[0].url, headers: bearer() })).body).toBe('pic a red fox');
    expect((await look(id, other as never)).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: job.files[0].url, headers: other })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/v1/jobs', headers: other })).json().jobs).toEqual([]);
    const row = db.prepare("SELECT status, text FROM extern_messages WHERE role = 'assistant' ORDER BY id DESC LIMIT 1").get() as { status: string; text: string };
    expect(row.status).toBe('done');
    expect(row.text).toContain('![picture-1.png](/api/files/raw?path=');
  });
  it('says what is wrong with a question, and never takes a workflow', async () => {
    for (const b of [{ kind: 'picture' }, { kind: 'picture', prompt: 'x', width: 9000, height: 512 }, { kind: 'picture', prompt: 'x', count: 99 }, { kind: 'workflow' }]) expect((await ask(b)).statusCode).toBe(400);
    const r = (await ask({ kind: 'picture', prompt: 'x', workflow: { 1: {} } })).json();
    expect((db.prepare('SELECT input FROM outside_jobs WHERE id = ?').get(r.id) as { input: string }).input).not.toContain('workflow');
  });
  it('can be stopped, waiting or running; the next one goes on', async () => {
    await may(['picture', 'music']);
    const a = (await ask({ kind: 'music', description: 'battle' })).json().id;
    await until(() => statusOf(a) === 'running');
    const b = (await ask({ kind: 'picture', prompt: 'never' })).json().id;
    const c = (await ask({ kind: 'picture', prompt: 'after' })).json().id;
    expect((await look(c)).json().before).toBe(2);
    const stop = (id: string) => app.inject({ method: 'POST', url: `/v1/jobs/${id}/stop`, headers: bearer() });
    expect((await stop(b)).json()).toEqual({ stopped: true });
    expect((await stop(a)).json()).toEqual({ stopped: true });
    await until(() => statusOf(c) === 'done');
    expect([statusOf(a), statusOf(b)]).toEqual(['stopped', 'stopped']);
  });
  it('goes on after a restart', async () => {
    db.prepare("INSERT INTO outside_jobs (id, owner_id, token_id, client, kind, input, status, tries, made_at) VALUES ('cut', 'u1', ?, 'X', 'picture', '{\"prompt\":\"again\",\"count\":1}', 'running', 1, 5)").run(myKey);
    jobs.startOutsideJobs();
    await until(() => statusOf('cut') === 'done');
  });
  it('keeps to one model, unless somebody waits too long', () => {
    const r = (id: number, kind: string, made_at: number) => ({ id, kind, input: '{}', made_at });
    const list = [r(1, 'music', 1000), r(2, 'picture', 2000)];
    expect(jobs.pickNext(list, 'picture:', 5000)!.id).toBe(2);
    expect(jobs.pickNext(list, 'picture:', 700_000)!.id).toBe(1);
    expect(jobs.pickNext([], 'x', 1)).toBeUndefined();
  });
});

describe('music', () => {
  it('cuts a loop whose end runs on into its start', () => {
    // 120 bpm: a drum and a changing tone every half second, in bars of two seconds; quiet start and a silent end.
    const RATE = 48_000;
    const n = 40 * RATE;
    const pcm = new Int16Array(n * 2);
    const notes = [220, 262, 330, 392];
    for (let i = 0; i < n; i++) {
      const t = i / RATE;
      const beat = Math.floor(t * 2);
      const into = t * 2 - beat;
      const loud = t < 4 ? t / 8 : t > 36 ? 0 : 1;
      const v = loud * (9000 * Math.sin(2 * Math.PI * notes[beat % 4] * t) * (1 - into * 0.6) + (beat % 4 === 0 ? 9000 : 3000) * Math.exp(-into * 12) * Math.sin(2 * Math.PI * 60 * t));
      pcm[i * 2] = pcm[i * 2 + 1] = Math.round(v);
    }
    const out = music.cutLoop(pcm, 16, 120);
    const secs = out.length / 2 / RATE;
    expect(Math.abs(secs / 2 - Math.round(secs / 2))).toBeLessThan(0.02); // whole bars
    expect(secs).toBeGreaterThan(12);
    let usual = 0;
    for (let i = 2; i < out.length; i += 2) usual = Math.max(usual, Math.abs(out[i] - out[i - 2]));
    expect(Math.abs(out[0] - out[out.length - 2])).toBeLessThanOrEqual(usual);
  });
  it('checks what was asked', () => {
    expect(music.musicWish({ description: 'calm', key: 'd minor', loop: true })).toMatchObject({ key: 'D minor', seconds: 60, bpm: 120, loop: true });
    expect(music.musicWish({ description: 'x', key: 'heroic', loop: 'seamless' })).toMatchObject({ key: 'A minor', loop: true });
    expect(music.musicWish({ description: 'x', loop: 'false' }).loop).toBe(false);
    for (const a of [{}, { description: 'x', seconds: 9999 }]) expect(() => music.musicWish(a)).toThrow();
  });
});

describe('download_model', () => {
  const dir = mkdtempSync(join(tmpdir(), 'r338-'));
  mkdirSync(join(dir, 'loras'));
  const link = 'https://huggingface.co/a/b/blob/main/x.safetensors';
  const file = { url: 'https://huggingface.co/a/b/resolve/main/x.safetensors', page: 'https://huggingface.co/a/b', file: 'x.safetensors', folder: 'loras', dest: join(dir, 'loras', 'x.safetensors'), size: 5e6, licence: 'mit' };
  const tool = async (now: string, role = 'admin') => {
    const { createChat } = await import('../src/services/chatStore.js');
    chat ??= createChat('u1', { title: 'R338', lock: 'locked' }) as never;
    return tools.jobTools({ user: { id: 'u1', username: 'u1', role } as never, chat: chat!, chatPictures: [], now, modelsDir: dir, look: async () => file }).find((t) => t.def.function.name === 'download_model')!;
  };
  let chat: never | undefined;
  const count = () => (db.prepare("SELECT COUNT(*) AS n FROM outside_jobs WHERE kind = 'download'").get() as { n: number }).n;
  it('asks first; only the user starts it', async () => {
    jobs.makers.download = async () => [];
    const s = new AbortController().signal;
    await expect((await tool('hi', 'user')).run({ link }, s)).rejects.toThrow(/admin/);
    const asked = (await (await tool('download this')).run({ link, folder: 'loras' }, s)) as { event: { question: string; buttons: string[] } };
    expect(asked.event.question).toMatch(/5 MB[\s\S]*mit/);
    await (await tool('no, wait')).run({ link, folder: 'loras' }, s);
    expect(count()).toBe(0);
    await (await tool(asked.event.buttons[0])).run({ link, folder: 'loras' }, s);
    expect(count()).toBe(1);
    expect(((await (await tool('how far?')).run({}, s)) as { text: string }).text).toContain('x.safetensors');
  });
  it('only model files of huggingface.co, only into a model folder', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ siblings: [{ rfilename: 'x.safetensors' }, { rfilename: 'run.py' }] }))));
    const s = new AbortController().signal;
    const go = (l: string, f = 'loras') => jobs.modelFromLink(l, f, dir, s);
    await expect(go('https://evil.test/a/b')).rejects.toThrow(/huggingface/);
    await expect(go('http://huggingface.co/a/b')).rejects.toThrow(/huggingface/);
    await expect(go('https://huggingface.co/a/b/blob/main/run.py')).rejects.toThrow(/Only/);
    await expect(go(link, '../..')).rejects.toThrow(/no model folder/);
  });
  it('throws away a file that is no model inside', async () => {
    writeFileSync(join(dir, 'page.gguf'), '<html>');
    expect(await jobs.looksRight(join(dir, 'page.gguf'))).toBe(false);
    writeFileSync(join(dir, 'ok.gguf'), 'GGUF....');
    expect(await jobs.looksRight(join(dir, 'ok.gguf'))).toBe(true);
  });
});

describe('a model stuck in a loop (R339)', () => {
  it('is noticed, and long normal code is not', async () => {
    const { StuckTail } = await import('../src/providers/loopGuard.js');
    const feed = (text: string) => {
      const g = new StuckTail();
      for (let i = 0; i < text.length; i += 7) { const p = g.push(text.slice(i, i + 7)); if (p) return p; }
      return undefined;
    };
    expect(feed(`var key := "${'%f_'.repeat(3000)}`)).toHaveLength(3);
    expect(feed(Array.from({ length: 400 }, (_, i) => `\t_theme.set_color("font_${i}", "Label", TEXT)\n`).join(''))).toBeUndefined();
    expect(feed(`x = [${'0, '.repeat(600)}]\n`.repeat(1) + 'done')).toBeUndefined();
  });
  it('stops the outside call and says why', async () => {
    db.prepare("INSERT INTO providers (id, preset, kind, name, base_url, local) VALUES ('cloud', 'custom', 'openai', 'Cloud', 'http://cloud.test/v1', 0)").run();
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/models')) return new Response(JSON.stringify({ data: [{ id: 'm', context_length: 32000 }] }), { headers: { 'content-type': 'application/json' } });
      const enc = new TextEncoder();
      return new Response(new ReadableStream({
        async pull(c) {
          if (init?.signal?.aborted) return c.error(new Error('aborted'));
          c.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: '%f_%f_%f_%f_' } }] })}\n\n`));
        },
      }), { headers: { 'content-type': 'text/event-stream' } });
    }));
    const r = await app.inject({ method: 'POST', url: '/v1/chat/completions', headers: bearer(), payload: { model: 'cloud/m', stream: true, messages: [{ role: 'user', content: 'write' }] } });
    expect(r.body).toContain('over and over');
  });
});

describe('R341: music for a game is not a coding task', () => {
  it('only when the game is where the music goes', async () => {
    const { isCodingTask } = await import('../src/agent/chatAgent.js');
    for (const t of ['Make 30 seconds of heroic battle music for my game that loops without a gap.', 'Maak muziek voor mijn nieuwe game', 'a calm song for the website']) expect(isCodingTask(t), t).toBe(false);
    for (const t of ['Fix the music in my game', 'Add a leaderboard for my game', 'Build a music player app', 'Write a script that plays music in my game']) expect(isCodingTask(t), t).toBe(true);
  });
});

describe('R343: music behind other pictures in ComfyUI', () => {
  it('says how many go first, then makes it', async () => {
    const { runMusic } = await import('../src/services/music.js');
    let turn = 0;
    const json = (v: unknown) => new Response(JSON.stringify(v));
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const u = String(url);
      if (u.endsWith('/prompt')) return json({ prompt_id: 'me' });
      if (u.includes('/view')) return new Response('song');
      if (u.endsWith('/queue')) return json(turn++ === 0 ? { queue_running: [[1, 'a']], queue_pending: [[9, 'late'], [3, 'me'], [2, 'b']] } : { queue_running: [[3, 'me']], queue_pending: [] });
      return json(turn < 2 ? {} : { me: { outputs: { out: { audio: [{ filename: 'x.flac', subfolder: '', type: 'temp' }] } } } });
    }));
    const said: string[] = [];
    const song = await runMusic('http://comfy', {}, new AbortController().signal, (t) => said.push(t), 5);
    vi.unstubAllGlobals();
    expect(song.toString()).toBe('song');
    expect(said).toEqual(['The music waits in line in ComfyUI: 2 before it', 'Making the music']);
  });
});
