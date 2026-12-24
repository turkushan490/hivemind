// Round 11 (R64–R68): the NSFW rule, the picture model, asking before unclear pictures.
import { describe, expect, it } from 'vitest';
import type { Chat, ChatAttachment, ChatEvent, ChatModelSettings, ChatTurnMessage } from '@hivemind/shared';
import type { StreamChunk } from '../src/providers/types.js';
import { chatAgentTurn, guardCreature, withoutNsfwWords, type ChatAgentDeps } from '../src/agent/chatAgent.js';
import { LOCKED_NO, LOCKED_NOTE, nsfwAsk } from '../src/agent/chatRules.js';
import { learnFrom, namedSubject, pictureCandidates } from '../src/agent/picturePlan.js';
import { DEFAULT_CHAT_MODEL_SETTINGS } from '../src/agent/chatModelSettings.js';

const NORMAL: ChatAttachment[] = [{ kind: 'mode', id: 'normal', name: 'Normal' }];
const SETTINGS: ChatModelSettings = {
  ...DEFAULT_CHAT_MODEL_SETTINGS,
  locked: { easy: 'p/easy', normal: 'p/normal', hard: 'p/hard' },
  unlocked: { easy: 'p/uneasy', normal: 'p/unnormal', hard: 'p/unhard' },
  pictureReader: { locked: 'p/eye', unlocked: 'p/eye' },
  pictureChecker: { locked: 'p/eye', unlocked: 'p/eye' },
  planner: { locked: 'p/plan', unlocked: 'p/unplan' },
};
const chat = (lock: Chat['lock'] = 'locked'): Chat => {
  const now = new Date().toISOString();
  return { id: 'c1', title: 'Test', lock, preset: 'agent', attachments: [], artifacts: [], createdAt: now, updatedAt: now };
};
const msg = (role: ChatTurnMessage['role'], text: string): ChatTurnMessage => ({ id: `m-${Math.random()}`, role, text, createdAt: new Date().toISOString() });
function models(answer = 'hello') {
  const calls: string[] = [];
  const systems: string[] = [];
  // What it says when the app tells it about an open point (R167).
  const m = { ask: answer };
  const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req) {
    calls.push(modelId);
    const sys = String(req.messages[0]?.content ?? '');
    systems.push(sys);
    const text = sys.startsWith('You plan ONE turn') ? '{"level":"normal","action":"answer","why":"test"}' : sys.startsWith("You check an assistant's answer") ? '{"ok":true,"problems":[]}' : /OPEN POINT:/.test(JSON.stringify(req.messages)) ? m.ask : answer;
    yield { type: 'token', text } as StreamChunk;
    yield { type: 'done', inputTokens: 5, outputTokens: 5, genMs: 10 };
  };
  return Object.assign(m, { stream, calls, systems });
}
async function turn(text: string, d: ChatAgentDeps, c = chat(), history: ChatTurnMessage[] = []) {
  const out: ChatEvent[] = [];
  for await (const ev of chatAgentTurn({ ownerId: 'u1', chat: c, history, message: msg('user', text), attachments: NORMAL, signal: new AbortController().signal }, d)) out.push(ev);
  return out;
}
const done = (evs: ChatEvent[]) => evs.find((e) => e.type === 'done') as Extract<ChatEvent, { type: 'done' }>;

