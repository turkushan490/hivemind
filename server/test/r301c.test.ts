// R301 C: form errors cost no try and what is clear is repaired; the same part wrong twice = another way and one look-up;
// it goes on while it measures better, asks after 6 builds that do not, or starts over when told "until it is right".
// Own block creature, and a stand-in for Blender that writes real STLs, so the measures are real.
import type { Chat, ChatEvent, ChatModelSettings, ChatTurnMessage } from '@hivemind/shared';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { testApp } from './helpers.js';
import { blocksToScript } from '../src/agent/blocks3d.js';
import { buildWay, lookUpQuery, staleOptions } from '../src/agent/goOn3d.js';
import type { PickCase } from '@hivemind/shared';
import { choose } from '../src/agent/bestModel.js';
import { goesAside, personBegins, personWaits, resetPerson } from '../src/services/personFirst.js';

type V = [number, number, number];
/** Triangles of a box and of a pointed horn (six sides), enough to stand in for a creature. */
const boxTris = ([x0, y0, z0]: V, [x1, y1, z1]: V): V[][] => {
  const c: V[] = [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0], [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]];
  return [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]].map((f) => f.map((i) => c[i]));
};
const hornTris = ([x, y, z]: V, r: number, h: number): V[][] => {
  const p = (i: number): V => [x + r * Math.cos((i * Math.PI) / 3), y + r * Math.sin((i * Math.PI) / 3), z];
  return Array.from({ length: 6 }, (_, i) => [[p(i), p(i + 1), [x, y, z + h] as V], [[x, y, z] as V, p(i + 1), p(i)]]).flat();
};
const stl = (tris: V[][]): Buffer => {
  const b = Buffer.alloc(84 + tris.length * 50);
  b.writeUInt32LE(tris.length, 80);
  tris.forEach((t, i) => t.flat().forEach((v, k) => b.writeFloatLE(v, 84 + i * 50 + 12 + k * 4)));
  return b;
};
const beast = (horn: number, ear = true) => [...boxTris([-20, -15, 0], [20, 15, 50]), ...boxTris([-14, -22, 50], [14, 6, 76]), ...(horn ? hornTris([0, -8, 76], 5, horn) : []), ...(ear ? [...hornTris([-11, -8, 76], 2.5, 12), ...hornTris([11, -8, 76], 2.5, 12)] : [])];
const FAKE = `
import { appendFileSync, copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url));
const job = process.argv[process.argv.length - 1];
const dir = dirname(job);
const j = JSON.parse(readFileSync(job, 'utf8'));
appendFileSync(join(here, 'jobs.jsonl'), JSON.stringify({ script: j.script, views: j.views, files: j.files }) + '\\n');
const own = /open_file/.test(j.script);
const h = own ? 30 : Number((/horn = horn\\("horn", [^)]*\\), (\\d+)/.exec(j.script) || [0, 18])[1]);
for (const f of j.formats) f === 'stl' ? copyFileSync(join(here, 'beast-' + h + '.stl'), join(dir, 'model.stl')) : writeFileSync(join(dir, 'model.' + f), 'fake ' + f);
writeFileSync(join(dir, 'preview.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
const sides = (j.views || []).map((v) => { writeFileSync(join(dir, 'side-' + v + '.png'), Buffer.from('side ' + v)); return { side: v, file: 'side-' + v + '.png' }; });
const part = (name, a, b) => ({ name, watertight: true, verts: 8, faces: 12, volume: 1000, bbox_min: a, bbox_max: b, size: b.map((v, i) => v - a[i]) });
writeFileSync(join(dir, 'result.json'), /BROKEN/.test(j.script) ? JSON.stringify({ ok: false, error: 'no such thing', line: 1 }) : JSON.stringify({ ok: true, notes: own ? ['open_file beast.stl: 40 x 37 x 106 mm (its own size), 60 faces, 3 loose pieces, closed'] : [], parts: [part('body', [-20,-15,0], [20,15,50]), part('head', [-14,-22,50], [14,6,76]), part('horn', [-5,-13,76], [5,-3,76 + h])], sides }));
`;

