// R159: marks painted on a 3D model in the chat (red = wrong / remove, green = add / fill / make higher). They come
// with the message as data (meta.marks), are checked strictly (this chat's own model file only), make the turn a 3D
// change of exactly that model version at the coding level, are never a photo to model from, and after the new version
// code says which mark's surface did not change. Queue, retry and edit keep them. The fake Sculta (SCULTA_BIN) writes
// a REAL STL: two triangles across the box of "# SIZE w d h" (so a mark on the old surface moves when the size does).
import type { Chat, ChatEvent, ChatModelSettings, ChatTurnMessage, MarkRegion, Model3dCard, Model3dMarks } from '@hivemind/shared';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { beforeAll, describe, expect, it } from 'vitest';
import type { ChatRequest, StreamChunk } from '../src/providers/types.js';
import { bearer, testApp } from './helpers.js';

const FAKE = `
import { readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const script = readFileSync(0, 'utf8');
const s = (/# SIZE ([\\d.]+) ([\\d.]+) ([\\d.]+)/.exec(script) || []).slice(1).map(Number);
const size = s.length ? s : [100, 100, 10];
const lo = [0, 0, 0], hi = size;
const tris = [[lo, [hi[0], 0, 0], hi], [lo, [0, hi[1], 0], hi]];
const stl = 'solid m\\n' + tris.map((t) => ' facet normal 0 0 1\\n  outer loop\\n' + t.map((v) => '   vertex ' + v.join(' ') + '\\n').join('') + '  endloop\\n endfacet\\n').join('') + 'endsolid m\\n';
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--out') writeFileSync(args[i + 1], args[i + 1].endsWith('.stl') ? stl : 'fake ' + args[i + 1].split('.').pop());
  if (args[i] === '--render') writeFileSync(args[i + 1], Buffer.from('89504e470d0a1a0a', 'hex'));
}
const parts = { plate: { verts: 8, faces: 12, watertight: true, volume: size[0] * size[1] * size[2], bbox_min: lo, bbox_max: hi, size } };
console.log(JSON.stringify({ ok: true, boolean_approximate: false, parts, warnings: [] }));
`;

const PLATE = (h: number) => `units("mm")\n# SIZE 100 100 ${h}\nplate = box(100, 100, ${h})\n`;

let app: FastifyInstance;
let tool: typeof import('../src/agent/model3dTool.js');
let marksMod: typeof import('../src/agent/model3dMarks.js');
let agent: typeof import('../src/agent/chatAgent.js');
let store: typeof import('../src/services/chatStore.js');
let queue: typeof import('../src/services/chatQueue.js');

beforeAll(async () => {
  ({ app } = await testApp('r159', [['n1', 'user']]));
  const dir = mkdtempSync(join(tmpdir(), 'hm-sculta159-'));
  writeFileSync(join(dir, 'sculta.mjs'), FAKE);
  process.env.SCULTA_BIN = join(dir, 'sculta.mjs');
  tool = await import('../src/agent/model3dTool.js');
  marksMod = await import('../src/agent/model3dMarks.js');
  agent = await import('../src/agent/chatAgent.js');
  store = await import('../src/services/chatStore.js');
  queue = await import('../src/services/chatQueue.js');
});

const sig = () => new AbortController().signal;
const chatOf = () => store.createChat('n1', { title: 'R159 chat', lock: 'locked' }) as Chat;

/** A point on the first triangle of the fake plate (0,0,0)-(100,0,0)-(100,100,h): its centre. */
const onPlate = (h: number): [number, number, number] => [200 / 3, 100 / 3, h / 3];
const region = (h: number, over: Partial<MarkRegion> = {}): MarkRegion => ({
  n: 1,
  color: 'green',
  part: 'plate',
  side: 'top',
  center: onPlate(h),
  min: [60, 30, 0],
  max: [70, 40, h],
  normal: [0, 0, 1],
  area: 120,
  share: 0.05,
  points: [onPlate(h)],
  ...over,
});

/** A chat with plate version 1 made by the tool; the path of its STL. */
async function plateChat() {
  const chat = chatOf();
  const r = await tool.model3dTool({ user: { id: 'n1' }, chat }).run({ script: PLATE(10), name: 'plate' }, sig());
  const card = (r.event as { model: Model3dCard }).model;
  const stlPath = card.files.find((f) => f.format === 'stl')!.path;
  return { chat, card, stlPath };
}
const marksOf = (stlPath: string, regions: MarkRegion[] = [region(10)]): Model3dMarks => ({ path: stlPath, label: 'plate v1', model: 'plate', version: 1, regions });

