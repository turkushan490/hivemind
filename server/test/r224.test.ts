// R224 (2026-12-27): trying to break the prompt-writing path of R222: which messages take it, false alarms of the mark
// check, and what is kept when a turn is stopped, fails, is continued or comes back empty.
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Chat, ChatAttachment, ChatEvent, ChatModelSettings, ChatTurnMessage } from '@hivemind/shared';
import { bearer, testApp } from './helpers.js';
import type { ChatRequest } from '../src/providers/types.js';
import { chatAgentTurn, continueFrom, type ChatAgentDeps } from '../src/agent/chatAgent.js';
import { isPromptSkill, promptBlocksOf, promptFaults, promptsAsked, promptsWanted, tidyPrompt } from '../src/agent/promptWork.js';
import { DEFAULT_CHAT_MODEL_SETTINGS } from '../src/agent/chatModelSettings.js';

const body = (one: string) =>
  `Format:\n\${main=[description]}\n\${main2=[description]}\n\n\${main} in <Picture 1> [action] \${main2} in <Picture 2>. \${main} says, <d>[spoken words]<d>\n\nReplace every [ ]. No brackets may be left. ${one}`;
type Skill = { name: string; text: string };
const SINGLE: Skill = { name: 'video-prompt-single', text: `---\nname: video-prompt-single\ndescription: Writes one video prompt\n---\n${body('Output only the prompt.')}` };
const TRIPLE: Skill = { name: 'video-prompt-triple', text: `${SINGLE.text}\nWrite exactly three complete prompts with a line containing only \`---\` between them.` };
const IMAGE: Skill = { name: 'image-prompt', text: '---\nname: image-prompt\ndescription: Writes an image prompt\n---\nFormat:\n${main=[description]}\n\n${main} in <Picture 1> [pose and place].\n\nNo brackets may be left.' };
const INVOICE: Skill = { name: 'invoice', text: '---\nname: invoice\ndescription: Prompts the user for the VAT number and writes an invoice\n---\nAsk for the VAT number, then write the invoice. In code: `const total = `${sum} euro`;`' };
const GOOD = '${main=a tall man in a blue coat}\n${main2=a woman with a red scarf}\n\n${main} in <Picture 1> walks outside from left to right and sits on the bench next to ${main2} in <Picture 2>. ${main} looks at her and says, <d>Hello, nice day<d>';
const HERO = '${hero=Grumbor, a small green monster with two horns}\n${dog=a brown dog}\n\n${hero} in <Picture 1> gives ${dog} in <Picture 2> a ball. ${hero} says, <d>Catch it, save it for later<d>';

const at = new Date().toISOString();
const m = { locked: 'p/plan', unlocked: 'p/plan' };
const SETTINGS: ChatModelSettings = { ...DEFAULT_CHAT_MODEL_SETTINGS, locked: { easy: 'p/easy', normal: 'p/normal', hard: 'p/hard' }, unlocked: { easy: 'p/easy', normal: 'p/normal', hard: 'p/hard' }, planner: m, pictureReader: m, pictureChecker: m };
const MEMORY = { source: 'chat', space: 'locked', title: 'Zorblat', text: 'Zorblat has blue hair and an X-ray effect.', date: '2026-12-01', why: 'words', score: 0.9 };

