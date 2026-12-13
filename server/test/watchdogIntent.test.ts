import { describe, expect, it } from 'vitest';
import type { Chat, ChatEvent, ChatModelSettings, ChatTurnMessage } from '@hivemind/shared';
import { chatAgentTurn, claimsMadeWork, intentsOf, promisesMoreWork, wantsToolWork, type AgentTool, type ChatAgentDeps } from '../src/agent/chatAgent.js';
import { DEFAULT_CHAT_MODEL_SETTINGS } from '../src/agent/chatModelSettings.js';

const SETTINGS: ChatModelSettings = {
  ...DEFAULT_CHAT_MODEL_SETTINGS,
  locked: { easy: 'p/easy', normal: 'p/normal', hard: 'p/hard' },
  unlocked: { easy: 'p/easy', normal: 'p/normal', hard: 'p/hard' },
  planner: { locked: 'p/plan', unlocked: 'p/plan' },
  // These tests count the model calls; the R82 supervisor has its own tests (r82.test.ts).
  supervisor: { ...DEFAULT_CHAT_MODEL_SETTINGS.supervisor!, enabled: false },
};
const now = new Date().toISOString();
const chat = (preset = 'agent'): Chat => ({ id: 'c1', title: 'T', lock: 'locked', preset, attachments: [], artifacts: [], createdAt: now, updatedAt: now });
const msg = (text: string): ChatTurnMessage => ({ id: `m-${Math.random()}`, role: 'user', text, createdAt: now });

// The real answer of 2026-12-11 (shortened): a good explanation that the watchdog took for "made files without a tool".
const LORA_ANSWER = `A LoRA (Low-Rank Adaptation) is a small add-on file for a picture model. Instead of training the whole model, only two small matrices per layer are trained, so the file is 10-200 MB instead of 6 GB.

How it is made: you collect 20-50 pictures of a character or style, tag them, and train for a few thousand steps. The LoRA was created from those pictures and has been saved as a .safetensors file.

How it is used: ComfyUI loads it next to a checkpoint with a strength of about 0.6-1.0, and the trigger words go in the prompt. ✅ Small, ✅ fast to train, ✅ easy to mix.

Next, I'll show how strength changes the result:`;

const tools = (log: string[]): AgentTool[] => [
  { def: { type: 'function', function: { name: 'create_project', parameters: { type: 'object', properties: {} } } }, label: () => 'Creating project', run: async (a) => (log.push(`create ${String(a.name)}`), { text: 'Created' }) },
  { def: { type: 'function', function: { name: 'list_projects', parameters: { type: 'object', properties: {} } } }, label: () => 'Listing projects', run: async () => (log.push('list'), { text: 'Gengar site, Mew site' }) },
];

function models(plan: string, answers: string[]) {
  const reqs: string[] = [];
  const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req) {
    const sys = String(req.messages[0]?.content ?? '');
    let text: string;
    if (sys.startsWith('You plan ONE turn')) text = plan;
    else if (sys.startsWith("You check an assistant's answer")) text = '{"ok":true,"problems":[]}';
    else {
      reqs.push(modelId);
      text = answers.length > 1 ? answers.shift()! : answers[0];
    }
    yield { type: 'token', text };
    yield { type: 'done' };
  };
  return { stream, reqs };
}
async function run(text: string, d: ChatAgentDeps, c = chat()): Promise<ChatEvent[]> {
  const out: ChatEvent[] = [];
  for await (const ev of chatAgentTurn({ ownerId: 'u1', chat: c, history: [], message: msg(text), attachments: [], signal: new AbortController().signal }, d)) out.push(ev);
  return out;
}