describe('R159: marks are checked strictly (user data)', () => {
  it('a good set passes; control characters and tags are stripped from the labels', async () => {
    const { chat, stlPath } = await plateChat();
    const m = marksMod.parseMarks({ ...marksOf(stlPath), label: 'plate <b>v1</b>\u0007', regions: [{ ...region(10), part: 'top\nplate' }] }, chat.id);
    expect(m).toMatchObject({ path: stlPath, model: 'plate', version: 1 });
    expect(m.label).toBe('plate b v1 /b');
    expect(m.regions[0]).toMatchObject({ n: 1, color: 'green', side: 'top', part: 'top plate' });
  });

  it('a path in another chat, a path trick, a version that is not there: refused (400)', async () => {
    const a = await plateChat();
    const b = await plateChat();
    const err = (raw: unknown, chatId: string) => {
      try {
        marksMod.parseMarks(raw, chatId);
        return '';
      } catch (e) {
        expect((e as { statusCode?: number }).statusCode).toBe(400);
        return (e as Error).message;
      }
    };
    // b's own model, sent to chat a.
    expect(err(marksOf(b.stlPath), a.chat.id)).toContain("this chat's own files");
    expect(err({ ...marksOf(a.stlPath), path: `chats/${a.chat.id}/../${b.chat.id}/3d/plate-v1/plate.stl` }, a.chat.id)).toContain("this chat's own files");
    expect(err({ ...marksOf(a.stlPath), path: 'projects/p1/plate.stl' }, a.chat.id)).toContain("this chat's own files");
    expect(err({ ...marksOf(a.stlPath), path: `chats/${a.chat.id}/nothing.stl` }, a.chat.id)).toContain('not in this chat');
    expect(err({ ...marksOf(a.stlPath), version: 7 }, a.chat.id)).toContain('no plate version 7');
  });

  it('numbers must be finite; colours and sides from the list; at most 24 regions and 60 points', async () => {
    const { chat, stlPath } = await plateChat();
    const bad = (r: Record<string, unknown>) => () => marksMod.parseMarks(marksOf(stlPath, [{ ...region(10), ...r } as MarkRegion]), chat.id);
    expect(bad({ center: [NaN, 0, 0] })).toThrow(/number/);
    expect(bad({ area: Infinity })).toThrow(/number/);
    expect(bad({ share: 2 })).toThrow(/share/);
    expect(bad({ color: 'blue' })).toThrow(/red or green/);
    expect(bad({ side: 'under' })).toThrow(/side/);
    expect(bad({ points: Array.from({ length: 61 }, () => [0, 0, 0]) })).toThrow(/60 points/);
    expect(() => marksMod.parseMarks(marksOf(stlPath, Array.from({ length: 25 }, () => region(10))), chat.id)).toThrow(/24 regions/);
    expect(() => marksMod.parseMarks(marksOf(stlPath, []), chat.id)).toThrow(/at least one/);
  });

  it('the MARKS block: the regions in words, the rules, the script of exactly that version', async () => {
    const { stlPath } = await plateChat();
    const b = marksMod.marksBlock(marksOf(stlPath, [region(10), region(10, { n: 2, color: 'red', side: 'front', part: undefined })]));
    expect(b).toContain('MARKS ON THE 3D MODEL: the user painted plate version 1');
    expect(b).toMatch(/1\. GREEN = add \/ fill \/ make higher: green, top of (the )?plate/);
    expect(b).toMatch(/2\. RED = wrong \/ remove: red, front/);
    expect(b).toContain("The user's words win");
    expect(b).toContain('Call make_3d_model with change_of "plate"');
    expect(b).toContain('# SIZE 100 100 10');
  });
});

