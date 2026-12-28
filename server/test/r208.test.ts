// R208: the check named eight faults on a figure and the AI said "no further changes are needed". Faults now send it back
// to work while rounds still help, and what is left is said. Tested with a made-up monster and a stand-in Blender.
import type { Chat, ChatEvent, ChatModelSettings, ChatTurnMessage } from '@hivemind/shared';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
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
const wide = j.script.includes('WIDE');
const sides = (j.views || []).map((v) => { writeFileSync(join(dir, 'side-' + v + '.png'), Buffer.from('side ' + v)); return v === 'angle' ? { side: v, file: 'side-angle.png' } : { side: v, file: 'side-' + v + '.png', mask: { w: 40, h: 80, mm: 1.5, rows: Array.from({ length: 80 }, () => hex(40, (x) => wide ? true : x >= 10 && x < 30)) } }; });
const refs = (j.refs || []).map((r) => { const w = 60, h = 100, px = Buffer.alloc(w * h * 4, 245); for (let i = 0; i < w * h; i++) px[i * 4 + 3] = 255; for (let y = 10; y < 90; y++) for (let x = 20; x < 40; x++) px.set([30, 120, 30, 255], (y * w + x) * 4); return { side: r.side, w, h, rgba: px.toString('base64') }; });
writeFileSync(join(dir, 'result.json'), JSON.stringify({ ok: true, notes: [], parts: [{ name: 'dragon', watertight: true, verts: 8, faces: 12, volume: 1000, bbox_min: [-15, -10, 0], bbox_max: [15, 10, 120], size: [30, 20, 120] }], profile: [{ from: 0, to: 1, x: [-15, 15], y: [-10, 10] }], sides, refs }));
`;

let tool: typeof import('../src/agent/model3dTool.js');
let agent: typeof import('../src/agent/chatAgent.js');
let base: ChatModelSettings;
const signal = new AbortController().signal;
beforeAll(async () => {
  await testApp('r208', [['m1', 'user']]);
  const dir = mkdtempSync(join(tmpdir(), 'hm-blender208-'));
  writeFileSync(join(dir, 'blender.mjs'), FAKE);
  process.env.BLENDER_BIN = join(dir, 'blender.mjs');
  tool = await import('../src/agent/model3dTool.js');
  agent = await import('../src/agent/chatAgent.js');
  base = (await import('../src/agent/chatModelSettings.js')).DEFAULT_CHAT_MODEL_SETTINGS;
});
const script = (n: number) => `body = creature("grumbor", height=100, horn=0.${n})`;

describe('R208: faults the check named', () => {
  it('are kept for the version that stands, and gone when the next one matches', async () => {
    const said = ['no\n- horn: too small\n- teeth: missing', 'no\n- horn: too small\n- teeth: missing\n- tail: too thin', 'yes'];
    const t = tool.model3dTool({ user: { id: 'm1' }, chat: { id: 'f208', lock: 'locked' } as unknown as Chat, lookAt: async (_i, q) => (/Somebody (?:who saw only one side|named these faults)/.test(q) ? '1: true' : said.shift()!) });
    await t.run({ name: 'grumbor', script: script(1) }, signal);
    expect(t.faults()).toEqual({ name: 'grumbor', version: 1, list: ['horn: too small', 'teeth: missing'], more: true });
    expect((await t.run({ name: 'grumbor', change_of: 'grumbor', script: script(2) }, signal)).text).toContain('Not kept');
    expect(t.faults()).toMatchObject({ version: 1, list: ['horn: too small', 'teeth: missing'] });
    await t.run({ name: 'grumbor', change_of: 'grumbor', script: script(3) }, signal);
    expect(t.faults()).toBeUndefined();
  });

  async function play(id: string, looks: string[]) {
    const at = new Date().toISOString();
    const m3 = { easy: 'p/m', normal: 'p/m', hard: 'p/m' };
    const eye = { locked: 'p/eye', unlocked: 'p/eye' };
    const settings = { ...base, locked: m3, unlocked: m3, planner: { locked: 'p/plan', unlocked: 'p/plan' }, pictureReader: eye, pictureChecker: eye, model3d: {} } as ChatModelSettings;
    let n = 0;
    let build = true;
    const told: string[] = [];
    const stream = async function* (_o: string, model: string, req: { tools?: unknown[]; messages: { content: unknown }[] }) {
      if (model === 'p/plan') yield { type: 'token', text: '{"level":"normal","action":"answer"}' };
      else if (model === 'p/eye') yield { type: 'token', text: looks.length > 1 ? looks.shift()! : looks[0] };
      else if (req.tools?.length) {
        told.push(...req.messages.map((x) => String(x.content)));
        n++;
        if (build) yield { type: 'tool_call', index: 0, id: `t${n}`, name: 'make_3d_model', arguments: JSON.stringify({ name: 'grumbor', ...(n > 1 && { change_of: 'grumbor' }), script: script(n) }) };
        else yield { type: 'token', text: 'The model is ready, no further changes are needed.' };
        build = !build;
      } else yield { type: 'token', text: '{"ok":true,"problems":[]}' };
      yield { type: 'done' };
    };
    const deps = { settings: () => settings, stream, tools: () => [], pollMs: 5 } as never;
    const chat = { id, title: 'Grumbor', lock: 'locked', preset: 'agent', attachments: [], artifacts: [], createdAt: at, updatedAt: at } as Chat;
    const message = { id: 'u', role: 'user', text: 'Make a 3D model of my own monster Grumbor in Blender, 120 mm tall, with a big horn and teeth', createdAt: at } as ChatTurnMessage;
    const evs: ChatEvent[] = [];
    for await (const e of agent.chatAgentTurn({ ownerId: 'm1', chat, history: [], message, attachments: [], signal }, deps)) evs.push(e);
    if (process.env.DBG) console.log(evs.filter((e) => ['watch', 'redo', 'error', 'token', 'done', 'say', 'ask'].includes(e.type)).map((e) => JSON.stringify(e).slice(0, 420)).join('\n'));
    return { evs, told: told.join('\n'), models: evs.filter((e) => e.type === 'model3d').length, text: (evs.find((e) => e.type === 'done') as Extract<ChatEvent, { type: 'done' }>).message.text };
  }

  it('send it back to work instead of "Done", until the check is happy', async () => {
    const r = await play('c208a', ['no\n- horn: too small\n- teeth: missing', 'no\n- horn: too small', 'yes']);
    expect(r.models).toBe(3);
    expect(r.told).toContain('named these faults:\n- horn: too small\n- teeth: missing');
    expect(r.text).not.toContain('Still off');
  });

  it('that do not go away end the turn, and are said', async () => {
    const r = await play('c208b', ['no\n- horn: too small']);
    expect(r.models).toBeLessThanOrEqual(4);
    // R287: the version on the last card, never an older one next to it.
    expect(r.text).toContain(`Still off on grumbor version ${r.models}`);
    expect(r.text).toContain('- horn: too small');
  });
});