type Opts = {
  history?: ChatTurnMessage[]; skill?: Skill; write?: boolean; lock?: Chat['lock']; work?: string; signal?: AbortSignal;
  from?: ReturnType<typeof continueFrom>; meta?: ChatTurnMessage['meta']; stream?: ChatAgentDeps['stream'];
};
async function turn(text: string, say: (n: number) => string, o: Opts = {}) {
  const asked: { model: string; req: ChatRequest }[] = [];
  let n = 0;
  const stream: ChatAgentDeps['stream'] = async function* (owner, model, req, signal) {
    asked.push({ model, req });
    if (model === 'p/plan') yield { type: 'token', text: JSON.stringify({ level: 'normal', action: 'answer', intents: ['answer'], why: 'x', write: o.write ?? false }) };
    else if (o.stream) return yield* o.stream(owner, model, req, signal);
    else yield { type: 'token', text: say(++n) };
    yield { type: 'done' };
  };
  const work = o.work ? [{ kind: 'work', id: o.work, name: o.work } as ChatAttachment] : [];
  const chat: Chat = { id: 'r224', title: 'Prompt', lock: o.lock ?? 'locked', preset: 'agent', attachments: work, artifacts: [], createdAt: at, updatedAt: at };
  const deps: ChatAgentDeps = { settings: () => SETTINGS, stream, tools: () => [], context: async () => ({ skills: o.skill ? [o.skill] : [], notes: [] }), recall: (async () => [MEMORY]) as never, pollMs: 5 };
  const evs: ChatEvent[] = [];
  const message: ChatTurnMessage = { id: 'u9', role: 'user', text, createdAt: at, ...(o.meta && { meta: o.meta }) };
  for await (const e of chatAgentTurn({ ownerId: 'u1', chat, history: o.history ?? [], message, attachments: work, signal: o.signal ?? new AbortController().signal, ...(o.from && { continueFrom: o.from }) }, deps)) evs.push(e);
  const done = evs.find((e) => e.type === 'done') as Extract<ChatEvent, { type: 'done' }>;
  const writer = asked.filter((a) => a.model !== 'p/plan');
  return { asked, writer, evs, done, planned: asked.some((a) => a.model === 'p/plan'), wrote: !!done.message.meta?.wrotePrompt, sent: JSON.stringify(writer.map((a) => a.req.messages)) };
}
const block = (p: string) => `\`\`\`prompt\n${p}\n\`\`\``;
const WRITTEN: ChatTurnMessage[] = [
  { id: 'u1', role: 'user', text: 'A man walks to a woman on a bench and says hello', createdAt: at },
  { id: 'a1', role: 'assistant', text: block(GOOD), createdAt: at, meta: { wrotePrompt: true, model: 'p/normal', level: 'normal' } },
];