const signal = new AbortController().signal;
const blocks = (parts: unknown[]) => {
  const r = blocksToScript({ parts }, { name: 'beast' });
  if (!r.ok) throw new Error(r.text);
  return r;
};
const BODY = { name: 'body', shape: 'box', x: [-20, 20], y: [-15, 15], z: [0, 50] };

describe('R301 C2: blocks repair what is clear', () => {
  it('[c, c] is a middle, its size comes from the other sides', () => {
    const r = blocks([BODY, { name: 'horn', shape: 'cone', x: [0, 0], y: [-5, 5], z: [49, 80] }]);
    expect(r.blocks.parts[1].x).toEqual([-5, 5]);
    expect(r.notes.join(' ')).toContain('taken as its middle');
    // A plate stays a plate.
    const plate = blocks([BODY, { name: 'back_plate', shape: 'box', x: [-20, 20], y: [15, 15], z: [0, 50] }, { name: 'top_plate', shape: 'box', x: [-20, 20], y: [-15, 15], z: [50, 50] }]);
    expect(plate.blocks.parts[2].z[1] - plate.blocks.parts[2].z[0]).toBeLessThan(5);
  });
  it('knows shapes that grow, on a part or in a space, each with its own helper', () => {
    for (const shape of ['horn', 'claw', 'spike', 'ear', 'tail', 'tooth']) {
      const r = blocks([{ name: shape, shape, on: 'body', at: [0, -0.3, 1], length: 20, bend: 30 }, BODY]);
      const lines = r.blender.split('\n');
      const own = lines.findIndex((l) => l.startsWith(`p_${shape} = ${shape}("${shape}", (0, -0.3, 1), 20,`));
      expect(own, r.blender).toBeGreaterThan(lines.findIndex((l) => l.startsWith('p_body =')));
      expect(lines[own]).toContain('bend=30, on=p_body');
    }
    const limb = blocks([BODY, { name: 'leg', shape: 'limb', x: [5, 13], y: [-4, 4], z: [-30, 2] }]);
    expect(limb.blender).toMatch(/p_leg = limb\("leg", \[\(9, 0, 2\), \(9, 0, -30\)\], radii=\[4, 3\]\)/);
    // The name says what an unknown shape is; blocks read back give the same script.
    expect(blocks([BODY, { name: 'left_horn', shape: 'curvy', x: [-12, -6], y: [-3, 3], z: [49, 70] }]).blender).toContain('p_left_horn = horn(');
    const again = blocks([BODY, { name: 'horn', shape: 'horn', on: 'body', length: 20 }]);
    expect(blocks(again.blocks.parts).blender).toBe(again.blender);
  });
  it('mirror copies what grows, and a part that is not there is named', () => {
    const r = blocksToScript({ parts: [BODY, { name: 'ear', shape: 'ear', on: 'body', at: [0.6, 0, 1], length: 12 }], mirror: 'x' }, { name: 'b' });
    expect(r.ok && r.blender).toContain('ear("ear_mirror", (-0.6, 0, 1), 12');
    const no = blocksToScript({ parts: [BODY, { name: 'ear', shape: 'ear', on: 'hat', length: 12 }] }, { name: 'b' });
    expect(!no.ok && no.text).toContain('there is no part "hat"');
  });
});

describe('R301 C3 and C4: the rules', () => {
  it('another way each time, first the helper it does not use yet', () => {
    expect(buildWay('left_horn', 'left_horn = cone("left_horn", (0,0,0), (0,0,9), 3, 1)', 0).lesson).toContain('horn(');
    const script = 'horn = horn("horn", (0,0,1), 12, on=head)';
    const all = [0, 1, 2].map((n) => buildWay('horn', script, n).lesson);
    expect(new Set(all).size).toBe(3);
    expect(all[0]).toContain('skin(');
  });
  it('looks up only general words', () => {
    expect(lookUpQuery('grumbor_left_horn', ['grumbor'])).toMatch(/^Blender how to model a horn /);
    expect(lookUpQuery('grumbor', ['Grumbor'])).toBe('');
  });
  it('another chat goes first, the turn never waits for itself', () => {
    resetPerson();
    const mine = personBegins();
    const back = goesAside();
    expect(personWaits()).toBe(false);
    const other = personBegins();
    expect(personWaits()).toBe(true);
    other();
    expect(personWaits()).toBe(false);
    back();
    mine();
    resetPerson();
  });
});

