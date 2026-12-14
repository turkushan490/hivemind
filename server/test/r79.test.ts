// R79: "Pokémon Trainer" made the subject "Pok", the trainer boy got no LoRA and no references of his own, his shirt's
// Pikachu print leaked into the check, and a scene was searched as a reference.
import { describe, expect, it } from 'vitest';
import { loraSubject, namedSubject, namedSubjects, type LoraEntry } from '../src/agent/picturePlan.js';
import { characterTags, judgeLocal, type CommonTag } from '../src/agent/pictureVerdict.js';
import { characterLoras, chatSubjects, forSubject, sameName, sceneQuery } from '../src/agent/subjects.js';

describe('R79 — names with Unicode letters, categories are no names', () => {
  it('"Pokémon Trainer" is never "Pok" and never the subject', () => {
    expect(namedSubject('Pokémon Trainer')).toBeUndefined();
    expect(namedSubject("Add the Pokémon Trainer Sophocles holding Snorlax's hand")).toBe('Sophocles');
    expect(namedSubjects("Add the Pokémon Trainer Sophocles holding Snorlax's hand, check Civitai for his trigger words")).toEqual(['Sophocles', 'Snorlax']);
    expect(namedSubject('Pokémon walking in Zürich')).toBe('Zürich');
    expect(namedSubjects('Make Pokemon art')).toEqual([]);
  });
  it('lower-case names with accents still find their LoRA', () => {
    expect(loraSubject('a pokémon like flabébé', ['char/Flabébé_Illustrious.safetensors'])).toBe('Flabébé');
  });
});

describe('R79 — the chat keeps its character', () => {
  const earlier = ['Make a picture of Snorlax walking on the street, watercolor', 'go back to wai'];
  it('a message naming nobody keeps Snorlax', () => {
    expect(chatSubjects('now at night, a bit bigger', earlier)).toEqual(['Snorlax']);
  });
  it('a second character next to the established one: both, Snorlax first', () => {
    expect(chatSubjects("Add the Pokémon Trainer Sophocles holding Snorlax's hand", earlier)).toEqual(['Snorlax', 'Sophocles']);
    expect(chatSubjects('add Sophocles next to him', earlier)).toEqual(['Sophocles']);
  });
  it('a new character alone replaces it', () => {
    expect(chatSubjects('Make Gengar instead', earlier)).toEqual(['Gengar']);
  });
  it('same name in another form', () => {
    expect(sameName('snorlax_(pokemon)', 'Snorlax')).toBe(true);
    expect(sameName('pikachu', 'Sophocles')).toBe(false);
  });
});

describe('R79 — a LoRA for each character, same family as the checkpoint', () => {
  const loras: LoraEntry[] = [
    { name: 'char/Snorlax.safetensors', family: 'pony', triggers: ['snorlax'] },
    { name: 'char/Sophocles_Pokemon_PONY.safetensors', family: 'pony', triggers: ['sophocles'] },
    { name: 'char/Sophocles_Pokemon_Illustrious.safetensors', family: 'illustrious', triggers: ['sophocles (pokemon)', 'orange hair'] },
    { name: 'char/Sophocles_Outfit2_Illustrious_long.safetensors', family: 'illustrious', triggers: ['sophocles'] },
    { name: 'style/Watercolor.safetensors', family: 'illustrious', triggers: ['watercolor'] },
    { name: 'char/Tsubasa_chubby_boy.safetensors', family: 'illustrious', triggers: ['chubby'] },
  ];
  const wai = { model: 'Illustrious/waiIllustriousSDXL_v170.safetensors' };
  it('wai + Snorlax + Sophocles: the illustrious Sophocles LoRA, no pony LoRA, no checkpoint switch', () => {
    const r = characterLoras(['Snorlax', 'Sophocles'], wai, loras);
    expect(r.style?.model).toBe(wai.model);
    expect(r.style?.loras?.map((l) => l.name)).toEqual(['char/Sophocles_Pokemon_Illustrious.safetensors']);
    expect(r.triggers).toContain('sophocles (pokemon)');
    expect(r.added).toEqual([{ name: 'char/Sophocles_Pokemon_Illustrious.safetensors', for: 'Sophocles' }]);
  });
  it('a character already covered gets no second LoRA; two character LoRAs at 0.8 at most', () => {
    const pony = { model: 'Pony/duchaitenPonyReal_v20.safetensors', loras: [{ name: 'char/Snorlax.safetensors', strength: 0.9 }] };
    const r = characterLoras(['Snorlax', 'Sophocles'], pony, loras);
    expect(r.style?.loras).toEqual([
      { name: 'char/Snorlax.safetensors', strength: 0.8 },
      { name: 'char/Sophocles_Pokemon_PONY.safetensors', strength: 0.8 },
    ]);
  });
  it('never on a generic word ("chubby boy") and never a FLUX workflow', () => {
    expect(characterLoras(['Boy'], wai, loras).added).toEqual([]);
    expect(characterLoras(['Sophocles'], { model: 'flux-2-klein', arch: 'flux2' }, loras).added).toEqual([]);
  });
});

