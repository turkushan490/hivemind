// R78: the model the user asks for ("go back to wai") is used — never overridden by the kept look; character LoRAs only
// for the named character; the reference subject is a name; unrelated references are not used; a local LoRA's card is
// found by name. Fake data only (no chat read, no network).
import { describe, expect, it } from 'vitest';
import type { Chat, ChatEvent, ChatModelSettings, ChatTurnMessage } from '@hivemind/shared';
import { chatAgentTurn, type ChatAgentDeps } from '../src/agent/chatAgent.js';
import { DEFAULT_CHAT_MODEL_SETTINGS } from '../src/agent/chatModelSettings.js';
import { latestNamedModel, matchLoras, modelNamedIn, namedSubject, pictureCandidates, type LoraEntry } from '../src/agent/picturePlan.js';
import { givenWhyText, pictureChoice, referenceName } from '../src/agent/modelPriority.js';
import { commonTags, judgeLocal, refsRelated } from '../src/agent/pictureVerdict.js';
import { searchLoraByName } from '../src/agent/loraCard.js';
import { loraCardFor, storedCard } from '../src/agent/loraCardStore.js';
import { db } from '../src/db/index.js';

const WAI = 'waiIllustriousSDXL_v170.safetensors';
const PONY = 'duchaitenPonyReal_v20.safetensors';
const CKPTS = [PONY, WAI];
const SNORLAX_PONY: LoraEntry = { name: 'char/Snorlax.safetensors', family: 'pony', triggers: ['snorlax'] };
const TSUBASA: LoraEntry = { name: 'char/Tsubasa_MHA_Illustrious.safetensors', family: 'illustrious', triggers: ['tsubasa', 'chubby'] };
const WATERCOLOR: LoraEntry = { name: 'style/Watercolor_style_IL.safetensors', family: 'illustrious', triggers: ['watercolor'] };

describe('R78 — the model the user names', () => {
  it('"wai" and "pony real" find the checkpoint; the newest message that names one wins', () => {
    expect(modelNamedIn('go back to wai', CKPTS)).toBe(WAI);
    expect(modelNamedIn('use pony real again', CKPTS)).toBe(PONY);
    expect(modelNamedIn('a chubby snorlax walking on a street', CKPTS)).toBeUndefined();
    expect(latestNamedModel(['go back to "wai"', 'use pony real'], CKPTS)).toBe(WAI);
    expect(latestNamedModel(['make 2 more', 'use pony real'], CKPTS)).toBe(PONY);
  });

  it('one order: asked → 👍 liked → kept look → auto', () => {
    const kept = { model: PONY, loras: [{ name: SNORLAX_PONY.name, strength: 0.9 }] };
    expect(pictureChoice({ asked: WAI, liked: PONY, kept })).toEqual({ use: 'asked', model: WAI });
    expect(pictureChoice({ liked: WAI, kept })).toEqual({ use: 'liked', model: WAI });
    expect(pictureChoice({ liked: PONY, kept })).toEqual({ use: 'kept', model: PONY });
    expect(pictureChoice({ kept })).toEqual({ use: 'kept', model: PONY });
    expect(pictureChoice({})).toEqual({ use: 'auto' });
    expect(givenWhyText('asked')).toBe('the model you asked for');
    for (const w of ['kept', 'agent', 'redo', 'liked', undefined] as const) expect(givenWhyText(w)).not.toMatch(/asked/);
  });

  it('the asked model decides the family: a pony LoRA is dropped, never the model switched back; no LoRA on "chubby"', () => {
    const c = pictureCandidates({ request: 'a chubby snorlax walking on a street, watercolor', asks: 'go back to wai', checkpoints: CKPTS, loras: [SNORLAX_PONY, TSUBASA, WATERCOLOR], named: 'Snorlax', asked: WAI });
    expect(c.list[0].model).toBe(WAI);
    expect((c.list[0].loras ?? []).map((l) => l.name)).not.toContain(SNORLAX_PONY.name);
    expect((c.list[0].loras ?? []).map((l) => l.name)).not.toContain(TSUBASA.name);
    expect(c.note).toMatch(/the model you asked for/);
    expect(c.note).toMatch(/is for pony, so it is left out/);
    // A Snorlax LoRA for the asked family is wanted (looked for on Civitai).
    expect(c).toMatchObject({ missing: 'Snorlax', missingFamily: 'illustrious' });
  });

  it('a same-family LoRA of the character is used on the asked model', () => {
    const il: LoraEntry = { name: 'char/Snorlax__Pokemon_Illustrious.safetensors', family: 'illustrious', triggers: ['snorlax'] };
    const c = pictureCandidates({ request: 'snorlax walking on a street', asks: 'go back to wai', checkpoints: CKPTS, loras: [SNORLAX_PONY, il], named: 'Snorlax', asked: WAI });
    expect(c.list[0]).toEqual({ model: WAI, loras: [{ name: il.name, strength: 0.9 }] });
  });

  it('body words never make a character LoRA fit', () => {
    expect(matchLoras('a chubby boy walking', [TSUBASA])).toEqual([]);
    const c = pictureCandidates({ request: 'a chubby round creature walking', checkpoints: CKPTS, loras: [TSUBASA] });
    expect(c.list[0].loras ?? []).toEqual([]);
  });
});

