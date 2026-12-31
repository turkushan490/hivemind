// R217: "keep going until it is perfect" stopped after a few rounds, or because the AI wrote "I fixed it" without building.
// Rounds go on until a check from every side finds nothing. Tested with a made-up monster and a stand-in Blender.
import type { Chat, ChatEvent, ChatModelSettings, ChatTurnMessage } from '@hivemind/shared';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { keeps3d, nextRound3d, untilGood, withoutLeft } from '../src/agent/keep3d.js';
import { testApp } from './helpers.js';

const FAKE = `
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const job = process.argv[process.argv.length - 1];
const dir = dirname(job);
const j = JSON.parse(readFileSync(job, 'utf8'));
writeFileSync(join(dirname(fileURLToPath(import.meta.url)), 'log.json'), JSON.stringify({ job: j }));
for (const f of j.formats) writeFileSync(join(dir, 'model.' + f), 'fake ' + f);
writeFileSync(join(dir, 'preview.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
const hex = (w, on) => { const b = []; for (let x = 0; x < w; x += 8) { let v = 0; for (let k = 0; k < 8; k++) v |= (x + k < w && on(x + k) ? 1 : 0) << (7 - k); b.push(v.toString(16).padStart(2, '0')); } return b.join(''); };
if (j.script.includes('BROKEN')) { writeFileSync(join(dir, 'result.json'), JSON.stringify({ ok: false, error: 'this creature has no part "left_leg"', line: 1 })); process.exit(0); }
const wide = j.script.includes('WIDE');
const sides = (j.views || []).map((v) => { writeFileSync(join(dir, 'side-' + v + '.png'), Buffer.from('side ' + v)); return v === 'angle' ? { side: v, file: 'side-angle.png' } : { side: v, file: 'side-' + v + '.png', mask: { w: 40, h: 80, mm: 1.5, rows: Array.from({ length: 80 }, () => hex(40, (x) => wide ? true : x >= 10 && x < 30)) } }; });
const refs = (j.refs || []).map((r) => { const w = 60, h = 100, px = Buffer.alloc(w * h * 4, 245); for (let i = 0; i < w * h; i++) px[i * 4 + 3] = 255; for (let y = 10; y < 90; y++) for (let x = 20; x < 40; x++) px.set([30, 120, 30, 255], (y * w + x) * 4); return { side: r.side, w, h, rgba: px.toString('base64') }; });
writeFileSync(join(dir, 'result.json'), JSON.stringify({ ok: true, notes: [], parts: [{ name: 'dragon', watertight: true, verts: 8, faces: 12, volume: 1000, bbox_min: [-15, -10, 0], bbox_max: [15, 10, 120], size: [30, 20, 120] }], profile: [{ from: 0, to: 1, x: [-15, 15], y: [-10, 10] }], sides, refs }));
`;

let agent: typeof import('../src/agent/chatAgent.js');
let tool: typeof import('../src/agent/model3dTool.js');
let base: ChatModelSettings;
const signal = new AbortController().signal;
beforeAll(async () => {
  await testApp('r217', [['m1', 'user']]);
  const dir = mkdtempSync(join(tmpdir(), 'hm-blender217-'));
  writeFileSync(join(dir, 'blender.mjs'), FAKE);
  process.env.BLENDER_BIN = join(dir, 'blender.mjs');
  tool = await import('../src/agent/model3dTool.js');
  agent = await import('../src/agent/chatAgent.js');
  base = (await import('../src/agent/chatModelSettings.js')).DEFAULT_CHAT_MODEL_SETTINGS;
});

describe('R217: the words', () => {
  it('mean: go on until it is right', () => {
    for (const t of ["keep going until it's perfect", 'keep going till is perfet not there et', 'check it he look like if not keep editing til it is', "Continue till it's perfect", 'ga door totdat het klopt', 'blijf doorgaan tot het perfect is', "don't stop until it looks right", 'stop niet voordat het goed is']) expect(untilGood(t), t).toBe(true);
    for (const t of ['keep going', 'make the horn bigger', 'a tail that goes until the ground', 'keep it on until 5', 'wait until I pick the right ones', 'ga door']) expect(untilGood(t), t).toBe(false);
    expect(keeps3d('▶ Continue', true, ['keep going until it is right'])).toBe(true);
    expect(keeps3d('make it blue', false, ['keep going until it is right'])).toBe(false);
  });
  it('take the lines code wrote out of an answer', () => {
    expect(withoutLeft('I fixed it.\n\n**Still off on grumbor version 6** (found by the check):\n- horn: too small\n- tail: missing\n\nDone.')).toBe('I fixed it.\n\nDone.');
  });
  it('a new round has the script, the faults and the last tries', () => {
    const t = nextRound3d({ name: 'grumbor', version: 4, round: 3, script: 'body = 1', faults: ['horn: too small'], tries: [{ name: 'grumbor', changed: '+ horn=0.1', verdict: 'worse', result: 'thrown back' }] });
    for (const x of ['ROUND 3', 'horn: too small', 'body = 1', 'worse: + horn=0.1', 'change_of "grumbor"']) expect(t).toContain(x);
  });
});