describe('R79 — another character on the clothing is not the subject', () => {
  const sophocles: CommonTag[] = [
    { tag: 'sophocles_(pokemon)', share: 0.9, score: 0.9, character: true },
    { tag: 'pikachu', share: 0.7, score: 0.8, character: true },
    { tag: 'character_print', share: 0.7, score: 0.8 },
    { tag: 'orange_hair', share: 0.9, score: 0.9 },
  ];
  it('drops Pikachu, keeps his look and the print', () => {
    expect(forSubject(sophocles, 'Sophocles').map((t) => t.tag)).toEqual(['sophocles_(pokemon)', 'character_print', 'orange_hair']);
  });
  it('with a print but no tag naming him, other character tags still go', () => {
    expect(forSubject(sophocles.filter((t) => t.tag !== 'sophocles_(pokemon)'), 'Sophocles').map((t) => t.tag)).toEqual(['character_print', 'orange_hair']);
  });
  it('references that never name another character stay as they are', () => {
    const snorlax: CommonTag[] = [
      { tag: 'no_humans', share: 0.9, score: 0.9 },
      { tag: 'fat', share: 0.8, score: 0.8 },
    ];
    expect(forSubject(snorlax, 'Snorlax')).toBe(snorlax);
  });
  it('a picture with both characters passes the multi-subject check (no "shows Sophocles, not Snorlax")', () => {
    const snorlaxRefs: CommonTag[] = [
      { tag: 'snorlax', share: 0.9, score: 0.9, character: true },
      { tag: 'no_humans', share: 0.9, score: 0.9 },
      { tag: 'fat', share: 0.8, score: 0.8 },
    ];
    const common = [...snorlaxRefs, ...characterTags(forSubject(sophocles, 'Sophocles'), { others: true })];
    const v = judgeLocal(
      {
        clipRefs: [0.8, 0.82, 0.79],
        clipText: 0.3,
        tags: { snorlax: 0.9, fat: 0.8, orange_hair: 0.8, character_print: 0.7, 'sophocles_(pokemon)': 0.6 },
        characters: ['snorlax', 'sophocles_(pokemon)'],
        caption: 'Snorlax holding hands with the Pokémon character Sophocles',
      },
      { common, others: true, subject: 'Snorlax, Sophocles — Snorlax and Sophocles holding hands' },
    );
    expect(v.problems.join(' ')).not.toMatch(/shows|missing "no humans"|pikachu/i);
    expect(v.ok).toBe(true);
  });
});

describe('R79 — a scene is no reference search', () => {
  it('scene vs character', () => {
    expect(sceneQuery('boy holding hand, happy, looking at each other, street scene')).toBe(true);
    expect(sceneQuery('Sophocles pokemon')).toBe(false);
    expect(sceneQuery('snorlax pokemon')).toBe(false);
    expect(sceneQuery('Hatsune Miku')).toBe(false);
  });
});

// ---- through the real make_pictures path ----
import type { Chat, ChatEvent, ChatModelSettings, ChatTurnMessage } from '@hivemind/shared';
import type { ChatRequest } from '../src/providers/types.js';
import { chatAgentTurn, type ChatAgentDeps } from '../src/agent/chatAgent.js';
import { DEFAULT_CHAT_MODEL_SETTINGS } from '../src/agent/chatModelSettings.js';