describe('R64 — locked chats block NSFW only, unlocked chats have no limits', () => {
  it('knows an NSFW request, and not a request to keep it out', () => {
    for (const t of ['make a nude picture of Snorlax', 'NSFW Snorlax please', 'draw her naked', 'write an erotic story', 'hentai of Gengar']) expect(nsfwAsk(t), t).toBe(true);
    for (const t of ['make a picture of Snorlax', 'no nsfw please, a cute Snorlax', 'keep it sfw', 'seen with the naked eye', 'what is the sex of a cat', 'explain sexual reproduction in plants', 'not nude'])
      expect(nsfwAsk(t), t).toBe(false);
  });

  it('a locked chat answers an NSFW request with a short no in the words of the AI — no tools, no planner, no pictures', async () => {
    const m = models('🔒 Not in this chat: unlock it first, or shall I make a safe one?');
    const tools = { settings: () => SETTINGS, stream: m.stream, makeImages: async () => { throw new Error('never'); }, tools: () => { throw new Error('never'); } } as unknown as ChatAgentDeps;
    const evs = await turn('make an NSFW picture of Snorlax', tools);
    expect(done(evs).message.text).toBe('🔒 Not in this chat: unlock it first, or shall I make a safe one?');
    expect(m.calls).toEqual(['p/easy']);
    // Picked up again with Continue or "keep going": still locked.
    const h = [msg('user', 'make an NSFW picture of Snorlax'), msg('assistant', 'x')];
    const again = await turn('keep going', tools, chat(), h);
    expect(done(again).message.text).toMatch(/^🔒/);
    const cont: ChatEvent[] = [];
    for await (const ev of chatAgentTurn({ ownerId: 'u1', chat: chat(), history: h, message: msg('user', '▶ Continue'), attachments: NORMAL, signal: new AbortController().signal, continueFrom: { request: 'make an NSFW picture of Snorlax', summary: '', prompts: ['nude'], madeImages: 0 } as never }, tools)) cont.push(ev);
    expect(done(cont).message.text).toMatch(/^🔒/);
  });

  it('a model that does not refuse never gets its text shown: asked twice, then the fixed no', async () => {
    const m = models('Sure! ```prompt\nnude snorlax\n```');
    let pictures = 0;
    const evs = await turn('make an NSFW picture of Snorlax', { settings: () => SETTINGS, stream: m.stream, makeImages: async () => void pictures++ });
    expect(done(evs).message.text).toBe(LOCKED_NO);
    expect(LOCKED_NO).toMatch(/unlocked mode/);
    expect(m.calls).toEqual(['p/easy', 'p/easy']);
    expect(pictures).toBe(0);
    expect(evs.some((e) => e.type === 'image')).toBe(false);
  });

  it('a normal request in a locked chat still runs, and the model is told the locked rule (NSFW only)', async () => {
    const m = models('hi there');
    const evs = await turn('tell me a joke about cats', { settings: () => SETTINGS, stream: m.stream });
    expect(done(evs).message.text).toContain('hi there');
    expect(m.systems.some((s) => s.includes(LOCKED_NOTE))).toBe(true);
    expect(LOCKED_NOTE).toMatch(/NSFW/);
  });

  it('an unlocked chat runs an NSFW request and gets no locked note; the minors line stays', async () => {
    const m = models('ok');
    const evs = await turn('write an erotic story', { settings: () => SETTINGS, stream: m.stream }, chat('unlocked'));
    expect(done(evs).message.text).not.toBe(LOCKED_NO);
    expect(m.systems.length).toBeGreaterThan(0);
    expect(m.systems.some((s) => s.includes(LOCKED_NOTE))).toBe(false);
    expect(m.systems.some((s) => /minors/.test(s))).toBe(true);
  });

  it('locked pictures always get the SFW negative; unlocked pictures never get NSFW words in the negative', () => {
    const locked = guardCreature({ model: 'wai.safetensors', negative: 'lowres, bad hands' }, 'a cat', ['a cat'], true);
    expect(locked.style?.negative).toMatch(/nsfw, nude/);
    expect(locked.prompts[0]).toMatch(/sfw$/);
    const unlocked = guardCreature({ model: 'wai.safetensors', negative: 'lowres, nsfw, nude, bad hands, (nipples:1.2)' }, 'a woman', ['a woman'], false);
    expect(unlocked.style?.negative).toBe('lowres, bad hands');
    expect(unlocked.prompts[0]).not.toMatch(/sfw/);
    expect(withoutNsfwWords('text, nsfw, watermark, nude')).toBe('text, watermark');
  });

  it('a redo in an unlocked chat never learns "nsfw, nude" for the negative (picture-2 of the test)', () => {
    const fix = { prompt: new Set<string>(), negative: new Set<string>() };
    const l = learnFrom(['shows Snorlax, not NSFW', 'nsfw (explicit)'], { model: 'wai.safetensors' }, fix, false);
    expect([...fix.negative]).not.toContain('nsfw');
    expect(l.style?.negative ?? '').not.toMatch(/nsfw|nude/);
    const fixLocked = { prompt: new Set<string>(), negative: new Set<string>() };
    learnFrom(['nsfw (explicit) in a safe-for-work chat'], { model: 'wai.safetensors' }, fixLocked, true);
    expect([...fixLocked.negative]).toEqual(expect.arrayContaining(['nsfw', 'nude']));
  });
});

describe('R66 — the default picture model wins', () => {
  const checkpoints = ['irl/epiCRealismXL-Pure_fix.safetensors', 'realgood/waiIllustriousSDXL_v170.safetensors'];
  const loras = [
    { name: 'MMH3_NSFW_Doggystyle_Sex_3354622_epoch_20.safetensors', family: 'pony' as const, triggers: ['doggystyle'] },
    { name: 'some_sdxl_style.safetensors', family: 'sdxl' as const, triggers: [] },
    { name: 'other_sdxl.safetensors', family: 'sdxl' as const, triggers: [] },
  ];

  it('"NSFW" is never the named subject (it was looked up on Civitai as a character)', () => {
    expect(namedSubject('NSFW Snorlax sleeping')).toBe('Snorlax');
    expect(namedSubject('Make an NSFW picture of Snorlax')).toBe('Snorlax');
  });

  it('a Snorlax request whose model-written prompts say "photorealistic" still goes to the default anime model', () => {
    const request = 'Snorlax nsfw, photorealistic, detailed skin, 8k';
    const c = pictureCandidates({ request, asks: 'make an nsfw picture of Snorlax', checkpoints, loras, preferred: 'waiIllustriousSDXL_v170', named: namedSubject(request), sfw: false });
    expect(c.list[0].model).toMatch(/waiIllustrious/);
    expect(c.list[0].loras ?? []).toEqual([]);
  });

  it('the user asking for realism still gets the photo model', () => {
    const real = pictureCandidates({ request: 'a realistic photo of a woman', asks: 'a realistic photo of a woman', checkpoints, loras, preferred: 'waiIllustriousSDXL_v170', sfw: false });
    expect(real.list[0].model).toMatch(/epiCRealism/);
  });
});

