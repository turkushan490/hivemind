// R216: lessons from its own 3D models, tested with a made-up monster and a stand-in Blender.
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
  await testApp('r216', [['m1', 'user']]);
  const dir = mkdtempSync(join(tmpdir(), 'hm-blender216-'));
  writeFileSync(join(dir, 'blender.mjs'), FAKE);
  process.env.BLENDER_BIN = join(dir, 'blender.mjs');
  tool = await import('../src/agent/model3dTool.js');
  agent = await import('../src/agent/chatAgent.js');
  base = (await import('../src/agent/chatModelSettings.js')).DEFAULT_CHAT_MODEL_SETTINGS;
});
const script = (n: number) => `body = creature("grumbor", height=100, horn=0.${n})`;
const L = '../src/agent/lessons3d.js';

describe('R216: it learns from its own 3D models', () => {
  it('code writes down what each try changed and what came of it', async () => {
    const said = ['no\n- horn: too small\n- teeth: missing', 'no\n- horn: too small\n- teeth: missing\n- tail: too thin', 'yes'];
    const t = tool.model3dTool({ user: { id: 'm1' }, chat: { id: 'f216', lock: 'locked' } as unknown as Chat, lookAt: async (_i, q) => (/Somebody (?:who saw only one side|named these faults)/.test(q) ? '1: true' : said.shift()!) });
    await t.run({ name: 'grumbor', script: script(1) }, signal);
    await t.run({ name: 'grumbor', change_of: 'grumbor', script: script(2) }, signal);
    await t.run({ name: 'grumbor', change_of: 'grumbor', script: script(3) }, signal);
    const r = t.rounds();
    expect(r.map((x) => x.verdict)).toEqual(['first', 'worse', 'better']);
    expect(r[1].changed).toContain('horn=0.2');
    expect(r[2].changed).toContain('horn=0.1');
    expect(r[2].changed).not.toContain('horn=0.2');
    expect(r[1].result).toContain('tail: too thin');
  });

  it('keeps only lessons a try really shows, without the name of the model', async () => {
    const l = await import(L);
    const rounds = [{ name: 'grumbor', changed: 'a', verdict: 'first', result: '' }, { name: 'grumbor', changed: 'walls 1.6', verdict: 'better', result: '', figure: true }];
    const said = '```json\n{"new":[{"for":"figure","lesson":"A horn on Grumbor below 0.05 of the height is too small: use 0.12.","tries":[2]},{"for":"figure","lesson":"Always make everything very pretty and nice.","tries":[1]}],"held":[{"lesson":1,"tries":[2]}],"wrong":[{"lesson":1,"tries":[]}]}\n```';
    const known = [{ for: 'object', text: 'Walls under 1.2 mm break: use at least 1.6 mm.', good: 1, bad: 0 }];
    const got = l.readLearned(said, rounds, known, false);
    expect(got.fresh.map((x: { text: string }) => x.text)).toEqual(['A horn on the model below 0.05 of the height is too small: use 0.12.']);
    expect(got.wrong).toEqual([]);
    const m = l.mergeLessons(known, got);
    expect(m.list[0].good).toBe(2);
    expect(l.parseLessons(l.lessonsBody(m.list))).toEqual(m.list);
    expect(l.readLearned('{"held":[{"lesson":1,"tries":[2]}]}', rounds, [{ for: 'figure', text: 'Legs shorter than 0.2 of the height look like stumps.', good: 1, bad: 0 }], false).held).toEqual([]);
    // Said again in almost the same words: it counts up and is not there twice.
    const again = l.mergeLessons(m.list, { fresh: [{ for: 'figure', text: 'A horn on the model below 0.05 of the height is too small: use 0.13.', good: 1, bad: 0 }], held: [], wrong: [] });
    expect(again.list).toHaveLength(2);
    expect(again.list[1].good).toBe(2);
    // Proven wrong twice: gone.
    const once = l.mergeLessons([known[0]], { fresh: [], held: [], wrong: [known[0]] }).list;
    expect(once[0].bad).toBe(1);
    expect(l.mergeLessons(once, { fresh: [], held: [], wrong: [once[0]] }).list).toEqual([]);
    expect(l.readLearned('I learned a lot!', rounds, known, false).fresh).toEqual([]);
  });

  it('a locked chat never gets what an unlocked chat learned; more than one fact fits', async () => {
    const { defaultChatDeps } = await import('../src/agent/chatAgentDeps.js');
    const s = defaultChatDeps().chatMemory!.lessons!;
    const many = Array.from({ length: 50 }, (_, i) => ({ for: 'object' as const, text: `Lesson number ${i}: ${'x'.repeat(150)}`, good: 1, bad: 0 }));
    s.save('m1', 'unlocked', many);
    s.save('m1', 'locked', [{ for: 'figure', text: 'Only this one is for everybody to see.', good: 1, bad: 0 }]);
    expect(s.all('m1', 'locked')).toHaveLength(1);
    expect(s.all('m1', 'unlocked')).toHaveLength(51);
  });

  async function play(id: string, lessons: unknown[], looks: string[]) {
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
        else yield { type: 'token', text: 'The model is ready.' };
        build = !build;
      } else if (String(req.messages[0].content).includes('TRY 2 (better)')) yield { type: 'token', text: '{"new":[{"for":"figure","lesson":"A horn below 0.1 of the height is too small: start at 0.3.","tries":[2]}],"held":[],"wrong":[]}' };
      else yield { type: 'token', text: '{"ok":true,"problems":[]}' };
      yield { type: 'done' };
    };
    const store = { own: () => lessons, all: () => lessons, save: (_o: string, _l: string, list: unknown[]) => void lessons.splice(0, lessons.length, ...list) };
    const chatMemory = { index: () => '', read: () => undefined, save: () => '', forget: () => false, lessons: store };
    const deps = { settings: () => settings, stream, tools: () => [], pollMs: 5, chatMemory } as never;
    const chat = { id, title: 'Grumbor', lock: 'locked', preset: 'agent', attachments: [], artifacts: [], createdAt: at, updatedAt: at } as Chat;
    const message = { id: 'u', role: 'user', text: 'Make a 3D model of my own monster Grumbor in Blender, 120 mm tall, with a big horn and teeth', createdAt: at } as ChatTurnMessage;
    const evs: ChatEvent[] = [];
    for await (const e of agent.chatAgentTurn({ ownerId: 'm1', chat, history: [], message, attachments: [], signal }, deps)) evs.push(e);
    return { evs, told: told.join('\n') };
  }

  it('what one chat learns is there from the first build in the next chat', async () => {
    const lessons: unknown[] = [];
    const a = await play('c216a', lessons, ['no\n- horn: too small\n- teeth: missing', 'yes']);
    expect(a.told).not.toContain('WHAT YOU LEARNED');
    expect(lessons).toHaveLength(1);
    expect(a.evs.some((e) => e.type === 'tool' && e.name.startsWith('Saved to memory: 3D lesson'))).toBe(true);
    expect(a.evs.at(-1)?.type).toBe('done');
    const b = await play('c216b', lessons, ['yes']);
    expect(b.told).toContain('A horn below 0.1 of the height is too small: start at 0.3.');
  });
});
