// R157: 3D models in the chat with Sculta. A small fake binary (a Node script through SCULTA_BIN) answers like
// Sculta 0.4.7: the JSON on success, `{"error":"line 2: …","ok":false}` + exit 1 on an error; it writes every --out
// and --render file and logs its arguments, working folder and environment next to itself.
import type { Chat, ChatAttachment, ChatEvent, ChatModelSettings, ChatTurnMessage, Model3dCard } from '@hivemind/shared';
import type { FastifyInstance } from 'fastify';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { ChatRequest, StreamChunk } from '../src/providers/types.js';
import { bearer, testApp } from './helpers.js';

const FAKE = `
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const script = readFileSync(0, 'utf8');
writeFileSync(join(here, 'log.json'), JSON.stringify({ args, cwd: process.cwd(), env: Object.keys(process.env).filter((k) => k !== 'SystemRoot'), script }));
if (script.includes('SLEEP')) setTimeout(() => {}, 60000);
else if (script.includes('BAD')) {
  console.log(JSON.stringify({ error: "line 2: expected ')', got end of input", ok: false }));
  process.exit(1);
} else if (script.includes('BROKEN')) {
  console.error('ERR: export failed: operation failed: create /x/e.glb: Read-only file system (os error 30)');
  process.exit(1);
} else {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--out') writeFileSync(args[i + 1], 'fake ' + args[i + 1].split('.').pop());
    if (args[i] === '--render') writeFileSync(args[i + 1], Buffer.from('89504e470d0a1a0a', 'hex'));
  }
  const two = script.includes('TWO');
  const parts = { mug: { verts: 402, faces: 804, watertight: true, volume: 130131.9, bbox_min: [-40, -40, 0], bbox_max: [65, 40, 90], size: [105.0, 80.0, 90.0] } };
  if (two) parts.lid = { verts: 10, faces: 20, watertight: !script.includes('OPEN'), bbox_min: [-40, -40, 90], bbox_max: [40, 40, 95], size: [80, 80, 5] };
  console.log(JSON.stringify({ ok: true, boolean_approximate: false, elapsed_ms: 3.8, parts, diff: '', warnings: [], text: 'ok' }));
}
`;

const MUG = `units("mm")
_body = cyl(40, 90, segs=48, z0=0) | shell(5, open_top=true)
_handle = arc_tube(center=(38, 0, 45), rx=22, rz=25, start=-85, end=85, r=5)
mug = _body | add(_handle)
  | mat("terracotta", color=(0.72, 0.36, 0.24), metallic=0.0, roughness=0.72)
`;

let app: FastifyInstance;
let fakeDir: string;
let svc: typeof import('../src/services/model3d.js');
let tool: typeof import('../src/agent/model3dTool.js');
let agent: typeof import('../src/agent/chatAgent.js');
let store: typeof import('../src/services/chatStore.js');
let folder: typeof import('../src/services/chatFolder.js');
let projects: typeof import('../src/services/projects.js');
let db: Awaited<ReturnType<typeof testApp>>['db'];

beforeAll(async () => {
  ({ app, db } = await testApp('r157', [['m1', 'user'], ['m2', 'user']]));
  fakeDir = mkdtempSync(join(tmpdir(), 'hm-sculta-'));
  writeFileSync(join(fakeDir, 'sculta.mjs'), FAKE);
  process.env.SCULTA_BIN = join(fakeDir, 'sculta.mjs');
  svc = await import('../src/services/model3d.js');
  tool = await import('../src/agent/model3dTool.js');
  agent = await import('../src/agent/chatAgent.js');
  store = await import('../src/services/chatStore.js');
  folder = await import('../src/services/chatFolder.js');
  projects = await import('../src/services/projects.js');
});
afterEach(() => {
  process.env.SCULTA_BIN = join(fakeDir, 'sculta.mjs');
});