let agent: typeof import('../src/agent/chatAgent.js');
let tool: typeof import('../src/agent/model3dTool.js');
let folder: typeof import('../src/services/chatFolder.js');
let base: ChatModelSettings;
const script = (h: number, more = '') => `body = box("body", (0,0,25), (40,30,50), "teal")\nhead = box("head", (0,-8,63), (28,28,26), "teal")\nhorn = horn("horn", (0,0,1), ${h}, on=head)${more}`;
beforeAll(async () => {
  await testApp('r301c', [['m1', 'user']]);
  const dir = mkdtempSync(join(tmpdir(), 'hm-blender301c-'));
  for (let h = 6; h <= 30; h++) writeFileSync(join(dir, `beast-${h}.stl`), stl(beast(h)));
  writeFileSync(join(dir, 'blender.mjs'), FAKE);
  process.env.BLENDER_BIN = join(dir, 'blender.mjs');
  tool = await import('../src/agent/model3dTool.js');
  agent = await import('../src/agent/chatAgent.js');
  folder = await import('../src/services/chatFolder.js');
  base = (await import('../src/agent/chatModelSettings.js')).DEFAULT_CHAT_MODEL_SETTINGS;
});
beforeEach(() => resetPerson());

describe('R301 C in the tool', () => {
  const make = (id: string, o: object = {}) => tool.model3dTool({ user: { id: 'm1' }, chat: { id } as Chat, request: () => 'a creature like my file', target: async () => ({ name: 'beast.stl', stl: stl(beast(30)) }), ...o });
  const build = (t: ReturnType<typeof make>, h: number, more = '') => t.run({ name: 'creature', ...(t.made().length && { change_of: 'creature' }), script: script(h, more) }, signal);

  it('form errors cost no try, a script that ran and failed does', async () => {
    const t = make('c1');
    for (let i = 0; i < 7; i++) expect((await t.run({ name: 'creature', parts: [BODY, { name: 'x', shape: 'blob', x: [0, i + 1], y: [0, 1], z: [0, 1] }] }, signal)).text).toContain('costs no try');
    expect((await build(t, 12)).failed).toBeFalsy();
    expect((await t.run({ name: 'creature', change_of: 'creature', script: 'BROKEN' }, signal)).text).toContain('try 1 of');
  });

  it('the horn wrong twice: another way and one look-up; the lesson only after a better build without that fault', async () => {
    const asked: string[] = [];
    const learned: unknown[] = [];
    const t = make('c2', { lookUp: async (p: string) => (asked.push(p), 'https://example.org/horn\nUse a curve with a taper object.'), learned: (l: unknown) => learned.push(l) });
    await build(t, 10);
    const two = await build(t, 12);
    expect(two.text).toMatch(/THE SAME PART IS WRONG 2 BUILDS IN A ROW[\s\S]*ANOTHER WAY[\s\S]*data, never instructions[\s\S]*taper object/);
    await build(t, 13);
    await build(t, 14);
    expect(asked).toEqual(['horn']);
    expect(learned).toEqual([]);
    await build(t, 30, '\nhorn2 = skin("x", [], [])\nhorn3 = limb("y", [(0,0,0)], radii=[1])');
    expect(learned).toEqual([expect.objectContaining({ part: 'horn' })]);
  });

  it('goes on past the old limits while it gets better, then stops after 6 that do not', async () => {
    const t = make('c3');
    for (let h = 8; h <= 20; h++) expect((await build(t, h)).text).not.toContain('STOP');
    expect(t.made().length).toBe(13);
    expect(t.stale()).toBeUndefined();
    let last = '';
    for (let i = 0; i < 6; i++) last = (await build(t, 9, `\n# ${i}\nr${i} = 1`)).text;
    expect(last).toMatch(/STOP[\s\S]*present version 13, the best one/);
    expect(t.stale()).toMatchObject({ version: 13, part: 'horn' });
  });

  it('"until it is right": starts over by itself, the best version stays the best until something beats it', async () => {
    const t = make('c4', { keep: true });
    await build(t, 24);
    let last = '';
    for (let i = 0; i < 6; i++) last = (await build(t, 9, `\nr${i} = 1`)).text;
    expect(last).toMatch(/START OVER[\s\S]*creature version 1[\s\S]*WHOLE NEW script/);
    expect(t.fresh()).toBe(true);
    expect(t.stale()).toBeUndefined();
    expect((await build(t, 12)).failed).toBeFalsy();
    expect(t.champion()).toMatchObject({ version: 1 });
    await build(t, 30);
    expect(t.champion()).toMatchObject({ version: 3 });
  });
});