describe('R78 — the subject is a name', () => {
  it('"We\'ve" (or any contraction) is never a character', () => {
    expect(namedSubject("We've seen the pony one, go back to wai")).toBeUndefined();
    expect(namedSubject("We've got Snorlax walking on a street")).toBe('Snorlax');
    expect(namedSubject("I'd like Snorlax's belly bigger")).toBe('Snorlax');
    expect(namedSubject("Don't use pony. Let's try again")).toBeUndefined();
  });

  it('a long description is searched as the name only', () => {
    const find = (t: string) => namedSubject(t);
    expect(referenceName('exactly one Snorlax: a huge round dark-teal Pokémon with a cream belly, one of four', find)).toBe('Snorlax');
    expect(referenceName('Snorlax', find)).toBe('Snorlax');
    expect(referenceName("We've", find)).toBeUndefined();
    expect(referenceName('a big round sleepy creature', find)).toBeUndefined();
  });
});

describe('R78 — wrong reference tags never reach the prompt', () => {
  it('text focus / parody are no look tags; references with no character are not related', () => {
    const refs = [1, 2, 3].map(() => ({ tags: { text_focus: 0.9, parody: 0.8, english_text: 0.8, meme: 0.7 } }));
    expect(commonTags(refs)).toEqual([]);
    const odd = commonTags([1, 2, 3].map(() => ({ tags: { blue_sky: 0.9, building: 0.8 } })));
    expect(refsRelated(odd, "We've")).toBe(false);
    expect(refsRelated(commonTags([1, 2].map(() => ({ tags: { snorlax: 0.9, fat: 0.8 } }))), 'Snorlax')).toBe(true);
    expect(refsRelated([{ tag: 'mew_(pokemon)', share: 1, score: 0.9, character: true }], 'Mew')).toBe(true);
    const v = judgeLocal({ tags: { snorlax: 0.9 }, clipText: 0.3 }, { common: [{ tag: 'text_focus', share: 1, score: 0.9 }, { tag: 'parody', share: 1, score: 0.9 }] });
    expect(v.add).toEqual([]);
  });
});