/** write = at once, no planner. ask = the planner decides (either way is followed). normal = never the writer. */
type Way = 'write' | 'ask' | 'normal';
const after = { skill: SINGLE, history: WRITTEN };
const ROUTES: [Way, string, Opts?][] = [
  // A pasted prompt with changes.
  ['write', `${GOOD}\n\nmain2 must be a man with a hat`, { skill: SINGLE }],
  ['write', `${GOOD}\n\nkan je hem naar buiten laten lopen en naast een vrouw op het bankje laten zitten`, { skill: SINGLE }],
  ['write', `${GOOD}\n\nMake him stand left in the first picture and give her a photo in her hand`, { skill: SINGLE }],
  ['write', `${GOOD}\n\nMake the man of the second picture taller and make it rain`, { skill: SINGLE }],
  ['write', `${GOOD}\n\nhe walks to the store and there he meets her`, { skill: SINGLE }],
  ['write', `${GOOD}\n\nuse this prompt but change the bench to a couch and make it night`, { skill: SINGLE }],
  ['write', `${HERO}\n\nmake the dog white`, { skill: SINGLE }],
  ['write', `${HERO}\n\nde hond moet wit zijn en grumbor lacht`, {}],
  ['write', `${GOOD}\n\${main3=a child with a balloon}\n\nadd main3, he stands behind the bench in picture 3`, { skill: SINGLE }],
  ['write', `${GOOD}\n\nno speech, nobody talks`, { skill: SINGLE }],
  ['write', `${GOOD.replace('Hello, nice day', 'Do you remember me, I saved your dog')}\n\nmake her scarf green`, { skill: SINGLE }],
  ['write', `${GOOD}\n\nfix it, he must sit left of her`, { skill: SINGLE, lock: 'unlocked' }],
  ['write', `${GOOD}\n\nfix it, he must sit left of her`, { skill: INVOICE }],
  ['write', '${main} in <Picture 1> walks to the bench, he sits next to ${main2} in <Picture 2> and she say hello to him', { skill: SINGLE }],
  // Dictated, without marks.
  ['write', 'so there is a man and he walks from left to right and then sits on the bench next to the woman and he says hello how are you', { skill: SINGLE }],
  ['write', 'een man in foto een loopt naar de vrouw in foto twee en gaat naast haar zitten op het bankje en zegt hallo', { skill: SINGLE }],
  ['write', 'three characters, a man a woman and a dog, they sit on a bench and the dog barks', { skill: TRIPLE }],
  ['write', 'write a prompt for a video of a dog on a bench', {}],
  ['write', 'schrijf een prompt voor een video van een hond op een bankje', {}],
  ['write', 'make me an image prompt of Grumbor on a bench', { skill: IMAGE }],
  ['write', 'a mail to my neighbour about the dog that barks at night, friendly but clear', { work: 'prompt' }],
  // Follow-ups on a prompt written here.
  ['write', 'no, she sits left', after],
  ['write', 'nee zij zit links', after],
  ['write', 'now make three', after],
  ['write', 'maak er nu drie', after],
  ['write', 'make her scarf green instead of red and let him walk slower', { history: WRITTEN }],
  ['write', 'verder wil ik dat ze een groene sjaal draagt', after],
  ['write', 'can you make him sit left of her', after],
  ['write', 'make it night and let it rain', after],
  ['write', 'nice, but her scarf must be green', { ...after, lock: 'unlocked' }],
  ['write', 'he walks to the store first', after],
  ['write', 'make him stand left in the first picture', after],
  ['write', 'keep it as it is but make the scarf green', after],
  ['write', 'geef haar een foto in haar hand', after],
  ['write', 'hij wil een foto maken van de hond', after],
  ['write', 'she looks at the camera and he waves', after],
  ['write', 'maak de video korter en laat hem niks zeggen', after],
  ['write', 'let ${main2} sit left of ${main}', after],
  ['write', 'translate the whole prompt to dutch', after],
  ['write', 'I want a man on a bench with a dog and the sun goes down', { skill: SINGLE }],
  ['write', 'geef me drie versies van deze prompt', after],
  // Not used while the rules were written: do they hold for other words?
  ['write', 'the dog should be on the other side of the bench', after],
  ['write', 'laat main2 eerst zwaaien en dan pas gaan zitten', after],
  ['write', 'zelfde maar dan in de sneeuw', after],
  ['write', 'could you swap the two people', after],
  ['write', 'remove the last sentence', after],
  ['write', 'he says good morning instead of hello', after],
  ['write', 'haal de sjaal weg en geef haar een hoed', after],
  ['write', 'make the light warmer, more like the end of the day', after],
  ['write', 'nog een keer maar met Grumbor in plaats van de man', after],
  ['write', 'he reads the news on his phone and she looks at it', after],
  ['write', 'can the woman wear a yellow coat', after],
  ['write', `can you chnage this pls, she has to stand up and leave wen he sits down\n${GOOD}`, { skill: SINGLE }],
  ['write', `${GOOD}\nalles hetzelfde maar de vrouw word een oude man met een wandelstok en hij zegt niks terug`, {}],
  ['write', 'twee mensen op een bankje, de ene leest een krant en de ander voert de duiven', { skill: SINGLE }],
  ['ask', 'what is the difference between main and main2', after],
  ['ask', 'waarom staat er twee keer d in', after],
  ['ask', 'top, dank je wel!', after],
  ['ask', 'do you think the scarf fits the scene', after],
  ['normal', 'render this in comfyui please', after],
  ['normal', 'genereer nu het plaatje', after],
  ['normal', 'can you create an image of this for me', after],
  ['normal', 'put this in a txt file so I can download it', after],
  ['normal', 'look up which camera moves are popular and list them', after],
  // Questions and small talk.
  ['write', 'shorter please', after],
  ['ask', 'perfect thanks!', after],
  ['ask', 'why does he walk to the couch? he must go outside', after],
  ['ask', 'What does main2 mean?', after],
  ['ask', 'can you explain what main2 means in this prompt and why it is there', after],
  ['ask', 'kun je uitleggen wat main2 betekent in deze prompt en waarom', after],
  ['ask', `Is this prompt right like this?\n\n${GOOD}`, { skill: SINGLE }],
  ['ask', `klopt deze prompt zo?\n\n${GOOD}`, { skill: SINGLE }],
  ['ask', 'thanks, that is exactly what I wanted, you are the best', after],
  ['ask', 'bedankt, dat is precies wat ik wilde', after],
  ['ask', 'I am really tired and my neighbour was loud the whole night', { skill: SINGLE }],
  ['ask', 'use the look from last time for the woman on the bench', { skill: SINGLE }],
  // Pictures, files, searching, code: other work.
  ['normal', 'make a picture with this prompt', after],
  ['normal', `${GOOD}\n\nmake a picture with this prompt`, { skill: SINGLE }],
  ['normal', `${GOOD}\n\nmaak hier een plaatje van`, { skill: SINGLE }],
  ['normal', 'maak een plaatje van een hond op een bankje in het park met mooi licht', { skill: IMAGE }],
  ['normal', 'now generate it', after],
  ['normal', 'kun je een plaatje maken van deze prompt', after],
  ['normal', 'draw 4 pictures of Grumbor on a bench', { skill: IMAGE }],
  ['normal', 'give me a list of the picture models we have', after],
  ['normal', 'build me a website about bees with three pages', after],
  ['normal', 'save it as md', after],
  ['normal', 'zet het in een md bestand', after],
  ['normal', 'sla deze prompt op', after],
  ['normal', 'Fix the login page of the website, the button throws an error when you click', { skill: SINGLE }],
  ['normal', 'zoek op internet wat een dolly zoom is en vertel het kort', { skill: SINGLE }],
  ['normal', 'const name = "x";\nconst line = `hello ${name}`;\nfix this so it prints twice', {}],
  ['normal', 'echo "${USER}" prints nothing in my script, make it work', {}],
  ['normal', 'Write a function that builds a prompt from a list of words', {}],
  ['normal', 'give me the prompt you used for picture 3', {}],
  ['normal', 'tell me how prompts work', {}],
  ['normal', 'The invoice for the bakery must say 200 euro and the name of the baker', { skill: INVOICE }],
  ['normal', 'Tell me something about bees and why they matter for the garden', {}],
  ['normal', 'make a 3D model of a bench with a dog on it for my printer please', { skill: SINGLE }],
];

