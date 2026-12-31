// R207: "show me pictures first, I pick, then build in Blender": it asked "which one?" with nothing on the screen,
// built anyway after "Yes, go ahead", and made its own pictures. Tested with a made-up monster.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Chat, ChatEvent, ChatModelSettings, ChatTurnMessage } from '@hivemind/shared';
import { chatAgentTurn, type ChatAgentDeps } from '../src/agent/chatAgent.js';
import { DEFAULT_CHAT_MODEL_SETTINGS } from '../src/agent/chatModelSettings.js';
import { answers3dAsk, blenderOnly, PICK_BUTTONS, refGate, wantsRefsFirst } from '../src/agent/referencePics.js';

const ASK = 'Make a 3D model of a Grumbor in Blender that I can 3D print, 100 mm tall. First search online for reference pictures of horned monsters and show them to me. Wait until I pick the right ones. Then build it.';

describe('R207: what the user asked for', () => {
  it('knows "show pictures first" in English and Dutch, and the newest word wins', () => {
    expect(wantsRefsFirst([ASK])).toBe(true);
    expect(wantsRefsFirst([ASK, 'Yes, go ahead'])).toBe(true);
    expect(wantsRefsFirst(['Zoek eerst online naar plaatjes en laat ze zien, dan kies ik'])).toBe(true);
    expect(wantsRefsFirst([ASK, 'Do it without pictures'])).toBe(false);
    expect(wantsRefsFirst(['Make a 3D model of a box, 40 mm wide'])).toBe(false);
  });
  it('Blender means Blender, until ComfyUI is named', () => {
    expect(blenderOnly([ASK, 'Yes, go ahead'])).toBe(true);
    expect(blenderOnly([ASK, 'use ComfyUI for it'])).toBe(false);
    expect(blenderOnly(['a 3D dragon'])).toBe(false);
  });
  it('the gate: find, then pick, then open', () => {
    const g = { wanted: true, shownBefore: false, shownNow: false, tried: false };
    expect(refGate(g)).toBe('find');
    expect(refGate({ ...g, shownNow: true })).toBe('pick');
    expect(refGate({ ...g, shownBefore: true })).toBeUndefined();
    expect(refGate({ ...g, tried: true })).toBeUndefined();
    expect(refGate({ ...g, wanted: false })).toBeUndefined();
  });
});

describe('R207: an answer about the 3D model stays a 3D turn', () => {
  const is3d = (t: string) => /3D model/.test(t);
  const h = [{ role: 'user', text: ASK }, { role: 'assistant', text: 'Which ones?' }];
  it('a pick, a button and "2 and 4" do; a new subject or an unasked message does not', () => {
    for (const t of ['Use reference pictures 1, 3.', 'Yes, go ahead', '2 and 4']) expect(answers3dAsk(h, t, is3d, true)).toBe(true);
    expect(answers3dAsk(h, '2 and 4', is3d, false)).toBe(false);
    expect(answers3dAsk([{ role: 'user', text: 'What is the weather?' }, h[1]], 'Amsterdam', is3d, true)).toBe(false);
    expect(answers3dAsk([...h, { role: 'user', text: 'x '.repeat(150) }, h[1]], 'yes', is3d, true)).toBe(false);
  });
});