describe('watchdog nudges only for real build/picture work (fix list 28/34/37)', () => {
  it('the LoRA explanation looks like a claim to the old detectors, but a question is not tool work', () => {
    expect(claimsMadeWork(LORA_ANSWER)).toBe(true);
    expect(promisesMoreWork(LORA_ANSWER)).toBe(true);
    expect(wantsToolWork({ action: 'answer', intents: intentsOf('Explain how LoRAs work') }, 'Explain how LoRAs work')).toBe(false);
    expect(wantsToolWork({ action: 'answer', intents: ['answer', 'search'] }, 'what is new in ComfyUI?')).toBe(false);
    // A confirmation or a plain order carries on work: still watched.
    expect(wantsToolWork({ action: 'answer', intents: ['answer'] }, 'yes')).toBe(true);
    const list = 'what is Comfy, list the models and everything we made with it';
    expect(intentsOf(list)).toContain('list');
    expect(wantsToolWork({ action: 'answer', intents: ['list', 'project'] }, list)).toBe(false);
    expect(wantsToolWork({ action: 'answer', intents: ['memory'] }, 'from now on we call ComfyUI Comfy')).toBe(false);
  });
  it('a picture or build request still is', () => {
    expect(wantsToolWork({ action: 'answer', intents: intentsOf('make 4 pictures of Gengar') })).toBe(true);
    expect(wantsToolWork({ action: 'answer', intents: ['project'] })).toBe(true);
    expect(wantsToolWork({ action: 'images', intents: ['answer'] })).toBe(true);
    expect(wantsToolWork({ action: 'answer' })).toBe(true);
    expect(promisesMoreWork('Now making 4 pictures…')).toBe(true);
  });
  it('a plain answer to a question is never sent back to "do it for real" (no project appears)', async () => {
    const log: string[] = [];
    const m = models('{"level":"normal","action":"answer","intents":["answer"]}', [LORA_ANSWER, '[create_project]']);
    const evs = await run('Explain how LoRAs work', { settings: () => SETTINGS, stream: m.stream, tools: () => tools(log) });
    expect(evs.some((e) => e.type === 'redo')).toBe(false);
    expect(evs.some((e) => e.type === 'watch' && /told it to do it now|without using a tool/.test(e.note))).toBe(false);
    expect(log).toEqual([]);
    expect(m.reqs).toHaveLength(1);
  });
  it('"Now making 4 pictures…" with nothing run is still caught on a picture request', async () => {
    const m = models('{"level":"normal","action":"answer","intents":["pictures"]}', ['Now making 4 pictures…', 'Done: nothing more to do.']);
    const evs = await run('make 4 pictures of Gengar for my site and check them', { settings: () => SETTINGS, stream: m.stream, tools: () => tools([]) });
    expect(evs.some((e) => e.type === 'watch' && /told it to do it now/.test(e.note))).toBe(true);
  });
});

describe('answers and lists use read-only tools (fix list 27/33/37)', () => {
  it('a knowledge question or a list gets no build, picture or (unasked) search tools', async () => {
    const { answerOnlyTools } = await import('../src/agent/chatAgent.js');
    const q = answerOnlyTools({ action: 'answer', intents: ['answer'] }, 'Explain how LoRAs work')!;
    expect(q('create_project')).toBe(false);
    expect(q('make_pictures')).toBe(false);
    expect(q('search_web')).toBe(false);
    expect(q('list_projects')).toBe(true);
    const text = 'what is Comfy, list the models and everything we made with it';
    const l = answerOnlyTools({ action: 'answer', intents: intentsOf(text) }, text)!;
    expect(l('list_image_models')).toBe(true);
    expect(l('lora_info')).toBe(false);
    expect(l('create_project')).toBe(false);
    expect(answerOnlyTools({ action: 'answer', intents: ['answer', 'search'] }, 'latest ComfyUI news?')!('search_web')).toBe(true);
    expect(answerOnlyTools({ action: 'answer', intents: ['project'] }, 'build a Gengar site')).toBeUndefined();
  });
  it('the list question calls list_projects once and never sees create_project', async () => {
    const log: string[] = [];
    const seen: string[][] = [];
    let n = 0;
    const stream: ChatAgentDeps['stream'] = async function* (_o, _m, req) {
      const sys = String(req.messages[0]?.content ?? '');
      if (sys.startsWith('You plan ONE turn')) {
        yield { type: 'token', text: '{"level":"normal","action":"answer","intents":["answer","project"]}' };
      } else if (sys.startsWith("You check an assistant's answer")) yield { type: 'token', text: '{"ok":true,"problems":[]}' };
      else {
        seen.push((req.tools ?? []).map((t) => t.function.name));
        if (n++ === 0) yield { type: 'tool_call', index: 0, id: 'a', name: 'list_projects', arguments: '{}' };
        else yield { type: 'token', text: 'Projects: Gengar site, Mew site.' };
      }
      yield { type: 'done' };
    };
    await run('give me a list of our projects', { settings: () => SETTINGS, stream, tools: () => tools(log) });
    expect(log).toEqual(['list']);
    expect(seen[0]).toContain('list_projects');
    expect(seen[0]).not.toContain('create_project');
    expect(seen[0]).not.toContain('todo');
  });
});

