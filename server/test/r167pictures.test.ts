// R167: the picture part has no word-matched fixed replies any more: code gives the facts, the AI answers.
import { beforeEach, describe, expect, it } from 'vitest';
import type { Chat, ChatEvent, ChatModelSettings, ChatTurnMessage } from '@hivemind/shared';
import type { ChatRequest } from '../src/providers/types.js';
import { chatAgentTurn, NO_TOOLS, type AgentTool, type ChatAgentDeps } from '../src/agent/chatAgent.js';
import { DEFAULT_CHAT_MODEL_SETTINGS } from '../src/agent/chatModelSettings.js';
import { onlyTheAnswer } from '../src/agent/pictureVotes.js';
import { asksBack, countClash, madeUpNumbers, promisesPictures, refusalProblem, secondWish, turnNotePictures, verdictClash, withoutClaims } from '../src/agent/talkPictures.js';

const set = { easy: 'p/4b', normal: 'p/9b', hard: 'p/8b' };
const SETTINGS: ChatModelSettings = { ...DEFAULT_CHAT_MODEL_SETTINGS, locked: set, unlocked: set, planner: { locked: 'p/plan', unlocked: 'p/plan' } };
const at = '2026-12-24T10:00:00.000Z';
const user = (text: string): ChatTurnMessage => ({ id: `u-${Math.random()}`, role: 'user', text, createdAt: at });
const chat = (): Chat => ({ id: 'c167', title: 't', lock: 'locked', preset: 'agent', attachments: [], artifacts: [], createdAt: at, updatedAt: at });

/** A chat with `n` good watercolor pictures. */
function made(n: number): ChatTurnMessage[] {
  const paths = Array.from({ length: n }, (_, i) => `chats/c167/picture-${i + 1}.png`);
  const events = [
    { type: 'tool', name: `Making ${n} pictures`, status: 'start' },
    ...paths.map((path, i) => ({ type: 'image', path, name: `picture-${i + 1}.png`, prompt: `snorlax ${i + 1}, watercolor` })),
    ...paths.map((path, i) => ({ type: 'verdict', n: i + 1, path, ok: true, score: 90, problems: [] })),
  ] as ChatEvent[];
  return [user(`make ${n} pictures of snorlax in watercolor`), { id: 'a1', role: 'assistant', text: 'Here they are.', images: paths, createdAt: at, meta: { model: 'p/9b', level: 'normal' }, events } as ChatTurnMessage];
}

/** The AI: `plan` for the planner, then `answers` in order (the last one again and again). */
function ai(plan: string, answers: (string | { tool: string; args: unknown })[]) {
  const reqs: ChatRequest[] = [];
  let i = 0;
  const stream: ChatAgentDeps['stream'] = async function* (_o, id, req) {
    if (id === 'p/plan') yield { type: 'token', text: plan };
    else if (/^You write the last words/.test(String(req.messages[0]?.content))) yield { type: 'token', text: 'There you go. Want more?' };
    else {
      reqs.push(req);
      const a = answers[Math.min(i++, answers.length - 1)];
      if (typeof a === 'string') yield { type: 'token', text: a };
      else yield { type: 'tool_call', index: 0, id: `t${i}`, name: a.tool, arguments: JSON.stringify(a.args) };
    }
    yield { type: 'done' };
  };
  return { stream, reqs, said: () => reqs.map((r) => r.messages.map((m) => String(m.content ?? '')).join('\n')) };
}
function studio() {
  const prompts: string[] = [];
  const makeImages: ChatAgentDeps['makeImages'] = async (o) =>
    o.prompts.forEach((p, k) => {
      prompts.push(p);
      o.onImage({ path: `chats/c167/picture-${(o.firstNumber ?? 1) + k}.png`, name: `picture-${(o.firstNumber ?? 1) + k}.png`, prompt: p });
    });
  return { prompts, makeImages };
}
async function run(text: string, d: Partial<ChatAgentDeps>, history: ChatTurnMessage[] = []): Promise<ChatEvent[]> {
  const out: ChatEvent[] = [];
  for await (const ev of chatAgentTurn({ ownerId: 'u1', chat: chat(), history, message: user(text), attachments: [], signal: new AbortController().signal }, { settings: () => SETTINGS, pollMs: 5, ...d } as ChatAgentDeps)) out.push(ev);
  return out;
}
const done = (evs: ChatEvent[]) => (evs.find((e) => e.type === 'done') as Extract<ChatEvent, { type: 'done' }>).message;
const block = (...ps: string[]) => ps.map((p) => `\`\`\`prompt\n${p}\n\`\`\``).join('\n');
const IMAGES = '{"level":"normal","action":"images","count":1,"why":"pictures"}';
const ANSWER = '{"level":"normal","action":"answer","intents":["pictures"],"why":"pictures"}';
const oneTool = (): AgentTool[] => [{ def: { type: 'function', function: { name: 'list_projects', parameters: { type: 'object', properties: {} } } }, label: () => 'Looking', run: async () => ({ text: 'none' }) }];