describe('R207: a whole turn with a model that does it wrong', () => {
  const old = process.env.BLENDER_BIN;
  beforeAll(() => void (process.env.BLENDER_BIN = process.execPath));
  afterAll(() => void (old === undefined ? delete process.env.BLENDER_BIN : (process.env.BLENDER_BIN = old)));
  const at = new Date().toISOString();
  const chat: Chat = { id: 'c207', title: 'Grumbor', lock: 'locked', preset: 'agent', attachments: [], artifacts: [], createdAt: at, updatedAt: at };
  const msg = (role: 'user' | 'assistant', text: string, events?: ChatEvent[]) => ({ id: `m-${Math.random()}`, role, text, createdAt: at, ...(events && { events }) }) as ChatTurnMessage;
  const m3 = { easy: 'p/m', normal: 'p/m', hard: 'p/m' };
  const SETTINGS: ChatModelSettings = { ...DEFAULT_CHAT_MODEL_SETTINGS, locked: m3, unlocked: m3, planner: { locked: 'p/plan', unlocked: 'p/plan' } };
  type Step = string | { name: string; args: Record<string, unknown> };
  async function play(text: string, steps: Step[], history: ChatTurnMessage[] = [], found = [1, 2, 3]) {
    const told: string[] = [];
    const offered = new Set<string>();
    let meshAsked = 0;
    let n = 0;
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req) {
      if (modelId === 'p/plan') yield { type: 'token', text: '{"level":"normal","action":"answer"}' };
      else if (req.tools?.length) {
        req.tools.forEach((x) => offered.add(x.function.name));
        told.push(...req.messages.map((x) => String(x.content)));
        const s = steps[Math.min(n++, steps.length - 1)];
        if (typeof s === 'string') yield { type: 'token', text: s };
        else yield { type: 'tool_call', index: 0, id: `t${n}`, name: s.name, arguments: JSON.stringify(s.args) };
      } else yield { type: 'token', text: '{"ok":true,"problems":[]}' };
      yield { type: 'done' };
    };
    const deps = {
      settings: () => SETTINGS, stream, tools: () => [{ def: { type: 'function', function: { name: 'list_projects', parameters: { type: 'object', properties: {} } } }, label: () => 'projects', run: async () => ({ text: 'none' }) }], pollMs: 5,
      makeImages: async () => { throw new Error('no picture may be made'); },
      mesh3d: { available: async () => (meshAsked++, true) },
      pictureCheck: {
        ready: () => true,
        references: async () => found.map((i) => `chats/c207/reference-${i}.png`),
        check: async (_o: string, b: { pictures: string[] }) => ({ results: b.pictures.map(() => ({ tags: { horns: 0.9 } })), timing: { device: 'cuda', loadS: 1, perPictureS: [1], unloadS: 0 } }),
      },
    } as unknown as ChatAgentDeps;
    const evs: ChatEvent[] = [];
    for await (const e of chatAgentTurn({ ownerId: 'u1', chat, history, message: msg('user', text), attachments: [], signal: new AbortController().signal }, deps)) evs.push(e);
    if (process.env.DBG) console.log(JSON.stringify(evs).slice(0, 2500), [...offered]);
    return { evs, told: told.join('\n'), offered, meshAsked };
  }
  const BUILD: Step = { name: 'make_3d_model', args: { name: 'grumbor', script: 'body = creature("grumbor", height=100)' } };
  const FIND: Step = { name: 'find_references', args: { subject: 'horned monster' } };
  const askOf = (evs: ChatEvent[]) => evs.filter((e): e is Extract<ChatEvent, { type: 'ask' }> => e.type === 'ask').pop();

  it('asks "which one?" with nothing shown, then builds: the pictures are shown, nothing is built, it waits', async () => {
    const r = await play(ASK, ['Which of these pictures do you want me to use?', BUILD, FIND, BUILD, 'Which numbers are right?']);
    expect(r.evs.filter((e) => e.type === 'references')).toHaveLength(1);
    expect(r.evs.some((e) => e.type === 'model3d' || e.type === 'image')).toBe(false);
    expect(r.told).toContain('NOT BUILT: the pictures are on the user');
    expect(askOf(r.evs)?.buttons).toEqual(PICK_BUTTONS);
    expect(r.offered.has('make_3d_from_picture')).toBe(false);
    expect(r.meshAsked).toBe(0);
  });

  it('"Yes, go ahead" with no pictures shown yet still shows them first', async () => {
    const r = await play('Yes, go ahead', [BUILD, FIND, 'Which numbers are right?'], [msg('user', ASK), msg('assistant', 'Which ones do you want?')]);
    expect(r.evs.filter((e) => e.type === 'references')).toHaveLength(1);
    expect(r.evs.some((e) => e.type === 'model3d')).toBe(false);
    expect(askOf(r.evs)?.buttons).toEqual(PICK_BUTTONS);
  });

  it('R319: a named character gets its pictures before the first build, also when the AI did not look for them; none found is said', async () => {
    const want = 'Make a 3D model of Grumbor in Blender';
    const r = await play(want, [BUILD, 'Done.']);
    const types = r.evs.map((e) => e.type);
    expect(types.filter((t) => t === 'references')).toHaveLength(1);
    expect(types.includes('model3d') && types.indexOf('model3d') < types.indexOf('references')).toBe(false);
    const none = await play(want, [BUILD, 'Done.'], [], []);
    expect(none.told).toContain('No reference picture of Grumbor was found: this is built from memory');
    expect((await play('Make a 3D model of a phone stand for Anna in Blender', [BUILD, 'Done.'])).evs.some((e) => e.type === 'references')).toBe(false);
  });

  it('after the pick it may build', async () => {
    const shown: ChatEvent = { type: 'references', subject: 'horned monster', paths: [1, 2, 3].map((i) => `chats/c207/reference-${i}.png`) };
    const r = await play('Use reference pictures 1, 3.', [BUILD, 'Done.'], [msg('user', ASK), msg('assistant', 'Which numbers?', [shown])]);
    expect(r.offered.has('make_3d_model')).toBe(true);
    expect(r.told).toContain('The user ticked: 1, 3');
    expect(r.told).not.toContain('NOT BUILT: the pictures are on');
    expect(r.told).not.toContain('NOT DONE: the user wants to see');
  });

  it('"Do it without pictures" leaves the found pictures alone and builds', async () => {
    const shown: ChatEvent = { type: 'references', subject: 'horned monster', paths: ['chats/c207/reference-1.png'] };
    const r = await play('Do it without pictures', [BUILD, 'Done.'], [msg('user', ASK), msg('assistant', 'Which numbers?', [shown])]);
    expect(r.offered.has('make_3d_model')).toBe(true);
    expect(r.told).not.toContain('REFERENCE PICTURES IN THIS CHAT');
    expect(r.told).not.toContain('NOT DONE: the user wants to see');
  });
});