const log = () => JSON.parse(readFileSync(join(fakeDir, 'log.json'), 'utf8')) as { args: string[]; cwd: string; env: string[]; script: string };
const sculta = () => (existsSync(resolve(process.env.DATA_DIR!, 'sandbox')) ? readdirSync(resolve(process.env.DATA_DIR!, 'sandbox')).filter((n) => n.startsWith('sculta-')) : []);
const sig = () => new AbortController().signal;

describe('R157: the Sculta service', () => {
  it('runs the binary with an argument list, the script on stdin, an empty environment, in its own folder that is removed after', async () => {
    const r = await svc.runSculta({ script: MUG, formats: ['glb', 'stl'], signal: sig() });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const l = log();
    expect(l.script).toBe(MUG);
    expect(l.args.slice(0, 5)).toEqual(['eval', '--scene', '--json', '--fs-root', l.cwd]);
    expect(l.args[l.args.length - 1]).toBe('-');
    // Every output path is ours, inside the run's own folder.
    const outs = l.args.flatMap((a, i) => (a === '--out' || a === '--render' ? [l.args[i + 1]] : []));
    expect(outs.map((p) => p.split(/[\\/]/).pop())).toEqual(['model.glb', 'model.stl', 'preview.png']);
    for (const p of outs) expect(resolve(p).startsWith(resolve(l.cwd))).toBe(true);
    expect(resolve(l.cwd).startsWith(resolve(process.env.DATA_DIR!, 'sandbox'))).toBe(true);
    // Empty: no HiveMind setting or secret reaches it (on Windows libuv always adds these few system variables).
    const WIN = new Set(['HOMEDRIVE', 'HOMEPATH', 'LOGONSERVER', 'PATH', 'SYSTEMDRIVE', 'SYSTEMROOT', 'TEMP', 'USERDOMAIN', 'USERNAME', 'USERPROFILE', 'WINDIR']);
    expect(l.env.filter((k) => process.platform !== 'win32' || !WIN.has(k.toUpperCase()))).toEqual([]);
    expect(existsSync(l.cwd)).toBe(false);
    expect(sculta()).toEqual([]);
    expect(r.unit).toBe('mm');
    expect(r.size).toEqual([105, 80, 90]);
    expect(r.parts).toEqual([expect.objectContaining({ name: 'mug', watertight: true, faces: 804, verts: 402 })]);
    expect(r.files.glb!.toString()).toBe('fake glb');
    expect(r.files.stl!.toString()).toBe('fake stl');
    expect(r.preview!.subarray(0, 4).toString('hex')).toBe('89504e47');
  });

  it('an error gives the line and the message', async () => {
    const r = await svc.runSculta({ script: 'units("mm")\nBAD = box(1,', formats: ['glb'], signal: sig() });
    expect(r).toMatchObject({ ok: false, kind: 'script', line: 2, error: "line 2: expected ')', got end of input" });
    expect(sculta()).toEqual([]);
  });

  it('an export/system error (no line) is a failure, not the script', async () => {
    const r = await svc.runSculta({ script: 'BROKEN = box(1,1,1)', formats: ['glb'], signal: sig() });
    expect(r).toMatchObject({ ok: false, kind: 'failed' });
  });

  it('stops after the time limit and when the turn is stopped; the folder is removed both times', async () => {
    const t = await svc.runSculta({ script: 'SLEEP = 1', formats: ['glb'], signal: sig(), timeoutMs: 600 });
    expect(t).toMatchObject({ ok: false, kind: 'timeout' });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    const s = await svc.runSculta({ script: 'SLEEP = 2', formats: ['glb'], signal: ac.signal, timeoutMs: 20_000 });
    expect(s).toMatchObject({ ok: false, kind: 'stopped' });
    expect(sculta()).toEqual([]);
  }, 20_000);

  it('refuses load() unless it names a file our code put there; too long scripts; never runs then', async () => {
    writeFileSync(join(fakeDir, 'log.json'), '{}');
    for (const s of ['x = load("/etc/passwd")', "x = load('../secret.glb')", 'p = "a.glb"\nx = load(p)', 'x = load("a" + ".glb")', 'x = load ( "other.glb" )']) {
      const r = await svc.runSculta({ script: s, formats: ['glb'], inputs: [{ name: 'part.glb', data: Buffer.from('g') }], signal: sig() });
      expect(r, s).toMatchObject({ ok: false, kind: 'refused' });
    }
    expect(readFileSync(join(fakeDir, 'log.json'), 'utf8')).toBe('{}');
    // A file HiveMind put there, by its plain name; "load(" in a string or a comment is no call.
    expect(svc.refusedLoad('x = load("part.glb")', ['part.glb'])).toBeUndefined();
    expect(svc.refusedLoad('# load("/etc/passwd")\nt = text3d("load(x)", height=5, depth=1)')).toBeUndefined();
    const ok = await svc.runSculta({ script: 'x = load("part.glb")', formats: ['glb'], inputs: [{ name: 'part.glb', data: Buffer.from('g') }], signal: sig() });
    expect(ok.ok).toBe(true);
    expect((await svc.runSculta({ script: `# ${'x'.repeat(svc.SCRIPT_MAX)}`, formats: ['glb'], signal: sig() })).ok).toBe(false);
  });

  it('without the binary there is no Sculta and no tool', async () => {
    process.env.SCULTA_BIN = join(fakeDir, 'missing');
    expect((await import('../src/services/blender.js')).model3dAvailable()).toBe(false);
    expect(tool.offer3d('make a 3D model of a mug', false)).toBe(false);
    expect(await svc.runSculta({ script: MUG, formats: ['glb'], signal: sig() })).toMatchObject({ ok: false, kind: 'failed' });
  });
});