describe('a new message is the new intent (fix list 29)', () => {
  it('an answer stopped by a new message tells the model its old task is dropped', async () => {
    const sent: string[] = [];
    const stream: ChatAgentDeps['stream'] = async function* (_o, _m, req) {
      const sys = String(req.messages[0]?.content ?? '');
      if (sys.startsWith('You plan ONE turn')) yield { type: 'token', text: '{"level":"easy","action":"answer","intents":["memory"]}' };
      else if (sys.startsWith("You check an assistant's answer")) yield { type: 'token', text: '{"ok":true,"problems":[]}' };
      else {
        sent.push(req.messages.map((x) => String(x.content)).join('\n'));
        yield { type: 'token', text: 'Saved: ComfyUI is Comfy from now on.' };
      }
      yield { type: 'done' };
    };
    const history: ChatTurnMessage[] = [
      { id: 'u0', role: 'user', text: 'make 4 Nidoking pictures', createdAt: now },
      { id: 'a0', role: 'assistant', text: 'Making the Nidoking pictures', createdAt: now, meta: { userStopped: true } },
    ];
    const out: ChatEvent[] = [];
    for await (const ev of chatAgentTurn({ ownerId: 'u1', chat: chat(), history, message: msg('from now on we call ComfyUI Comfy'), attachments: [], signal: new AbortController().signal }, { settings: () => SETTINGS, stream })) out.push(ev);
    expect(sent[0]).toMatch(/stopped by the user; its unfinished task is dropped/);
  });
  it('nothing running: nothing to stop', async () => {
    const { stopRunningTurn } = await import('../src/api/chats.js');
    expect(await stopRunningTurn('no-such-chat')).toBe(false);
  });
});

describe('Auto level for small messages (fix list 30)', () => {
  const auto = [{ kind: 'mode' as const, id: 'auto', name: 'Auto' }];
  const level = async (text: string, plan: string) => {
    const m = models(plan, ['ok']);
    const out: ChatEvent[] = [];
    for await (const ev of chatAgentTurn({ ownerId: 'u1', chat: chat(), history: [], message: msg(text), attachments: auto, signal: new AbortController().signal }, { settings: () => SETTINGS, stream: m.stream, tools: () => tools([]) })) out.push(ev);
    return (out.find((e) => e.type === 'model') as Extract<ChatEvent, { type: 'model' }>).level;
  };
  it('a memory note, a question or a list is easy; a clear tool job is normal; code is hard', async () => {
    expect(await level('From now on we call ComfyUI Comfy', '{"level":"hard","action":"answer","intents":["memory"]}')).toBe('easy');
    expect(await level('Explain how LoRAs work', '{"level":"normal","action":"answer","intents":["answer"]}')).toBe('easy');
    expect(await level('give me a list of our projects', '{"level":"normal","action":"answer","intents":["list"]}')).toBe('easy');
    expect(await level('download a Gengar LoRA and make a picture with it', '{"level":"hard","action":"answer","intents":["picture"]}')).toBe('normal');
    expect(await level('fix the bug in the menu script', '{"level":"normal","action":"answer","intents":["code"]}')).toBe('hard');
  });
});

describe('the shown step count is the plan, not the budget (fix list 26/26b)', () => {
  it('step N of the to-do list, else of the planner steps, else just the step', async () => {
    const { shownStep, stepBudget } = await import('../src/agent/chatAgent.js');
    expect(shownStep(8, [{ status: 'done' }, { status: 'done' }, { status: 'open' }, { status: 'open' }], 0)).toEqual({ step: 3, maxSteps: 4 });
    expect(shownStep(2, [], 5)).toEqual({ step: 2, maxSteps: 5 });
    expect(shownStep(8, [], 0)).toEqual({ step: 8 });
    expect(shownStep(8, [], 0)).not.toHaveProperty('maxSteps');
    // Budget: open steps with room each plus a margin, never past the safety cap; more steps extend it.
    expect(stepBudget(1, 3, 150)).toBeLessThan(30);
    expect(stepBudget(5, 5, 150)).toBeGreaterThan(stepBudget(5, 3, 150));
    expect(stepBudget(1, 100, 150)).toBe(150);
  });
});

describe('Chat mode does not start projects or pictures by itself (fix list 36)', () => {
  it('create_project and make_pictures only when the message asks for them', async () => {
    const { chatPresetTools, chatPresetAllowsPictures } = await import('../src/agent/chatAgent.js');
    const ask = chatPresetTools('chat', 'what is Comfy, list the models and everything we made with it')!;
    expect(ask('create_project')).toBe(false);
    expect(ask('make_pictures')).toBe(false);
    expect(ask('list_projects')).toBe(true);
    expect(chatPresetTools('chat', 'build a website for my Gengar pictures')!('create_project')).toBe(true);
    expect(chatPresetTools('chat', 'make 2 pictures of Gengar')!('make_pictures')).toBe(true);
    expect(chatPresetTools('agent', 'anything')).toBeUndefined();
    expect(chatPresetAllowsPictures('chat', 'tell me about Gengar')).toBe(false);
    expect(chatPresetAllowsPictures('agent', 'tell me about Gengar')).toBe(true);
  });
  it('a Chat chat whose planner guesses "images" answers instead', async () => {
    const m = models('{"level":"normal","action":"images","count":4,"intents":["answer"]}', ['Gengar is a ghost Pokémon.']);
    const evs = await run('tell me about Gengar', { settings: () => SETTINGS, stream: m.stream, makeImages: async () => undefined }, chat('chat'));
    expect(evs.some((e) => e.type === 'tool' && /Making/.test(e.name))).toBe(false);
  });
});