describe('R224: which messages are a prompt to write', () => {
  it.each(ROUTES)('%s: %s', async (way, text, o) => {
    const no = await turn(text, () => GOOD, { ...o, write: false });
    if (way === 'write') {
      expect({ wrote: no.wrote, planned: no.planned }).toEqual({ wrote: true, planned: false });
      expect(no.sent).not.toMatch(/Zorblat|X-ray/);
    } else expect(no.wrote).toBe(false);
    if (way === 'ask') expect((await turn(text, () => GOOD, { ...o, write: true })).wrote).toBe(true);
  });
  it('a picture or a saved file is never a prompt only, whatever the planner says', async () => {
    for (const text of ['make a picture with this prompt', 'maak hier een plaatje van', 'save it as md']) expect((await turn(text, () => GOOD, { ...after, write: true })).wrote).toBe(false);
  });
});

describe('R224: no false alarms of the mark check', () => {
  const o = { rules: SINGLE.text, asked: 'picture 1 and picture 2' };
  it('[ ] the user wrote stays; [ ] of the skill does not', () => {
    const mine = `${GOOD} [soft light]`;
    expect(promptFaults(mine, { ...o, asked: `${mine} make the coat red, picture 1 and 2` })).toEqual([]);
    expect(promptFaults(mine, o).join()).toMatch(/soft light/);
    expect(promptFaults(`${GOOD} [action]`, { ...o, asked: `${SINGLE.text} picture 1 2` }).join()).toMatch(/\[action\]/);
    expect(promptFaults(mine, { rules: 'Put the camera between brackets, like [pan left].', asked: '' })).toEqual([]);
  });
  it('picture numbers in words, English and Dutch; no picture named: those of the format', () => {
    for (const asked of ['the man of picture one and the woman of picture two', 'de man van de eerste foto en de vrouw van de tweede foto', 'the first and second picture', 'foto een en foto twee', '2 people on a bench', 'een man en een vrouw op een bankje'])
      expect(promptFaults(GOOD, { ...o, asked })).toEqual([]);
    expect(promptFaults(GOOD, { ...o, asked: 'only the man of picture one' }).join()).toMatch(/no picture 2/);
  });
  it('names: one use, a capital, a possessive, defined in place, with an accent; bare words are still wrong', () => {
    expect(promptFaults('${main=a man}\n\n${main} in <Picture 1> waves.', { ...o, rules: IMAGE.text })).toEqual([]);
    expect(promptFaults(GOOD.replace('${main} looks', "${Main} looks at ${main2's} dog, ${main}'s hat falls"), o)).toEqual([]);
    expect(promptFaults('${main=a man in a coat} walks to the bench in <Picture 1>.', o)).toEqual([]);
    expect(promptFaults('${café=a small café}\n\nPeople walk into ${café}.', { rules: '', asked: '${café=a café} ${café}' })).toEqual([]);
    expect(promptFaults(GOOD.replaceAll('${main2} in', 'main2 in'), o).join()).toMatch(/main2.*never used/);
    // Without a skill the user's own prompt is the measure.
    const own = '${main=Grumbor}\n\nGrumbor waves.';
    expect(promptFaults(own, { rules: '', asked: own })).toEqual([]);
  });
  it('a skill (or a prompt) that closes with </d> keeps it', () => {
    const html = SINGLE.text.replace('[spoken words]<d>', '[spoken words]</d>');
    const p = GOOD.replace(/<d>$/, '</d>');
    expect(tidyPrompt(p, html)).toBe(p);
    expect(promptFaults(p, { ...o, rules: html })).toEqual([]);
    expect(promptFaults(GOOD, { ...o, rules: html }).join()).toMatch(/<\/d> directly after/);
    expect(promptFaults(p, { rules: '', asked: p })).toEqual([]);
    // The skill names </d> only to forbid it.
    const strict = `${SINGLE.text}\nClose with <d> too, never with </d>.`;
    expect(tidyPrompt(p, strict)).toBe(GOOD);
    expect(promptFaults(GOOD, { ...o, rules: strict })).toEqual([]);
  });
  it('--- of the front matter (also with Windows line ends) and other counts are no number of prompts', () => {
    const front = SINGLE.text.replace('Writes one', 'Writes exactly two');
    expect(promptsWanted(front)).toBeUndefined();
    expect(promptsWanted(front.replace(/\n/g, '\r\n'))).toBeUndefined();
    expect(promptsWanted('Use exactly two characters in each prompt.\n---\nMore')).toBeUndefined();
    expect(promptsWanted(TRIPLE.text.replace(/\n/g, '\r\n'))).toBe(3);
    expect(isPromptSkill(INVOICE)).toBe(false);
    expect(isPromptSkill(IMAGE)).toBe(true);
  });
  it('the number the message asks for wins', () => {
    expect(['now make three', 'maak er nu drie', 'geef me drie versies', 'write 2 prompts', 'just give me one prompt'].map(promptsAsked)).toEqual([3, 3, 3, 2, 1]);
    expect(['make three people sit', 'change prompt 2', 'een prompt met twee mensen', 'fix one of the prompts', GOOD].map(promptsAsked)).toEqual([undefined, undefined, undefined, undefined, undefined]);
    const three = [GOOD, `${GOOD} She laughs.`, `${GOOD} He waves.`].join('\n---\n');
    expect(promptFaults(three, { ...o, count: 3 })).toEqual([]);
    expect(promptBlocksOf(three, SINGLE.text, 3).match(/```prompt/g)).toHaveLength(3);
    expect(promptFaults(GOOD, { ...o, rules: TRIPLE.text, count: 1 })).toEqual([]);
  });
  it('a Dutch prompt is no fault, and a translated picture mark is set right', () => {
    const nl = '${main=een lange man}\n${main2=een vrouw met een rode sjaal}\n\n${main} in <Foto 1> loopt naar ${main2} in <Afbeelding 2>. ${main} zegt: <d>Mooi weer<d>';
    const t = tidyPrompt(nl, SINGLE.text);
    expect(t).toContain('<Picture 1> loopt naar ${main2} in <Picture 2>');
    expect(promptFaults(t, { ...o, asked: 'foto 1 en foto 2' })).toEqual([]);
  });
  it('talk around the prompt goes, the words of the user stay', () => {
    expect(tidyPrompt(`Okay, the user wants the man outside. I keep main2.\n\n${GOOD}\n\nLet me know if you want changes!`, SINGLE.text)).toBe(GOOD);
    expect(tidyPrompt(`Sure.\n\`\`\`prompt\n${GOOD}\n\`\`\`\nI changed the bench.`, SINGLE.text)).toBe(GOOD);
    expect(tidyPrompt('<think>the man must', SINGLE.text)).toBe('');
    const styled = `Style: watercolour.\n${GOOD}`;
    expect(tidyPrompt(styled, SINGLE.text, `${styled}\nmake it night`)).toBe(styled);
    expect(tidyPrompt(`${block(GOOD)}\n\n${block(GOOD)}`, SINGLE.text).split('\n---\n')).toHaveLength(2);
  });
});

