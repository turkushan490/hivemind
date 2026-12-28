// R295: the picture the user picked is the one, in every tool and in every turn; no other way of building halfway; the
// live browser is only the owner's; a memory line says something. Everything here is made up: a monster called Grumbor.
import type { Chat, ChatEvent, ChatModelSettings, ChatTurnMessage } from '@hivemind/shared';
import type { FastifyInstance } from 'fastify';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ChatAgentDeps } from '../src/agent/chatAgent.js';
import { pickedNumbers, referenceAt, referencesIn, referencesNote } from '../src/agent/referencePics.js';
import { bearer, testApp } from './helpers.js';

const BLENDER = `
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
const job = process.argv[process.argv.length - 1];
const dir = dirname(job);
const j = JSON.parse(readFileSync(job, 'utf8'));
const say = (r) => writeFileSync(join(dir, 'result.json'), JSON.stringify(r));
if (j.script.includes('BAD')) say({ ok: false, error: "line 1: NameError: name 'bal' is not defined", notes: [] });
else {
  for (const f of j.formats) writeFileSync(join(dir, 'model.' + f), 'fake ' + f);
  writeFileSync(join(dir, 'preview.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
  say({ ok: true, notes: [], parts: [{ name: 'body', watertight: true, verts: 8, faces: 12, volume: 1000, bbox_min: [-20, -20, 0], bbox_max: [20, 20, 100], size: [40, 40, 100] }] });
}
`;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const old = process.env.BLENDER_BIN;
let app: FastifyInstance;
let agent: typeof import('../src/agent/chatAgent.js');
let mesh: typeof import('../src/agent/mesh3dTool.js');
let more: typeof import('../src/agent/moreTools.js');
let folder: typeof import('../src/services/chatFolder.js');
let store: typeof import('../src/services/chatStore.js');
let web: typeof import('../src/services/webBrowser.js');
let DONE = '';
beforeAll(async () => {
  ({ app } = await testApp('r295', [['u1', 'admin'], ['u2', 'user']]));
  const dir = mkdtempSync(join(tmpdir(), 'hm-blender-'));
  writeFileSync(join(dir, 'blender.mjs'), BLENDER);
  process.env.BLENDER_BIN = join(dir, 'blender.mjs');
  [agent, mesh, more, folder, store, web] = await Promise.all([import('../src/agent/chatAgent.js'), import('../src/agent/mesh3dTool.js'), import('../src/agent/moreTools.js'), import('../src/services/chatFolder.js'), import('../src/services/chatStore.js'), import('../src/services/webBrowser.js')]);
  DONE = (await import('../src/agent/browserTools.js')).DONE_BUTTON;
}, 60_000);
afterAll(async () => {
  if (old === undefined) delete process.env.BLENDER_BIN;
  else process.env.BLENDER_BIN = old;
  await app.close();
});
const signal = () => new AbortController().signal;
const TEN = Array.from({ length: 10 }, (_, i) => `chats/c295/reference-${i + 1}.png`);
const CARD: ChatEvent = { type: 'references', subject: 'horned monster', paths: TEN };

describe('the picked numbers', () => {
  it('reads the button and a bare answer, and no other number', () => {
    expect(pickedNumbers('Use reference picture 7.')).toEqual([7]);
    expect(pickedNumbers('Use reference pictures 1, 3.')).toEqual([1, 3]);
    expect(pickedNumbers('2 and 4')).toEqual([2, 4]);
    expect(pickedNumbers('number 7 please')).toEqual([7]);
    for (const t of ['give me like 10 images', 'make it 7 cm tall', 'yes', '']) expect(pickedNumbers(t)).toEqual([]);
  });
  it('a pick holds for later messages, until others are picked; the note names the files', () => {
    const h = [{ role: 'assistant', events: [CARD] }, { role: 'user', text: 'Use reference picture 7.' }, { role: 'assistant', text: 'Here it is' }, { role: 'user', text: 'Add more details, 120 mm tall' }];
    const r = referencesIn(h);
    expect(r.chosen).toEqual([7]);
    expect(referencesNote(r.set, r.chosen, true)).toContain('reference 7 (chats/c295/reference-7.png)');
    expect(referencesIn([...h, { role: 'user', text: 'Use reference picture 2.' }]).chosen).toEqual([2]);
    expect(referenceAt(r.set, 7)).toMatchObject({ n: 7, path: TEN[6] });
    for (const n of [0, 11, 1.5, 'x', undefined]) expect(referenceAt(r.set, n)).toBeUndefined();
  });
});

