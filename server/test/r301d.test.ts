// R301 D: Code-Any-Shape as a helper: installed by a button with pinned versions, a card that gets room by the rules of
// "unload when done", its program in the closed box, and its shape as a first version that is measured like every build.
import type { Chat, RouterStatus } from '@hivemind/shared';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { bearer, testApp } from './helpers.js';

const GB = 1024 ** 3;
const signal = new AbortController().signal;
let shape: typeof import('../src/services/anyShape.js');
let gpu: typeof import('../src/services/anyShapeGpu.js');
let tool: typeof import('../src/agent/draft3dTool.js');
let folder: typeof import('../src/services/chatFolder.js');
let app: Awaited<ReturnType<typeof testApp>>['app'];
let dir = '';
/** Stands in for the Python of the environment: writes a program, or is the closed box. */
const PY = `
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
const last = process.argv.at(-1);
if (basename(last) === 'job.json') {
  const j = JSON.parse(readFileSync(last, 'utf8'));
  const d = dirname(last);
  const bad = j.what === 'run' && /BAD/.test(j.program);
  if (!bad) writeFileSync(join(d, j.what === 'run' ? 'out.glb' : 'out.png'), j.what === 'run' ? 'glb of ' + Object.keys(process.env).filter((k) => /KEY|SECRET|DATA_DIR/.test(k)).length : 'drawn');
  writeFileSync(join(d, 'result.json'), JSON.stringify(bad ? { ok: false, error: 'line 2: an import is not allowed' } : { ok: true, fence: true }));
} else {
  const j = JSON.parse(readFileSync(0, 'utf8'));
  const said = readFileSync(j.picture, 'utf8');
  console.log('a stray print');
  if (said === 'full') console.log(JSON.stringify({ event: 'error', code: 'room', text: 'only 900 MB free on the graphics card' }));
  else console.log(JSON.stringify({ event: 'done', program: 'def geometry():\\n    return gf.box((1, 1, 1))' + (said === 'bad' ? ' # BAD' : ''), tokens: 40, finish: 'stop', note: said, loadS: 1, writeS: 2 }));
}
`;
beforeAll(async () => {
  ({ app } = await testApp('r301d', [['u1', 'admin'], ['m1', 'user']]));
  shape = await import('../src/services/anyShape.js');
  gpu = await import('../src/services/anyShapeGpu.js');
  tool = await import('../src/agent/draft3dTool.js');
  folder = await import('../src/services/chatFolder.js');
  dir = mkdtempSync(join(tmpdir(), 'hm-anyshape-'));
  writeFileSync(join(dir, 'python.mjs'), PY);
});