describe('R157: when make_3d_model is offered', () => {
  const yes = [
    'make a 3D model of a mug',
    'Can you make an STL of a phone stand?',
    'I want to 3D print a small box with a lid',
    'give me a GLB file of a chess pawn',
    'a STEP file for a mounting bracket please',
    'design a CAD model of a hinge',
    'make me a Blender model of a vase',
    'maak een 3D-model van een mok',
    'ik wil een sleutelhanger 3D-printen',
    'kun je een STL-bestand maken van een haakje',
  ];
  const no = [
    'make a picture in 3D style of a cat',
    'a 3D render of a cat',
    'make a picture of a 3D printer',
    'what is the next step?',
    'maak een plaatje in 3D stijl van een hond',
    'make an image of a robot',
    'how are you',
  ];
  it.each(yes)('offers it for: %s', (t) => expect(tool.offer3d(t, false, true)).toBe(true));
  it.each(no)('not for: %s', (t) => expect(tool.offer3d(t, false, true)).toBe(false));

  it('a change to the chat’s model is offered only when the chat already has one', () => {
    for (const t of ['make the handle bigger', 'maak hem 2 cm hoger', 'add a lid', 'zonder handvat graag']) {
      expect(tool.offer3d(t, true, true), t).toBe(true);
      expect(tool.offer3d(t, false, true), t).toBe(false);
    }
    expect(tool.offer3d('make a picture of it', true, true)).toBe(false);
    const history = [{ role: 'assistant', events: [{ type: 'model3d', model: {} }] }];
    expect(tool.historyHas3d(history)).toBe(true);
    expect(tool.historyHas3d([{ role: 'assistant', events: [{ type: 'token', text: 'x' }] }])).toBe(false);
  });
});