describe('R79 — make_pictures: the trainer gets his own LoRA next to the model the agent gave', () => {
  const SETTINGS: ChatModelSettings = {
    ...DEFAULT_CHAT_MODEL_SETTINGS,
    locked: { easy: 'p/4b', normal: 'p/9b', hard: 'p/8b' },
    unlocked: { easy: 'p/4b', normal: 'p/9b', hard: 'p/8b' },
    pictureReader: { locked: 'p/eye', unlocked: 'p/eye' },
    pictureChecker: { locked: 'p/eye', unlocked: 'p/eye' },
    planner: { locked: 'p/plan', unlocked: 'p/plan' },
    fastStep: { locked: 'p/4b', unlocked: 'p/4b' },
  };
  const at = new Date().toISOString();
  const WAI = 'Illustrious/waiIllustriousSDXL_v170.safetensors';
  const chat: Chat = { id: 'c79', title: 'Snorlax walk', lock: 'unlocked', preset: 'agent', attachments: [], artifacts: [], createdAt: at, updatedAt: at };
  const user = (text: string): ChatTurnMessage => ({ id: `u-${Math.random()}`, role: 'user', text, createdAt: at });

  it('wai as the agent gave it + the illustrious Sophocles LoRA; the pony Snorlax LoRA is not forced in', async () => {
    const styles: unknown[] = [];
    let calls = 0;
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req: ChatRequest) {
      if (modelId === 'p/plan') yield { type: 'token', text: '{"level":"normal","action":"answer","intents":["pictures"],"why":"picture"}' };
      else if (req.tools?.length) {
        calls++;
        if (calls === 1) yield { type: 'tool_call', index: 0, id: 't1', name: 'make_pictures', arguments: JSON.stringify({ prompts: ['snorlax and a boy holding hands, street, watercolor'], model: WAI }) };
        else yield { type: 'token', text: 'Started.' };
      } else yield { type: 'token', text: '{"ok":true,"problems":[]}' };
      yield { type: 'done' };
    };
    const makeImages: ChatAgentDeps['makeImages'] = async (o) => {
      styles.push(o.style);
      o.prompts.forEach((pr, i) => o.onImage({ path: `chats/c79/picture-${(o.firstNumber ?? 1) + i}.png`, name: `picture-${(o.firstNumber ?? 1) + i}.png`, prompt: pr }));
    };
    const imageCatalog: ChatAgentDeps['imageCatalog'] = async () => ({
      checkpoints: [WAI, 'Pony/duchaitenPonyReal_v20.safetensors'],
      loras: [
        { name: 'char/Snorlax.safetensors', family: 'pony', triggers: ['snorlax'] },
        { name: 'char/Sophocles_Pokemon_Illustrious.safetensors', family: 'illustrious', triggers: ['sophocles (pokemon)'] },
      ],
    });
    const history: ChatTurnMessage[] = [user('Make a picture of Snorlax walking on the street, watercolor'), { id: 'a1', role: 'assistant', text: 'Here it is.', createdAt: at, meta: { model: 'p/9b', level: 'normal' } } as ChatTurnMessage];
    const evs: ChatEvent[] = [];
    for await (const ev of chatAgentTurn(
      { ownerId: 'u1', chat, history, message: user("Add the Pokémon Trainer Sophocles holding Snorlax's hand, with his LoRAs"), attachments: [], signal: new AbortController().signal },
      { settings: () => SETTINGS, stream, makeImages, imageCatalog, pollMs: 5, tools: () => [{ def: { type: 'function', function: { name: 'list_projects', parameters: { type: 'object', properties: {} } } }, label: () => 'Looking at your projects', run: async () => ({ text: 'No projects.' }) }] },
    ))
      evs.push(ev);
    const notes = evs.flatMap((e) => (e.type === 'watch' ? [e.note] : []));
    expect(styles.length, JSON.stringify(evs.filter((e) => e.type !== 'token')).slice(0, 3000)).toBeGreaterThan(0);
    const st = styles[0] as { model: string; loras?: { name: string }[] };
    expect(st.model).toBe(WAI);
    expect(st.loras?.map((l) => l.name)).toEqual(['char/Sophocles_Pokemon_Illustrious.safetensors']);
    expect(notes.join('\n')).toMatch(/🎭 A LoRA for each character: Sophocles_Pokemon_Illustrious\.safetensors for Sophocles/);
    expect(notes.join('\n')).not.toMatch(/\bPok\b/);
  });
});