describe('R224: stop, empty, continue', () => {
  const FIX = `${GOOD}\n\nmain2 must be a man with a hat`;
  const BROKEN = GOOD.replace('nice day<d>', 'nice day');
  /** The writer's calls one by one; 'stop' presses Stop after what came so far, 'fail' breaks the model. */
  const calls = (list: string[][], stop?: AbortController): ChatAgentDeps['stream'] => {
    let n = 0;
    return async function* () {
      for (const t of list[Math.min(n++, list.length - 1)]) {
        if (t === 'stop') return stop!.abort('Stopped: you pressed Stop.');
        if (t === 'fail') throw new Error('model gone');
        yield { type: 'token', text: t };
      }
      yield { type: 'done' };
    };
  };
  it('Stop in the first try keeps what was written, in a closed block', async () => {
    const c = new AbortController();
    const r = await turn(FIX, () => '', { skill: SINGLE, signal: c.signal, stream: calls([[GOOD.slice(0, 120), 'stop']], c) });
    expect(r.done.message.text).toBe(block(GOOD.slice(0, 120).trim()));
    expect(r.done.message.meta).toMatchObject({ wrotePrompt: true, error: expect.stringMatching(/Stop/) });
  });
  it('Stop or an error in a later try keeps the whole prompt of the try before', async () => {
    const c = new AbortController();
    expect((await turn(FIX, () => '', { skill: SINGLE, signal: c.signal, stream: calls([[BROKEN], ['${main=a', 'stop']], c) })).done.message.text).toBe(block(BROKEN));
    const r = await turn(FIX, () => '', { skill: SINGLE, stream: calls([[BROKEN], ['${main=a', 'fail']]) });
    expect(r.done.message.text).toBe(block(BROKEN));
    expect(r.done.message.meta).toMatchObject({ wrotePrompt: true, verified: false });
    expect(r.done.message.meta?.error).toBeUndefined();
  });
  it('an empty answer: tried again, and any text beats it; three times empty is an error with no block', async () => {
    expect((await turn(FIX, (n) => (n === 1 ? '' : GOOD), { skill: SINGLE })).done.message.text).toBe(block(GOOD));
    expect((await turn(FIX, (n) => (n === 1 ? '' : BROKEN), { skill: SINGLE })).done.message.text).toBe(block(BROKEN));
    const r = await turn(FIX, () => '', { skill: SINGLE });
    expect(r.done.message).toMatchObject({ text: '', meta: { error: expect.stringMatching(/empty/) } });
  });
  it('thinking out loud never reaches the prompt', async () => {
    for (const say of [`<think>he must go outside</think>${GOOD}`, `he must go outside, so\n</think>\n\n${GOOD}`, `Let me think. The man goes outside.\n\n${GOOD}`]) {
      const r = await turn(FIX, () => say, { skill: SINGLE });
      expect(r.writer).toHaveLength(1);
      expect(r.done.message.text).toBe(block(GOOD));
    }
  });
  const HALF = '${main=a tall';
  const stopped = (request: string): ChatTurnMessage[] => [
    ...WRITTEN,
    { id: 'u2', role: 'user', text: request, createdAt: at },
    { id: 'a2', role: 'assistant', text: block(HALF), createdAt: at, meta: { wrotePrompt: true, error: 'Stopped', userStopped: true, model: 'p/normal', level: 'normal' } },
  ];
  const halfSent = JSON.stringify(block(HALF)).slice(1, -1);
  it('▶ Continue and "go on" write the prompt anew from its own message', async () => {
    const history = stopped('make her scarf green');
    const from = continueFrom(history[2], history[3]);
    const runs = [await turn('▶ Continue', () => GOOD, { skill: SINGLE, history, from, meta: { continueFrom: 'a2' } }), await turn('go on', () => GOOD, { skill: SINGLE, history }), await turn('ga verder', () => GOOD, { skill: SINGLE, history })];
    for (const r of runs) {
      expect({ wrote: r.wrote, planned: r.planned }).toEqual({ wrote: true, planned: false });
      expect(r.writer[0].req.messages.at(-1)?.content).toBe('make her scarf green');
      expect(r.sent).toContain('a woman with a red scarf');
      expect(r.sent).not.toContain(halfSent);
    }
  });
  it('a message after a stopped one (queued, or typed) works on the last whole prompt', async () => {
    const r = await turn('no, she sits left', () => GOOD, { skill: SINGLE, history: stopped('make her scarf green') });
    expect(r.wrote).toBe(true);
    expect(r.sent).toContain('a woman with a red scarf');
    expect(r.sent).not.toContain(halfSent);
  });
  it('"now make three" with the skill for one: three blocks at once', async () => {
    const r = await turn('now make three', () => [GOOD, `${GOOD} She laughs.`, `${GOOD} He waves.`].join('\n---\n'), after);
    expect(r.writer).toHaveLength(1);
    expect(r.done.message.text.match(/```prompt/g)).toHaveLength(3);
  });
  it('an answer that hit the length limit is not called right', async () => {
    const stream: ChatAgentDeps['stream'] = async function* () {
      yield { type: 'token', text: GOOD };
      yield { type: 'done', stopped: 'length' };
    };
    expect((await turn(FIX, () => '', { skill: SINGLE, stream })).done.message.meta?.verified).toBe(false);
  });
  it('no closing line after a prompt; the model is on the answer, for the 👍 button', async () => {
    const r = await turn(FIX, () => GOOD, { skill: SINGLE });
    expect(r.evs.some((e) => e.type === 'closing' || e.type === 'ask')).toBe(false);
    expect(r.evs.find((e) => e.type === 'model')).toMatchObject({ model: 'p/normal' });
    expect(r.done.message.meta?.model).toBe('p/normal');
  });
});

describe('R224: the stored prompt', () => {
  let app: FastifyInstance;
  let store: typeof import('../src/services/chatStore.js');
  beforeAll(async () => {
    ({ app } = await testApp('r224', [['u1', 'user']]));
    store = await import('../src/services/chatStore.js');
  });
  afterAll(() => app?.close());
  it('keeps every mark in the message and in the export, and 👍 works on it', async () => {
    const r = await turn(`${GOOD}\n\nmake it night`, () => GOOD, { skill: SINGLE });
    const chat = store.createChat('u1', { title: 'Prompt', lock: 'locked' } as never);
    store.appendMessage('u1', chat.id, { role: 'user', text: 'make it night' });
    const a = store.appendMessage('u1', chat.id, { role: 'assistant', text: r.done.message.text, meta: r.done.message.meta, events: r.evs.filter((e) => e.type !== 'done') });
    expect(store.listMessages('u1', chat.id).at(-1)?.text).toBe(block(GOOD));
    const md = await app.inject({ method: 'GET', url: `/api/chats/${chat.id}/export.md`, headers: bearer('u1') });
    expect(md.body).toContain(block(GOOD));
    const rate = await app.inject({ method: 'POST', url: `/api/chats/${chat.id}/messages/${a.id}/rate`, headers: bearer('u1'), payload: { vote: 'good' } });
    expect(rate.json()).toMatchObject({ ok: true, model: 'p/normal' });
  });
});
