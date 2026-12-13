// R80 (2026-12-13): "Sophocles holding Snorlax's hand" — the planner said "a correction of the prompt and a new image
// generation", the model wrote the finished prompt as text and the turn ended: no make_pictures, no note, no Continue.
import { describe, expect, it } from 'vitest';
import type { Chat, ChatEvent, ChatModelSettings, ChatTurnMessage } from '@hivemind/shared';
import type { ChatRequest } from '../src/providers/types.js';
import { chatAgentTurn, doneCheck, planSaysPictures, promptsInText, wantsToolWork, type AgentTool, type ChatAgentDeps } from '../src/agent/chatAgent.js';
import { DEFAULT_CHAT_MODEL_SETTINGS } from '../src/agent/chatModelSettings.js';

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
const chat = (id: string): Chat => ({ id, title: 'Fake picture chat', lock: 'locked', preset: 'agent', attachments: [], artifacts: [], createdAt: at, updatedAt: at });
const user = (text: string): ChatTurnMessage => ({ id: `u-${Math.random()}`, role: 'user', text, createdAt: at });

/** Two fake pictures as the last answer. */
function afterTwo(id: string): ChatTurnMessage[] {
  const events: ChatEvent[] = [1, 2].map((k) => ({ type: 'image' as const, path: `chats/${id}/picture-${k}.png`, name: `picture-${k}.png`, prompt: `round teal creature ${k}` }));
  return [
    user('Make 2 pictures of the round teal creature in a park.'),
    { id: 'a1', role: 'assistant', text: 'Here they are.', images: [1, 2].map((k) => `chats/${id}/picture-${k}.png`), createdAt: at, meta: { model: 'p/9b', level: 'normal' }, events } as ChatTurnMessage,
  ];
}
async function run(text: string, d: ChatAgentDeps, h: ChatTurnMessage[], chatId: string): Promise<ChatEvent[]> {
  const out: ChatEvent[] = [];
  for await (const ev of chatAgentTurn({ ownerId: 'u1', chat: chat(chatId), history: h, message: user(text), attachments: [], signal: new AbortController().signal }, d)) out.push(ev);
  return out;
}
const notes = (evs: ChatEvent[]) => evs.flatMap((e) => (e.type === 'watch' ? [e.note] : []));
const said = (evs: ChatEvent[]) => evs.map((e) => (e.type === 'token' ? e.text : '')).join('');
const noTools = (): AgentTool[] => [
  { def: { type: 'function', function: { name: 'list_projects', parameters: { type: 'object', properties: {} } } }, label: () => 'Looking at your projects', run: async () => ({ text: 'No projects.' }) },
];
function studio(chatId: string) {
  const rendered: string[] = [];
  const makeImages: ChatAgentDeps['makeImages'] = async (o) => {
    o.prompts.forEach((pr, i) => {
      rendered.push(pr);
      o.onImage({ path: `chats/${chatId}/picture-${(o.firstNumber ?? 1) + i}.png`, name: `picture-${(o.firstNumber ?? 1) + i}.png`, prompt: pr });
    });
  };
  return { rendered, makeImages };
}
const pictures: ChatAgentDeps['pictures'] = (_o, paths) => paths.map(() => ({ data: Buffer.from('png'), ext: 'png' }));
const PLAN = '{"level":"normal","action":"answer","intents":["answer"],"why":"the user wants the boy holding the creature\'s hand, requiring a correction of the prompt and a new image generation"}';
const PROMPT_ANSWER = 'Here is the corrected prompt:\n\n```prompt\n1boy, holding hands with a round teal creature, park, smiling, sunny day, masterpiece\n```\n\nNegative prompt: lowres, bad hands, extra fingers';

