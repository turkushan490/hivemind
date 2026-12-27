// R222 (2026-12-27): a prompt to fix came back with a character and an effect from other chats, broke the skill's syntax
// and took minutes.
import { describe, expect, it } from 'vitest';
import type { Chat, ChatEvent, ChatModelSettings, ChatTurnMessage } from '@hivemind/shared';
import type { ChatRequest } from '../src/providers/types.js';
import { chatAgentTurn, type ChatAgentDeps } from '../src/agent/chatAgent.js';
import { DEFAULT_CHAT_MODEL_SETTINGS } from '../src/agent/chatModelSettings.js';
import { isPromptSkill, pointsBack, promptBlocksOf, promptFaults, promptsWanted, tidyPrompt, withoutMarks } from '../src/agent/promptWork.js';

const SINGLE = {
  name: 'video-prompt-single',
  text: '---\nname: video-prompt-single\ndescription: Writes one video prompt\n---\nFormat:\n${main=[description]}\n${main2=[description]}\n\n${main} in <Picture 1> [action] ${main2} in <Picture 2>. ${main} says, <d>[spoken words]<d>\n\nReplace every [ ]. No brackets may be left. Output only the prompt.',
};
const TRIPLE = { name: 'video-prompt-triple', text: `${SINGLE.text}\nWrite exactly three complete prompts with a line containing only \`---\` between them.` };
const GOOD = '${main=a tall man in a blue coat}\n${main2=a woman with a red scarf}\n\n${main} in <Picture 1> walks outside from left to right and sits on the bench next to ${main2} in <Picture 2>. ${main} looks at her and says, <d>Hello, nice day<d>';