describe('R301 D1: the button', () => {
  it('needs the image, and only an admin may press it', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/any-shape', headers: bearer('m1') })).json()).toMatchObject({ ready: false, canInstall: false });
    expect((await app.inject({ method: 'POST', url: '/api/any-shape', headers: bearer('m1') })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/any-shape', headers: bearer('u1') })).statusCode).toBe(400);
  });
  it('installs pinned versions step by step, can be taken away, and leaves nothing after a failure', async () => {
    process.env.TRAINER_PYTHON = process.execPath;
    const ran: string[] = [];
    const site = join(dir, 'site');
    mkdirSync(site, { recursive: true });
    const fake: import('../src/services/anyShape.js').Runner = async (_c, args, o) => {
      ran.push(args.join(' '));
      o.line('a line');
      return args.at(-1)!.includes('getsitepackages') ? site : '';
    };
    await shape.installParts(fake);
    expect(shape.anyShapeStatus()).toMatchObject({ installed: true, job: { state: 'done', at: 5, of: 5 } });
    expect(ran.some((a) => a.includes('transformers==') && a.includes('geofunc=='))).toBe(true);
    expect(ran.some((a) => /code-any-shape @ https:\/\/github\.com\/dyfcalid\/code-any-shape\/archive\/[0-9a-f]{40}\.zip/.test(a))).toBe(true);
    expect(readFileSync(join(site, 'zz-training-stack.pth'), 'utf8').trim()).toBe(site);
    shape.removeParts();
    expect(existsSync(shape.partsDir())).toBe(false);
    await shape.installParts(async (_c, args) => {
      if (args.includes('pip')) throw new Error('no network');
      return site;
    });
    expect(shape.anyShapeStatus()).toMatchObject({ installed: false, job: { state: 'error', error: 'no network' } });
    expect(existsSync(shape.partsDir())).toBe(false);
    delete process.env.TRAINER_PYTHON;
  });
});

describe('R301 D3: room on a card', () => {
  type Route = RouterStatus['routes'][number];
  const card = (name: string, free: number, models: [string, number][] = [], busy = false): Route => ({ option: 0, name, cpu: false, uuid: `GPU-${name}`, freeBytes: free * GB, busy, models: models.map(([model, v]) => ({ model, sizeBytes: v * GB, vramBytes: v * GB })) });
  const room = async (routes: Route[], needs: Record<string, 'keep' | 'wait' | 'free'> = {}) => {
    const off: string[] = [];
    const got = await gpu.makeRoom({ routes: async () => routes, need: async (m) => needs[m] ?? 'free', unload: async (m) => { off.push(m); for (const r of routes) r.models = r.models.filter((x) => x.model !== m); }, wait: async () => {} }, 11_500, () => {});
    return { got, off };
  };
  it('an empty card is used as it is', async () => {
    expect(await room([card('RTX 3080', 9), card('Tesla T4', 15)])).toEqual({ got: { uuid: 'GPU-Tesla T4', name: 'Tesla T4' }, off: [] });
  });
  it('idle models go first, and no more than needed', async () => {
    const r = await room([card('Tesla T4', 15, [['big:9b', 8], ['small:2b', 2]])]);
    expect(r).toEqual({ got: { uuid: 'GPU-Tesla T4', name: 'Tesla T4' }, off: ['big:9b'] });
  });
  it('a model that is used or kept stays, and it says so', async () => {
    const r = await room([card('Tesla T4', 15, [['big:9b', 8]])], { 'big:9b': 'wait' });
    expect(r.off).toEqual([]);
    expect('none' in r.got && r.got.none).toContain('in use by big:9b');
    expect('none' in (await room([card('Tesla T4', 15, [['big:9b', 8]], true)])).got).toBe(true);
    const small = await room([card('RTX 3080', 9)]);
    expect('none' in small.got && small.got.none).toContain('can give 11500 MB');
  });
});

describe('R301 D2: the closed box reads the program first', () => {
  const py = ['python3', 'python'].find((p) => {
    try {
      execFileSync(p, ['-c', 'import sys; assert sys.version_info >= (3, 9)'], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  });
  it.skipIf(!py)('refuses imports, files and Python internals; plain programs pass', () => {
    const lab = mkdtempSync(join(tmpdir(), 'hm-anyshape-box-'));
    copyFileSync(resolve(__dirname, '../anyshape/box.py'), join(lab, 'box.py'));
    const progs = ['import math\ndef geometry():\n    return gf.box((1, 2, math.pi))', 'import os\ndef geometry():\n    return 1', 'def geometry():\n    return open("/etc/passwd")', 'def geometry():\n    return ().__class__', 'def geometry():\n    return "{0.__class__}".format(1)', 'def geometry(:', 'x = 1'];
    writeFileSync(join(lab, 'in.json'), JSON.stringify(progs));
    writeFileSync(join(lab, 't.py'), 'import json, sys\nsys.path.insert(0, sys.argv[1])\nimport box\nprint(json.dumps([box.refuse(p) for p in json.load(open(sys.argv[1] + "/in.json"))]))');
    const said = JSON.parse(execFileSync(py!, [join(lab, 't.py'), lab], { encoding: 'utf8' })) as (string | null)[];
    expect(said[0]).toBeNull();
    for (const s of said.slice(1)) expect(s).toBeTruthy();
  });
});

describe('R301 D2: from picture to a first version', () => {
  const chat = { id: 'draft1', lock: 'locked' } as unknown as Chat;
  const turn = async () => ({ gpu: 'GPU-1', name: 'Tesla T4', release: () => {} });
  const go = (text: string, t: Parameters<typeof shape.draftShape>[1]['turn'] = turn) => shape.draftShape({ picture: { data: Buffer.from(text), ext: 'png' } }, { signal, note: () => {}, turn: t });
  beforeAll(() => {
    process.env.ANYSHAPE_PYTHON = join(dir, 'python.mjs');
    process.env.ANYSHAPE_MODEL = dir;
  });
  it('writes, runs in the box without our secrets, and gives the card back', async () => {
    let back = 0;
    const d = await go('ok', async () => ({ gpu: 'GPU-1', release: () => void back++ }));
    expect(d.glb.toString()).toBe('glb of 0');
    expect(d.program).toContain('def geometry');
    expect(back).toBe(1);
    await expect(go('bad')).rejects.toThrow('an import is not allowed');
  });
  it('a 3D file is drawn first; no room is said as such', async () => {
    const stl = Buffer.alloc(134);
    stl.writeUInt32LE(1, 80);
    expect((await shape.draftShape({ mesh: { data: stl, ext: 'stl' } }, { signal, note: () => {}, turn })).note).toBe('drawn');
    await expect(go('ok', async () => ({ none: 'the Tesla T4 is in use' }))).rejects.toBeInstanceOf(shape.NoRoom);
    await expect(go('full')).rejects.toBeInstanceOf(shape.NoRoom);
  });
  it('its shape is version 1 of our own model, and the AI goes on from it', async () => {
    const calls: Record<string, unknown>[] = [];
    const build = { run: async (a: Record<string, unknown>) => (calls.push(a), { text: 'Version 1. 62% like the file.' }) } as never;
    const make = (draft: import('../src/agent/draft3dTool.js').Draft3d, picture: () => { data: Buffer; ext: string } | undefined = () => ({ data: Buffer.from('ok'), ext: 'png' })) => tool.draft3dTool({ ownerId: 'm1', chat, draft, picture, build });
    const real: import('../src/agent/draft3dTool.js').Draft3d = (_o, src, o) => shape.draftShape(src, { ...o, turn });
    const r = await make(real).run({ name: 'Grumbor', height: 120 }, signal);
    expect(calls[0]).toMatchObject({ name: 'grumbor', stage: 'blockout' });
    expect(String(calls[0].script)).toContain('open_file("draft-grumbor.glb", height=120)');
    expect(folder.findChatFile('draft1', 'draft-grumbor.glb').path).toContain('/3d/grumbor-draft/');
    expect(r.text).toMatch(/^Version 1[\s\S]*def geometry/);
    // It is no file of the user.
    expect((await import('../src/agent/model3dTool.js')).droppedModels('draft1')).toEqual([]);
    // A second one gets its own file, and that one is opened.
    await make(real).run({ name: 'Grumbor' }, signal);
    const second = /open_file\("([^"]+)"/.exec(String(calls[1].script))![1];
    expect(second).not.toBe('draft-grumbor.glb');
    expect((await import('../src/agent/draftName.js')).isDraft(second)).toBe(true);
    const full = await make(async () => { throw new shape.NoRoom('the Tesla T4 is in use by x'); }).run({ name: 'g' }, signal);
    expect(full).toMatchObject({ failed: true });
    expect(full.text).toMatch(/in use by x[\s\S]*make_3d_model/);
    expect((await make(real, () => undefined).run({ name: 'g' }, signal)).failed).toBe(true);
  });
});

describe('R301 E: the craft lessons', () => {
  it('are short enough for a small model and name no real character or tool that is not ours', async () => {
    const { craftNote, CRAFT_3D } = await import('../src/agent/craft3d.js');
    expect(craftNote().length).toBeLessThan(2600);
    expect(CRAFT_3D.join(' ')).not.toMatch(/\bMCP\b|bpy\.|modifier stack/i);
  });
});
