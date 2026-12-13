import { describe, expect, it } from 'vitest';
import type { Chat, ChatAttachment, ChatEvent, ChatTurnMessage, ChatModelSettings } from '@hivemind/shared';
import type { ChatRequest, StreamChunk } from '../src/providers/types.js';
import { chatAgentTurn, type AgentTool, type ChatAgentDeps } from '../src/agent/chatAgent.js';
import { DEFAULT_CHAT_MODEL_SETTINGS } from '../src/agent/chatModelSettings.js';
import { eitherOr, modelChoiceNames, nameModels, writtenChoices } from '../src/agent/writtenChoices.js';

// R70: a question the model WROTE with options becomes buttons; the stuck prompt uses the same buttons; a "switch
// to a different model" option names the real models.

const SETTINGS: ChatModelSettings = {
  ...DEFAULT_CHAT_MODEL_SETTINGS,
  locked: { easy: 'p/easy', normal: 'p/normal', hard: 'p/hard' },
  unlocked: { easy: 'p/uneasy', normal: 'p/unnormal', hard: 'p/unhard' },
  pictureReader: { locked: 'p/eye', unlocked: 'p/eye' },
  pictureChecker: { locked: 'p/eye', unlocked: 'p/eye' },
  planner: { locked: 'p/plan', unlocked: 'p/unplan' },
};
const NORMAL: ChatAttachment[] = [{ kind: 'mode', id: 'normal', name: 'Normal' }];
const now = new Date().toISOString();
const chat: Chat = { id: 'c70', title: 'Test', lock: 'locked', preset: 'agent', attachments: [], artifacts: [], createdAt: now, updatedAt: now };
const msg = (role: ChatTurnMessage['role'], text: string): ChatTurnMessage => ({ id: `m-${Math.random()}`, role, text, createdAt: now });

/** The 4B stand-in: it never calls ask_user, it writes its question and options as text. */
function smallModel(answer: string) {
  const stream: ChatAgentDeps['stream'] = async function* (_o, _id, req) {
    const sys = String(req.messages[0]?.content ?? '');
    const text = sys.startsWith('You plan ONE turn') ? '{"level":"normal","action":"answer","why":"test"}' : sys.startsWith("You check an assistant's answer") ? '{"ok":true,"problems":[]}' : answer;
    for (const part of text.match(/.{1,9}/gs) ?? []) yield { type: 'token', text: part } as StreamChunk;
    yield { type: 'done', inputTokens: 40, outputTokens: 20, genMs: 500 };
  };
  return stream;
}
async function turn(text: string, d: Partial<ChatAgentDeps>): Promise<ChatEvent[]> {
  const out: ChatEvent[] = [];
  for await (const ev of chatAgentTurn({ ownerId: 'u1', chat, history: [], message: msg('user', text), attachments: NORMAL, signal: new AbortController().signal }, { settings: () => SETTINGS, stream: smallModel('hi'), ...d })) out.push(ev);
  return out;
}
const done = (evs: ChatEvent[]) => evs.find((e) => e.type === 'done') as Extract<ChatEvent, { type: 'done' }>;
const ask = (evs: ChatEvent[]) => evs.filter((e) => e.type === 'ask').at(-1) as Extract<ChatEvent, { type: 'ask' }> | undefined;

const SEEN = `The picture came out blurry again.

Options for the next generation:
1. Try again with the same model but more steps
2. Switch to a different model (list_image_models shows options)
3. Use a reference picture of the character

Which approach do you prefer?`;

describe('R70 — written options become buttons', () => {
  it('the answer seen on 2026-12-12: a numbered list + "Which approach do you prefer?"', () => {
    expect(writtenChoices(SEEN)).toEqual({
      question: 'Which approach do you prefer?',
      options: ['Try again with the same model but more steps', 'Switch to a different model (list_image_models shows options)', 'Use a reference picture of the character'],
    });
  });
  it('a question first, then a bulleted or lettered list', () => {
    expect(writtenChoices('Done with the menu.\n\nWhich colour should the header be?\n- **Dark blue**\n- Green\n- Keep it white')?.options).toEqual(['Dark blue', 'Green', 'Keep it white']);
    expect(writtenChoices('How should I go on?\nA) Keep going\nB) Stop here')?.options).toEqual(['Keep going', 'Stop here']);
    expect(writtenChoices('Which one?\n\n1. One\n\n2. Two')?.options).toEqual(['One', 'Two']);
  });
  it('"A or B?" at the end', () => {
    expect(eitherOr('Do you want anime or realistic?')).toEqual(['Anime', 'Realistic']);
    expect(eitherOr('Should I retry with the same model or switch to another one?')).toEqual(['Retry with the same model', 'Switch to another one']);
    expect(eitherOr('Do you prefer pixel art, cartoon or 3D?')).toEqual(['Pixel art', 'Cartoon', '3D']);
    expect(writtenChoices('I made 4 pictures. Do you want anime or realistic?')).toEqual({ question: 'I made 4 pictures. Do you want anime or realistic?', options: ['Anime', 'Realistic'] });
  });
  it('not a choice: a list in the middle, steps without a question, a plain yes/no question, "let me know"', () => {
    expect(writtenChoices('Steps:\n1. Install\n2. Run\n\nThat is all, it works now.')).toBeUndefined();
    expect(writtenChoices('What I changed:\n- the menu\n- the footer')).toBeUndefined();
    expect(writtenChoices('Shall I also fix the footer?')).toBeUndefined();
    expect(writtenChoices('1. a\n2. b\n3. c\n4. d\n5. e\nWhich one?')).toBeUndefined();
    expect(writtenChoices('Here:\n- a\n- b\nLet me know which one?')).toBeUndefined();
    expect(writtenChoices('Is it the way the site loads its scripts or is something else broken in the menu code?')).toBeUndefined();
  });
  it('a long option is cut for the button (the full text stays in the answer)', () => {
    const long = `Which?\n1. ${'very long option text '.repeat(12)}\n2. Short`;
    const o = writtenChoices(long)!.options;
    expect(o[0].length).toBeLessThanOrEqual(140);
    // Never ends in "…": the chat would open a text box instead of sending it.
    expect(o[0].endsWith('…')).toBe(false);
  });
  it('"a different model" names the real models it would pick', () => {
    expect(modelChoiceNames({ fitting: ['waiIllustriousSDXL_v150.safetensors', 'waiNSFWIllustrious_v140.safetensors', 'epicrealismXL_v10.safetensors'] })).toEqual(['waiIllustriousSDXL (anime)', 'epicrealismXL (realistic)']);
    expect(modelChoiceNames({ installed: ['sdxl/epicrealismXL_v10.safetensors', 'x_inpaint.safetensors'], used: ['epicrealismXL_v10.safetensors'] })).toEqual([]);
    expect(nameModels('Switch to a different model (list_image_models shows options)', ['waiIllustrious (anime)', 'epiCRealism (realistic)'])).toBe('Try another model: waiIllustrious (anime) / epiCRealism (realistic)');
    expect(nameModels('Use a reference picture', ['waiIllustrious (anime)'])).toBe('Use a reference picture');
  });
});