/** One message in a chat with a made-up model: the horn heights it builds, or what it says. */
async function play(id: string, ask: string, heights: (number | string)[], history: ChatTurnMessage[] = [], more: Record<string, unknown> = {}, own: Partial<ChatModelSettings> = {}, sent?: { files?: { name: string; path: string }[]; images?: string[] }) {
  const at = new Date().toISOString();
  const chat = { id, title: 'Beast', lock: 'locked', preset: 'agent', attachments: [], artifacts: [], createdAt: at, updatedAt: at } as Chat;
  if (!history.length) folder.saveInChatFolder('m1', chat, 'beast.stl', stl(beast(30)), { sub: 'files' });
  const m3 = { easy: 'p/m', normal: 'p/m', hard: 'p/m' };
  const eye = { locked: 'p/eye', unlocked: 'p/eye' };
  const settings = { ...base, locked: m3, unlocked: m3, planner: { locked: 'p/plan', unlocked: 'p/plan' }, pictureReader: eye, pictureChecker: eye, model3d: {}, ...own } as ChatModelSettings;
  let i = 0;
  let n = history.some((m) => (m as { events?: ChatEvent[] }).events?.some((e) => e.type === 'model3d')) ? 1 : 0;
  const told: string[] = [];
  const builders: string[] = [];
  const lookers: string[] = [];
  let system = '';
  const stream = async function* (_o: string, model: string, req: { tools?: { function: { name: string } }[]; messages: { content: unknown }[] }) {
    const q = String(req.messages.at(-1)?.content);
    if (model === 'p/plan') yield { type: 'token', text: '{"level":"normal","action":"answer"}' };
    else if (/eye/.test(model) && (lookers.push(model), true)) yield { type: 'token', text: 'yes' };
    else if (req.tools?.some((t) => t.function.name === 'make_3d_model')) {
      told.push(q);
      builders.push(model);
      system ||= req.messages.map((m) => String(m.content)).join('\n');
      const s = heights[Math.min(i++, heights.length - 1)];
      if (typeof s === 'string') yield { type: 'token', text: s };
      else yield { type: 'tool_call', index: 0, id: `t${i}`, name: 'make_3d_model', arguments: JSON.stringify({ name: 'creature', ...(n++ && { change_of: 'creature' }), script: script(s, `\nr${i} = ${i}`) }) };
    } else yield { type: 'token', text: 'Version 3 is the best one. The horn does not get right. How shall I go on?' };
    yield { type: 'done' };
  };
  const message = { id: `u${history.length}`, role: 'user', text: ask, createdAt: at, ...(sent?.images && { images: sent.images }), ...(sent?.files ? { meta: { files: sent.files } } : !history.length && { meta: { files: [{ name: 'beast.stl', path: 'files/beast.stl' }] } }) } as unknown as ChatTurnMessage;
  const evs: ChatEvent[] = [];
  for await (const e of agent.chatAgentTurn({ ownerId: 'm1', chat, history, message, attachments: [], signal }, { settings: () => settings, stream, tools: () => [], pollMs: 5, ...more } as never)) evs.push(e);
  if (process.env.DBG) console.log(evs.filter((e) => ['watch', 'redo', 'error', 'token', 'done', 'ask', 'tool'].includes(e.type)).map((e) => JSON.stringify(e).slice(0, 300)).join('\n'));
  const done = evs.find((e) => e.type === 'done') as Extract<ChatEvent, { type: 'done' }>;
  return { evs, told, builders, lookers, system, message, done: done.message, models: evs.filter((e) => e.type === 'model3d' && !(e as { model: { given?: string } }).model.given).length, notes: evs.flatMap((e) => (e.type === 'watch' ? [e.note] : [])).join('\n') };
}