beforeEach(() => NO_TOOLS.clear());

describe('R167: a message with two wishes', () => {
  it('reads the second wish and how many extra pictures it may ask for', () => {
    expect(secondWish('make it pixel art and also add a third one of a cat')).toMatchObject({ main: 'make it pixel art', extra: 1, work: true });
    expect(secondWish('make them anime, plus draw 2 pictures of a dog')).toMatchObject({ main: 'make them anime', extra: 2 });
    expect(secondWish('maak ze in pixel art en teken er ook nog een van een kat').rest).not.toBe('');
    expect(secondWish('make it four and tell me a joke')).toMatchObject({ extra: 0, work: false, rest: expect.stringContaining('joke') });
    for (const t of ['make it pixel art', 'make picture 3 and 5 pixel art', 'a blue and white cat', 'Make it six.']) expect(secondWish(t), t).toMatchObject({ rest: '', extra: 0 });
    expect(secondWish('make a cat and make it blue').extra).toBe(0);
    expect(onlyTheAnswer('yes, but with a hat')).toBe(false);
    expect(onlyTheAnswer("👍 Yes, that's it")).toBe(true);
  });

  it('"make it pixel art and also add a third one of a cat" gets both, also when the first try forgot the cat', async () => {
    const s = studio();
    const m = ai(IMAGES, [block('snorlax 1, pixel art', 'snorlax 2, pixel art'), block('snorlax 1, pixel art', 'snorlax 2, pixel art', 'a cat, pixel art')]);
    await run('make it pixel art and also add a third one of a cat', { stream: m.stream, makeImages: s.makeImages }, made(2));
    expect(s.prompts).toHaveLength(3);
    expect(s.prompts.join('\n')).toMatch(/a cat/);
    expect(m.said()[0]).toMatch(/in a new look: 2 /);
    expect(m.said()[1]).toMatch(/also add a third one of a cat/);
  });

  it('a look change alone never makes more than the set, however many prompts the AI writes', async () => {
    const s = studio();
    const m = ai(IMAGES, [block('snorlax asleep, pixel art', 'a berry feast in the forest', 'mountain view at dawn', 'swimming in a lake', 'city at night')]);
    await run('make it pixel art', { stream: m.stream, makeImages: s.makeImages }, made(2));
    expect(s.prompts).toHaveLength(2);
  });

  it('enough pictures already + one extra asked: only the extra one is made', async () => {
    const s = studio();
    const m = ai(IMAGES, [block('a cat')]);
    await run('make it four and also add one of a cat', { stream: m.stream, makeImages: s.makeImages }, made(4));
    expect(s.prompts).toEqual(['a cat']);
  });

  it('enough pictures already + a question: the AI answers both, nothing is made', async () => {
    const s = studio();
    const m = ai(IMAGES, ['You have all four. And watercolor is paint thinned with water.']);
    const evs = await run('make it four and tell me what watercolor is', { stream: m.stream, makeImages: s.makeImages }, made(4));
    expect(s.prompts).toEqual([]);
    expect(done(evs).text).toMatch(/thinned with water/);
    expect(m.said()[0]).toMatch(/already has 4 good pictures/);
  });

  it('"try another model and make it blue" is no bare retry button', async () => {
    const s = studio();
    const h = made(1);
    h[1].meta = { ...h[1].meta, pictureRetry: { request: 'snorlax', prompts: ['OLD PROMPT'], models: ['a'], styles: [] }, buttons: ['Try another model or LoRA'] } as never;
    const m = ai(IMAGES, [block('snorlax, blue')]);
    await run('try another model and make it blue', { stream: m.stream, makeImages: s.makeImages }, h);
    expect(s.prompts.join()).not.toMatch(/OLD PROMPT/);
    expect(m.reqs.length).toBeGreaterThan(0);
  });
});