describe('look_at', () => {
  it('a path that is there wins over a left-over number; a number that is no made picture is the reference', async () => {
    const chat = store.createChat('u1', {});
    const shot = folder.saveInChatFolder('u1', chat, 'grumbor-preview.png', Buffer.from([1]));
    const ref = folder.saveInChatFolder('u1', chat, 'reference-3.png', Buffer.from([3]));
    const t = more
      .moreTools({ user: { id: 'u1', role: 'admin' }, chatId: chat.id, chatPictures: [], references: () => ({ subject: 'horned monster', paths: ['a.png', 'b.png', ref] }), project: () => { throw new Error('none'); }, lookAt: async (i: Buffer[]) => `saw ${i[0][0]}` } as never)
      .find((x) => x.def.function.name === 'look_at')!;
    expect((await t.run({ path: shot, picture: 3, question: 'x' }, signal())).text).toBe('saw 1');
    const r = (await t.run({ picture: 3, question: 'x' }, signal())).text;
    expect(r).toContain('saw 3');
    expect(r).toContain('reference picture 3');
    await expect(t.run({ picture: 4, question: 'x' }, signal())).rejects.toThrow(/no picture 4/);
  });
});

describe('make_3d_from_picture', () => {
  const make = (chat: Chat, o: Partial<Parameters<typeof mesh.mesh3dTool>[0]> = {}) => {
    const drawn: string[] = [];
    const used: (Buffer | undefined)[] = [];
    const refs = (n?: unknown, tickedOnly?: boolean) => {
      const nums = typeof n === 'number' ? (n <= 10 ? [n] : []) : tickedOnly ? [7] : [7];
      return nums.length ? { subject: 'horned monster', pics: nums.map((x) => ({ n: x, data: Buffer.concat([PNG, Buffer.from([x])]), ext: 'png' })) } : undefined;
    };
    const t = mesh.mesh3dTool({
      user: { id: 'u1' }, chat, chatPictures: () => [], references: refs,
      // Stops here: which picture went in is all that counts.
      run: async (r) => { used.push(r.picture?.data ?? r.views?.front.data); throw new Error('no ComfyUI in this test'); },
      makePicture: async (p) => (drawn.push(p.prompt), undefined),
      ...o,
    });
    return { drawn, used, run: async (a: Record<string, unknown>) => t.run(a, signal()).catch((e: Error) => ({ text: e.message, failed: true })) };
  };
  it('"picture 7" is reference 7 when the chat made no picture 7; also as a side', async () => {
    const m = make(store.createChat('u1', {}));
    await m.run({ name: 'grumbor', picture: 7 });
    await m.run({ name: 'grumbor', views: { front: 7 } });
    expect(m.used.map((x) => x?.at(-1))).toEqual([7, 7]);
    expect(m.drawn).toEqual([]);
  });
  it('draws no picture of its own while found ones are on the card, also with change_of', async () => {
    const chat = store.createChat('u1', {});
    // An earlier version whose own picture is gone.
    folder.saveInChatFolder('u1', chat, 'grumbor.mesh.json', Buffer.from(JSON.stringify({ route: 'picture', picture: 'gone.png', quality: 'good', seed: 1, heightMm: 100 })), { sub: '3d/grumbor-v1' });
    const m = make(chat, { references: (n, ticked) => (n === undefined && ticked ? undefined : { subject: 'horned monster', pics: [{ n: 1, data: PNG, ext: 'png' }] }) });
    for (const a of [{ name: 'troll', prompt: 'a monster with horns' }, { name: 'grumbor', change_of: 'grumbor', prompt: 'a monster with more spikes', change: 'more spikes' }]) {
      const r = await m.run(a);
      expect(r.failed).toBe(true);
      expect(r.text).toContain('"reference"');
    }
    expect(m.drawn).toEqual([]);
    expect(m.used).toEqual([]);
  });
  it('no change from Blender to a picture, not in one turn and not under one name', async () => {
    const chat = store.createChat('u1', {});
    const now = await make(chat, { inBlender: () => ({ name: 'grumbor', version: 10 }) }).run({ name: 'grumbor', reference: 7 });
    expect(now.text).toMatch(/NOT DONE.*version 10/s);
    folder.saveInChatFolder('u1', chat, 'grumbor.py', Buffer.from('ball()'), { sub: '3d/grumbor-v10' });
    const m = make(chat);
    expect((await m.run({ name: 'grumbor', change_of: 'grumbor', change: 'more spikes', reference: 7 })).text).toContain('was built in Blender');
    expect(m.used).toEqual([]);
  });
});