describe('R217: a part that is only on another side', () => {
  it('is not called missing, one that is nowhere is', async () => {
    const asked: string[] = [];
    const t = tool.model3dTool({
      user: { id: 'm1' }, chat: { id: 'f217', lock: 'locked' } as unknown as Chat,
      refs: [{ side: 'front', data: Buffer.from('x'), ext: 'png' }] as never,
      lookAt: async (_i, q) => (asked.push(q), /ONE 3D model from several sides/.test(q) ? '1: false\n2: true' : 'no\n- tail: missing\n- horn: missing'),
    });
    await t.run({ name: 'grumbor', script: 'body = creature("grumbor", height=100)' }, signal);
    expect(t.faults()?.list).toEqual(['horn: missing']);
    // R319: first the list of what the user's own picture shows, then the look at that side.
    expect(asked[0]).toContain('VIEWS:');
    expect(asked[1]).toContain('cannot be seen here');
  });
});

describe('R217: what a viewer may name, and a part that is used up', () => {
  it('places and numbers are no parts', () => {
    expect(tool.seenParts('body = creature("g", height=100)\ntail_pt = on(body.tail, (0, 0, 0))\nseg = tail_pt + (0, 1, 2)\nr = 5\nx = max(1, 2)\nplate1 = plate("p", [(0, 1)], z=(0, 1))\nplate1 = move(plate1, tail_pt)\nhorns = [limb("a", [], [])]')).toEqual(['body', 'plate1', 'horns']);
  });
  it('the hint says where the part went', async () => {
    const { blenderHint } = await import('../src/services/blender.js');
    const h = blenderHint('line 3: ReferenceError: StructRNA of type Object has been removed', 'body = creature("g")\nbody2 = blend("b", body, plate1)\ng = blend("g", body, horn)');
    expect(h).toContain('body went into body2 on line 2');
    expect(h).toContain('copy(part)');
  });
});