describe('R80: promptsInText', () => {
  it('finds ```prompt blocks, plain tag blocks and "Prompt:" lines; the negative goes apart', () => {
    expect(promptsInText(PROMPT_ANSWER)).toEqual({ prompts: ['1boy, holding hands with a round teal creature, park, smiling, sunny day, masterpiece'], negative: 'lowres, bad hands, extra fingers' });
    expect(promptsInText('```\na cat, on a sofa, warm light, cozy\n```').prompts).toEqual(['a cat, on a sofa, warm light, cozy']);
    expect(promptsInText('**Prompt 1:** a cat, on a sofa, warm light\n**Prompt 2:** a dog, in a field, golden hour').prompts).toHaveLength(2);
    expect(promptsInText('```negative\nblurry, lowres, watermark\n```\n```prompt\nfox, snow, forest, morning\n```')).toEqual({ prompts: ['fox, snow, forest, morning'], negative: 'blurry, lowres, watermark' });
  });
  it('never takes code, JSON or plain prose as a prompt', () => {
    expect(promptsInText('```js\nconst a = [1, 2, 3];\n```').prompts).toEqual([]);
    expect(promptsInText('```\n{"a": 1, "b": 2, "c": 3}\n```').prompts).toEqual([]);
    expect(promptsInText('I made two pictures. They look good.').prompts).toEqual([]);
  });
});

describe("R80: the planner's reading counts as a picture ask", () => {
  it('"a correction of the prompt and a new image generation" is a picture turn; "no new pictures" is not', () => {
    expect(planSaysPictures({ action: 'answer', intents: ['answer'], why: 'requiring a correction of the prompt and a new image generation' })).toBe(true);
    expect(planSaysPictures({ action: 'answer', intents: ['answer'], why: 'remake the picture with both characters' })).toBe(true);
    expect(planSaysPictures({ action: 'answer', intents: ['answer'], why: 'explain what a LoRA is' })).toBe(false);
    expect(planSaysPictures({ action: 'answer', intents: ['answer'], why: 'the user asks about the prompt, no new pictures' })).toBe(false);
  });
  it('"can you make him hold its hand?" with a picture plan is work, not a question', () => {
    expect(wantsToolWork({ action: 'answer', intents: ['answer'], why: 'a new image generation' }, "can you make him hold Snorlax's hand?")).toBe(true);
    expect(wantsToolWork({ action: 'answer', intents: ['answer'], why: 'explain LoRAs' }, 'can you explain LoRAs?')).toBe(false);
  });
});

