// R292: Blender's work, live and as a film. The kit runs for real with test/blender-stub in the place of Blender (python
// with numpy, else skipped); the service and its endpoints use hand-made steps and a stand-in for ffmpeg.
import { spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { beforeAll, describe, expect, it } from 'vitest';
import { bearer, testApp } from './helpers.js';

const python = ['python3', 'python'].find((p) => spawnSync(p, ['-c', 'import numpy']).status === 0);
const kit = resolve(__dirname, '../blender');
type Line = { n?: number; op?: string; line?: number; last?: 1; end?: 1; error?: string; new?: { name: string; p: string }[]; move?: { name: string; m: number[][] }[]; gone?: { name: string }[]; change?: { name: string }[] };

function build(script: string, opts: { steps?: boolean; breakSteps?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'hm-r292-'));
  let program = join(kit, 'hm_blender.py');
  if (opts.breakSteps) {
    // The same kit with a step reporter whose every look at the scene goes wrong.
    copyFileSync(program, join(dir, 'hm_blender.py'));
    writeFileSync(join(dir, 'hm_steps.py'), readFileSync(join(kit, 'hm_steps.py'), 'utf8').replace(/def seen\(\):/, 'def seen():\n    raise RuntimeError("no")\n\n\ndef seen_():'));
    program = join(dir, 'hm_blender.py');
  }
  writeFileSync(join(dir, 'job.json'), JSON.stringify({ script, formats: ['stl'], preview: false, ...(opts.steps !== false && { steps: true }) }));
  spawnSync(python!, [program, '--', join(dir, 'job.json')], { env: { ...process.env, PYTHONPATH: resolve(__dirname, 'blender-stub'), PYTHONDONTWRITEBYTECODE: '1' }, timeout: 100_000 });
  const f = join(dir, 'steps.jsonl');
  return {
    result: JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8')) as { ok: boolean; error?: string; parts: { faces: number; volume: number }[] },
    steps: existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as Line) : [],
  };
}
const PIECE = `body = ball("body",(0,0,20),(30,30,40),"green")
arm = limb("arm",[(14,0,25),(24,0,18)],4,"green")
move(arm,(2,0,0))
arm2 = mirror(arm)
c = box("cutter",(-5,5),(-30,0),(30,36),"red")
cut(body, c)
doll = blend("doll", body, arm, arm2)`;

describe.skipIf(!python)('R292 the kit tells what it does', { timeout: 200_000 }, () => {
  it('one step per helper, with the line, the parts and how they moved', () => {
    const { result, steps } = build(PIECE);
    expect(result.ok).toBe(true);
    expect(steps.map((s) => s.op ?? 'end')).toEqual(['ball', 'limb', 'move', 'mirror', 'box', 'cut', 'blend', 'finish', 'end']);
    expect(steps[2]).toMatchObject({ line: 3, move: [{ name: 'arm' }] });
    expect(steps[2].move![0].m[0][3]).toBeCloseTo(2, 3);
    expect(steps[5].gone).toMatchObject([{ name: 'cutter' }]);
    expect(steps[6].new).toMatchObject([{ name: 'doll' }]);
    expect(steps[6].gone).toHaveLength(3);
    expect(steps[7].last).toBe(1);
  });
  it('a whole figure shows its parts one by one; an error ends the steps with its line', () => {
    const { steps } = build('body = creature("frog", height=80, color="green")\nhat(body)\nx = nope(3)');
    expect(steps.filter((s) => s.line === 1).length).toBeGreaterThan(8);
    expect(steps.at(-1)).toMatchObject({ end: 1, line: 3 });
    expect(steps.at(-1)!.error).toContain('nope');
  });
  it('the model is the same with, without and with a broken live view', () => {
    const plain = build(PIECE, { steps: false });
    expect(plain.steps).toEqual([]);
    expect(build(PIECE).result.parts).toEqual(plain.result.parts);
    const broken = build(PIECE, { breakSteps: true });
    expect(broken.result.ok).toBe(true);
    expect(broken.result.parts).toEqual(plain.result.parts);
  });
});