describe('a whole turn', () => {
  const m3 = { easy: 'p/m', normal: 'p/m', hard: 'p/m' };
  const at = new Date().toISOString();
  const msg = (role: 'user' | 'assistant', text: string, events?: ChatEvent[]) => ({ id: `m-${Math.random()}`, role, text, createdAt: at, ...(events && { events }) }) as ChatTurnMessage;
  type Step = string | { name: string; args: Record<string, unknown> };
  async function play(text: string, steps: Step[], history: ChatTurnMessage[], more: Partial<Parameters<typeof agent.chatAgentTurn>[0]> = {}, tools: unknown[] = []) {
    const { DEFAULT_CHAT_MODEL_SETTINGS } = await import('../src/agent/chatModelSettings.js');
    const settings: ChatModelSettings = { ...DEFAULT_CHAT_MODEL_SETTINGS, locked: m3, unlocked: m3, planner: { locked: 'p/plan', unlocked: 'p/plan' } };
    const calls: { tools: string[]; last: string; all: string }[] = [];
    let n = 0;
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req) {
      if (modelId === 'p/plan') yield { type: 'token', text: '{"level":"normal","action":"answer"}' };
      else if (req.tools?.length) {
        calls.push({ tools: req.tools.map((x) => x.function.name), last: String(req.messages.at(-1)?.content), all: req.messages.map((x) => String(x.content)).join('\n') });
        const s = steps[Math.min(n++, steps.length - 1)];
        if (typeof s === 'string') yield { type: 'token', text: s };
        else yield { type: 'tool_call', index: 0, id: `t${n}`, name: s.name, arguments: JSON.stringify(s.args) };
      } else yield { type: 'token', text: '{"ok":true,"problems":[]}' };
      yield { type: 'done' };
    };
    const fn = (name: string, run: () => Promise<unknown>) => ({ def: { type: 'function', function: { name, parameters: { type: 'object', properties: {} } } }, label: () => name, run });
    const deps = {
      settings: () => settings, stream, pollMs: 5,
      tools: () => [fn('list_projects', async () => ({ text: 'none' })), ...tools.map((t) => fn(...(t as [string, () => Promise<unknown>])))],
      makeImages: async () => { throw new Error('no picture may be made'); },
      mesh3d: { available: async () => true },
      pictures: (_o: string, paths: string[]) => paths.map(() => ({ data: PNG, ext: 'png' })),
      pictureCheck: { ready: () => true, references: async () => TEN, check: async (_o: string, b: { pictures: string[] }) => ({ results: b.pictures.map(() => ({ tags: { horns: 0.9 } })), timing: { device: 'cuda', loadS: 1, perPictureS: [1], unloadS: 0 } }) },
    } as unknown as ChatAgentDeps;
    const chat = store.createChat('u1', {});
    const evs: ChatEvent[] = [];
    for await (const e of agent.chatAgentTurn({ ownerId: 'u1', chat, history, message: msg('user', text), attachments: [], signal: signal(), ...more }, deps)) evs.push(e);
    return { evs, calls, chat };
  }
  const ASK = 'Make a 3D model of a Grumbor in Blender, 100 mm tall. First give me like 10 images of horned monsters, I pick the right one.';
  const PICKED = () => [msg('user', ASK), msg('assistant', 'Which one?', [CARD])];

  it('"Use reference picture 7." after "give me 10 images" is a 3D turn, and the AI knows which picture', async () => {
    const r = await play('Use reference picture 7.', ['Done.'], PICKED());
    expect(r.calls[0].tools).toContain('make_3d_model');
    expect(r.calls[0].all).toContain('reference 7 (chats/c295/reference-7.png)');
    expect(r.calls[0].all).toMatch(/every version must look like THAT picture/);
  }, 30_000);

  it('a later "add more details" still has that picture', async () => {
    const r = await play('Add more details to the 3D model, longer horns', ['Done.'], [...PICKED(), msg('user', 'Use reference picture 7.'), msg('assistant', 'Here is version 1')]);
    expect(r.calls[0].all).toContain('reference 7 (chats/c295/reference-7.png)');
  }, 30_000);

  it('tries used up with a version made: both 3D tools go, and the closing words are about that version', async () => {
    const bad = (i: number): Step => ({ name: 'make_3d_model', args: { name: 'grumbor', change_of: 'grumbor', script: `BAD ${i}` } });
    const r = await play('Use reference picture 7.', [{ name: 'make_3d_model', args: { name: 'grumbor', script: 'body = creature("grumbor", height=100)' } }, ...Array.from({ length: 14 }, (_, i) => bad(i)), 'Done.'], PICKED());
    expect(r.evs.filter((e) => e.type === 'model3d').length).toBeGreaterThan(0);
    const end = r.calls.find((c) => c.all.includes('Watchdog: building is over'));
    expect(end).toBeTruthy();
    expect(end!.all).toContain('grumbor version 1 is the newest one that worked');
    expect(end!.tools).not.toContain('make_3d_model');
    expect(end!.tools).not.toContain('make_3d_from_picture');
  }, 60_000);

  it('the browser is shown from its first step, and stays when the page is the user\'s; a shared chat never has it', async () => {
    const OPEN: [string, () => Promise<unknown>] = ['open_pages', async () => ({ text: 'page 1' })];
    const USE: [string, () => Promise<unknown>] = ['use_page', async () => ({ text: 'asked', event: { type: 'ask', question: 'Please log in', buttons: [DONE] } })];
    const steps: Step[] = [{ name: 'open_pages', args: {} }, { name: 'use_page', args: {} }, 'Please log in.'];
    const r = await play('Get my file from the monster site', steps, [], {}, [OPEN, USE]);
    const webs = r.evs.filter((e) => e.type === 'web');
    expect(webs[0]).toEqual({ type: 'web', chat: r.chat.id });
    expect(webs.at(-1)).toEqual({ type: 'web', chat: r.chat.id, yours: true });
    expect(r.evs.findIndex((e) => e.type === 'web')).toBeLessThan(r.evs.findIndex((e) => e.type === 'tool' && e.status === 'done'));
    const { withoutLiveText } = await import('../src/agent/liveView.js');
    expect(JSON.stringify(withoutLiveText({ events: r.evs }))).not.toContain('"web"');
  }, 30_000);
});