describe('R78 — a local LoRA\'s card is found by name on both sites', () => {
  const owner = `r78-${Date.now()}`;
  db.prepare('INSERT OR IGNORE INTO users (id, username, pw_hash, role) VALUES (?, ?, ?, ?)').run(owner, `user_${owner}`, 'x', 'user');
  const VERSION = { id: 501, modelId: 50, baseModel: 'Pony', trainedWords: ['snorlax, pokemon (creature), no humans'], files: [{ name: 'Snorlax.safetensors' }], model: { name: 'Snorlax (Pokemon)' } };
  const fake = (calls: string[], o: { found?: boolean } = {}) =>
    (async (u: string) => {
      calls.push(u);
      if (u.includes('/api/lm/')) return Response.json({ items: [{ file_name: 'Snorlax', sha256: 'abc' }, { file_name: 'Snorlax2', sha256: 'def' }] });
      if (u.includes('/by-hash/')) return new Response('not found', { status: 404 });
      if (u.includes('/api/v1/models?')) return u.startsWith('https://civitai.com') ? new Response('x', { status: 500 }) : Response.json({ items: o.found === false ? [] : [{ id: 50, name: 'Snorlax (Pokemon)', modelVersions: [{ id: 501, baseModel: 'Pony', files: [{ name: 'Snorlax.safetensors' }] }] }] });
      if (u.includes('/model-versions/501')) return Response.json(VERSION);
      if (u.includes('/api/v1/models/50')) return Response.json({ id: 50, name: 'Snorlax (Pokemon)', description: '<p>weight 0.8</p>' });
      if (u.includes('/api/v1/images')) return Response.json({ items: [] });
      return new Response('?', { status: 404 });
    }) as unknown as typeof fetch;

  it('searchLoraByName: the version with the same file name, on civitai.red when civitai.com fails', async () => {
    const calls: string[] = [];
    expect(await searchLoraByName('char/Snorlax.safetensors', { fetch: fake(calls), sfw: true })).toEqual({ versionId: 501, modelId: 50 });
    expect(calls.some((c) => c.startsWith('https://civitai.red/api/v1/models?'))).toBe(true);
  });

  it('a 404 by hash on both sites → found by name; not found → a short reason, remembered', async () => {
    const card = await loraCardFor(owner, 'char/Snorlax.safetensors', { comfyUrl: 'http://comfy', sfw: true, fetch: fake([]) });
    expect(card).toMatchObject({ versionId: 501, triggers: ['snorlax', 'pokemon (creature)', 'no humans'] });
    await expect(loraCardFor(owner, 'char/Snorlax2.safetensors', { comfyUrl: 'http://comfy', sfw: true, fetch: fake([], { found: false }) })).rejects.toThrow(/^not on Civitai \(not found by its file hash on civitai\.com or civitai\.red, nor by its name\)$/);
    expect(storedCard(owner, 'char/Snorlax2.safetensors')).toMatchObject({ none: true });
  });
});