describe('R217: the turn', () => {
  /** What the AI does per step: 'b' builds, 'x' sends a broken script, 's' the same script again, anything else is text. */
  async function play(id: string, ask: string, steps: string[], faultRounds: number, more: Record<string, unknown> = {}, history: ChatTurnMessage[] = []) {
    const at = new Date().toISOString();
    const m3 = { easy: 'p/m', normal: 'p/m', hard: 'p/m' };
    const eye = { locked: 'p/eye', unlocked: 'p/eye' };
    const settings = { ...base, locked: m3, unlocked: m3, planner: { locked: 'p/plan', unlocked: 'p/plan' }, pictureReader: eye, pictureChecker: eye, model3d: {} } as ChatModelSettings;
    let n = 0;
    let i = 0;
    let checks = 0;
    const told: string[] = [];
    const stream = async function* (_o: string, model: string, req: { tools?: unknown[]; messages: { content: unknown }[] }) {
      const q = String(req.messages.at(-1)?.content);
      if (model === 'p/plan') yield { type: 'token', text: '{"level":"normal","action":"answer"}' };
      else if (model === 'p/eye') {
        // The whole check: a blind look, a look against the words, and the second look at each fault.
        if (/Nobody told you/.test(q)) { checks++; yield { type: 'token', text: 'A monster.' }; }
        else if (/Look again/.test(q)) yield { type: 'token', text: '1: true' };
        else yield { type: 'token', text: checks > faultRounds ? 'yes' : 'no\n- horn: too small' };
      } else if (req.tools?.length) {
        told.push(q);
        const s = /No faults that hold up/.test(q) ? 'All done now.' : steps[i++ % steps.length];
        const call = (script: string) => ({ type: 'tool_call', index: 0, id: `t${i}`, name: 'make_3d_model', arguments: JSON.stringify({ name: 'grumbor', ...((n > 1 || history.length) && { change_of: 'grumbor' }), script }) });
        if (s === 'b') yield call(`body = creature("grumbor", height=100, horn=0.${++n}${history.length})`);
        else if (s === 'x') yield call(`body = creature("grumbor", height=100, horn=0.${++n}) # BROKEN`);
        else yield { type: 'token', text: s };
      } else yield { type: 'token', text: '{"ok":true,"problems":[]}' };
      yield { type: 'done' };
    };
    const deps = { settings: () => settings, stream, tools: () => [], pollMs: 5, ...more } as never;
    const chat = { id, title: 'Grumbor', lock: 'locked', preset: 'agent', attachments: [], artifacts: [], createdAt: at, updatedAt: at } as Chat;
    const message = { id: 'u', role: 'user', text: ask, createdAt: at } as ChatTurnMessage;
    const evs: ChatEvent[] = [];
    for await (const e of agent.chatAgentTurn({ ownerId: 'm1', chat, history, message, attachments: [], signal }, deps)) { evs.push(e); }
    if (process.env.DBG) console.log(evs.filter((e) => ['watch', 'redo', 'error', 'token', 'done', 'say', 'ask', 'tool'].includes(e.type)).map((e) => JSON.stringify(e).slice(0, 420)).join('\n'));
    return { evs, told, checks, models: evs.filter((e) => e.type === 'model3d').length, rounds: evs.filter((e) => e.type === 'watch' && e.note.includes('🔁')).length, text: (evs.find((e) => e.type === 'done') as Extract<ChatEvent, { type: 'done' }>).message.text };
  }
  const MAKE = 'Make a 3D model of my own monster Grumbor in Blender, 120 mm tall, with a big horn.';

  it('goes on far past the old limits, until the check finds nothing', { timeout: 30_000 }, async () => {
    const r = await play('c217a', `${MAKE} Keep going until it is perfect.`, ['b', 'The model is ready.'], 9);
    // Every second step is only text ("ready"): it is checked and sent back each time.
    expect(r.models).toBeGreaterThanOrEqual(10);
    expect(r.checks).toBe(10);
    expect(r.text).not.toContain('Still off');
    expect(r.text).not.toContain('Not finished');
    expect(r.text).toContain('All done now.');
  });

  it('does not take "I fixed it" for a build, also not after a script that failed', async () => {
    const r = await play('c217b', `${MAKE} Keep going until it is perfect.`, ['b', 'Ready.', 'I fixed the horn.', 'x', 'I fixed the horn in version 7.', 'b', 'Ready.', 'b', 'Ready.'], 2);
    expect(r.models).toBeGreaterThanOrEqual(3);
    expect(r.told.join('\n')).toContain('Your last script failed and nothing was made');
    expect(r.text).not.toContain('Still off');
    expect(r.text).not.toContain('version 7');
  });

  it('goes on with a model of an earlier message: looks first, then builds, whatever the AI writes', async () => {
    const one = await play('c217e', MAKE, ['b', 'Ready.'], 0);
    const at = new Date().toISOString();
    const last = (one.evs.filter((e) => e.type === 'model3d').at(-1) as Extract<ChatEvent, { type: 'model3d' }>).model.version;
    const before = [{ id: 'u0', role: 'user', text: MAKE, createdAt: at }, { id: 'a0', role: 'assistant', text: 'Here it is.\n\n**Still off on grumbor version 1** (found by the check):\n- horn: too small', createdAt: at, events: one.evs }] as unknown as ChatTurnMessage[];
    const r = await play('c217e', 'keep going till is perfet not there et', ['I fixed the horn in version 55.', 'b', 'Ready.'], 2, {}, before);
    expect(r.models).toBeGreaterThanOrEqual(2);
    expect(r.evs.find((e) => e.type === 'watch' && e.note.includes('🔍'))).toMatchObject({ note: expect.stringContaining(`grumbor version ${last}`) });
    expect(r.text).toContain('All done now.');
    expect(r.text).not.toContain('version 55');
  });

  it('ends when the time is up, and says what is left', async () => {
    const r = await play('c217c', `${MAKE} Keep going until it is perfect.`, ['b', 'Ready.', 'b', 'Ready.', 'b', 'Ready.'], 99, { keep3dMs: 1500 });
    expect(r.text).toContain('horn: too small');
    expect(r.evs.some((e) => e.type === 'done')).toBe(true);
  });

  it('without those words the old limits stay', async () => {
    const r = await play('c217d', MAKE, ['b', 'Ready.', 'b', 'Ready.'], 99);
    expect(r.rounds).toBe(0);
    expect(r.models).toBeLessThanOrEqual(6);
  });
});