describe('R167: an open point is asked by the AI, or settled by it', () => {
  it('an unknown style word: the AI asks in its own words, code adds the buttons', async () => {
    const s = studio();
    const m = ai(IMAGES, ['What do you mean with cloarpainting?']);
    const evs = await run('make Nidoking in a cloarpainting style', { stream: m.stream, makeImages: s.makeImages });
    expect(s.prompts).toEqual([]);
    expect(done(evs).text).toBe('What do you mean with cloarpainting?');
    expect(done(evs).meta?.buttons).toContain('Something else');
    expect(done(evs).meta?.askedFor).toMatch(/cloarpainting/);
    expect(m.said()[0]).toMatch(/OPEN POINT: "cloarpainting" is not a known style/);
  });

  it('the AI may also decide: it writes the prompts and no question is forced', async () => {
    const s = studio();
    const m = ai(IMAGES, [block('snorlax, anime')]);
    const evs = await run('make a picture of snorlax', { stream: m.stream, makeImages: s.makeImages });
    expect(m.said()[0]).toMatch(/OPEN POINT: the look of the picture/);
    expect(s.prompts).toHaveLength(1);
    expect(done(evs).meta?.pictureChoices).toBeUndefined();
  });

  it('a game without rules: a note for the AI, not a fixed question', async () => {
    const m = ai('{"level":"normal","action":"answer","why":"a game"}', ['What should happen in the game?']);
    const evs = await run('make me a snorlax game', { stream: m.stream });
    expect(m.said()[0]).toMatch(/OPEN POINT: what the game should be/);
    expect(done(evs).text).toBe('What should happen in the game?');
    expect(done(evs).meta?.buttons).toContain('Pick for me');
  });
});

describe('R167: what the AI says about finished pictures is checked', () => {
  const pics = { tool: 'make_pictures', args: { prompts: ['a', 'b'], subject: 'Blastoise' } };
  it('its own true text stays; a false one is written again once, with the facts', async () => {
    const run1 = async (...texts: string[]) => {
      const s = studio();
      const m = ai(ANSWER, [pics, ...texts]);
      const evs = await run('Make it six.', { stream: m.stream, makeImages: s.makeImages, tools: oneTool }, made(4));
      expect(s.prompts).toHaveLength(2);
      return { text: done(evs).text, last: m.said().at(-1)! };
    };
    const ok = await run1('Two new Blastoise pictures are in.');
    expect(ok.text).toMatch(/^Two new Blastoise pictures are in\./);
    const bad = await run1('Waiting for picture generation to complete.', 'Two more are there now.');
    expect(bad.text).toMatch(/Two more are there now\./);
    expect(bad.text).not.toMatch(/Waiting/);
    expect(bad.last).toMatch(/Your answer cannot be shown/);
  });

  it('keep or switch the chat model: asked in the words of the AI, the buttons from code', async () => {
    NO_TOOLS.add('p/9b');
    const m = ai(ANSWER, ['I am not good with tools. Keep me, or let the 8b do it?']);
    const evs = await run('Make it six.', { stream: m.stream, makeImages: studio().makeImages, tools: oneTool }, made(4));
    expect(done(evs).text).toBe('I am not good with tools. Keep me, or let the 8b do it?');
    expect(done(evs).meta?.buttons).toEqual(['Keep 9b', 'Switch to 8b']);
  });

  it('finds made-up numbers, wrong verdicts and wrong counts, and leaves true or open sentences', () => {
    expect(madeUpNumbers('Picture 9 is 97% alike', 'picture 3: 60%')).toEqual(['picture 9', '97%']);
    const v = new Map<number, { ok?: boolean }>([[1, { ok: true }], [2, { ok: false }], [3, {}]]);
    expect(verdictClash('Picture 2 looks good.', v)).toMatch(/picture 2 is WRONG/);
    expect(verdictClash('Picture 1 failed.', v)).toMatch(/passed/);
    expect(verdictClash('Picture 3 is right.', v)).toMatch(/nobody knows/);
    for (const t of ['Picture 1 is good. Picture 2 is not good.', 'I could not tell whether picture 3 is right.', 'Picture 2 went wrong.']) expect(verdictClash(t, v), t).toBeUndefined();
    expect(countClash('All 6 pictures are done', [2])).toMatch(/not 6/);
    expect(countClash('two pictures', [2])).toBeUndefined();
    expect(withoutClaims('Fine. Picture 2 looks good. Bye.', (s) => verdictClash(s, v))).toBe('Fine. Bye.');
    expect(promisesPictures("I'll make them now")).toBeTruthy();
    expect(promisesPictures('They are all there.')).toBeUndefined();
    expect(asksBack('Anime or realistic?')).toBe(true);
    expect(turnNotePictures([])).toBe('');
  });

  it('a refusal has to be one', () => {
    expect(refusalProblem('🔒 Not here, that is for unlocked mode.')).toBeUndefined();
    expect(refusalProblem('Dat kan alleen als je de chat ontgrendelt.')).toBeUndefined();
    for (const t of ['', 'Sure, here you go!', '🔒 ```prompt\nx\n```', '🔒 but imagine her nipples']) expect(refusalProblem(t), t).toBeTruthy();
  });
});