describe('R78 — "use wai" after pony pictures (fake chat)', () => {
  const SETTINGS: ChatModelSettings = {
    ...DEFAULT_CHAT_MODEL_SETTINGS,
    locked: { easy: 'p/4b', normal: 'p/9b', hard: 'p/8b' },
    unlocked: { easy: 'p/4b', normal: 'p/9b', hard: 'p/8b' },
    planner: { locked: 'p/plan', unlocked: 'p/plan' },
    fastStep: { locked: 'p/4b', unlocked: 'p/4b' },
  };
  const at = new Date().toISOString();
  const chat: Chat = { id: 'r78c', title: 'Snorlax', lock: 'unlocked', preset: 'agent', attachments: [], artifacts: [], createdAt: at, updatedAt: at };
  const user = (text: string): ChatTurnMessage => ({ id: `u-${Math.random()}`, role: 'user', text, createdAt: at });
  const PONY_RECIPE = { model: PONY, loras: [{ name: SNORLAX_PONY.name, strength: 0.9 }], subject: 'Snorlax walking on a street, watercolor' };
  const history: ChatTurnMessage[] = [
    user('Make a picture of Snorlax walking on a street, watercolor'),
    {
      id: 'a1',
      role: 'assistant',
      text: 'Here it is.',
      images: ['chats/r78c/picture-1.png'],
      createdAt: at,
      meta: { model: 'p/9b', level: 'normal' },
      events: [{ type: 'image', path: 'chats/r78c/picture-1.png', name: 'picture-1.png', prompt: 'snorlax', recipe: PONY_RECIPE }],
    } as ChatTurnMessage,
  ];

  it('wai draws, no pony LoRA, no "Keeping the look", the note says "the model you asked for"', async () => {
    const styles: unknown[] = [];
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId) {
      yield { type: 'token', text: modelId === 'p/plan' ? '{"level":"normal","action":"images","count":1,"why":"pictures"}' : "We've got it:\n\n```prompt\nsnorlax, chubby, walking on a street, watercolor\n```" };
      yield { type: 'done' };
    };
    const makeImages: ChatAgentDeps['makeImages'] = async (o) => {
      styles.push(o.style);
      o.prompts.forEach((pr, i) => o.onImage({ path: `chats/r78c/picture-${(o.firstNumber ?? 2) + i}.png`, name: 'x.png', prompt: pr }));
    };
    const imageCatalog: ChatAgentDeps['imageCatalog'] = async () => ({ checkpoints: CKPTS, loras: [SNORLAX_PONY, TSUBASA, WATERCOLOR] });
    const evs: ChatEvent[] = [];
    for await (const ev of chatAgentTurn({ ownerId: 'u1', chat, history, message: user('go back to "wai"'), attachments: [], signal: new AbortController().signal }, { settings: () => SETTINGS, stream, makeImages, imageCatalog }))
      evs.push(ev);
    const notes = evs.filter((e): e is Extract<ChatEvent, { type: 'watch' }> => e.type === 'watch').map((e) => e.note);
    expect(styles.length).toBeGreaterThan(0);
    for (const st of styles as { model: string; loras?: { name: string }[] }[]) {
      expect(st.model).toBe(WAI);
      expect((st.loras ?? []).map((l) => l.name)).not.toContain(SNORLAX_PONY.name);
      expect((st.loras ?? []).map((l) => l.name)).not.toContain(TSUBASA.name);
    }
    expect(notes.some((n) => /Keeping the look/.test(n))).toBe(false);
    expect(notes.some((n) => /🎨 .*the model you asked for/.test(n))).toBe(true);
    expect(notes.some((n) => /reference pictures of We've/.test(n))).toBe(false);
  });

  it('make_pictures without a model after "go back to wai": wai, not the kept pony look "as asked"', async () => {
    const styles: { model: string; loras?: { name: string }[] }[] = [];
    let step = 0;
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId) {
      if (modelId === 'p/plan') yield { type: 'token', text: '{"level":"normal","action":"answer"}' };
      else if (step++ === 0)
        yield { type: 'tool_call', index: 0, id: 't1', name: 'make_pictures', arguments: JSON.stringify({ prompts: ['snorlax walking on a street, watercolor'], subject: 'exactly one Snorlax: a huge round dark-teal Pokémon with a cream belly' }) };
      else yield { type: 'token', text: 'Done: picture 2 is made.' };
      yield { type: 'done' };
    };
    const makeImages: ChatAgentDeps['makeImages'] = async (o) => {
      styles.push(o.style as { model: string });
      o.prompts.forEach((pr, i) => o.onImage({ path: `chats/r78d/picture-${(o.firstNumber ?? 2) + i}.png`, name: 'x.png', prompt: pr }));
    };
    const imageCatalog: ChatAgentDeps['imageCatalog'] = async () => ({ checkpoints: CKPTS, loras: [SNORLAX_PONY, TSUBASA, WATERCOLOR] });
    const tools = () => [{ def: { type: 'function' as const, function: { name: 'list_projects', parameters: { type: 'object', properties: {} } } }, label: () => 'Looking at your projects', run: async () => ({ text: 'No projects.' }) }];
    const evs: ChatEvent[] = [];
    for await (const ev of chatAgentTurn({ ownerId: 'u1', chat: { ...chat, id: 'r78d' }, history, message: user('go back to wai and make one more'), attachments: [], signal: new AbortController().signal }, { settings: () => SETTINGS, stream, makeImages, imageCatalog, tools, pollMs: 5 }))
      evs.push(ev);
    const notes = evs.filter((e): e is Extract<ChatEvent, { type: 'watch' }> => e.type === 'watch').map((e) => e.note);
    expect(styles.length).toBeGreaterThan(0);
    expect(styles[0].model).toBe(WAI);
    expect((styles[0].loras ?? []).map((l) => l.name)).not.toContain(SNORLAX_PONY.name);
    expect(notes.some((n) => /duchaitenPonyReal.*as asked/.test(n))).toBe(false);
  });
});