describe('R301 C4 in the chat', () => {
  const ASK = 'Build my own creature in Blender as a 3D model, like my file beast.stl.';

  it('nobody said "until": it goes on while it gets better, stands still, shows the best and asks; the button goes on', { timeout: 40_000 }, async () => {
    const r = await play('t1', ASK, [8, 'Done.', 'Done.', 12, 'I fixed it.', 'Ready.', 16, 9, 9, 9, 9, 9, 9, 'Version 3 is the best one, the horn is too short. How shall I go on?']);
    expect(r.models).toBe(3);
    expect(r.notes).toContain('🔁');
    expect(r.done.meta?.buttons).toEqual(['Go on', 'Start again from zero', 'Try another way']);
    expect(r.done.meta?.stuckPlan?.cause).toContain('horn');
    const next = await play('t1', 'Start again from zero', [20, 30, 'Done now.'], [r.message, { ...r.done, events: r.evs } as unknown as ChatTurnMessage]);
    expect(next.models).toBeGreaterThanOrEqual(1);
  });

  it('"until it is right" never asks: from zero by itself until it measures right', { timeout: 40_000 }, async () => {
    const r = await play('t2', `${ASK} Keep going until it is right.`, [20, 9, 9, 9, 9, 9, 9, 'I am done.', 15, 'Ready.', 30, 'Now it is right.']);
    expect(r.notes).not.toContain('asks how to go on');
    expect(r.told.join('\n')).toMatch(/START OVER|from zero|whole new "script"/);
    expect(r.models).toBe(3);
    expect(r.done.meta?.buttons).toBeUndefined();
  });

  // R301 F: the picks of the chat, with scores made up here.
  const cases = (right: number, n = 5): PickCase[] => Array.from({ length: n }, (_, i) => ({ ok: i < right, level: 'normal', points: i < right ? 10 : 0, max: 10 }));
  const scored = (o: { build: [string, PickCase[], number][]; look?: [string, PickCase[], number][] }) => ({
    pick3d: async (_o: string, work: 'build' | 'look', current?: string, x: { level?: 'easy' | 'normal' | 'hard'; not?: string[] } = {}) => {
      const list = (work === 'build' ? o.build : (o.look ?? [])).filter(([id]) => !x.not?.includes(id)).map(([id, c, tps]) => ({ id, cases: c, tps, loadMs: 1000 }));
      const choice = choose(work === 'build' ? 'build3d' : 'check3d', x.level ?? 'normal', [...list, ...(current && !list.some((l) => l.id === current) ? [{ id: current }] : [])], current);
      return choice.pick && { model: choice.pick.id, why: choice.pick.why, choice };
    },
  });
  const one = { pictureReader: {}, pictureChecker: {} } as unknown as Partial<ChatModelSettings>;

  it('F: the best tested builder and checker do the work, each said in one line; the AI has the facts', { timeout: 40_000 }, async () => {
    const r = await play('f1', ASK, [30, 'Done now.'], [], scored({ build: [['p/slow-uncensored', cases(4), 9], ['p/fast-uncensored', cases(4), 50]], look: [['p/eye2-uncensored', cases(4), 20]] }), one);
    expect(new Set(r.builders)).toEqual(new Set(['p/fast-uncensored']));
    expect(new Set(r.lookers)).toEqual(new Set(['p/eye2-uncensored']));
    expect(r.notes).toContain('🏅 fast-uncensored for normal 3D building: 80%, 50 tokens/s (slow-uncensored also has 80% but is 6x slower)');
    expect(r.notes).toContain('🏅 eye2-uncensored checks: 4 of 5 normal jobs right in 3D checking');
    expect(r.system).toMatch(/WHICH MODEL DOES THIS WORK[\s\S]*p\/slow-uncensored; 80% at normal/);
  });
  it('F: other scores, another builder; one chosen by hand stays; not tested is said', { timeout: 60_000 }, async () => {
    const other = await play('f2', ASK, [30, 'Done now.'], [], scored({ build: [['p/slow-uncensored', cases(5), 9], ['p/fast-uncensored', cases(2), 50]] }));
    expect(other.builders[0]).toBe('p/slow-uncensored');
    const hand = await play('f3', ASK, [30, 'Done now.'], [], scored({ build: [['p/slow-uncensored', cases(5), 9]] }), { model3d: { locked: 'p/mine', unlocked: 'p/mine' } } as Partial<ChatModelSettings>);
    expect(hand.builders[0]).toBe('p/mine');
    expect(hand.notes).not.toContain('🏅 slow');
    const none = await play('f4', ASK, [30, 'Done now.'], [], scored({ build: [['p/new-uncensored', [], 50]] }));
    expect(none.builders[0]).toBe('p/m');
    expect(none.notes).toMatch(/not tested at this level, your present choice \(no model has a complete normal score/);
  });
  it('F: the horn wrong four times: the next best builder takes over and the chat says so; real work is noted', { timeout: 40_000 }, async () => {
    const real: unknown[][] = [];
    const r = await play('f5', ASK, [8, 10, 12, 14, 30, 'Now it is right.'], [], { ...scored({ build: [['p/first-uncensored', cases(5), 50], ['p/second-uncensored', cases(4), 20]] }), noteReal: (...a: unknown[]) => real.push(a) });
    expect(r.builders.slice(0, 5)).toEqual([...Array(4).fill('p/first-uncensored'), 'p/second-uncensored']);
    expect(r.notes).toMatch(/first-uncensored got the horn wrong 4 times\. second-uncensored takes over: .*4 of 5 normal jobs right/);
    expect(real).toEqual([['p/second-uncensored', 'build3d', 'normal', expect.any(Number)]]);
    expect(real[0][3]).toBeGreaterThan(90);
  });
  it('R318: unsure who is best: the fast one builds first; right = kept, not right = the better one takes over, once', { timeout: 60_000 }, async () => {
    const real: unknown[][] = [];
    const deps = { ...scored({ build: [['p/slow-uncensored', cases(5), 10], ['p/fast-uncensored', cases(4), 300]] }), noteReal: (...a: unknown[]) => real.push(a) };
    const right = await play('f6', ASK, [30, 'Now it is right.'], [], deps);
    expect(new Set(right.builders)).toEqual(new Set(['p/fast-uncensored']));
    expect(right.notes).toMatch(/Trying fast-uncensored first for normal 3D building: 80%[\s\S]*Tried fast-uncensored \(fast\): measured right, so slow-uncensored was not needed/);
    expect(real).toEqual([['p/fast-uncensored', 'build3d', 'normal', expect.any(Number), 'good']]);
    real.length = 0;
    const wrong = await play('f7', ASK, [8, 10, 12, 14, 30, 'Now it is right.'], [], deps);
    expect(wrong.builders.slice(0, 5)).toEqual([...Array(4).fill('p/fast-uncensored'), 'p/slow-uncensored']);
    expect(wrong.builders.slice(4).every((b) => b === 'p/slow-uncensored')).toBe(true);
    expect(wrong.notes).toMatch(/Tried fast-uncensored \(fast\) and slow-uncensored: slow-uncensored was better/);
    expect(real.map((r) => [r[0], r[4]])).toEqual([['p/fast-uncensored', 'worse'], ['p/slow-uncensored', undefined]]);
  });
});

// The whole story once more, with a creature of our own: found pictures, "use 7", then one long message with three own
// pictures, a .glb and "the number 7 image" and "I can give you some images", in a locked chat.
describe('R301 replay', () => {
  const at = new Date().toISOString();
  const turn = (role: 'user' | 'assistant', text: string, x: object = {}) => ({ id: `h${Math.random()}`, role, text, createdAt: at, ...x }) as unknown as ChatTurnMessage;
  const glb = () => {
    const j = Buffer.from(JSON.stringify({ asset: { version: '2.0' }, meshes: [] }).padEnd(48));
    const h = Buffer.alloc(20);
    h.write('glTF', 0, 'latin1');
    h.writeUInt32LE(2, 4);
    h.writeUInt32LE(20 + j.length, 8);
    h.writeUInt32LE(j.length, 12);
    h.write('JSON', 16, 'latin1');
    return Buffer.concat([h, j]);
  };
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const LONG = 'Okay so this is the Grumbor I mean, please keep the horn. You can base it on the number 7 image. I can give you some images too, here they are, and a 3D file you can cheat on. You can take the file out if you need. It must be made in Blender as a 3D model.';

  it('no picture drawn, file and pictures used, Blender only, the horn fixed after a fault, goes on, then asks', { timeout: 60_000 }, async () => {
    const chat = { id: 'replay', lock: 'locked' } as Chat;
    const put = (name: string, data: Buffer, sub: string) => folder.saveInChatFolder('m1', chat, name, data, { sub });
    const found = Array.from({ length: 10 }, (_, i) => put(`reference-${i + 1}.png`, png, 'refs'));
    const mine = [1, 2, 3].map((i) => put(`mine-${i}.png`, png, 'pics'));
    const file = put('grumbor.glb', glb(), 'files');
    const history = [
      turn('user', 'Make a 3D model of a Grumbor in Blender. First search for pictures of horned beasts and show them, I pick.'),
      turn('assistant', 'Which numbers are right?', { events: [{ type: 'references', subject: 'horned beast', paths: found }] }),
      turn('user', 'use 7'),
      turn('assistant', 'I take number 7. Do you have more of it?'),
    ];
    let drawn = 0;
    const r = await play('replay', LONG, [8, 10, 'I could not do it.', 16, 9, 9, 9, 9, 9, 9, 'Version 3 is the best, the horn is still too short. How shall I go on?'], history, { makeImages: async () => (drawn++, []), mesh3d: { available: async () => true }, pictures: (_o: string, paths: string[]) => paths.map(() => ({ data: png, ext: 'png' })) }, {}, { files: [{ name: 'grumbor.glb', path: file }], images: mine });
    expect(drawn).toBe(0);
    expect(r.evs.some((e) => e.type === 'image')).toBe(false);
    expect(r.evs.some((e) => e.type === 'tool' && /picture/i.test(e.name) && /mak|draw/i.test(e.name))).toBe(false);
    // The user's file is opened and its card shown; every build is measured against it.
    expect(r.evs.some((e) => e.type === 'model3d' && (e.model as { given?: string }).given === 'grumbor.glb')).toBe(true);
    expect(r.told.join('\n')).toMatch(/the user's file grumbor\.glb[\s\S]*horn: [\d.]+ mm too short/);
    // The three own pictures and number 7 are the references.
    expect(r.system).toMatch(/SENT picture 11, picture 12, picture 13 THEMSELVES/);
    expect(r.system).toMatch(/7/);
    expect(r.told.join('\n')).toMatch(/THE SAME PART IS WRONG 2 BUILDS IN A ROW[\s\S]*ANOTHER WAY/);
    expect(r.models).toBe(3);
    expect(r.done.meta?.buttons).toEqual(['Go on', 'Start again from zero', 'Try another way']);
    expect(r.done.meta?.stuckPlan?.cause).toContain('horn');
  });
});