describe('R159: code checks the new version at every mark', () => {
  it('the same surface: "nothing changed there: fix it"; a moved surface: changed', async () => {
    const { chat, stlPath } = await plateChat();
    const t = tool.model3dTool({ user: { id: 'n1' }, chat, marks: marksOf(stlPath) });
    const same = await t.run({ script: PLATE(10), name: 'plate', change_of: 'plate' }, sig());
    expect(same.text).toMatch(/mark 1 \(green, top of (the )?plate\): nothing changed there: fix it now with change_of "plate"/);
    expect(same.text).toContain('Never claim a change is what the user meant');
    expect((same.event as { model: Model3dCard }).model.marks).toMatchObject([{ n: 1, color: 'green', changed: false }]);
    const raised = await t.run({ script: PLATE(40), name: 'plate', change_of: 'plate' }, sig());
    expect(raised.text).toMatch(/mark 1 \(green, top of (the )?plate\): changed/);
    expect(raised.text).not.toContain('nothing changed there');
    expect((raised.event as { model: Model3dCard }).model.marks?.[0].changed).toBe(true);
  });

  it('after the fix rounds the tool says to stop and be honest', async () => {
    const { chat, stlPath } = await plateChat();
    const t = tool.model3dTool({ user: { id: 'n1' }, chat, marks: marksOf(stlPath) });
    const texts: string[] = [];
    for (let i = 0; i < 3; i++) texts.push((await t.run({ script: PLATE(10), name: 'plate', change_of: 'plate' }, sig())).text);
    expect(texts[0]).toContain('fix it now');
    expect(texts[2]).toContain('Do not try again this turn');
  });

  it('a big change far from the marks is said too', async () => {
    const { stlPath } = await plateChat();
    const oldStl = readFileSync(join(process.env.DATA_DIR!, 'files', stlPath));
    const tall = Buffer.from(
      'solid m\n facet normal 0 0 1\n  outer loop\n   vertex 0 0 0\n   vertex 100 0 60\n   vertex 100 100 60\n  endloop\n endfacet\n facet normal 0 0 1\n  outer loop\n   vertex 0 0 0\n   vertex 0 100 60\n   vertex 100 100 60\n  endloop\n endfacet\nendsolid m\n',
    );
    const c = marksMod.checkMarks(marksOf(stlPath, [region(10, { points: [[99, 1, 1]] })]), tall, oldStl)!;
    expect(c.lines.join('\n')).toContain('changed a lot FAR from the marks');
  });
});

describe('R159: a chat turn with marks', () => {
  const now = new Date().toISOString();
  const PIC = { data: Buffer.from('89504e470d0a1a0a', 'hex'), ext: 'png' };
  const SETTINGS = async () => {
    const { DEFAULT_CHAT_MODEL_SETTINGS } = await import('../src/agent/chatModelSettings.js');
    return {
      ...DEFAULT_CHAT_MODEL_SETTINGS,
      locked: { easy: 'p/easy', normal: 'p/normal', hard: 'p/hard' },
      unlocked: { easy: 'p/easy', normal: 'p/normal', hard: 'p/hard' },
      planner: { locked: 'p/plan', unlocked: 'p/plan' },
      pictureReader: { locked: 'p/eyes', unlocked: 'p/eyes' },
    } as ChatModelSettings;
  };

  it('the snapshot is no photo to model from, the planner is skipped, the 3D tool is offered at the code level, an unchanged mark comes back', async () => {
    const { chat, stlPath } = await plateChat();
    const settings = await SETTINGS();
    const planner: ChatRequest[] = [];
    const reads: ChatRequest[] = [];
    const systems: string[] = [];
    const users: ChatRequest['messages'][number][] = [];
    const toolTexts: string[] = [];
    const offered: string[][] = [];
    let n = 0;
    const stream = async function* (_o: string, model: string, req: ChatRequest): AsyncGenerator<StreamChunk> {
      const system = req.messages.filter((x) => x.role === 'system').map((x) => String(x.content)).join('\n');
      const first = String(req.messages[0]?.content ?? '');
      if (system.startsWith('You plan ONE turn')) {
        planner.push(req);
        yield { type: 'token', text: '{"level":"easy","action":"images","intents":["picture"],"count":1,"why":"x"}' };
      } else if (req.json) yield { type: 'token', text: '{"ok":true,"problems":[]}' };
      else if (first.startsWith('Someone will build a simple 3D model')) {
        reads.push(req);
        yield { type: 'token', text: 'OBJECT: x' };
      } else if (system.startsWith('You look at a rendered 3D model')) yield { type: 'token', text: 'Yes, it looks right.' };
      else {
        systems.push(`${model}\n${system}`);
        users.push(req.messages[req.messages.length - 1]);
        offered.push((req.tools ?? []).map((t) => t.function.name));
        for (const x of req.messages) if (x.role === 'tool') toolTexts.push(String(x.content));
        if (req.tools?.some((t) => t.function.name === 'make_3d_model') && n < 1) {
          n++;
          yield { type: 'tool_call', index: 0, id: `c${n}`, name: 'make_3d_model', arguments: JSON.stringify({ script: PLATE(10), name: 'plate', change_of: 'plate' }) };
        } else yield { type: 'token', text: 'I could not change the top yet.' };
      }
      yield { type: 'done', inputTokens: 5, outputTokens: 5, genMs: 10 };
    };
    const deps = { settings: () => settings, stream, tools: () => [], pictures: () => [PIC], canSee: async () => true } as unknown as import('../src/agent/chatAgent.js').ChatAgentDeps;
    const msg: ChatTurnMessage = { id: 'm-marks', role: 'user', text: 'make it higher here', createdAt: now, images: [`chats/${chat.id}/snap.png`], meta: { marks: marksOf(stlPath) } };
    const out: ChatEvent[] = [];
    for await (const ev of agent.chatAgentTurn({ ownerId: 'n1', chat, history: [], message: msg, attachments: [], signal: sig() }, deps)) out.push(ev);
    // No planner call, no photo→3D reading of the snapshot, no picture made or edited.
    expect(planner.length).toBe(0);
    expect(reads.length).toBe(0);
    expect(systems[0]).not.toContain('<picture-facts>');
    expect(out.some((e) => e.type === 'image' || e.type === 'gallery')).toBe(false);
    // The 3D change at the code level, with the MARKS block and the snapshot note.
    expect(out.find((e) => e.type === 'model')).toMatchObject({ level: 'hard', kind: 'code' });
    expect(offered[0]).toContain('make_3d_model');
    expect(systems[0]).toContain('MARKS ON THE 3D MODEL: the user painted plate version 1');
    expect(systems[0]).toContain("the user's own view of the 3D model with their red/green paint");
    expect(users[0].images?.length).toBe(1);
    // The same script again: code says the mark did not change, and the card says so.
    expect(toolTexts.some((t) => t.includes('nothing changed there'))).toBe(true);
    const card = (out.find((e) => e.type === 'model3d') as { model: Model3dCard }).model;
    expect(card.marks).toMatchObject([{ n: 1, color: 'green', changed: false }]);
  });
});