describe('the live browser routes', () => {
  const calls = (id: string, who: string) => [
    app.inject({ url: `/api/chats/${id}/web`, headers: bearer(who) }),
    app.inject({ method: 'POST', url: `/api/chats/${id}/web/control`, headers: bearer(who), payload: { on: true } }),
    app.inject({ method: 'POST', url: `/api/chats/${id}/web/input`, headers: bearer(who), payload: { page: 1, events: [{ k: 'text', text: 'x' }] } }),
  ];
  const codes = async (id: string, who: string) => (await Promise.all(calls(id, who))).map((r) => r.statusCode);
  it('only the owner; an unlocked chat only in unlock mode; nobody without logging in', async () => {
    const b = web.webBrowser();
    const look = vi.spyOn(b, 'look').mockResolvedValue({ pages: [], canTake: true, steps: [], no: 1 } as never);
    const take = vi.spyOn(b, 'takeOver').mockReturnValue(true);
    const input = vi.spyOn(b, 'input').mockResolvedValue(undefined as never);
    const mine = store.createChat('u1', {});
    for (const c of await codes(mine.id, 'u2')) expect(c).toBeGreaterThanOrEqual(403);
    expect((await app.inject({ url: `/api/chats/${mine.id}/web` })).statusCode).toBe(401);
    const shut = store.createChat('u1', { lock: 'unlocked' } as never);
    if (shut.lock !== 'unlocked') store.setLock('u1', shut.id, 'unlocked');
    expect(await codes(shut.id, 'u1')).toEqual([403, 403, 403]);
    expect([look, take, input].map((f) => f.mock.calls.length)).toEqual([0, 0, 0]);
    expect(await codes(mine.id, 'u1')).toEqual([200, 200, 200]);
    expect(input).toHaveBeenCalledWith(mine.id, 1, [{ k: 'text', text: 'x' }]);
    vi.restoreAllMocks();
    // No browser open in this chat.
    expect((await codes(mine.id, 'u1')).slice(0, 2)).toEqual([404, 404]);
  });
  it('a model made from a picture may get a film; other files of the chat may not', async () => {
    const chat = store.createChat('u1', {});
    const recipe = folder.saveInChatFolder('u1', chat, 'grumbor.mesh.json', Buffer.from('{}'), { sub: '3d/grumbor-v1' });
    const other = folder.saveInChatFolder('u1', chat, 'grumbor.stl', Buffer.from('x'), { sub: '3d/grumbor-v1' });
    const ask = (build: string, who = 'u1') => app.inject({ method: 'POST', url: `/api/chats/${chat.id}/build3d/video`, headers: bearer(who), payload: { build, look: true } });
    expect((await ask(recipe)).json()).toEqual({ busy: false });
    expect((await ask(other)).statusCode).toBeGreaterThanOrEqual(400);
    expect((await ask(recipe, 'u2')).statusCode).toBeGreaterThanOrEqual(403);
  });
});

describe('a memory line must say something', () => {
  it('drops lines that only point at their own chat, in both languages; keeps facts and rules', async () => {
    const { saysNoFact } = await import('../src/services/memoryCatch.js');
    for (const t of ['For next time, ask me this information.', 'Remember this for later', 'Vraag mij dit de volgende keer', 'Save it', '']) expect(saysNoFact(t), t).toBe(true);
    for (const t of ['Prefers metric units', 'Always ask me first', 'My printer bed is 256 mm', 'Use Dutch', 'Woont in een dorp', 'Likes it when horns are long']) expect(saysNoFact(t), t).toBe(false);
  });
});
