// R141: "food still-life" never asked for, but in every prompt of the Nidoking chat (2026-12-21/22).
import { describe, expect, it } from 'vitest';
import type { Chat, ChatEvent, ChatTurnMessage } from '@hivemind/shared';
import type { ChatRequest } from '../src/providers/types.js';
import { chatAgentTurn, type ChatAgentDeps } from '../src/agent/chatAgent.js';
import { DEFAULT_CHAT_MODEL_SETTINGS } from '../src/agent/chatModelSettings.js';
import { characterTags, refsRelated } from '../src/agent/pictureVerdict.js';
import { strayNote, strayTags, withoutStray } from '../src/agent/strayTags.js';

const watch = (note: string) => ({ type: 'watch', level: 'info', note }) as ChatEvent;
const ASK = 'Oké I want you to make 4 images of nidoking do a online search for nidoking lora';
const EVENTS = [
  watch('10 reference pictures of Nidoking saved in the chat — reading them in one batch (tags + caption)…'),
  watch('References read: load 6.84s, 0.4s per picture, unloaded — shared tags: pokemon \\(creature\\), no humans, solo, claws, sharp teeth, teeth, standing, open mouth, horns, black eyes, single horn, tail'),
  watch('job1: 10 reference pictures of Oké saved in the chat — reading them in one batch (tags + caption)…'),
  watch('job1: References read: load 6.81s, 0.4s per picture, unloaded — shared tags: realistic, no humans, still life, food focus, food, product placement, ad, can'),
];
const hist = (ask = ASK) => [{ role: 'user', text: ask }, { role: 'assistant', text: 'x', events: EVENTS }];
const STRAY = strayTags(hist());
const tag = (t: string) => ({ tag: t, share: 0.9, score: 0.9 });

describe('R141: stray tags', () => {
  it('only the ones of the wrong references, never what Nidoking looks like', () => {
    expect(STRAY).toEqual(['realistic', 'still life', 'food focus', 'food', 'product placement']);
  });
  it('a user who does ask for food keeps it', () => {
    expect(strayTags(hist(`${ASK}, eating food`))).not.toContain('food');
    expect(strayTags(hist(`${ASK}, eating food`))).not.toContain('food focus');
    expect(strayTags(hist(), 'wy is there food in back of image ? give me promp u made ?')).toContain('food');
    expect(strayTags(hist(), 'I never asked for food')).toContain('food');
    expect(strayTags(hist(), 'now as a still life')).not.toContain('still life');
  });
  it.each([
    [
      'Nidoking, a purple armored dinosaur Pokémon with a cream belly, sharp teeth, in a detailed cloarpainting style. Subject is a dramatic still life arrangement of exotic food and props. 512x512 resolution, no humans, solo, sfw.',
      'Nidoking, a purple armored dinosaur Pokémon with a cream belly, sharp teeth, in a detailed cloarpainting style. 512x512 resolution, no humans, solo, sfw.',
    ],
    ['Nidoking in a still life of food, photorealistic, high detail, solo', 'Nidoking, photorealistic, high detail, solo'],
    ['Nidoking, pointy ears, in a still life of food (berries, apples, leaves), cloarpainting style, product placement, studio lighting', 'Nidoking, pointy ears, cloarpainting style, studio lighting'],
    ['Nidoking standing on a hill, claws, tail', 'Nidoking standing on a hill, claws, tail'],
    ['still life, food', 'still life, food'],
  ])('%s', (from, to) => expect(withoutStray(from, STRAY)).toBe(to));

  it('food photos are never "the look" of a character', () => {
    const food = ['realistic', 'no_humans', 'still_life', 'food_focus', 'food', 'product_placement', 'ad', 'can'].map(tag);
    expect(refsRelated(food, 'Oké')).toBe(false);
    expect(characterTags(food).map((t) => t.tag)).toEqual(['no_humans']);
    expect(refsRelated(['claws', 'horns', 'tail', 'food'].map(tag), 'Nidoking')).toBe(true);
  });
  it('no stray tags: nothing is said', () => expect(strayNote([])).toBe(''));

  it('a new picture in the old chat: the prompt is clean, and the model is told', async () => {
    const at = new Date().toISOString();
    const reqs: ChatRequest[] = [];
    const made: string[] = [];
    const stream: ChatAgentDeps['stream'] = async function* (_o, m, req) {
      reqs.push(req);
      yield { type: 'token', text: m === 'p/plan' ? '{"level":"normal","action":"images","count":1,"why":"x"}' : '```prompt\nNidoking in a still life of food, purple, horn, solo\n```' };
      yield { type: 'done' };
    };
    const set = { easy: 'p/4b', normal: 'p/4b', hard: 'p/4b' };
    const settings = { ...DEFAULT_CHAT_MODEL_SETTINGS, locked: set, unlocked: set, planner: { locked: 'p/plan', unlocked: 'p/plan' } };
    const chat: Chat = { id: 'n', title: 'n', lock: 'locked', preset: 'agent', attachments: [], artifacts: [], createdAt: at, updatedAt: at };
    const makeImages: ChatAgentDeps['makeImages'] = async (o) => {
      made.push(...o.prompts);
      o.prompts.forEach((p, i) => o.onImage({ path: `chats/n/picture-${(o.firstNumber ?? 1) + i}.png`, name: `picture-${(o.firstNumber ?? 1) + i}.png`, prompt: p }));
    };
    const history = [{ id: 'u0', role: 'user', text: ASK, createdAt: at }, { id: 'a0', role: 'assistant', text: 'Failed: missing "still life".', createdAt: at, images: ['chats/n/picture-1.png'], events: [...EVENTS, { type: 'image', path: 'chats/n/picture-1.png', name: 'picture-1.png', prompt: 'Nidoking in a still life of food' }] }] as ChatTurnMessage[];
    const evs: ChatEvent[] = [];
    for await (const e of chatAgentTurn({ ownerId: 'u', chat, history, message: { id: 'u1', role: 'user', text: 'make 1 new image of Nidoking', createdAt: at }, attachments: [], signal: new AbortController().signal }, { settings: () => settings, stream, makeImages })) evs.push(e);
    expect(made.length).toBeGreaterThan(0);
    expect(made.join(' ')).toMatch(/Nidoking/);
    expect(made.join(' ')).not.toMatch(/still life|food/);
    expect(reqs.flatMap((r) => r.messages.map((x) => String(x.content))).join('\n')).toContain('NEVER ASKED BY THE USER: "realistic", "still life"');
    expect(evs.some((e) => e.type === 'watch' && /Left out of the prompt: still life, food/.test(e.note))).toBe(true);
    const done = evs.find((e) => e.type === 'done') as Extract<ChatEvent, { type: 'done' }>;
    expect(done.message.text).not.toMatch(/still life of food/);
  });
});