describe('R159: the API keeps the marks (queue, retry, edit) and refuses a foreign model', () => {
  const wait = async (ok: () => boolean) => {
    for (let i = 0; i < 300 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
  };

  it('a queued message keeps its marks when it goes out; the default sentence fills an empty text', async () => {
    const { chat, stlPath } = await plateChat();
    const marks = marksOf(stlPath);
    expect(queue.addToQueue(chat.id, { text: 'x', marks }).marks).toEqual(marks);
    queue.clearQueue(chat.id);
    const r = await app.inject({ method: 'POST', url: `/api/chats/${chat.id}/queue`, headers: bearer('n1'), payload: { text: '', images: [], files: [], marks } });
    expect(r.statusCode).toBe(200);
    await wait(() => store.listMessages('n1', chat.id).some((m) => m.role === 'user'));
    const sent = store.listMessages('n1', chat.id).find((m) => m.role === 'user')!;
    expect(sent.meta?.marks).toMatchObject({ path: stlPath, model: 'plate', version: 1 });
    expect(sent.text).toContain('Change the 3D model where I painted it');
  });

  it("another chat's model is refused (400) on the turn and the queue", async () => {
    const a = await plateChat();
    const b = await plateChat();
    for (const url of [`/api/chats/${a.chat.id}/queue`, `/api/chats/${a.chat.id}/turn`]) {
      const r = await app.inject({ method: 'POST', url, headers: bearer('n1'), payload: { text: 'here', marks: marksOf(b.stlPath) } });
      expect(r.statusCode).toBe(400);
      expect(r.body).toContain('Marks:');
    }
  });

  it('retry answers the same stored message (marks and all); an edit keeps them unless dropped with null', async () => {
    const { chat, stlPath } = await plateChat();
    const marks = marksOf(stlPath);
    const msg = store.appendMessage('n1', chat.id, { role: 'user', text: 'higher here', meta: { marks } });
    await app.inject({ method: 'POST', url: `/api/chats/${chat.id}/retry`, headers: bearer('n1'), payload: { messageId: msg.id } });
    expect(store.listMessages('n1', chat.id).find((m) => m.id === msg.id)?.meta?.marks).toEqual(marks);
    const users = () => store.listMessages('n1', chat.id).filter((m) => m.role === 'user');
    await app.inject({ method: 'POST', url: `/api/chats/${chat.id}/messages/${msg.id}/edit`, headers: bearer('n1'), payload: { text: 'a bit higher here' } });
    await wait(() => users().some((m) => m.text === 'a bit higher here'));
    const edited = users().find((m) => m.text === 'a bit higher here')!;
    expect(edited.meta?.marks).toEqual(marks);
    await app.inject({ method: 'POST', url: `/api/chats/${chat.id}/messages/${edited.id}/edit`, headers: bearer('n1'), payload: { text: 'no marks now', marks: null } });
    await wait(() => users().some((m) => m.text === 'no marks now'));
    expect(users().find((m) => m.text === 'no marks now')?.meta?.marks).toBeUndefined();
  });
});
