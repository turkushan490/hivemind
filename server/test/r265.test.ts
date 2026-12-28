// R264/R265 through the whole agent: look up → size sheet → code places the parts; and a model that only claims the 3D model.
import type { Chat, ChatEvent, ChatModelSettings, ChatTurnMessage } from '@hivemind/shared';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { LAYERS_SYSTEM, PARTS_SYSTEM, SHEET_SYSTEM } from '../src/agent/sizeSheet3d.js';
import { testApp } from './helpers.js';

const FAKE = `
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const job = process.argv[process.argv.length - 1];
const dir = dirname(job);
const j = JSON.parse(readFileSync(job, 'utf8'));
if (!j.script.includes('earlier()')) writeFileSync(join(dirname(fileURLToPath(import.meta.url)), 'log.json'), JSON.stringify({ job: j }));
for (const f of j.formats) writeFileSync(join(dir, 'model.' + f), 'fake ' + f);
writeFileSync(join(dir, 'preview.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
const hex = (w, on) => { const b = []; for (let x = 0; x < w; x += 8) { let v = 0; for (let k = 0; k < 8; k++) v |= (x + k < w && on(x + k) ? 1 : 0) << (7 - k); b.push(v.toString(16).padStart(2, '0')); } return b.join(''); };
const wide = j.script.includes('WIDE');
const sides = (j.views || []).map((v) => { writeFileSync(join(dir, 'side-' + v + '.png'), Buffer.from('side ' + v)); return v === 'angle' ? { side: v, file: 'side-angle.png' } : { side: v, file: 'side-' + v + '.png', mask: { w: 40, h: 80, mm: 1.5, rows: Array.from({ length: 80 }, () => hex(40, (x) => wide ? true : x >= 10 && x < 30)) } }; });
const refs = (j.refs || []).map((r) => { const w = 60, h = 100, px = Buffer.alloc(w * h * 4, 245); for (let i = 0; i < w * h; i++) px[i * 4 + 3] = 255; for (let y = 10; y < 90; y++) for (let x = 20; x < 40; x++) px.set([30, 120, 30, 255], (y * w + x) * 4); return { side: r.side, w, h, rgba: px.toString('base64') }; });
writeFileSync(join(dir, 'result.json'), JSON.stringify({ ok: true, notes: [], parts: [{ name: 'dragon', watertight: true, verts: 8, faces: 12, volume: 1000, bbox_min: [-15, -10, 0], bbox_max: [15, 10, 120], size: [30, 20, 120] }], profile: [{ from: 0, to: 1, x: [-15, 15], y: [-10, 10] }], sides, refs }));
`;

let agent: typeof import('../src/agent/chatAgent.js');
let base: ChatModelSettings;
let dir = '';
const signal = new AbortController().signal;
beforeAll(async () => {
  await testApp('r265', [['m1', 'user']]);
  dir = mkdtempSync(join(tmpdir(), 'hm-blender265-'));
  writeFileSync(join(dir, 'blender.mjs'), FAKE);
  process.env.BLENDER_BIN = join(dir, 'blender.mjs');
  agent = await import('../src/agent/chatAgent.js');
  base = (await import('../src/agent/chatModelSettings.js')).DEFAULT_CHAT_MODEL_SETTINGS;
});
const FACTS = 'Size 1200 x 800 x 144 mm\n11 boards, 9 blocks\nNumber of blocks: 9\nTotal: 11 boards\n5 top boards\n3 bottom boards\n3 cross boards\nBoards 22 mm thick\nOn the drawing: 145 mm, 100 mm\nGaps on top: 40-43 mm between the boards';
const L = (name: string, along_x: number, along_y: number, x: number, y: number, z: number) => ({ name, color: '#c49a6c', along_x, along_y, x, y, z, at_height: -1, widths: [] });