describe('R157: the planner never makes a 3D model a picture task', () => {
  const asPictures = '{"level":"normal","action":"images","intents":["picture"],"count":1,"why":"model"}';
  it.each(['make a 3D model of a mug', 'render a 3D model of a robot for 3D printing', 'maak een 3D-model van een mok', 'generate an STL of a gear'])('%s → answer, no picture intent', (t) => {
    const fb = agent.heuristicPlan(t, false);
    expect(fb.action).toBe('answer');
    const p = agent.parsePlan(asPictures, fb);
    expect(p.action).toBe('answer');
    expect(p.intents ?? []).not.toContain('picture');
    expect(agent.intentsOf(t)).not.toContain('picture');
    expect(agent.wantsToolWork(p, t)).toBe(true);
  });
  it.each(['make a picture in 3D style of a cat', 'make a 3D render of a cat'])('%s stays a picture', (t) => {
    const fb = agent.heuristicPlan(t, false);
    expect(fb.action).toBe('images');
    expect(agent.parsePlan(asPictures, fb).action).toBe('images');
  });
  it.each(['maak een afbeelding in 3D stijl van een kat', 'maak een 3D render van een kat'])('%s: the planner’s picture reading is kept', (t) => {
    expect(tool.asks3d(t)).toBe(false);
    expect(agent.parsePlan(asPictures, agent.heuristicPlan(t, false)).action).toBe('images');
  });
});

const chatOf = (lock: 'locked' | 'unlocked' = 'locked', who = 'm1') => store.createChat(who, { title: 'R157 chat', lock }) as Chat;