describe('R70 — in a chat turn (4B stand-in that writes options as text)', () => {
  it('the written question gets buttons (ask event + saved on the message), the answer text stays as written', async () => {
    const evs = await turn('the picture is blurry, what now?', {
      stream: smallModel(SEEN),
      imageModels: async () => ({ checkpoints: ['waiIllustriousSDXL_v150.safetensors', 'epicrealismXL_v10.safetensors', 'x_inpaint.safetensors'], loras: [] }),
    });
    const buttons = ['Try again with the same model but more steps', 'Try another model: waiIllustriousSDXL (anime) / epicrealismXL (realistic)', 'Use a reference picture of the character'];
    expect(ask(evs)).toMatchObject({ question: '', buttons });
    expect(done(evs).message.meta).toMatchObject({ buttons });
    expect(done(evs).message.text).toContain('Which approach do you prefer?');
    expect(done(evs).message.text).toContain('Try again with the same model');
  });
  it('a plain answer without a choice gets no buttons', async () => {
    const evs = await turn('what is a mew?', { stream: smallModel('Mew is a Psychic-type Pokémon.') });
    expect(ask(evs)).toBeUndefined();
    expect(done(evs).message.meta?.buttons).toBeUndefined();
  });
  it('ask_user still wins: its own buttons, not the written ones', async () => {
    const stream: ChatAgentDeps['stream'] = async function* (_o, id, req) {
      if (id === 'p/plan') yield { type: 'token', text: '{"level":"normal","action":"answer"}' };
      else if (req.tools?.length) yield { type: 'tool_call', index: 0, id: 'a1', name: 'ask_user', arguments: '{"question":"Pixel art or cartoon?","options":["Pixel art","Cartoon"]}' };
      yield { type: 'done' };
    };
    const one: AgentTool[] = [{ def: { type: 'function', function: { name: 'list_files', parameters: { type: 'object', properties: {} } } }, label: () => 'Looking', run: async () => ({ text: '' }) }];
    const evs = await turn('fix the menu of my site', { stream, tools: () => one });
    expect(done(evs).message.meta).toMatchObject({ buttons: ['Pixel art', 'Cartoon'] });
  });
  it('stuck: the prompt asks for the options as a short list (they become the buttons), and the buttons are those options', async () => {
    const reqs: ChatRequest[] = [];
    const stream: ChatAgentDeps['stream'] = async function* (_o, id, req) {
      reqs.push(req);
      if (id === 'p/plan') yield { type: 'token', text: '{"level":"normal","action":"answer"}' };
      else if (req.tools?.length) yield { type: 'tool_call', index: 0, id: `c${reqs.length}`, name: 'write_file', arguments: `{"path":"a${reqs.length}.html"}` };
      else yield { type: 'token', text: 'Writing index.html failed 3 times (disk full).\n\n1. Free disk space and try again\n2. Write it to another project\n\nHow should I go on?' };
      yield { type: 'done' };
    };
    const broken: AgentTool[] = [{ def: { type: 'function', function: { name: 'write_file', parameters: { type: 'object', properties: {} } } }, label: () => 'Writing', run: async () => { throw new Error('disk full'); } }];
    const evs = await turn('build a site', { stream, tools: () => broken });
    const last = String(reqs.at(-1)!.messages.at(-1)!.content);
    expect(last).toMatch(/no progress in your last 3 steps|Your last 3 tool calls went wrong/);
    expect(last).not.toMatch(/2-3 numbered options\)/);
    const meta = done(evs).message.meta!;
    expect(meta.stuck).toBe(true);
    if (meta.stuckPlan) {
      // A stuck plan has its own buttons: the model was told not to list options.
      expect(last).toMatch(/Do NOT list options/);
      expect(meta.buttons).toEqual(meta.stuckPlan.options.map((o: { label: string }) => o.label));
    } else {
      expect(last).toMatch(/they become buttons/);
      expect(meta.buttons).toEqual(['Free disk space and try again', 'Write it to another project']);
    }
  });
});