describe('R222: the marks', () => {
  it('knows a prompt skill and words that point back', () => {
    expect(isPromptSkill(SINGLE)).toBe(true);
    expect(isPromptSkill({ name: 'invoices', text: 'How to write an invoice' })).toBe(false);
    expect(pointsBack('use the look from last time')).toBe(true);
    expect(pointsBack('${main=an old man} walks to the bench')).toBe(false);
    expect(withoutMarks('${main} in <Picture 1> and picture 2 <d>hi<d>')).not.toMatch(/picture|main|<d>/i);
  });
  it('a right prompt has no faults; each broken mark is named', () => {
    const o = { rules: SINGLE.text, asked: 'picture 1 and picture 2' };
    expect(promptFaults(GOOD, o)).toEqual([]);
    expect(promptFaults(GOOD.replace('${main2=a woman with a red scarf}\n', ''), o).join()).toMatch(/main2.*never defined/);
    expect(promptFaults(GOOD.replace('nice day<d>', 'nice day'), o).join()).toMatch(/<d>/);
    expect(promptFaults(`${GOOD} [action]`, o).join()).toMatch(/\[action\]/);
    expect(promptFaults(GOOD.replace('<Picture 2>', '<Picture 7>'), o).join()).toMatch(/picture 7/);
  });
  it('wrapping goes, </d> becomes <d>, three prompts are three blocks', () => {
    expect(tidyPrompt(`Here is your prompt:\n\`\`\`\n${GOOD.replace(/<d>$/, '</d>')}\n\`\`\``, SINGLE.text)).toBe(GOOD);
    // A model that copies the skill and the message first.
    expect(tidyPrompt(`${SINGLE.text}\n\na man sits on a bench and talks\n\n## Prompt 1\n${GOOD}`, SINGLE.text, 'a man sits on a bench and talks')).toBe(GOOD);
    // A line of the user's own prompt without marks stays.
    const long = `${GOOD}\nThe camera slowly moves closer.`;
    expect(tidyPrompt(long, SINGLE.text, `${long}\nmake his coat green`)).toBe(long);
    // Brackets around real content come off, an empty place of the skill goes.
    expect(tidyPrompt('${main=[a tall man]}\n${main} [action] sits [next to a tree] <d>[spoken words]<d>', SINGLE.text)).toBe('${main=a tall man}\n${main} sits next to a tree <d><d>');
    expect(promptsWanted(SINGLE.text)).toBeUndefined();
    expect(promptsWanted(TRIPLE.text)).toBe(3);
    const three = [GOOD, GOOD.replace('nice day', 'cold today'), GOOD.replace('nice day', 'is this seat free')].join('\n---\n');
    expect(promptFaults([GOOD, GOOD, GOOD].join('\n---\n'), { rules: TRIPLE.text, asked: '1 2' }).join()).toMatch(/must differ/);
    expect(promptFaults(three, { rules: TRIPLE.text, asked: '1 2' })).toEqual([]);
    expect(promptFaults(GOOD, { rules: TRIPLE.text, asked: '1 2' }).join()).toMatch(/exactly 3/);
    expect(promptFaults(`${GOOD} <d><d>`, { rules: SINGLE.text, asked: '1 2' }).join()).toMatch(/nothing is said/);
    expect(promptBlocksOf(three, TRIPLE.text).match(/```prompt/g)).toHaveLength(3);
  });
});

const at = new Date().toISOString();
const m = { locked: 'p/plan', unlocked: 'p/plan' };
const SETTINGS: ChatModelSettings = { ...DEFAULT_CHAT_MODEL_SETTINGS, locked: { easy: 'p/easy', normal: 'p/normal', hard: 'p/hard' }, unlocked: { easy: 'p/easy', normal: 'p/normal', hard: 'p/hard' }, planner: m, pictureReader: m, pictureChecker: m };
const MEMORY = { source: 'chat', space: 'locked', title: 'Grumbor', text: 'Grumbor has blue hair, blue skin and an X-ray effect.', date: '2026-12-01', why: 'words', score: 0.9 };

async function turn(text: string, say: (n: number) => string, o: { history?: ChatTurnMessage[]; skill?: typeof SINGLE; plan?: string } = {}) {
  const asked: { model: string; req: ChatRequest }[] = [];
  let n = 0;
  let recalls = 0;
  const stream: ChatAgentDeps['stream'] = async function* (_o, model, req) {
    asked.push({ model, req });
    yield { type: 'token', text: model === 'p/plan' ? (o.plan ?? '{"level":"hard","action":"answer","intents":["answer"],"why":"x"}') : say(++n) };
    yield { type: 'done' };
  };
  const chat: Chat = { id: 'r222', title: 'Prompt', lock: 'locked', preset: 'agent', attachments: [], artifacts: [], createdAt: at, updatedAt: at };
  const deps: ChatAgentDeps = {
    settings: () => SETTINGS,
    stream,
    tools: () => [],
    context: async () => ({ skills: o.skill ? [o.skill] : [], notes: [] }),
    recall: (async () => (recalls++, [MEMORY])) as never,
    pollMs: 5,
  };
  const evs: ChatEvent[] = [];
  const message: ChatTurnMessage = { id: 'u9', role: 'user', text, createdAt: at };
  for await (const e of chatAgentTurn({ ownerId: 'u1', chat, history: o.history ?? [], message, attachments: [], signal: new AbortController().signal }, deps)) evs.push(e);
  const done = evs.find((e) => e.type === 'done') as Extract<ChatEvent, { type: 'done' }>;
  return { asked, evs, done, recalls, sent: JSON.stringify(asked.map((a) => a.req.messages)) };
}
const FIX = `${GOOD}\n\nFix this prompt: he must not walk to the couch but outside, sit next to a woman on the bench and talk. main2 is a woman in place of a man. ${'Keep the rest as it is. '.repeat(60)}`;

describe('R222: a prompt to fix', () => {
  it('one call on the normal model: no planner, no tools, no thinking, no memories', async () => {
    const r = await turn(FIX, () => GOOD, { skill: SINGLE });
    expect(r.asked.map((a) => a.model)).toEqual(['p/normal']);
    expect(r.asked[0].req.tools ?? []).toEqual([]);
    expect(r.asked[0].req.think).toBe(false);
    expect(r.recalls).toBe(0);
    expect(r.sent).not.toMatch(/Grumbor|X-ray|blue skin/);
    expect(r.sent).toContain('main2 is a woman in place of a man');
    expect(r.done.message.text).toBe(`\`\`\`prompt\n${GOOD}\n\`\`\``);
    expect(r.done.message.meta).toMatchObject({ level: 'normal', verified: true, wrotePrompt: true });
    expect(r.evs.some((e) => e.type === 'error')).toBe(false);
  });
  it('a broken mark is sent back once, with what is wrong', async () => {
    const r = await turn(FIX, (n) => (n === 1 ? GOOD.replace('nice day<d>', 'nice day') : GOOD), { skill: SINGLE });
    expect(r.asked).toHaveLength(2);
    expect(JSON.stringify(r.asked[1].req.messages.at(-1))).toMatch(/spoken line needs <d>/);
    expect(r.done.message.meta?.verified).toBe(true);
  });
  it('wrong twice: the last try is on the stronger model, and what stays wrong is said', async () => {
    const r = await turn(FIX, () => GOOD.replace('nice day<d>', 'nice day'), { skill: SINGLE });
    expect(r.asked.map((a) => a.model)).toEqual(['p/normal', 'p/normal', 'p/hard']);
    expect(r.done.message.meta?.verified).toBe(false);
  });
  it('works without a skill too, and on a follow-up of a prompt written here', async () => {
    expect((await turn(FIX, () => GOOD)).asked.map((a) => a.model)).toEqual(['p/normal']);
    const history: ChatTurnMessage[] = [
      { id: 'u1', role: 'user', text: 'write it', createdAt: at },
      { id: 'a1', role: 'assistant', text: `\`\`\`prompt\n${GOOD}\n\`\`\``, createdAt: at },
    ];
    const r = await turn('make her scarf green instead of red and let him walk slower', () => GOOD, { skill: SINGLE, history });
    expect(r.asked.map((a) => a.model)).toEqual(['p/normal']);
    expect(r.sent).toContain('a woman with a red scarf');
  });
  it('a question in a chat with a prompt skill stays a normal turn', async () => {
    const r = await turn('What does main2 mean?', () => 'The second person.', { skill: SINGLE });
    expect(r.done.message.meta?.wrotePrompt).toBeUndefined();
  });
  it('an ordinary message without a prompt skill stays a normal turn', async () => {
    const r = await turn('Tell me something about bees and why they matter for the garden', () => 'Bees pollinate.');
    expect(r.done.message.meta?.wrotePrompt).toBeUndefined();
  });
});