describe('R157: the make_3d_model tool', () => {
  it('saves every file in the chat’s own folder (one folder per version) and gives the card', async () => {
    const c = chatOf();
    const t = tool.model3dTool({ user: { id: 'm1' }, chat: c });
    const r = await t.run({ script: MUG, name: 'Mug', formats: ['stl', '3mf', 'fbx'] }, sig());
    expect(r.failed).toBeUndefined();
    const card = (r.event as { model: Model3dCard }).model;
    expect(card).toMatchObject({ name: 'mug', version: 1, unit: 'mm', size: [105, 80, 90], parts: [{ name: 'mug', watertight: true }] });
    expect(card.files.map((f) => f.format)).toEqual(['glb', 'stl', '3mf']);
    for (const p of [...card.files.map((f) => f.path), card.preview!, card.script]) expect(p.startsWith(`chats/${c.id}/3d/mug-v1/`)).toBe(true);
    expect(card.script.endsWith('mug.sculta')).toBe(true);
    const names = folder.listChatFolder(c.id).map((f) => f.name).sort();
    expect(names).toEqual(['mug-preview.png', 'mug.3mf', 'mug.glb', 'mug.sculta', 'mug.stl']);
    expect(r.text).toContain('105 × 80 × 90 mm');
    // R172: the fake STL is no mesh, so nothing was measured: never called ready for printing.
    expect(r.text).toContain('do not say it is ready for 3D printing');
    expect(r.text).toContain('do not say it was checked');
    // A change is a new version; the old one stays.
    const r2 = await t.run({ script: MUG.replace('r=5', 'r=7'), name: 'mug', change_of: 'mug' }, sig());
    const v2 = (r2.event as { model: Model3dCard }).model;
    expect(v2.version).toBe(2);
    expect(v2.files[0].path).toBe(`chats/${c.id}/3d/mug-v2/mug.glb`);
    expect(existsSync(join(process.env.DATA_DIR!, 'files', card.files[0].path))).toBe(true);
    expect(tool.model3dNote(c.id)).toContain('mug (version 2)');
    expect(tool.model3dNote(c.id)).toContain('r=7');
    // change_of without a script hands back the old script as the starting point.
    const r3 = await t.run({ script: '', name: 'mug', change_of: 'mug' }, sig());
    expect(r3.failed).toBe(true);
    expect(r3.text).toContain('r=7');
    expect((await t.run({ script: MUG, name: 'x', change_of: 'vase' }, sig())).text).toContain('no 3D model "vase"');
  });

  it('only helper names: the last one is the finished part; real error words get the right hint', async () => {
    expect(tool.unhideLast('units("mm")\n_p = box(1,1,1)\n_hook = _p | add(_p)\n  | mat("x")')).toBe('units("mm")\n_p = box(1,1,1)\nhook = _p | add(_p)\n  | mat("x")');
    expect(tool.unhideLast('_hook = box(1,1,1)\n# hook')).toBeUndefined();
    const { scriptHint } = await import('../src/services/model3d.js');
    expect(scriptHint("line 2: | cut(): unknown keyword argument 'rot' — did you mean 'at'? (valid: other, at)")).toContain('rot(90, 0, 0)');
    expect(scriptHint("line 2: box(): unknown keyword argument 'zz' — did you mean 'z0'? (valid: at, z0)")).toContain('Use z0 instead (allowed there: at, z0)');
    expect(scriptHint('scene export failed: operation failed: cannot export empty scene to GLB')).toContain('WITHOUT _');
  });

  it('an unlocked chat keeps its model files hidden like its pictures', async () => {
    const c = chatOf('unlocked');
    const r = await tool.model3dTool({ user: { id: 'm1' }, chat: c }).run({ script: MUG, name: 'mug' }, sig());
    const card = (r.event as { model: Model3dCard }).model;
    for (const p of [card.files[0].path, card.preview!, card.script]) expect((db.prepare('SELECT hidden, owner_id FROM files WHERE path = ?').get(p) as { hidden: number; owner_id: string })).toEqual({ hidden: 1, owner_id: 'm1' });
  });

  it('an error gives the line, the message and one hint; after 5 failed scripts it stops and says what failed', async () => {
    const t = tool.model3dTool({ user: { id: 'm1' }, chat: chatOf() });
    const bad = 'units("mm")\nBAD = box(1,';
    const r1 = await t.run({ script: bad, name: 'b' }, sig());
    expect(r1.failed).toBe(true);
    expect(r1.text).toContain('Line 2: BAD = box(1,');
    expect(r1.text).toContain("Error: line 2: expected ')', got end of input");
    expect(r1.text).toContain('Hint: A bracket is not closed');
    expect((await t.run({ script: bad, name: 'b' }, sig())).text).toContain('try 2 of 5');
    // R304: a figure is one long call; its wrong part is often past the first 300 characters.
    const long = `BAD = box(1, ${'1, '.repeat(200)}`;
    expect((await tool.model3dTool({ user: { id: 'm1' }, chat: chatOf() }).run({ script: `units("mm")\n${long}`, name: 'long' }, sig())).text).toContain(`Line 2: ${long.trim()}`);
    for (let i = 0; i < 2; i++) await t.run({ script: bad, name: 'b' }, sig());
    const r3 = await t.run({ script: bad, name: 'b' }, sig());
    expect(r3.text).toContain('5 scripts failed');
    expect(r3.text).toContain('STOP');
    // Even a good script is not run any more this turn.
    writeFileSync(join(fakeDir, 'log.json'), '{}');
    const r4 = await t.run({ script: MUG, name: 'mug' }, sig());
    expect(r4.failed).toBe(true);
    expect(readFileSync(join(fakeDir, 'log.json'), 'utf8')).toBe('{}');
  });

  it('a stop ends the call as a stop', async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 200);
    await expect(tool.model3dTool({ user: { id: 'm1' }, chat: chatOf() }).run({ script: 'SLEEP = 1', name: 's' }, ac.signal)).rejects.toThrow('Stopped');
  });

  it('a vision model looks at the preview; on "no" one improvement round, never a second by itself', async () => {
    const asked: string[] = [];
    const t = tool.model3dTool({ user: { id: 'm1' }, chat: chatOf(), request: () => 'a mug with a handle', lookAt: async (imgs, q) => (asked.push(q), imgs.length === 1 ? 'No, the handle is missing.' : 'yes') });
    const r1 = await t.run({ script: MUG, name: 'mug' }, sig());
    expect(asked[0]).toContain('a mug with a handle');
    expect(r1.text).toContain('improve it ONCE');
    expect((r1.event as { model: Model3dCard }).model.looked).toBe('No, the handle is missing.');
    const r2 = await t.run({ script: MUG + '\n_x2 = box(1, 1, 1)', name: 'mug', change_of: 'mug' }, sig());
    expect(r2.text).toContain('Do not improve it again');
    const r3 = await t.run({ script: MUG + '\n_x3 = box(1, 1, 1)', name: 'mug', change_of: 'mug' }, sig());
    expect(asked.length).toBe(2);
    expect(r3.text).not.toContain('improve it ONCE');
  });

  it('two parts: the card says not closed when one part is open; formats and names are cleaned', async () => {
    const r = await tool.model3dTool({ user: { id: 'm1' }, chat: chatOf() }).run({ script: 'TWO OPEN', name: '../../Coffee Mug!' }, sig());
    const card = (r.event as { model: Model3dCard }).model;
    expect(card.name).toBe('coffee-mug');
    expect(card.parts.length).toBe(2);
    expect(r.text).toContain('Not every part is closed');
    expect(card.size).toEqual([105, 80, 95]);
    expect(tool.formatsOf('STL, .step ,stp ,blend')).toEqual(['glb', 'stl', 'step', 'blend']);
  });

  it('the files are served by the chat file route with the right type and download name, and copy into a project', async () => {
    const c = chatOf();
    const r = await tool.model3dTool({ user: { id: 'm1' }, chat: c }).run({ script: MUG, name: 'mug', formats: ['stl', 'step'] }, sig());
    const card = (r.event as { model: Model3dCard }).model;
    const glb = await app.inject({ method: 'GET', url: `/api/files/raw?path=${encodeURIComponent(card.files[0].path)}`, headers: bearer('m1') });
    expect(glb.statusCode).toBe(200);
    expect(glb.headers['content-type']).toBe('model/gltf-binary');
    expect(String(glb.headers['content-disposition'])).toContain("attachment; filename*=UTF-8''mug.glb");
    const stl = await app.inject({ method: 'GET', url: `/api/files/raw?path=${encodeURIComponent(card.files[1].path)}`, headers: bearer('m1') });
    expect(stl.headers['content-type']).toBe('model/stl');
    // Someone else: not found.
    expect((await app.inject({ method: 'GET', url: `/api/files/raw?path=${encodeURIComponent(card.files[0].path)}`, headers: bearer('m2') })).statusCode).toBe(404);
    // Into a project with the existing copy (every extension is allowed there).
    const p = projects.createProject({ id: 'm1', role: 'user' } as never, 'R157 models');
    for (const f of [...card.files.map((x) => x.path), card.script]) folder.chatFileToProject(c.id, f, p, { to: 'models/' });
    expect(projects.readProjectFile(p, 'models/mug.step').toString()).toBe('fake step');
    expect(projects.readProjectFile(p, 'models/mug.sculta').toString()).toBe(MUG);
  });
});