describe('R264/R265: a looked-up thing as a 3D model', () => {
  async function play(id: string, sheet: boolean) {
    const at = new Date().toISOString();
    const m3 = { easy: 'p/m', normal: 'p/m', hard: 'p/m' };
    const eye = { locked: 'p/eye', unlocked: 'p/eye' };
    const settings = { ...base, locked: m3, unlocked: m3, planner: { locked: 'p/plan', unlocked: 'p/plan' }, pictureReader: eye, pictureChecker: eye, model3d: {} } as ChatModelSettings;
    let n = 0;
    const told: string[] = [];
    const stream = async function* (_o: string, model: string, req: { tools?: unknown[]; messages: { role: string; content: unknown }[] }) {
      const sys = String(req.messages[0]?.content);
      const say = (text: string) => ({ type: 'token', text });
      if (sys === PARTS_SYSTEM) yield say(sheet ? FACTS : 'NONE');
      else if (sys === LAYERS_SYSTEM) yield say(JSON.stringify({ layers: sheet ? [['bottom boards', 3], ['blocks', 9], ['cross boards', 3], ['top boards', 5]].map(([name, count]) => ({ name, count, runs: 'grid' })) : [] }));
      else if (sys === SHEET_SYSTEM) yield say(sheet ? JSON.stringify({ object: 'Pallet', x: 1200, y: 800, z: 144, layers: [L('bottom boards', 1, 3, 1200, 100, 22), L('blocks', 3, 3, 100, 100, 100), L('cross boards', 3, 1, 100, 800, 22), L('top boards', 1, 5, 1200, 100, 22)] }) : '{}');
      else if (model === 'p/plan') yield say('{"level":"normal","action":"answer","intents":["search"],"exact":true}');
      else if (model === 'p/eye') yield say('yes');
      else if (req.tools?.length) {
        told.push(...req.messages.map((x) => String(x.content)));
        n++;
        if (n === 1) yield { type: 'tool_call', index: 0, id: 't1', name: 'search_web', arguments: '{"query":"euro pallet size"}' };
        else if (n === 2) yield { type: 'tool_call', index: 0, id: 't2', name: 'make_3d_model', arguments: '{"name":"pallet","script":"# wrong' };
        else yield say('Here is the model: [EPAL Pallet](pallet). It is ready.');
      } else yield say('{"ok":true,"problems":[]}');
      yield { type: 'done' };
    };
    const search = { def: { type: 'function', function: { name: 'search_web', description: 'Search', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } } }, label: () => 'Searching', run: async () => ({ text: `## Pallet\n${FACTS}` }) };
    const deps = { settings: () => settings, stream, tools: () => [search], pollMs: 5 } as never;
    const chat = { id, title: 'Pallet', lock: 'locked', preset: 'agent', attachments: [], artifacts: [], createdAt: at, updatedAt: at } as Chat;
    const message = { id: 'u', role: 'user', text: 'Look up online what the exact sizes of a Euro pallet are, then make it as a 3D model at scale 1:10', createdAt: at } as ChatTurnMessage;
    const evs: ChatEvent[] = [];
    for await (const e of agent.chatAgentTurn({ ownerId: 'm1', chat, history: [], message, attachments: [], signal }, deps)) evs.push(e);
    if (process.env.DBG) console.log(evs.filter((e) => ['watch', 'redo', 'error', 'token', 'done', 'say', 'ask'].includes(e.type)).map((e) => JSON.stringify(e).slice(0, 420)).join('\n'));
    return { evs, told: told.join('\n'), models: evs.filter((e) => e.type === 'model3d').length, text: (evs.find((e) => e.type === 'done') as Extract<ChatEvent, { type: 'done' }>).message.text };
  }
  it('is built from the sheet: twenty parts at the asked scale, whatever the AI was typing', async () => {
    const r = await play('c265a', true);
    expect(r.models).toBe(1);
    // R266: right after the first look-up, without waiting for the AI to start drawing.
    expect(r.told).not.toContain('# wrong');
    const job = (JSON.parse(readFileSync(join(dir, 'log.json'), 'utf8')) as { job: { script: string } }).job.script;
    expect(job).toMatch(/top_board_5/);
    expect(job).toMatch(/14\.4|13\.3/);
    expect(r.text).toMatch(/^Here is the model: EPAL Pallet\. It is ready\./);
    expect(r.told).toContain('145/100/145/100/145');
    // R268: right by the sheet, so no viewer talks it into a second version, and the size is no guess.
    expect(r.told).toContain('counted every part: it is finished');
    expect(JSON.stringify(r.evs.find((e) => e.type === 'model3d'))).not.toContain('sizeAssumed');
  });
  it('is never claimed when it was not made', async () => {
    const r = await play('c265b', false);
    expect(r.models).toBe(0);
    expect(r.told).toContain('The 3D model does not exist yet');
    expect(r.text).not.toMatch(/Here is the model/);
    expect(r.text).toMatch(/the 3D model was not made/);
  });
});