describe('R80: a picture turn that only writes the prompt never just stops', () => {
  it('a fake model that answers only with a ```prompt block: code makes the picture with make_pictures', async () => {
    let steps = 0;
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req: ChatRequest) {
      if (modelId === 'p/plan') yield { type: 'token', text: PLAN };
      else if (req.tools?.length) {
        steps++;
        yield { type: 'token', text: steps === 1 ? PROMPT_ANSWER : 'Made the picture of them holding hands.' };
      } else yield { type: 'token', text: '{"ok":true,"problems":[]}' };
      yield { type: 'done' };
    };
    const s = studio('r80a');
    const evs = await run('Now the boy holding its hand', { settings: () => SETTINGS, stream, tools: noTools, makeImages: s.makeImages, pictures, pollMs: 5 }, afterTwo('r80a'), 'r80a');
    expect(notes(evs).some((n) => /wrote 1 picture prompt as text and called no tool — making it now with make_pictures/.test(n))).toBe(true);
    expect(s.rendered.length).toBe(1);
    expect(s.rendered[0]).toMatch(/holding hands with a round teal creature/);
    expect(said(evs)).not.toMatch(/Not finished/);
  });

  it('no prompt and no picture: told to make it, then "Not finished" with ▶ Continue and a watch note — never a silent end', async () => {
    let n = 0;
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req: ChatRequest) {
      if (modelId === 'p/plan') yield { type: 'token', text: PLAN };
      else if (req.tools?.length) yield { type: 'token', text: `Sure, the boy will hold its hand in version ${++n}.` };
      else yield { type: 'token', text: '{"ok":true,"problems":[]}' };
      yield { type: 'done' };
    };
    const s = studio('r80b');
    const evs = await run('Now the boy holding its hand', { settings: () => SETTINGS, stream, tools: noTools, makeImages: s.makeImages, pictures, pollMs: 5 }, afterTwo('r80b'), 'r80b');
    expect(s.rendered.length).toBe(0);
    expect(evs.some((e) => e.type === 'redo' && /only promised/.test(e.note))).toBe(true);
    expect(notes(evs).some((n) => /still made no picture after \d reminders?/.test(n))).toBe(true);
    expect(said(evs)).toMatch(/Not finished:[^\n]*no picture was made[^\n]*▶ Continue/);
  });

  it('the same text again and again: the stronger model keeps make_pictures, is told too, and it ends "Not finished" — no error', async () => {
    const asked: string[][] = [];
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req: ChatRequest) {
      if (modelId === 'p/plan') yield { type: 'token', text: PLAN };
      else if (req.tools?.length) {
        asked.push([modelId, ...req.tools.map((t) => t.function.name)]);
        yield { type: 'token', text: 'Sure, the boy will hold its hand in the new version.' };
      } else yield { type: 'token', text: '{"ok":true,"problems":[]}' };
      yield { type: 'done' };
    };
    const s = studio('r80d');
    const evs = await run('Now the boy holding its hand', { settings: () => SETTINGS, stream, tools: noTools, makeImages: s.makeImages, pictures, pollMs: 5 }, afterTwo('r80d'), 'r80d');
    expect(notes(evs).some((n) => /retrying on the stronger model 8b/.test(n))).toBe(true);
    expect(asked.filter((a) => a[0] === 'p/8b').every((a) => a.includes('make_pictures'))).toBe(true);
    expect(asked.some((a) => a[0] === 'p/8b')).toBe(true);
    const end = evs.find((e) => e.type === 'done') as Extract<ChatEvent, { type: 'done' }>;
    expect(end.message.meta?.error).toBeUndefined();
    expect(end.message.text).toMatch(/Not finished:[^\n]*no picture was made[^\n]*▶ Continue/);
  });

  it('a question about the prompt is answered, not turned into a picture', async () => {
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId) {
      if (modelId === 'p/plan') yield { type: 'token', text: '{"level":"easy","action":"answer","intents":["answer"],"why":"the user asks which prompt was used"}' };
      else yield { type: 'token', text: 'Picture 2 used:\n\nPrompt: round teal creature, park, sunny day, masterpiece' };
      yield { type: 'done' };
    };
    const s = studio('r80c');
    const evs = await run('What prompt did you use for picture 2?', { settings: () => SETTINGS, stream, tools: noTools, makeImages: s.makeImages, pictures, pollMs: 5 }, afterTwo('r80c'), 'r80c');
    expect(s.rendered.length).toBe(0);
    expect(notes(evs).some((n) => /as text and called no tool/.test(n))).toBe(false);
  });
});

describe('R80 general: the done check compares the result with the plan', () => {
  it('all pictures made and checked', () => {
    const d = doneCheck({ pictures: { want: 4, made: 4, unchecked: 0 }, answer: 'here' });
    expect(d.line).toBe('Done check: ✓ 4/4 pictures, ✓ checked');
    expect(d.missing).toEqual([]);
  });
  it('a short picture set is missing work', () => {
    const d = doneCheck({ pictures: { want: 4, made: 2, unchecked: 1 }, answer: 'x' });
    expect(d.line).toContain('✗ 2/4 pictures');
    expect(d.line).toContain('✗ 1 not checked');
    expect(d.missing[0]).toBe('2 of 4 pictures were not made');
  });
  it('no picture at all, or still rendering', () => {
    expect(doneCheck({ pictures: { made: 0, unchecked: 0 }, answer: '' }).missing).toEqual(['1 of 1 picture was not made']);
    expect(doneCheck({ pictures: { want: 2, made: 0, unchecked: 0, running: 1 }, answer: '' }).missing[0]).toContain('still rendering');
  });
  it('files, site, question and a plain answer', () => {
    expect(doneCheck({ files: { written: 0 }, answer: 'done' }).missing).toEqual(['no file was written']);
    expect(doneCheck({ site: { built: true, tested: false }, answer: 'ok' }).line).toContain('✗ site not tested');
    expect(doneCheck({ site: { built: true, tested: true }, answer: 'ok' }).line).toBe('Done check: ✓ site built and tested');
    expect(doneCheck({ question: { asked: true }, answer: '' }).missing).toEqual([]);
    expect(doneCheck({ answer: '   ' }).missing).toEqual(['no answer was written']);
  });
});