describe('R157: in a real chat turn', () => {
  const now = new Date().toISOString();
  const SETTINGS = async () => {
    const { DEFAULT_CHAT_MODEL_SETTINGS } = await import('../src/agent/chatModelSettings.js');
    return {
      ...DEFAULT_CHAT_MODEL_SETTINGS,
      locked: { easy: 'p/easy', normal: 'p/normal', hard: 'p/hard' },
      unlocked: { easy: 'p/easy', normal: 'p/normal', hard: 'p/hard' },
      planner: { locked: 'p/plan', unlocked: 'p/plan' },
    } as ChatModelSettings;
  };
  const turn = async (text: string, chat: Chat, history: unknown[] = []) => {
    const settings = await SETTINGS();
    const offered: string[][] = [];
    const systems: string[] = [];
    let called = false;
    const stream = async function* (_o: string, _m: string, req: ChatRequest): AsyncGenerator<StreamChunk> {
      const system = req.messages.filter((m) => m.role === 'system').map((m) => String(m.content)).join('\n');
      if (system.startsWith('You plan ONE turn')) {
        // The planner reads it as pictures: the code knows better.
        yield { type: 'token', text: '{"level":"normal","action":"images","intents":["picture"],"count":1,"why":"a model"}' };
      } else if (req.json) yield { type: 'token', text: '{"ok":true,"problems":[]}' };
      else {
        if (req.tools?.length) offered.push(req.tools.map((t) => t.function.name));
        systems.push(system);
        if (req.tools?.some((t) => t.function.name === 'make_3d_model') && !called) {
          called = true;
          yield { type: 'tool_call', index: 0, id: 'c1', name: 'make_3d_model', arguments: JSON.stringify({ script: MUG, name: 'mug' }) };
        } else yield { type: 'token', text: 'Here is your mug.' };
      }
      yield { type: 'done', inputTokens: 5, outputTokens: 5, genMs: 10 };
    };
    const deps = { settings: () => settings, stream, tools: () => [] } as unknown as import('../src/agent/chatAgent.js').ChatAgentDeps;
    const mode: ChatAttachment[] = [{ kind: 'mode', id: 'normal', name: 'Normal' }];
    const msg: ChatTurnMessage = { id: `m-${Math.random()}`, role: 'user', text, createdAt: now };
    const out: ChatEvent[] = [];
    for await (const ev of agent.chatAgentTurn({ ownerId: 'm1', chat, history: history as never, message: msg, attachments: mode, signal: new AbortController().signal }, deps)) out.push(ev);
    return { out, offered, systems };
  };

  it('"make a 3D model of a mug": no pictures, the tool and the reference are there, the card is in the answer', async () => {
    const c = chatOf();
    const { out, offered, systems } = await turn('make a 3D model of a mug', c);
    expect(out.some((e) => e.type === 'image' || e.type === 'gallery')).toBe(false);
    expect(offered[0]).toContain('make_3d_model');
    expect(systems[0]).toContain('SCULTA 3D');
    const card = out.find((e) => e.type === 'model3d');
    expect(card).toBeTruthy();
    expect(out.some((e) => e.type === 'tool' && e.status === 'done' && e.name.includes('3D model'))).toBe(true);
    // A later "make the handle bigger" in this chat: offered again (the chat has a model).
    const next = await turn('make the handle bigger', c, [{ id: 'a', role: 'assistant', text: 'ok', createdAt: now, events: [card] }]);
    expect(next.offered[0]).toContain('make_3d_model');
    expect(next.systems[0]).toContain('mug (version 1)');
  });

  it('a plain question gets neither the tool nor the reference', async () => {
    const { offered, systems } = await turn('how do I install deps on a build server?', chatOf());
    for (const o of offered) expect(o).not.toContain('make_3d_model');
    for (const s of systems) expect(s).not.toContain('SCULTA 3D');
  });

  it('the share page shows the preview picture of a shared chat (not the model files)', async () => {
    const { chatFiles } = await import('../src/api/shares.js');
    const c = chatOf();
    const model = { name: 'mug', version: 1, unit: 'mm', size: [1, 1, 1], parts: [], preview: `chats/${c.id}/3d/mug-v1/mug-preview.png`, files: [{ format: 'glb', path: `chats/${c.id}/3d/mug-v1/mug.glb`, bytes: 1 }], script: 'x' } as Model3dCard;
    const set = chatFiles({ ...c, artifacts: [] } as Chat, [{ id: 'a', role: 'assistant', text: '', createdAt: now, events: [{ type: 'model3d', model }] }] as never);
    expect(set.has(model.preview!)).toBe(true);
    expect(set.has(model.files[0].path)).toBe(false);
  });
});
