// R140 (2026-12-22): "give me the image that u made that ar good till now" made a NEW picture, while 4 had passed.
import { describe, expect, it } from 'vitest';
import type { Chat, ChatEvent, ChatTurnMessage } from '@hivemind/shared';
import { pictureGallery } from '@hivemind/shared';
import { chatAgentTurn, type ChatAgentDeps } from '../src/agent/chatAgent.js';
import { DEFAULT_CHAT_MODEL_SETTINGS } from '../src/agent/chatModelSettings.js';
import { dropFalseRefusal, shownPictures, showPicturesAsk } from '../src/agent/pictureClosing.js';

const at = new Date().toISOString();
const user = (text: string): ChatTurnMessage => ({ id: `u-${Math.random()}`, role: 'user', text, createdAt: at });
const pic = (n: number, ok?: boolean, score?: number, problems: string[] = []): ChatEvent[] => [
  { type: 'image', path: `chats/n/picture-${n}.png`, name: `picture-${n}.png`, prompt: `nidoking ${n}` },
  ...(ok === undefined ? [] : [{ type: 'verdict', n, path: `chats/n/picture-${n}.png`, ok, score, problems } as ChatEvent]),
];
const QUEEN = 'shows Nidoqueen, not Nidoking';
const MIXED = [...pic(55, true, 75), ...pic(57, false, 73, ['missing "tail"']), ...pic(58, true, 74), ...pic(68, false, 79, [QUEEN]), ...pic(69)];
const NONE = [...pic(57, false, 73, ['missing "tail"']), ...pic(66, false, 58, ['missing "horns"']), ...pic(68, false, 79, [QUEEN])];

describe('R140: pictures that exist are shown, never made again', () => {
  it.each([
    ['give me the image that u made that ar good till now', 'good'],
    ['Send me the good ones', 'good'],
    ['show me the images you made so far', 'all'],
    ['which one is the best one', 'best'],
    ['give me the best image so far', 'best'],
    ["give me the pictures u've made", 'all'],
    ['show me the images you made that are not good', 'all'],
    ['laat de goede afbeeldingen zien die je tot nu toe hebt gemaakt', 'good'],
    ['geef me de beste', 'best'],
  ])('%s → %s', (t, kind) => expect(showPicturesAsk(t)).toBe(kind));

  it.each([
    'give me 4 images of nidoking',
    'give me a good picture of nidoking',
    'give me the best picture of a cat',
    'make 3 more images like the ones you made',
    'give me a better image than the one you made',
    'put the images you made in a website',
    'check the pictures you made',
    'send me the prompt of the image you made',
    'give me pictures of the dog I have',
    'we have a cat, give me a picture of it',
    'Oké I want you to make 4 images of nidoking do a online search for nidoking lora',
    'What is the best model for coding?',
    'wy is there food in back of image ? give me promp u made ?',
    'the images you made have food in them, how come',
    'which of the images you made has the blue horn',
  ])('new or other work: %s', (t) => expect(showPicturesAsk(t)).toBeUndefined());

  it('the good ones, with the best named', () => {
    const r = shownPictures(pictureGallery(MIXED), 'good', 'English');
    expect(r.gallery.rows.map((x) => x.n)).toEqual([55, 58]);
    expect(r.text).toBe('2 of the 5 pictures are good: #55, #58. The best is #55 (75%).');
  });

  it('none is good: says so and shows the closest; the wrong character never wins on its score', () => {
    const r = shownPictures(pictureGallery(NONE), 'good', 'English');
    expect(r.gallery.rows.map((x) => x.n)).toEqual([57]);
    expect(r.text).toMatch(/^Honestly, none of the 3 pictures is good yet\. The best one we have is #57 \(73%\) — what is wrong: missing tail\./);
    expect(shownPictures(pictureGallery(NONE), 'best', 'Dutch').text).toMatch(/geen van de 3 afbeeldingen goed\. De beste die we hebben is #57/);
  });

  it('nothing checked: no claim about good or wrong', () => {
    expect(shownPictures(pictureGallery([...pic(1), ...pic(2)]), 'good', 'English').text).toMatch(/were not checked yet/);
  });

  async function turn(text: string, plan: string, says = 'Two of them came out well: #55 and #58.') {
    const asked: string[] = [];
    const stream: ChatAgentDeps['stream'] = async function* (_o, m) {
      asked.push(m);
      yield { type: 'token', text: m === 'p/plan' ? plan : says };
      yield { type: 'done' };
    };
    const set = { easy: 'p/4b', normal: 'p/4b', hard: 'p/4b' };
    const settings = { ...DEFAULT_CHAT_MODEL_SETTINGS, locked: set, unlocked: set, planner: { locked: 'p/plan', unlocked: 'p/plan' } };
    const chat: Chat = { id: 'n', title: 'n', lock: 'locked', preset: 'agent', attachments: [], artifacts: [], createdAt: at, updatedAt: at };
    const history = [user('make 4 images of nidoking'), { id: 'a', role: 'assistant', text: 'Here.', images: [55, 57, 58, 68, 69].map((n) => `chats/n/picture-${n}.png`), createdAt: at, events: MIXED } as ChatTurnMessage];
    const evs: ChatEvent[] = [];
    for await (const e of chatAgentTurn({ ownerId: 'u', chat, history, message: user(text), attachments: [], signal: new AbortController().signal }, { settings: () => settings, stream })) evs.push(e);
    return { asked, evs, card: evs.find((e) => e.type === 'gallery') as Extract<ChatEvent, { type: 'gallery' }> | undefined };
  }

  it('the message of 2026-12-22: the card from code, the words from the AI, no picture job', async () => {
    const r = await turn('give me the image that u made that ar good till now', '{}');
    expect(r.card?.gallery.rows.map((x) => x.n)).toEqual([55, 58]);
    expect(r.asked).toEqual(['p/4b']); // no planner
    const text = (r.evs.find((e) => e.type === 'done') as Extract<ChatEvent, { type: 'done' }>).message.text;
    expect(text).toBe('Two of them came out well: #55 and #58.');
  });

  it('other words: the planner says "show"; "show" is not believed when new work is asked', async () => {
    const plan = '{"level":"normal","action":"show","intents":["list"],"why":"wants to see them"}';
    const r = await turn('can I have a look at the nidoking images', plan);
    expect(r.card?.gallery.rows.length).toBeGreaterThan(0);
    expect(r.asked).toEqual(['p/plan', 'p/4b']);
    expect((await turn('explain why the nidoking images came out wrong', plan)).card).toBeUndefined();
  });

  it('"cannot be made" above a picture that was made goes; the prompt stays', () => {
    const p = '```prompt\nNidoking, no text, cannot be made of stone\n```';
    expect(dropFalseRefusal(`The desired image cannot be made because the necessary model or LoRA is unavailable.\n\n${p}`)).toBe(p);
    expect(dropFalseRefusal('Here is Nidoking.')).toBe('Here is Nidoking.');
  });
});