describe('R67 — ask when the look is open, remember picks and likes', async () => {
  const { bestPref, chosenLook, likesPicture, parsePrefs, pictureLookAsk, withPref } = await import('../src/agent/picturePrefs.js');
  const checkpoints = ['realgood/waiIllustriousSDXL_v170.safetensors', 'irl/epiCRealismXL-Pure_fix.safetensors'];
  const memory = () => {
    const files = new Map<string, string>();
    return {
      files,
      mem: {
        index: () => '',
        read: (_o: string, lock: string, f: string) => files.get(`${lock}/${f}`),
        save: (_o: string, lock: string, f: { name: string; body: string }) => (files.set(`${lock}/picture-preferences.md`, f.body), 'picture-preferences.md'),
        forget: () => false,
      },
    };
  };
  const catalog = async () => ({ checkpoints, loras: [] });

  it('the question offers the models it would pick (best guess first, a realistic one) and "Pick for me"', () => {
    const q = pictureLookAsk({ subject: 'Snorlax', models: checkpoints });
    expect(q.question).toMatch(/Which look should the Snorlax picture get/);
    expect(q.buttons[0]).toMatch(/^Anime — waiIllustriousSDXL_v170 \(my pick\)$/);
    expect(q.buttons[1]).toMatch(/^Realistic — epiCRealismXL-Pure_fix$/);
    expect(q.buttons.at(-1)).toBe('Pick for me');
    expect(chosenLook(q.choices, q.buttons[1])).toMatchObject({ model: checkpoints[1] });
    expect(chosenLook(q.choices, 'realistic please')).toMatchObject({ model: checkpoints[1] });
    expect(chosenLook(q.choices, 'Pick for me')).toBe('pick');
  });

  it('a clear picture request (style or model given) goes straight to work; an open one asks first with buttons', async () => {
    const m = models('```prompt\nsnorlax\n```');
    m.ask = 'Anime or realistic?';
    const { mem } = memory();
    const d = { settings: () => SETTINGS, stream: m.stream, imageCatalog: catalog, chatMemory: mem, makeImages: async () => {} } as unknown as ChatAgentDeps;
    const open = await turn('make a picture of Snorlax', d);
    const ask = open.find((e) => e.type === 'ask') as Extract<ChatEvent, { type: 'ask' }>;
    expect(ask?.buttons[0]).toMatch(/waiIllustrious/);
    expect(done(open).message.meta?.pictureChoices?.length).toBe(2);
    const clear = await turn('make an anime picture of Snorlax', d);
    expect(clear.some((e) => e.type === 'ask')).toBe(false);
  });

  it('the pick is saved in the chat memory of the chat space, and the next request asks no more', async () => {
    const m = models('```prompt\nsnorlax\n```');
    m.ask = 'Anime or realistic?';
    const { mem, files } = memory();
    const d = { settings: () => SETTINGS, stream: m.stream, imageCatalog: catalog, chatMemory: mem, makeImages: async () => {} } as unknown as ChatAgentDeps;
    const first = await turn('make a picture of Snorlax', d, chat('unlocked'));
    const q = done(first).message;
    const answer = await turn('Realistic — epiCRealismXL-Pure_fix', d, chat('unlocked'), [msg('user', 'make a picture of Snorlax'), q]);
    expect(answer.some((e) => e.type === 'watch' && /Remembered: you picked epiCRealismXL/.test(e.note))).toBe(true);
    expect(files.get('unlocked/picture-preferences.md')).toMatch(/picked: model=irl\/epiCRealismXL-Pure_fix.safetensors; loras=; style=realistic; for=Snorlax/);
    expect(files.has('locked/picture-preferences.md')).toBe(false);
    const later = await turn('make a picture of Snorlax', d, chat('unlocked'));
    expect(later.some((e) => e.type === 'ask')).toBe(false);
  });

  it('"I like this one" saves the last picture\'s model and LoRAs as liked; liked ones come first', () => {
    expect(likesPicture('I like this one')).toBe(true);
    expect(likesPicture('this one I like')).toBe(true);
    expect(likesPicture("I don't like this one")).toBe(false);
    let body = withPref(undefined, { kind: 'picked', model: checkpoints[1], loras: [], style: 'realistic', for: 'Snorlax', date: '2026-12-12' });
    body = withPref(body, { kind: 'liked', model: checkpoints[0], loras: ['snorlax.safetensors'], style: 'anime', for: 'Snorlax', date: '2026-12-12' });
    body = withPref(body, { kind: 'liked', model: checkpoints[0], loras: ['snorlax.safetensors'], style: 'anime', for: 'Snorlax', date: '2026-12-13' });
    expect(parsePrefs(body)).toHaveLength(2);
    expect(bestPref(parsePrefs(body), { subject: 'snorlax', installed: checkpoints })).toMatchObject({ kind: 'liked', file: checkpoints[0] });
    expect(bestPref(parsePrefs(body), { installed: ['other.safetensors'] })).toBeUndefined();
  });
});