describe('R292 following a build', () => {
  let app: Awaited<ReturnType<typeof testApp>>['app'];
  let svc: typeof import('../src/services/build3d.js');
  let store: typeof import('../src/services/chatStore.js');
  let folder: typeof import('../src/services/chatFolder.js');
  beforeAll(async () => {
    ({ app } = await testApp('r292', [['u1', 'admin'], ['u2', 'user']]));
    [svc, store, folder] = await Promise.all([import('../src/services/build3d.js'), import('../src/services/chatStore.js'), import('../src/services/chatFolder.js')]);
  });

  it('reads whole lines of a growing file only', async () => {
    const { followLines } = await import('../src/services/blender.js');
    const f = join(mkdtempSync(join(tmpdir(), 'hm-f-')), 's');
    const got: string[] = [];
    const w = followLines(f, (l) => got.push(...l), 20);
    writeFileSync(f, '{"a":1}\n{"b":');
    await new Promise((r) => setTimeout(r, 90));
    expect(got).toEqual(['{"a":1}']);
    appendFileSync(f, '"é"}\n');
    w.stop();
    expect(got).toEqual(['{"a":1}', '{"b":"é"}']);
  });

  it('gives the owner the steps while it runs, nobody else, and keeps them for the replay', async () => {
    const chat = store.createChat('u1', {});
    const told: string[] = [];
    let id = '';
    let mid: unknown;
    const r = await svc.buildLive(
      chat.id,
      'frog',
      'ball("a")',
      (e) => (told.push(e.state), (id = e.id)),
      async (onSteps) => {
        onSteps(['{"n":1,"op":"ball"}']);
        const url = `/api/chats/${chat.id}/build3d/${id}`;
        mid = (await app.inject({ url, headers: bearer('u1') })).json();
        expect((await app.inject({ url, headers: bearer('u2') })).statusCode).toBeGreaterThanOrEqual(403);
        const other = store.createChat('u1', {});
        expect((await app.inject({ url: `/api/chats/${other.id}/build3d/${id}`, headers: bearer('u1') })).statusCode).toBe(404);
        onSteps(['{"n":2,"op":"cut"}']);
        return { ok: true } as never;
      },
    );
    expect(mid).toMatchObject({ state: 'running', script: 'ball("a")', next: 1, more: false });
    expect(told).toEqual(['running', 'done']);
    const later = (await app.inject({ url: `/api/chats/${chat.id}/build3d/${id}?from=1`, headers: bearer('u1') })).json() as { state: string; lines: string[]; script?: string };
    expect(later).toMatchObject({ state: 'done', lines: ['{"n":2,"op":"cut"}'] });
    expect(later.script).toBeUndefined();
    const how = svc.howMade(r)!;
    expect(how.steps).toBe(2);
    expect(gunzipSync(how.data).toString().split('\n')).toHaveLength(3);
  });

  it('an unlocked chat shows its build only while unlock mode is on', async () => {
    const chat = store.createChat('u1', { lock: 'unlocked' } as never);
    if (chat.lock !== 'unlocked') store.setLock('u1', chat.id, 'unlocked');
    let id = '';
    await svc.buildLive(chat.id, 'x', '', (e) => (id = e.id), async (on) => (on(['{"n":1,"op":"ball"}']), { ok: true } as never));
    expect((await app.inject({ url: `/api/chats/${chat.id}/build3d/${id}`, headers: bearer('u1') })).statusCode).toBe(403);
  });

  it('a build that tells nothing shows no live view, and a failed one says why', async () => {
    const told: unknown[] = [];
    await svc.buildLive('c1', 'x', '', (e) => told.push(e), async () => ({ ok: true }) as never);
    expect(told).toEqual([]);
    await svc.buildLive('c1', 'x', '', (e) => told.push(e), async (on) => (on(['{"n":1,"op":"ball"}']), { ok: false, kind: 'script', error: 'line 2: bad' }) as never);
    expect(told.at(-1)).toMatchObject({ state: 'failed', error: 'line 2: bad' });
  });

  it('lets the pictures of the video in, and raw files nowhere else', async () => {
    const chat = store.createChat('u1', {});
    const raw = (url: string) => app.inject({ method: 'POST', url, headers: { ...bearer('u1'), 'content-type': 'application/octet-stream' }, payload: Buffer.from('x') });
    expect((await raw(`/api/chats/${chat.id}/build3d/video/abc?n=1`)).statusCode).toBe(404);
    expect((await raw(`/api/chats/${chat.id}/build3d/video`)).statusCode).toBe(415);
    expect((await raw(`/api/chats/${chat.id}/build3d/remake`)).statusCode).toBe(415);
  });

  it('makes a video from the pictures of the page and keeps it next to the model', async () => {
    // A stand-in for ffmpeg: copies what it reads to the output file.
    const dir = mkdtempSync(join(tmpdir(), 'hm-ff-'));
    const js = join(dir, 'ff.cjs');
    writeFileSync(js, `const o=process.argv.at(-1);process.stdin.pipe(require('fs').createWriteStream(o))`);
    const bin = join(dir, process.platform === 'win32' ? 'ff.cmd' : 'ff.sh');
    writeFileSync(bin, process.platform === 'win32' ? `@"${process.execPath}" "${js}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${js}" "$@"\n`);
    chmodSync(bin, 0o755);
    if (process.platform === 'win32') return; // .cmd files cannot be started without a shell; the image is Linux
    process.env.FFMPEG_BIN = bin;
    const chat = store.createChat('u1', {});
    const path = folder.saveInChatFolder('u1', chat, 'frog.build.gz', 'x', { sub: '3d/frog-v1' });
    expect(folder.listChatFolder(chat.id)).toEqual([]);
    const url = `/api/chats/${chat.id}/build3d/video`;
    expect((await app.inject({ method: 'POST', url, headers: bearer('u1'), payload: { build: 'chats/../../secret.build.gz' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url, headers: bearer('u1'), payload: { build: path, look: true } })).json()).toEqual({ busy: false });
    const { video } = (await app.inject({ method: 'POST', url, headers: bearer('u1'), payload: { build: path } })).json() as { video: string };
    // A second page asks for the same one: not made twice.
    expect((await app.inject({ method: 'POST', url, headers: bearer('u1'), payload: { build: path } })).statusCode).toBe(409);
    const post = (q: string, body?: Buffer, who = 'u1') => app.inject({ method: 'POST', url: `${url}/${video}?${q}`, headers: { ...bearer(who), ...(body && { 'content-type': 'application/octet-stream' }) }, ...(body && { payload: body }) });
    expect((await post('n=1', Buffer.from('not a picture'))).statusCode).toBe(400);
    expect((await post('n=2', Buffer.from([0xff, 0xd8, 1, 2, 3]))).statusCode).toBe(200);
    const done = (await post('end=1')).json() as { path: string };
    expect(done.path).toMatch(/3d\/frog-v1\/frog-how-it-was-made\.mp4$/);
    // Asked again: the same file, not made twice.
    expect((await app.inject({ method: 'POST', url, headers: bearer('u1'), payload: { build: path } })).json()).toMatchObject({ path: done.path });
  });
});
