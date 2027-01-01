import { describe, expect, it } from 'vitest';
import type { Chat, ChatAttachment, ChatEvent, ChatModelSettings, ChatTurnMessage } from '@hivemind/shared';
import type { ChatRequest, StreamChunk } from '../src/providers/types.js';
import { intentsOf, intentNote, creativeAsk, gpuChoice, planLine, progressLine, stuckChoices, agentHistory, promisesMoreWork, buttonText, confirmedTasks, guardJobWrites, jobGroups, looksDictated, taskFiles, falseFileClaims, guardCreature, verdictText, imageModelList, NO_TOOLS, contextFor, parseVerdict, pictureStyle, stripToolNote, chatAgentTurn, compactSteps, foldSystem, countIn, heuristicPlan, picturesForWork, onlyComplexity, needsHardWork, continueFrom, picturesMadeIn, saysNoPictures, ticking, type AgentTool, promptBlocks, resolvePromptVars, ThinkSplitter, isCodingTask, maxLevel, strongerModel, claimsUntakenAction, type ChatAgentDeps, type LoopChecker, type ProgressStore, type TurnContext, type TurnProgress } from '../src/agent/chatAgent.js';
import { HISTORY_FLOOR } from '../src/agent/longChat.js';
import { NO_TOOLS_INFO } from '../src/agent/noTools.js';
import { TodoList } from '../src/agent/todo.js';
import { RESTART_STOP, turnUnfinished } from '@hivemind/shared';
import { DEFAULT_CHAT_MODEL_SETTINGS } from '../src/agent/chatModelSettings.js';
// R44: a chat without a level pick is on Auto now. These tests were written for the old default (Normal) and test other
// things, so they pin Normal the way the user would with the level button.
const NORMAL: ChatAttachment[] = [{ kind: 'mode', id: 'normal', name: 'Normal' }];

const SETTINGS: ChatModelSettings = {
  ...DEFAULT_CHAT_MODEL_SETTINGS,
  locked: { easy: 'p/easy', normal: 'p/normal', hard: 'p/hard' },
  unlocked: { easy: 'p/uneasy', normal: 'p/unnormal', hard: 'p/unhard' },
  pictureReader: { locked: 'p/eye', unlocked: 'p/eye' },
  pictureChecker: { locked: 'p/eye', unlocked: 'p/eye' },
  planner: { locked: 'p/plan', unlocked: 'p/unplan' },
  // These tests count the model calls; the R82 supervisor has its own tests (r82.test.ts).
  supervisor: { ...DEFAULT_CHAT_MODEL_SETTINGS.supervisor!, enabled: false },
};

function chat(lock: Chat['lock'] = 'locked'): Chat {
  const now = new Date().toISOString();
  return { id: 'c1', title: 'Test', lock, preset: 'agent', attachments: [], artifacts: [], createdAt: now, updatedAt: now };
}
const msg = (role: ChatTurnMessage['role'], text: string, images?: string[]): ChatTurnMessage => ({ id: `m-${Math.random()}`, role, text, createdAt: new Date().toISOString(), ...(images && { images }) });

/**
 * A fake set of models: the planner/checker answer from `plan`/`verify` (the last verify repeats), every other model
 * streams `answers` in order (the last one repeats). Records every request.
 */
function fakeModels(o: { plan?: string; verify?: string[]; answers?: string[]; eye?: string } = {}) {
  const reqs: { modelId: string; req: ChatRequest }[] = [];
  const verify = [...(o.verify ?? [])];
  const answers = [...(o.answers ?? ['hello'])];
  const stream: ChatAgentDeps['stream'] = async function* (_ownerId, modelId, req) {
    reqs.push({ modelId, req });
    const sys = String(req.messages[0]?.content ?? '');
    let text: string;
    if (sys.startsWith('You plan ONE turn')) text = o.plan ?? '{"level":"normal","action":"answer","why":"test"}';
    else if (sys.startsWith("You check an assistant's answer")) text = verify.length > 1 ? verify.shift()! : verify[0] ?? '{"ok":true,"problems":[]}';
    else if (modelId === 'p/eye') text = o.eye ?? 'a man in a red cap';
    else text = answers.length > 1 ? answers.shift()! : answers[0];
    for (const part of text.match(/.{1,7}/gs) ?? []) yield { type: 'token', text: part } as StreamChunk;
    yield { type: 'done', inputTokens: 50, outputTokens: 20, genMs: 1000 };
  };
  return { stream, reqs };
}

/** A real answer call (not the skill check, which uses the same model). */
const isAnswer = (r: { modelId: string; req: ChatRequest }, id: string) => r.modelId === id && !String(r.req.messages[0]?.content ?? '').startsWith("You check an assistant's answer");

const SKILL: TurnContext = { skills: [{ name: 'sfw', text: 'Start the prompt with ${main=description}. Refer to ${main} after.' }], notes: [] };

function deps(over: Partial<ChatAgentDeps> = {}): ChatAgentDeps {
  return { settings: () => SETTINGS, stream: fakeModels().stream, ...over };
}

async function collect(input: Parameters<typeof chatAgentTurn>[0], d: ChatAgentDeps): Promise<ChatEvent[]> {
  const out: ChatEvent[] = [];
  for await (const ev of chatAgentTurn(input, d)) out.push(ev);
  return out;
}
const turn = (text: string, d: ChatAgentDeps, o: { c?: Chat; attachments?: ChatAttachment[]; history?: ChatTurnMessage[]; images?: string[] } = {}) =>
  collect({ ownerId: 'u1', chat: o.c ?? chat(), history: o.history ?? [], message: msg('user', text, o.images), attachments: o.attachments ?? NORMAL, signal: new AbortController().signal }, d);
const done = (evs: ChatEvent[]) => evs.find((e) => e.type === 'done') as Extract<ChatEvent, { type: 'done' }>;

describe('chat agent — helpers', () => {
  it('counts what the user asks for, typos included', () => {
    expect(countIn('give me 5 diffent postion of him')).toBe(5);
    expect(countIn('make three pictures')).toBe(3);
    expect(countIn('make an image')).toBeUndefined();
  });
  it('sees a picture request', () => {
    expect(heuristicPlan('o make image of it make sure its save for work', false).action).toBe('images');
    expect(heuristicPlan('write me a prompt', true).action).toBe('answer');
    expect(heuristicPlan('hi', false).level).toBe('easy');
  });
  it('resolves character variables for the picture model', () => {
    expect(resolvePromptVars("${main=man kneeling}, ${main2=slim woman}, ${main} smiles at ${main2}, ${main2}'s hat")).toBe("man kneeling, slim woman, man kneeling smiles at slim woman, slim woman's hat");
  });
  it('finds ```prompt blocks', () => {
    expect(promptBlocks('a\n```prompt\none\n```\nb\n```prompt\ntwo\n```')).toEqual(['one', 'two']);
    expect(promptBlocks('```\nplain\n```')).toEqual(['plain']);
  });
});

describe('chat agent — planning and models', () => {
  it('one main model per chat: the mode picks it, not the planner (no jumping between models)', async () => {
    const m = fakeModels({ plan: '{"level":"easy","action":"answer","why":"tiny edit"}' });
    const evs = await turn('only change the hair to blond', deps({ stream: m.stream }));
    expect(evs.find((e) => e.type === 'model')).toMatchObject({ model: 'p/normal', level: 'normal' });
    expect(m.reqs[0].modelId).toBe('p/plan');
    expect(done(evs).message.text).toBe('hello');
    const deep = await turn('refactor this', deps({ stream: fakeModels().stream }), { attachments: [{ kind: 'mode', id: 'deep', name: 'Deep thinking' }] });
    expect(deep.find((e) => e.type === 'model')).toMatchObject({ model: 'p/hard', level: 'hard' });
    const fast = await turn('hi', deps({ stream: fakeModels().stream }), { attachments: [{ kind: 'mode', id: 'fast', name: 'Fast' }] });
    expect(fast.find((e) => e.type === 'model')).toMatchObject({ model: 'p/easy' });
  });
  it('an unlocked chat uses the unlocked models', async () => {
    const m = fakeModels({ plan: '{"level":"easy","action":"answer"}' });
    const evs = await turn('hi', deps({ stream: m.stream }), { c: chat('unlocked') });
    expect(m.reqs[0].modelId).toBe('p/unplan');
    expect(evs.find((e) => e.type === 'model')).toMatchObject({ model: 'p/unnormal' });
  });
  it('a model attached with / wins (the last one when there are more)', async () => {
    const m = fakeModels();
    const evs = await turn('hi', deps({ stream: m.stream }), { attachments: [{ kind: 'model', id: 'x/one', name: 'one' }, { kind: 'model', id: 'x/two', name: 'two' }] });
    expect(evs.find((e) => e.type === 'model')).toMatchObject({ model: 'x/two' });
  });
  it('a model that is not there: another level’s model answers, and says so', async () => {
    const m = fakeModels();
    const said: string[] = [];
    const evs = await turn('hello there friend', deps({ stream: m.stream, available: async (_o, id) => id !== 'p/normal', problem: (t: string) => said.push(t) }));
    const ev = evs.find((e) => e.type === 'model') as Extract<ChatEvent, { type: 'model' }>;
    expect(ev.model).toBe('p/hard');
    expect(ev.reason).toMatch(/p\/normal isn't available, used p\/hard/);
    expect(said[0]).toMatch(/p\/normal was not available/);
  });
  it('only when no level model is there: the desk model', async () => {
    const m = fakeModels();
    const evs = await turn('hello there friend', deps({ stream: m.stream, available: async (_o, id) => id === 'p/plan' }));
    const ev = evs.find((e) => e.type === 'model') as Extract<ChatEvent, { type: 'model' }>;
    expect(ev.model).toBe('p/plan');
    expect(ev.reason).toMatch(/isn't available/);
  });
  it('a broken planner falls back to keywords', async () => {
    const m = fakeModels({ plan: 'not json', answers: ['```prompt\na cat\n```'] });
    const evs = await turn('make an image of a cat, cartoon style', deps({ stream: m.stream, makeImages: async () => undefined }));
    expect(evs.some((e) => e.type === 'tool' && /Making 1 picture/.test(e.name))).toBe(true);
  });
  it('"don\'t make image, only update the prompt" never makes pictures, even when the planner says so', async () => {
    expect(saysNoPictures('dont make image only update promp so he as blond hair')).toBe(true);
    expect(saysNoPictures('okey he need look at camera alway also dont make image yet')).toBe(true);
    expect(saysNoPictures('make 5 images of him')).toBe(false);
    expect(heuristicPlan('dont make image only update promp so he as blond hair', true).action).toBe('answer');
    let made = 0;
    const m = fakeModels({ plan: '{"level":"normal","action":"images","count":1}' });
    const evs = await turn('dont make image only update promp so he as blond hair', deps({ stream: m.stream, makeImages: async () => void made++ }));
    expect(made).toBe(0);
    expect(evs.some((e) => e.type === 'image')).toBe(false);
  });
  it('the planner sees the conversation and the pictures made in the chat', async () => {
    const m = fakeModels();
    const history = [msg('user', 'make 3 pictures of a gym'), { ...msg('assistant', 'Here they are', ['chats/c1/p1.png', 'chats/c1/p2.png', 'chats/c1/p3.png']) }];
    await turn('use all three in a website', deps({ stream: m.stream }), { history });
    const planReq = String(m.reqs[0].req.messages[1].content);
    expect(planReq).toMatch(/User: make 3 pictures of a gym/);
    expect(planReq).toMatch(/Pictures made earlier in this chat: 3/);
    const answerSys = String(m.reqs.find((r) => r.modelId === 'p/normal')!.req.messages[0].content);
    expect(answerSys).toMatch(/1\. p1\.png[\s\S]*3\. p3\.png/);
    expect(answerSys).toMatch(/You can DO things with your tools/);
  });
  it('asks back with buttons only when the planner asks', async () => {
    const m = fakeModels({ plan: '{"level":"normal","action":"ask","question":"Which room?","buttons":["Kitchen","Bedroom"]}' });
    const evs = await turn('turn on the light', deps({ stream: m.stream }));
    expect(evs.find((e) => e.type === 'ask')).toMatchObject({ question: 'Which room?', buttons: ['Kitchen', 'Bedroom'] });
    expect(done(evs).message.meta?.buttons).toEqual(['Kitchen', 'Bedroom']);
  });
  it('asks first when a messy request is unclear, even when it says "check" and "fix"', async () => {
    const m = fakeModels({ plan: '{"level":"hard","action":"ask","unclear":"what form facts means","question":"I understood: 1) fix the Fun Facts scrolling 2) make the game work. Right?","buttons":["Yes, do all of it"]}' });
    const evs = await turn('check because the game is working fix the form facts scrolling all the way down', deps({ stream: m.stream }));
    expect(evs.find((e) => e.type === 'ask')).toMatchObject({ buttons: ['Pick for me', 'Yes, do all of it'] });
    expect(evs.some((e) => e.type === 'watch' && e.note.startsWith('❓ Asking first'))).toBe(true);
  });
  it('runs separate problems as jobs at the same time and sums them up', async () => {
    const m = fakeModels({ plan: '{"level":"normal","action":"answer","tasks":["fix the menu scrolling","make the game work"]}', answers: ['fixed it'] });
    const evs = await turn('fix the scrolling and the game', deps({ stream: m.stream, tools: () => [] }));
    const jobs = evs.filter((e) => e.type === 'job') as Extract<ChatEvent, { type: 'job' }>[];
    expect(jobs.filter((j) => j.status === 'running').map((j) => j.id)).toEqual(['job1', 'job2']);
    expect(jobs.filter((j) => j.status === 'done')).toHaveLength(2);
    // Each job is its own turn with its own task, and no job plans again.
    expect(m.reqs.filter((r) => String(r.req.messages[0]?.content ?? '').startsWith('You plan ONE turn'))).toHaveLength(1);
    expect(m.reqs.some((r) => r.req.messages.some((x) => String(x.content).includes('Your job (2 of 2): make the game work')))).toBe(true);
    expect(done(evs).message.text).toContain('Job 1 — fix the menu scrolling');
  });

  const DICTATED =
    "Hey, we're gonna fix a few things first of all check because the game is working This is second thing the most important thing is if I click on form facts You can see that it's scrolling all the way down Fix the scrolling thing first and then update it and after that Make the game run these things at the same time That's separately";
  it('a dictated but clear message does not ask: it starts on the tasks at once', async () => {
    expect(looksDictated(DICTATED)).toBe(true);
    const m = fakeModels({ plan: '{"level":"normal","action":"answer","unclear":"","tasks":["fix the Fun Facts scrolling","make the game work"],"files":[["index.html"],["game.html","game.js"]]}', answers: ['fixed it'] });
    const evs = await turn(DICTATED, deps({ stream: m.stream, tools: () => [] }));
    expect(evs.some((e) => e.type === 'ask')).toBe(false);
    expect((evs.filter((e) => e.type === 'job' && e.status === 'running') as { id: string }[]).map((j) => j.id)).toEqual(['job1', 'job2']);
  });
  it('a dictated message with a genuinely unclear point asks, with the tasks in its own words', async () => {
    const m = fakeModels({ plan: '{"level":"hard","action":"answer","unclear":"what form facts means","tasks":["fix the Fun Facts scrolling","make the game work"],"files":[["index.html"],["game.html","game.js"]]}' });
    const evs = await turn(DICTATED, deps({ stream: m.stream, tools: () => [] }));
    const ask = evs.find((e) => e.type === 'ask') as Extract<ChatEvent, { type: 'ask' }>;
    expect(ask.question).toMatch(/1\. fix the Fun Facts scrolling\n2\. make the game work/);
    expect(ask.question).toMatch(/Open point: what form facts means/);
    expect(ask.question).not.toContain('first of all check because');
    expect(ask.buttons).toEqual(['Yes, do all of it', 'Only 1', 'Only 2']);
    expect(evs.some((e) => e.type === 'job')).toBe(false);
    const meta = done(evs).message.meta!;
    expect(meta.askedFor).toBe(DICTATED);
    expect(meta.askedTasks).toEqual(['fix the Fun Facts scrolling', 'make the game work']);
    expect(meta.askedFiles).toEqual([['index.html'], ['game.html', 'game.js']]);
  });

  const GENGAR =
    "Okay, I want you to make an image of a Gengar image and check it if you made it correctly. Check online what Gengar looks like and compare it and use ConfuY, make it 512 by 512 by using wai . And if you don't have a Lora, dowlaod a new Lora and put it in and make it";
  it('a clear many-step picture job (Gengar) never asks, runs on normal, and says its plan first', async () => {
    expect(picturesForWork(GENGAR)).toBe(true);
    expect(heuristicPlan(GENGAR, false)).toMatchObject({ level: 'normal', action: 'answer' });
    const m = fakeModels({
      plan: '{"level":"hard","action":"ask","unclear":"The request is complex and involves multiple external actions","question":"Is that right?","buttons":["Yes, go ahead"],"steps":["Find reference pictures of Gengar online","Find or download a Gengar LoRA for WAI","Make it in ComfyUI with WAI at 512x512","Check it against the references"],"why":"multi-step task"}',
      answers: ['Made it.'],
    });
    const dummy: AgentTool = { def: { type: 'function', function: { name: 'web_search', parameters: { type: 'object', properties: {} } } }, label: () => 'Searching', run: async () => ({ text: 'ok' }) };
    const evs = await turn(GENGAR, deps({ stream: m.stream, tools: () => [dummy] }), { attachments: [{ kind: 'mode', id: 'auto', name: 'Auto' }] });
    expect(evs.some((e) => e.type === 'ask')).toBe(false);
    const model = evs.find((e) => e.type === 'model') as Extract<ChatEvent, { type: 'model' }>;
    expect(model.level).toBe('normal');
    expect(model.model).toBe('p/normal');
    expect(model.reason).toMatch(/^Auto picked .*a clear job of tool steps/);
    expect(evs.some((e) => e.type === 'watch' && /Auto: normal, not hard/.test(e.note))).toBe(true);
    expect(evs.some((e) => e.type === 'say' && /^I'm going to: 1\) Find reference pictures of Gengar online 2\) Find or download a Gengar LoRA/.test(e.text))).toBe(true);
  });
  it('a truly vague message asks the open point with option buttons, never pasting the message back', async () => {
    const vague = 'make the thing better like we talked about but different';
    const m = fakeModels({ plan: '{"level":"normal","action":"ask","unclear":"which thing to change and what better means","question":"","buttons":["The homepage","The game"],"steps":["Change the part you mean","Show you the result"]}' });
    const evs = await turn(vague, deps({ stream: m.stream, tools: () => [] }));
    const ask = evs.find((e) => e.type === 'ask') as Extract<ChatEvent, { type: 'ask' }>;
    expect(ask.question).not.toContain(vague);
    expect(ask.question).toMatch(/1\. Change the part you mean/);
    expect(ask.question).toMatch(/which thing to change and what better means\?/);
    expect(ask.buttons).toEqual(['The homepage', 'The game', 'Pick for me', 'Yes, go ahead']);
  });
  it('"complex / several steps" is never a reason to ask; a concrete open point is', () => {
    expect(onlyComplexity('The request is complex and involves multiple external actions')).toBe(true);
    expect(onlyComplexity('the message looks dictated, long run-on sentences')).toBe(true);
    expect(onlyComplexity('Which AI models are installed and their Model test scores')).toBe(true);
    expect(onlyComplexity('which model you want: the installed one or the cloud one')).toBe(false);
    expect(onlyComplexity('what form facts means')).toBe(false);
    expect(onlyComplexity('several things, but which page is meant is not clear')).toBe(false);
    expect(onlyComplexity('')).toBe(false);
    expect(needsHardWork('refactor the login code')).toBe(true);
    expect(needsHardWork(GENGAR)).toBe(false);
  });
  it('the answer turn does not ask again and runs the confirmed tasks with the original message', async () => {
    const m = fakeModels({ plan: '{"level":"easy","action":"ask","unclear":"still messy","question":"Sure?","buttons":["Yes"]}', answers: ['fixed it'] });
    const original = msg('user', DICTATED);
    const question = { ...msg('assistant', 'Before I start… Is that right?'), meta: { buttons: ['Yes, do all of it', 'Only 1', 'Only 2'], askedFor: DICTATED, askedTasks: ['fix the Fun Facts scrolling', 'make the game work'], askedFiles: [['index.html'], ['game.html', 'game.js']] } };
    const all = await turn('Yes, do all of it', deps({ stream: m.stream, tools: () => [] }), { history: [original, question] });
    expect(all.some((e) => e.type === 'ask')).toBe(false);
    expect((all.filter((e) => e.type === 'job' && e.status === 'running') as { id: string }[]).map((j) => j.id)).toEqual(['job1', 'job2']);
    expect(m.reqs.some((r) => r.req.messages.some((x) => /Your job \(1 of 2\): fix the Fun Facts scrolling[\s\S]*game\.html \(job 2\)[\s\S]*form facts/.test(String(x.content))))).toBe(true);
    expect(m.reqs.some((r) => r.req.messages.some((x) => String(x.content).includes('Your job (2 of 2): make the game work')))).toBe(true);
    // The planner saw the original message with the answer.
    expect(String(m.reqs[0].req.messages[1].content)).toMatch(/form facts[\s\S]*the user answered: Yes, do all of it/);

    const m2 = fakeModels({ plan: '{"level":"hard","action":"answer"}', answers: ['fixed it'] });
    const only = await turn('Only 2', deps({ stream: m2.stream, tools: () => [] }), { history: [original, question] });
    expect(only.some((e) => e.type === 'ask')).toBe(false);
    expect(done(only).message.text).toContain('Job 1 — make the game work');
    expect(done(only).message.text).not.toContain('Fun Facts');
  });
  it('R201: a dropped GLB gives the 3D tool, whatever the words are', async () => {
    const old = process.env.BLENDER_BIN;
    process.env.BLENDER_BIN = process.execPath;
    try {
      const offered = async (name: string) => {
        const m = fakeModels({ plan: '{"level":"normal","action":"answer"}', answers: ['ok'] });
        const message = { ...msg('user', 'can you use this one'), meta: { files: [{ name, path: `chats/c1/files/${name}`, size: 3 }] } };
        await collect({ ownerId: 'u1', chat: chat(), history: [], message, attachments: NORMAL, signal: new AbortController().signal } as never, deps({ stream: m.stream, tools: () => [] }));
        return m.reqs.some((r) => JSON.stringify(r.req.tools ?? []).includes('make_3d_model'));
      };
      expect(await offered('nido.glb')).toBe(true);
      expect(await offered('notes.txt')).toBe(false);
    } finally {
      if (old === undefined) delete process.env.BLENDER_BIN;
      else process.env.BLENDER_BIN = old;
    }
  });
  it('R203: "create a 3D model, show me reference images" makes no pictures and no project of its own', async () => {
    const ask3d = 'Hey, I want you to create like a very fast dragon like 3D model in pretty much Blender. Fix that. Also show me some images of reference images that you think are correct that you find online.';
    const old = process.env.BLENDER_BIN;
    process.env.BLENDER_BIN = process.execPath;
    try {
      const tool = (name: string) => ({ def: { type: 'function' as const, function: { name, description: name, parameters: { type: 'object', properties: {} } } }, label: () => name, run: async () => ({ text: 'ok' }) });
      const offered = async (text: string) => {
        const m = fakeModels({ plan: '{"level":"hard","action":"answer","intents":["pictures"]}', answers: ['Here it is.', 'Here it is.', 'Here it is.'] });
        await turn(text, deps({ stream: m.stream, tools: () => ['make_pictures', 'create_project', 'write_file', 'find_references', 'web_search'].map(tool) as never }));
        return new Set(m.reqs.flatMap((r) => (r.req.tools ?? []).map((t: { function: { name: string } }) => t.function.name)));
      };
      const names = await offered(ask3d);
      expect(names.has('make_3d_model')).toBe(true);
      expect(names.has('find_references')).toBe(true);
      for (const n of ['make_pictures', 'create_project', 'write_file']) expect(names.has(n)).toBe(false);
    } finally {
      if (old === undefined) delete process.env.BLENDER_BIN;
      else process.env.BLENDER_BIN = old;
    }
  });

  it('R200: a confirmed 3D model stays one piece of work: no separate jobs that never see each other\'s pictures', async () => {
    const ask3d = 'Create a very fast dragon 3D model in Blender. Also show me some reference images.';
    const old = process.env.BLENDER_BIN;
    process.env.BLENDER_BIN = process.execPath;
    try {
      const m = fakeModels({ plan: '{"level":"hard","action":"answer"}', answers: ['which pictures are right?'] });
      const question = { ...msg('assistant', 'Is that right?'), meta: { buttons: ['Yes, do all of it'], askedFor: ask3d, askedTasks: ['find reference images', 'make the 3D model'], askedFiles: [[], []] } };
      const all = await turn('Yes, do all of it', deps({ stream: m.stream, tools: () => [] }), { history: [msg('user', ask3d), question] });
      expect(all.some((e) => e.type === 'job' && /^job\d/.test(e.id))).toBe(false);
      expect(m.reqs.some((r) => r.req.messages.some((x) => String(x.content).includes('Your job (1 of')))).toBe(false);
    } finally {
      if (old === undefined) delete process.env.BLENDER_BIN;
      else process.env.BLENDER_BIN = old;
    }
  });
  it('picks the confirmed tasks from the answer', () => {
    const t = ['a', 'b', 'c'];
    expect(confirmedTasks(t, 'Yes, do all of it')).toEqual([0, 1, 2]);
    expect(confirmedTasks(t, 'Only 2')).toEqual([1]);
    expect(confirmedTasks(t, 'only 1 and 3')).toEqual([0, 2]);
    expect(confirmedTasks(t, 'no, the game is fine, only fix the menu')).toBeUndefined();
  });
  it('a job may not write a file another job owns: a clear tool error', async () => {
    const wrote: string[] = [];
    const base: AgentTool[] = ['write_file', 'replace_in_file', 'read_file'].map((name) => ({ def: { type: 'function', function: { name, parameters: { type: 'object', properties: {} } } }, label: () => name, run: async (a) => (wrote.push(`${name} ${String(a.path)}`), { text: 'ok' }) }));
    const guarded = guardJobWrites(base, [{ job: 1, file: 'index.html' }]);
    const sig = new AbortController().signal;
    await expect(guarded[0].run({ project: 'p', path: './index.html', content: 'x' }, sig)).rejects.toThrow(/index\.html belongs to job 1/);
    await expect(guarded[1].run({ project: 'p', path: 'index.html', find: 'a', replace: 'b' }, sig)).rejects.toThrow(/may not write it/);
    await guarded[0].run({ project: 'p', path: 'game.js', content: 'x' }, sig);
    await guarded[2].run({ project: 'p', path: 'index.html' }, sig);
    expect(wrote).toEqual(['write_file game.js', 'read_file index.html']);
    expect(taskFiles('make the game work')).toEqual(['game.html', 'game.js']);
    expect(taskFiles('fix the Fun Facts scrolling')).toContain('index.html');
  });
  it('tasks that need the same file run one after another, the rest at the same time', async () => {
    expect(jobGroups([['index.html'], ['game.html', 'game.js'], ['index.html', 'style.css']])).toEqual([[0, 2], [1]]);
    expect(jobGroups([['js/game.js'], ['game.js']])).toEqual([[0, 1]]);
    // Two tasks on index.html: job 2 only starts once job 1 is done.
    const order: string[] = [];
    let open = 0;
    let most = 0;
    const stream: ChatAgentDeps['stream'] = async function* (_o, _modelId, req) {
      const sys = String(req.messages[0]?.content ?? '');
      const text = sys.startsWith('You plan ONE turn') ? '{"level":"normal","action":"answer","tasks":["fix the menu","fix the footer"],"files":[["index.html"],["index.html"]]}' : 'fixed';
      const job = req.messages.map((x) => String(x.content)).join(' ').match(/Your job \((\d) of 2\)/)?.[1];
      if (job && !order.includes(`start ${job}`)) order.push(`start ${job}`);
      open++;
      most = Math.max(most, open);
      await new Promise((r) => setTimeout(r, 10));
      yield { type: 'token', text } as StreamChunk;
      open--;
      yield { type: 'done' } as StreamChunk;
    };
    const evs = await turn('fix the menu and the footer', deps({ stream, tools: () => [] }));
    expect(evs.find((e) => e.type === 'job' && e.id === 'job2' && e.status === 'running')).toMatchObject({ detail: 'waits for job 1 (same files)' });
    expect(evs.some((e) => e.type === 'watch' && /Jobs 1 and 2 change the same files/.test(e.note))).toBe(true);
    expect(most).toBe(1);
    expect(order).toEqual(['start 1', 'start 2']);
  });
});

describe('chat agent — conversation, skills and checking', () => {
  it('sends the whole conversation so "change cat to dog" edits the last answer', async () => {
    const m = fakeModels({ answers: ['a dog on a sofa'] });
    await turn('change cat to dog', deps({ stream: m.stream }), { history: [msg('user', 'describe a cat on a sofa'), msg('assistant', 'a cat on a sofa')] });
    const req = m.reqs.find((r) => isAnswer(r, 'p/normal'))!.req;
    expect(req.messages.map((x) => x.role)).toEqual(['system', 'user', 'assistant', 'user']);
    expect(req.messages[2].content).toBe('a cat on a sofa');
  });
  it('puts attached skills in the system prompt as rules', async () => {
    const m = fakeModels({ answers: ['${main=man} waves'] });
    await turn('write a greeting', deps({ stream: m.stream, context: async () => SKILL }));
    const sys = String(m.reqs.find((r) => isAnswer(r, 'p/normal'))!.req.messages[0].content);
    expect(sys).toContain('They are RULES');
    expect(sys).toContain('<skill name="sfw">');
  });
  it('a broken skill rule: says why, writes it again with the feedback, then passes', async () => {
    const m = fakeModels({ answers: ['a man waves', '${main=man} waves, ${main} smiles'], verify: ['{"ok":false,"problems":["Does not start with ${main=...}"]}', '{"ok":true,"problems":[]}'] });
    const evs = await turn('write a greeting', deps({ stream: m.stream, context: async () => SKILL }));
    expect(evs.filter((e) => e.type === 'redo')).toHaveLength(1);
    const retry = m.reqs.filter((r) => isAnswer(r, 'p/normal'))[1].req;
    expect(String(retry.messages.at(-1)!.content)).toContain('Does not start with ${main=...}');
    expect(done(evs).message.text).toBe('${main=man} waves, ${main} smiles');
    expect(done(evs).message.meta?.verified).toBe(true);
  });
  it('stops after 3 tries and says what is still wrong', async () => {
    const m = fakeModels({ answers: ['bad'], verify: ['{"ok":false,"problems":["still wrong"]}'] });
    const evs = await turn('write a greeting', deps({ stream: m.stream, context: async () => SKILL }));
    expect(m.reqs.filter((r) => isAnswer(r, 'p/normal'))).toHaveLength(3);
    expect(evs.filter((e) => e.type === 'verify').at(-1)).toMatchObject({ ok: false });
    expect(done(evs).message.meta?.verified).toBe(false);
  });
  it('reports tokens, time and speed', async () => {
    const evs = await turn('hello there', deps({ stream: fakeModels().stream }));
    const s = evs.find((e) => e.type === 'stats') as Extract<ChatEvent, { type: 'stats' }>;
    expect(s.stats).toMatchObject({ outputTokens: 20, inputTokens: 50, tokensPerSecond: 20 });
    expect(done(evs).message.meta?.stats?.outputTokens).toBe(20);
  });
});

describe('chat agent — pictures', () => {
  const PIC = { data: Buffer.from('png'), ext: 'png' };
  it('a model that can see gets the picture with the message', async () => {
    const m = fakeModels();
    await turn('who is this', deps({ stream: m.stream, pictures: () => [PIC], canSee: async () => true }), { images: ['chats/c1/a.png'] });
    const last = m.reqs.find((r) => isAnswer(r, 'p/normal'))!.req.messages.at(-1)!;
    expect(last.images).toHaveLength(1);
  });
  it("a model that cannot see gets the picture reader's description instead", async () => {
    const m = fakeModels({ eye: 'a mechanic in blue overalls' });
    await turn('who is this', deps({ stream: m.stream, pictures: () => [PIC], canSee: async () => false }), { images: ['chats/c1/a.png'] });
    const req = m.reqs.find((r) => isAnswer(r, 'p/normal'))!.req;
    expect(String(req.messages[0].content)).toContain('a mechanic in blue overalls');
    expect(req.messages.at(-1)!.images).toBeUndefined();
  });
  it("makes one picture per prompt, keeping the user's picture as reference, with resolved variables", async () => {
    const answer = 'Here:\n```prompt\n${main=mechanic} crouching, ${main} holds a wrench\n```\n```prompt\n${main=mechanic} standing\n```';
    const m = fakeModels({ plan: '{"level":"normal","action":"images","count":2}', answers: [answer] });
    const got: { prompts: string[]; reference?: unknown }[] = [];
    const evs = await turn(
      'make 2 pictures of him in different poses',
      deps({
        stream: m.stream,
        pictures: () => [PIC],
        canSee: async () => true,
        // One picture per call now: a test picture first, then the rest.
        makeImages: async (o) => {
          got.push(o);
          o.prompts.forEach((p, i) => o.onImage({ path: `chats/c1/picture-${(o.firstNumber ?? 1) + i}.png`, name: `picture-${(o.firstNumber ?? 1) + i}.png`, prompt: p }));
        },
      }),
      { images: ['chats/c1/a.png'] },
    );
    expect(got.flatMap((g) => g.prompts)).toEqual(['mechanic crouching, mechanic holds a wrench', 'mechanic standing']);
    expect(got.every((g) => g.reference === PIC)).toBe(true);
    expect(evs.filter((e) => e.type === 'image')).toHaveLength(2);
    expect(done(evs).message.images).toEqual(['chats/c1/picture-1.png', 'chats/c1/picture-2.png']);
  });
  it('R346: a picture sent to a chat with a skill that runs programs goes to that skill, no other picture is drawn', async () => {
    const run = async (text: string) => {
      const m = fakeModels({ plan: '{"level":"normal","action":"images","count":1}', answers: ['```prompt\na knight\n```'] });
      let drawn = 0;
      await turn('The model needs to be pretty much from this image. Make sure that you use this image for it.', deps({ stream: m.stream, tools: () => [], context: async () => ({ skills: [{ name: 'to-3d', text }], notes: [] }), pictures: () => [PIC], makeImages: async () => void drawn++ }), { images: ['mine.png'] });
      return drawn;
    };
    expect(await run('you start its program with the tool run_skill')).toBe(0);
    expect(await run('write nice prompts')).toBe(1);
  });
  it('R350: "make this picture into a 3D model" with such a skill: its tool is there, our own 3D builder is not, also in the next message', async () => {
    const old = process.env.BLENDER_BIN;
    process.env.BLENDER_BIN = process.execPath;
    try {
      const tool = (name: string) => ({ def: { type: 'function' as const, function: { name, description: name, parameters: { type: 'object', properties: {} } } }, label: () => name, run: async () => ({ text: 'ok' }) });
      const offered = async (skill: string, images?: string[], history: unknown[] = []) => {
        const m = fakeModels({ plan: '{"level":"normal","action":"answer"}', answers: ['ok', 'ok', 'ok'] });
        await turn('Make this picture into a full 3D model with the skill, with the bones at the end.', deps({ stream: m.stream, tools: () => ['run_skill'].map(tool) as never, context: async () => ({ skills: [{ name: 'to-3d', text: skill }], notes: [] }) }), { ...(images && { images }), history: history as never });
        const names = new Set(m.reqs.flatMap((r) => (r.req.tools ?? []).map((t: { function: { name: string } }) => t.function.name)));
        return [names.has('run_skill'), names.has('make_3d_model')];
      };
      const runs = 'you start its program with the tool run_skill';
      expect(await offered(runs, ['mine.png'])).toEqual([true, false]);
      expect(await offered(runs, undefined, [{ ...msg('user', 'start'), images: ['mine.png'] }, msg('assistant', 'The sides are made.')])).toEqual([true, false]);
      expect((await offered('write nice prompts', ['mine.png']))[1]).toBe(true);
    } finally {
      if (old === undefined) delete process.env.BLENDER_BIN;
      else process.env.BLENDER_BIN = old;
    }
  });
  it('the picture from an earlier message is still the reference', async () => {
    const m = fakeModels({ plan: '{"action":"images","count":1}', answers: ['```prompt\nhim waving\n```'] });
    let ref: unknown;
    await turn('now make an image of him waving', deps({ stream: m.stream, pictures: (_o, p) => (p[0] === 'old.png' ? [PIC] : []), makeImages: async (o) => void (ref = o.reference) }), {
      history: [msg('user', 'this is my guy', ['old.png']), msg('assistant', 'nice')],
    });
    expect(ref).toBe(PIC);
  });
  // R52 (v1.0.89): too few prompts is filled up in code to the count asked — never a redo a small model fails again.
  it('too few prompts is filled up to the count asked, without a redo', async () => {
    const m = fakeModels({ plan: '{"action":"images","count":2}', answers: ['```prompt\none\n```', '```prompt\none\n```\n```prompt\ntwo\n```'] });
    const evs = await turn('make 2 images, pixel art', deps({ stream: m.stream, makeImages: async () => {} }));
    expect(evs.filter((e) => e.type === 'redo')).toHaveLength(0);
    expect(evs.some((e) => e.type === 'tool' && e.name === 'Making 2 pictures')).toBe(true);
  });
  it('pictures: once the prompts are written the GPU model goes off the GPU and the desk model checks them', async () => {
    const m = fakeModels({ plan: '{"action":"images","count":1}', answers: ['```prompt\nShe smiles\n```'] });
    const freed: string[] = [];
    const order: string[] = [];
    const evs = await turn('make an image of her', deps({
      stream: m.stream,
      context: async () => SKILL,
      freeGpu: async (_o, id) => {
        freed.push(id);
        order.push('free');
        return true;
      },
      makeImages: async () => void order.push('images'),
    }));
    expect(freed).toEqual(['p/normal']);
    expect(order).toEqual(['free', 'images']);
    expect(evs.some((e) => e.type === 'status' && /off the GPU/.test(e.text))).toBe(true);
    // The skill check ran on the desk model, not the GPU model.
    const check = m.reqs.find((r) => String(r.req.messages[0]?.content ?? '').startsWith("You check an assistant's answer"));
    expect(check?.modelId).toBe('p/plan');
  });
});

describe('chat agent — failures keep what was written', () => {
  it('a model that breaks off mid-answer: the partial text and the error are kept', async () => {
    const stream: ChatAgentDeps['stream'] = async function* (_o, _m, req) {
      if (String(req.messages[0].content).startsWith('You plan ONE turn')) {
        yield { type: 'token', text: '{"level":"hard","action":"answer"}' };
        return;
      }
      yield { type: 'token', text: 'half an ans' };
      throw new Error('colibri crashed');
    };
    const evs = await turn('explain', deps({ stream }));
    expect(evs.find((e) => e.type === 'error')).toMatchObject({ message: 'colibri crashed' });
    expect(done(evs).message.text).toBe('half an ans');
    expect(done(evs).message.meta?.error).toBe('colibri crashed');
  });
  it('a loop is stopped', async () => {
    const guard: LoopChecker = { push: () => ({ loop: true, note: 'looping' }), tool: () => ({ loop: false }) };
    const evs = await turn('hello there', deps({ stream: fakeModels().stream, loopGuard: () => guard }));
    expect(evs.find((e) => e.type === 'loop')).toBeTruthy();
    expect(evs.find((e) => e.type === 'error')).toBeTruthy();
  });
});

describe('ThinkSplitter', () => {
  const run = (chunks: string[]) => {
    const s = new ThinkSplitter();
    let text = '';
    let think = '';
    for (const p of [...chunks.flatMap((c) => s.push(c)), ...s.flush()]) {
      if (p.kind === 'text') text += p.text;
      else if (p.kind === 'think') think += p.text;
      else ((text = ''), (think += p.text));
    }
    return { text, think };
  };
  it('passes plain text through', () => expect(run(['hello ', 'world'])).toEqual({ text: 'hello world', think: '' }));
  it('splits inline <think> tags, also when a tag is cut over two chunks', () =>
    expect(run(['<thi', 'nk>plan it</th', 'ink>The answer'])).toEqual({ text: 'The answer', think: 'plan it' }));
  it('moves everything before a lone </think> to thinking (Qwen style)', () =>
    expect(run(['draft 1 ```prompt a```', ' more draft</think>\n\n', 'Final ```prompt b```'])).toEqual({ text: 'Final ```prompt b```', think: 'draft 1 ```prompt a``` more draft' }));
  it('keeps a real < in the answer', () => expect(run(['a < b and c <', ' d'])).toEqual({ text: 'a < b and c < d', think: '' }));
});

describe('lastJson', () => {
  it('reads the reply after thinking, skipping ${main} braces', async () => {
    const { lastJson } = await import('../src/agent/chatAgent.js');
    expect(lastJson('the ${main} wears {red} </think>\n{"ok":false,"problems":["x"]}')).toEqual({ ok: false, problems: ['x'] });
    expect(lastJson('Sure: {"ok":true,"problems":[]} done')).toEqual({ ok: true, problems: [] });
    expect(lastJson('{"a":{"b":1}}')).toEqual({ a: { b: 1 } });
    expect(lastJson('no json ${main}')).toEqual({});
  });
});

describe('chat agent — skills only when they fit', () => {
  it('a plain question with a prompt skill attached is answered without the skill check', async () => {
    const m = fakeModels({ plan: '{"level":"easy","action":"answer","skills":false,"why":"plain question"}', verify: ['{"ok":false,"problems":["not a prompt"]}'], answers: ['His cap is red.'] });
    const evs = await turn('what colour is his cap?', deps({ stream: m.stream, context: async () => SKILL }));
    expect(evs.filter((e) => e.type === 'redo')).toHaveLength(0);
    expect(m.reqs.some((r) => String(r.req.messages[0]?.content ?? '').startsWith("You check an assistant's answer"))).toBe(false);
    expect(done(evs).message.text).toBe('His cap is red.');
  });
});

describe('chat agent — tools', () => {
  /** A model that first asks for tools, then answers with what they returned. */
  function toolModel(calls: { name: string; arguments: string }[][], final = 'Done: your project is ready.') {
    const reqs: ChatRequest[] = [];
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req) {
      reqs.push(req);
      if (modelId === 'p/plan') {
        yield { type: 'token', text: '{"level":"normal","action":"answer"}' };
        yield { type: 'done' };
        return;
      }
      const step = reqs.filter((r) => r.tools?.length).length - 1;
      const now = calls[step];
      if (now) for (const [i, c] of now.entries()) yield { type: 'tool_call', index: i, id: `c${step}${i}`, name: c.name, arguments: c.arguments };
      else yield { type: 'token', text: final };
      yield { type: 'done', outputTokens: 5 };
    };
    return { stream, reqs };
  }
  const projectTools = (log: string[]): AgentTool[] => [
    {
      def: { type: 'function', function: { name: 'create_project', parameters: { type: 'object', properties: {} } } },
      label: (a) => `Creating project ${String(a.name)}`,
      run: async (a) => (log.push(`create ${String(a.name)}`), { text: 'Created project (id p1)', link: '/?tab=projects' }),
    },
    {
      def: { type: 'function', function: { name: 'write_file', parameters: { type: 'object', properties: {} } } },
      label: (a) => `Writing ${String(a.path)}`,
      run: async (a) => (log.push(`write ${String(a.path)}`), { text: 'Wrote it', link: '/preview/index.html' }),
    },
  ];

  it('make_pictures runs in the background; the agent goes on, waits at the end, and hears which pictures came out', async () => {
    const log: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const m = toolModel([
      [{ name: 'make_pictures', arguments: '{"prompts":["a snorlax hero","a sleepy background"]}' }],
      [{ name: 'write_file', arguments: '{"project":"p","path":"index.html","content":"x"}' }],
    ]);
    const makeImages: ChatAgentDeps['makeImages'] = async (o) => {
      log.push('pictures started');
      await gate;
      o.prompts.forEach((pr, i) => o.onImage({ path: `chats/c1/picture-${(o.firstNumber ?? 1) + i}.png`, name: `picture-${(o.firstNumber ?? 1) + i}.png`, prompt: pr }));
    };
    const run = turn('build a snorlax site', deps({ stream: m.stream, tools: () => projectTools(log), makeImages }));
    setTimeout(() => {
      log.push('pictures can finish');
      release();
    }, 50);
    const evs = await run;
    expect(log.indexOf('write index.html')).toBeLessThan(log.indexOf('pictures can finish'));
    expect(evs.filter((e) => e.type === 'job').map((e) => (e as { status: string }).status)).toContain('done');
    expect(evs.filter((e) => e.type === 'image')).toHaveLength(2);
    expect(done(evs).message.images).toEqual(['chats/c1/picture-1.png', 'chats/c1/picture-2.png']);
    expect(m.reqs.some((r) => r.messages.some((x) => x.role === 'user' && /background jobs are finished[\s\S]*good pictures \(passed the check\): 1, 2/.test(String(x.content))))).toBe(true);
  });
  it('every new picture is checked by a model that can see; a wrong one is reported so the agent makes it again', async () => {
    const seen: { subject: string; images: number }[] = [];
    const m = toolModel([
      [{ name: 'make_pictures', arguments: '{"prompts":["snorlax sleeping","snorlax eating"],"subject":"exactly one Snorlax, dark teal with a cream belly"}' }],
    ]);
    const stream: ChatAgentDeps['stream'] = async function* (o, id, req, sig) {
      if (id === 'p/eye') {
        const user = req.messages.find((x) => x.role === 'user')!;
        seen.push({ subject: String(user.content), images: user.images?.length ?? 0 });
        // R153: the check no longer sends the prompt (the vision model only repeated it): it tells the pictures apart
        // by what it sees — here the picture file in the last image.
        const second = !/picture-1\.png/.test(String((user.images?.at(-1) as { data?: Buffer } | undefined)?.data ?? ''));
        yield { type: 'token', text: second ? '{"ok":false,"problems":["a small second Snorlax inside the belly"],"seen":"two Snorlax"}' : '{"ok":true,"problems":[],"seen":"one Snorlax sleeping"}' };
        yield { type: 'done' };
        return;
      }
      yield* m.stream(o, id, req, sig);
    };
    const prompts: string[] = [];
    const makeImages: ChatAgentDeps['makeImages'] = async (o) => {
      prompts.push(...o.prompts);
      o.prompts.forEach((pr, i) => o.onImage({ path: `chats/c1/picture-${(o.firstNumber ?? 1) + i}.png`, name: `picture-${(o.firstNumber ?? 1) + i}.png`, prompt: pr }));
    };
    const evs = await turn('build a snorlax site', deps({ stream, tools: () => projectTools([]), makeImages, pictures: (_o, paths) => paths.map((p) => ({ data: Buffer.from(p), ext: 'png' })) }));
    // The test picture passes; the second keeps failing: the job makes it again itself (3 tries), with what it learned.
    expect(seen).toHaveLength(4);
    expect(seen.every((x) => /exactly one Snorlax/.test(x.subject))).toBe(true);
    // The test picture that passed is the reference for every later check (reference + new picture).
    expect(seen.map((x) => x.images)).toEqual([1, 2, 2, 2]);
    expect(prompts.slice(2).every((p) => /solo, single character/.test(p))).toBe(true);
    expect(evs.some((e) => e.type === 'watch' && e.level === 'warn' && /picture 2: ✕ WRONG — a small second Snorlax inside the belly/.test(e.note))).toBe(true);
    expect(evs.some((e) => e.type === 'job' && e.status === 'done' && /good pictures \(passed the check\): 1 — still wrong: 4/.test(e.detail ?? ''))).toBe(true);
    const note = m.reqs.flatMap((r) => r.messages).find((x) => x.role === 'user' && /background jobs are finished/.test(String(x.content)));
    expect(String(note?.content)).toMatch(/picture 1: ✓ checked[\s\S]*picture 2: ✕ WRONG[\s\S]*make it again with make_pictures/);
    expect(parseVerdict('<think>hmm</think> {"ok":true,"problems":["extra paw"]}')).toEqual({ ok: false, problems: ['extra paw'] });
    expect(parseVerdict('no json')).toEqual({ problems: [] });
  });
  it('a remake ("redo") keeps the model, LoRAs, negative and subject of the wrong picture; creatures get "no humans"', async () => {
    const calls: { prompts: string[]; style: unknown }[] = [];
    const recipe = { prompts: ['snorlax sleeping'], model: 'wai.safetensors', loras: [{ name: 'snorlax.safetensors', strength: 0.85 }], negative: 'nsfw', subject: 'exactly one Snorlax' };
    const m = toolModel([
      [{ name: 'make_pictures', arguments: JSON.stringify(recipe) }],
      [{ name: 'make_pictures', arguments: '{"prompts":["snorlax sleeping on a hill, full body"],"redo":1,"model":"wrong.safetensors"}' }],
    ]);
    const makeImages: ChatAgentDeps['makeImages'] = async (o) => {
      calls.push({ prompts: o.prompts, style: o.style });
      o.prompts.forEach((pr) => o.onImage({ path: `chats/c1/p${calls.length}.png`, name: 'p.png', prompt: pr }));
    };
    await turn('build a snorlax site', deps({ stream: m.stream, tools: () => projectTools([]), makeImages }));
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual({
      // R64: a locked chat is always safe for work: the "sfw" tag and the SFW negative (no word twice).
      prompts: ['snorlax sleeping, no humans, solo, sfw'],
      style: { model: 'wai.safetensors', loras: [{ name: 'snorlax.safetensors', strength: 0.85 }], negative: expect.stringMatching(/^nsfw, nude, naked.*lingerie, human, 1girl.*costume/) },
    });
    expect(calls[1]).toEqual({ prompts: ['snorlax sleeping on a hill, full body, no humans, solo, sfw'], style: calls[0].style });
    // An unlocked (adult) chat: no SFW words added, the creature guard stays.
    const adult = guardCreature({ model: 'x' }, 'snorlax', ['snorlax'], false);
    expect(adult.prompts).toEqual(['snorlax, no humans, solo']);
    expect(adult.style?.negative).not.toMatch(/nude/);
    expect(guardCreature({ model: 'x' }, 'a red car', ['a car']).prompts).toEqual(['a car, sfw']);
    expect(parseVerdict('{"nsfw":true,"ok":false,"problems":["nudity"]}', false)).toEqual({ ok: true, problems: [] });
    expect(parseVerdict('{"nsfw":true,"ok":true,"problems":[]}')).toMatchObject({ ok: false, problems: ['NOT SAFE FOR WORK (nudity or sexual content)'] });
  });
  it('it may not finish while a picture failed its check and was not remade', async () => {
    const made: unknown[] = [];
    const m = toolModel([
      [{ name: 'check_picture', arguments: '{"picture":1,"subject":"one Snorlax"}' }],
      [],
      [{ name: 'make_pictures', arguments: '{"prompts":["snorlax, better"],"redo":1,"model":"wai.safetensors"}' }],
    ]);
    const stream: ChatAgentDeps['stream'] = async function* (o, id, req, sig) {
      if (id === 'p/eye') {
        // R153: told apart by the picture it sees (the check no longer sends the prompt).
        const last = req.messages.flatMap((x) => x.images ?? []).at(-1) as { data?: Buffer } | undefined;
        const isOld = /picture-1\.png/.test(String(last?.data ?? ''));
        yield { type: 'token', text: isOld ? '{"ok":false,"problems":["two Snorlax"]}' : '{"ok":true,"problems":[]}' };
        yield { type: 'done' };
        return;
      }
      yield* m.stream(o, id, req, sig);
    };
    const makeImages: ChatAgentDeps['makeImages'] = async (o) => {
      made.push(o.style);
      o.onImage({ path: 'chats/c1/picture-2.png', name: 'picture-2.png', prompt: o.prompts[0] });
    };
    const pics = [msg('assistant', 'here', ['chats/c1/picture-1.png'])];
    const evs = await turn('check picture 1 yourself and fix it', deps({ stream, tools: () => projectTools([]), makeImages, pictures: (_o, p) => p.map((x) => ({ data: Buffer.from(x), ext: 'png' })) }), { history: pics });
    expect(evs.some((e) => e.type === 'watch' && /failed the check and was not remade/.test(e.note))).toBe(true);
    expect(made).toHaveLength(1);
  });
  /** A model that plays a script: each step is tool calls or a text answer (the last step repeats). */
  function scriptModel(steps: ({ name: string; arguments: string }[] | string)[]) {
    const reqs: ChatRequest[] = [];
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req) {
      if (modelId === 'p/plan') {
        yield { type: 'token', text: '{"level":"normal","action":"answer"}' };
        yield { type: 'done' };
        return;
      }
      if (modelId === 'p/eye') {
        yield { type: 'token', text: '{"ok":true,"problems":[],"what":"a snorlax"}' };
        yield { type: 'done' };
        return;
      }
      reqs.push(req);
      const now = steps[Math.min(reqs.length - 1, steps.length - 1)];
      if (typeof now === 'string') yield { type: 'token', text: now };
      else for (const [i, c] of now.entries()) yield { type: 'tool_call', index: i, id: `s${reqs.length}${i}`, name: c.name, arguments: c.arguments };
      yield { type: 'done', outputTokens: 5 };
    };
    return { stream, reqs };
  }
  const watches = (evs: ChatEvent[]) => evs.filter((e): e is Extract<ChatEvent, { type: 'watch' }> => e.type === 'watch').map((e) => e.note);

  it('a final answer while its picture job still runs: the director sends it on with the rest, then the turn waits for the job and goes on', async () => {
    const log: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const m = scriptModel([
      [{ name: 'make_pictures', arguments: '{"prompts":["a snorlax eating","a snorlax sleeping"]}' }],
      // The Snorlax chat: it ends its turn with a promise while the pictures still render.
      'The pictures are rendering in the background. I will check each one when they are done.',
      [{ name: 'write_file', arguments: '{"project":"p","path":"game.html","content":"x"}' }],
      'game.html is written; the pictures are still coming.',
      'Done: both pictures passed the check and game.html uses them.',
    ]);
    const makeImages: ChatAgentDeps['makeImages'] = async (o) => {
      await gate;
      log.push('pictures done');
      o.prompts.forEach((pr, i) => o.onImage({ path: `chats/c1/picture-${i + 1}.png`, name: `picture-${i + 1}.png`, prompt: pr }));
    };
    const run = turn('build my snorlax game: catch berries with the arrow keys', deps({ stream: m.stream, tools: () => projectTools(log), makeImages, pollMs: 5 }));
    setTimeout(() => release(), 300);
    const evs = await run;
    // The director did not let it sit idle: it went on with the game while the pictures rendered.
    expect(watches(evs).some((n) => /Director: job\d still draws/.test(n))).toBe(true);
    expect(String(m.reqs[2].messages.at(-1)!.content)).toMatch(/do not wait for it/);
    expect(log.indexOf('write game.html')).toBeLessThan(log.indexOf('pictures done'));
    // Then it waited for the job, heard the outcome and was told to go on.
    expect(watches(evs).some((n) => /wanted to finish while job\d still ran — waiting/.test(n))).toBe(true);
    expect(String(m.reqs[4].messages.at(-1)!.content)).toMatch(/background jobs are finished[\s\S]*Do the next step now/);
    expect(done(evs).message.text).toContain('Done: both pictures passed');
    expect(done(evs).message.text).not.toContain('Not finished');
    expect(turnUnfinished({ ...done(evs).message, events: evs })).toBeUndefined();
  });
  it('an answer that only promises the next steps is sent back to do them now', async () => {
    const log: string[] = [];
    const m = scriptModel([
      [{ name: 'create_project', arguments: '{"name":"snorlax"}' }],
      'Found the Snorlax LoRA. Now checking its base checkpoint and trigger words, then I will make the pictures before proceeding with the game files.',
      [{ name: 'write_file', arguments: '{"project":"p","path":"index.html","content":"x"}' }],
      'Done: index.html is written.',
    ]);
    const evs = await turn('build it', deps({ stream: m.stream, tools: () => projectTools(log) }));
    expect(watches(evs)).toContain('Its answer only said what it will do next — told it to do it now (1 of 2)');
    expect(String(m.reqs[2].messages.at(-1)!.content)).toMatch(/Nothing happens after your answer/);
    expect(log).toContain('write index.html');
    const text = done(evs).message.text;
    expect(text).toContain('Done: index.html is written.');
    expect(text).not.toContain('Now checking its base checkpoint');
  });
  it('a tool call written as text (a ```bash block) counts as a promise, not as done work', async () => {
    const m = scriptModel([
      '**Checking which LoRAs are available...**\n\n```bash\nlist_image_models "Snorlax"\n```',
      [{ name: 'write_file', arguments: '{"project":"p","path":"a.html","content":"x"}' }],
      'Done.',
    ]);
    const extra: AgentTool = { def: { type: 'function', function: { name: 'list_image_models', parameters: { type: 'object', properties: {} } } }, label: () => 'Looking', run: async () => ({ text: 'none' }) };
    const evs = await turn('build it', deps({ stream: m.stream, tools: () => [...projectTools([]), extra] }));
    expect(watches(evs).some((n) => n.startsWith('Its answer only said what it will do next'))).toBe(true);
    expect(done(evs).message.text).toBe('Done.');
  });
  it('still only promises after 2 nudges: the turn ends and says plainly what is left, so Continue shows', async () => {
    const m = scriptModel([[{ name: 'create_project', arguments: '{"name":"x"}' }], "I'll make the pictures next.", 'Next I will write the game file.', 'Then I will test it.']);
    const evs = await turn('build it', deps({ stream: m.stream, tools: () => projectTools([]) }));
    expect(watches(evs).filter((n) => n.startsWith('Its answer only said'))).toHaveLength(2);
    expect(watches(evs)).toContain('Not finished: it still described work it had not done — ▶ Continue picks it up');
    const msg = done(evs).message;
    expect(msg.text).toMatch(/\*\*Not finished:\*\* it still described work it had not done\. Press ▶ Continue/);
    expect(turnUnfinished({ ...msg, events: evs })).toMatch(/^It stopped with work left: it still described work/);
  });
  it('a real final answer ends the turn normally (an offer to the user is not a promise)', async () => {
    const m = scriptModel([[{ name: 'create_project', arguments: '{"name":"x"}' }], "Done: the project is made. If you want, I'll add sounds next."]);
    const evs = await turn('build it', deps({ stream: m.stream, tools: () => projectTools([]) }));
    expect(watches(evs).some((n) => /only said|Not finished/.test(n))).toBe(false);
    expect(m.reqs).toHaveLength(2);
    expect(done(evs).message.text).toBe("Done: the project is made. If you want, I'll add sounds next.");
  });
  it('make_pictures without a model: the LoRA that fits the subject and its checkpoint family, never FLUX by default', async () => {
    const styles: unknown[] = [];
    const m = scriptModel([[{ name: 'make_pictures', arguments: '{"prompts":["snorlax eating"],"subject":"one Snorlax"}' }], 'Done: picture 1 passed.']);
    const makeImages: ChatAgentDeps['makeImages'] = async (o) => {
      styles.push(o.style);
      o.prompts.forEach((pr, i) => o.onImage({ path: `chats/c1/picture-${(o.firstNumber ?? 1) + i}.png`, name: 'x.png', prompt: pr }));
    };
    const imageCatalog: ChatAgentDeps['imageCatalog'] = async () => ({
      checkpoints: ['flux1-dev.safetensors', 'waiIllustriousSDXL.safetensors'],
      loras: [{ name: 'char/Snorlax__-_Pokemon_Illustrious.safetensors', family: 'illustrious', triggers: ['snorlax'] }],
    });
    const evs = await turn('build my snorlax game: catch berries with the arrow keys', deps({ stream: m.stream, tools: () => projectTools([]), makeImages, imageCatalog, pollMs: 5 }));
    expect(styles[0]).toMatchObject({ model: 'waiIllustriousSDXL.safetensors', loras: [{ name: 'char/Snorlax__-_Pokemon_Illustrious.safetensors', strength: 0.9 }] });
    expect(watches(evs).some((n) => /🎨 LoRA Snorlax__-_Pokemon_Illustrious\.safetensors \(strength 0\.9\) fits "snorlax".*waiIllustriousSDXL/.test(n))).toBe(true);
  });
  it('tells promises from finished answers', () => {
    expect(promisesMoreWork("If any don't match, I'll regenerate only those with refined prompts before proceeding with game file updates.")).toBe(true);
    expect(promisesMoreWork('Getting the exact name of the Snorlax LoRA file.')).toBe(true);
    expect(promisesMoreWork('Let me check the jobs again:')).toBe(true);
    expect(promisesMoreWork('Run check_jobs() now', ['check_jobs'])).toBe(true);
    expect(promisesMoreWork('Made 4 pictures; all passed the check. Let me know if you want more.')).toBe(false);
    expect(promisesMoreWork('Done: wrote index.html and game.js. The game works in the browser.')).toBe(false);
    expect(promisesMoreWork('')).toBe(false);
  });
  it('out of tool steps: it still writes a final summary (without tools)', async () => {
    const steps = Array.from({ length: 20 }, (_, i) => [{ name: 'write_file', arguments: `{"project":"p","path":"f${i}.html","content":"x"}` }]);
    const m = toolModel(steps);
    const stream: ChatAgentDeps['stream'] = async function* (o, id, req, sig) {
      if (id !== 'p/plan' && !req.tools?.length) {
        m.reqs.push(req);
        yield { type: 'token', text: 'Summary: wrote 12 files, nothing left.' };
        yield { type: 'done' };
        return;
      }
      yield* m.stream(o, id, req, sig);
    };
    const evs = await turn('build a big site', deps({ stream, maxSteps: 20, tools: () => projectTools([]) }));
    const last = m.reqs.at(-1)!;
    expect(last.tools).toBeUndefined();
    expect(String(last.messages.at(-1)!.content)).toMatch(/used all your tool steps/);
    expect(done(evs).message.text).toContain('Summary: wrote 12 files');
  });
  it('R138: the step limit is a budget, not a wall: still making progress at the limit gives more steps', async () => {
    const todoStep = [{ name: 'todo', arguments: '{"items":[{"text":"Fix the pictures","status":"doing"}]}' }];
    const writes = Array.from({ length: 14 }, (_, i) => [{ name: 'write_file', arguments: `{"project":"p","path":"f${i}.html","content":"x"}` }]);
    const m = toolModel([todoStep, ...writes, [{ name: 'todo', arguments: '{"items":[{"text":"Fix the pictures","status":"done"}]}' }]]);
    const evs = await turn('build a big site', deps({ stream: m.stream, tools: () => projectTools([]) }));
    const notes = watches(evs);
    expect(notes.some((n) => /still making progress — \d+ more steps/.test(n))).toBe(true);
    expect(notes.some((n) => /Used all \d+ tool steps/.test(n))).toBe(false);
    expect(m.reqs.some((r) => r.messages.some((x) => /used all your tool steps/.test(String(x.content))))).toBe(false);
  });
  it('the work card gets the to-do list with its states; lines that repeat it are marked', async () => {
    const list = (s: string) => [{ name: 'todo', arguments: `{"items":[{"text":"Write it","status":"${s}"}]}` }];
    const m = toolModel([list('doing'), [{ name: 'write_file', arguments: '{"project":"p","path":"a.html","content":"x"}' }], list('done')]);
    const evs = await turn('build a big site', deps({ stream: m.stream, tools: () => projectTools([]) }));
    const plans = evs.flatMap((e) => (e.type === 'plan' && e.own ? [e.steps] : []));
    expect(plans[0]).toEqual([{ text: 'Write it', status: 'doing' }]);
    expect(plans.at(-1)).toEqual([{ text: 'Write it', status: 'done' }]);
    const says = evs.flatMap((e) => (e.type === 'say' ? [e] : []));
    expect(says.find((e) => e.text.startsWith('My to-do list'))?.of).toBe('plan');
    expect(says.find((e) => e.text.startsWith('Writing a.html'))?.of).toBe('tool');
  });
  it('watchdog: a step that gives nothing back is stopped and tried again in small steps', async () => {
    let n = 0;
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req, signal) {
      if (modelId === 'p/plan') {
        yield { type: 'token', text: '{"level":"normal","action":"answer"}' };
        yield { type: 'done' };
        return;
      }
      n++;
      if (n === 1) {
        await new Promise<void>((_r, rej) => signal.addEventListener('abort', () => rej(new Error('aborted'))));
        return;
      }
      expect(String(req.messages.at(-1)!.content)).toMatch(/You got stuck/);
      yield { type: 'token', text: 'Done now.' };
      yield { type: 'done' };
    };
    const evs = await turn('build it', deps({ stream, stallMs: 30, tools: () => projectTools([]) }));
    expect(evs.some((e) => e.type === 'watch' && /gave nothing back/.test(e.note))).toBe(true);
    expect(done(evs).message.text).toBe('Done now.');
  }, 15000);
  it('watchdog: a file rewritten 3 times gets a nudge to move on', async () => {
    const w = { name: 'write_file', arguments: '{"project":"p","path":"index.html","content":"v"}' };
    const m = toolModel([[w], [{ ...w, arguments: '{"project":"p","path":"index.html","content":"v2"}' }], [{ ...w, arguments: '{"project":"p","path":"index.html","content":"v3"}' }]]);
    const evs = await turn('make a site', deps({ stream: m.stream, tools: () => projectTools([]) }));
    expect(evs.some((e) => e.type === 'watch' && /rewrote index.html/.test(e.note))).toBe(true);
    expect(m.reqs.some((r) => r.messages.some((x) => x.role === 'user' && /Watchdog: you have now written index.html/.test(String(x.content))))).toBe(true);
  });
  it('runs the tools the model asks for, gives back the results, and ends with the answer', async () => {
    const log: string[] = [];
    const m = toolModel([[{ name: 'create_project', arguments: '{"name":"Gymshoot"}' }], [{ name: 'write_file', arguments: '{"project":"Gymshoot","path":"index.html","content":"<h1>hi</h1>"}' }]]);
    const evs = await turn('make a project Gymshoot with a website', deps({ stream: m.stream, tools: () => projectTools(log) }));
    expect(log).toEqual(['create Gymshoot', 'write index.html']);
    expect(evs.filter((e) => e.type === 'tool' && e.status === 'done').map((e) => (e as { link?: string }).link)).toEqual(['/?tab=projects', '/preview/index.html']);
    expect(done(evs).message.text).toContain('Done: your project is ready.');
    const last = m.reqs.at(-1)!;
    expect(last.messages.filter((x) => x.role === 'tool').map((x) => x.content)).toEqual(['Created project (id p1)', 'Wrote it']);
  });
  it('a fast model runs the steps and hands each code file to the coding model; the team and its reasons are shown', async () => {
    const used: string[] = [];
    const m = toolModel([[{ name: 'write_code', arguments: '{"project":"G","path":"index.html","task":"a fan page"}' }]]);
    const stream: ChatAgentDeps['stream'] = async function* (o, modelId, req, signal) {
      if (modelId !== 'p/plan') used.push(`${modelId}${req.tools?.length ? '+tools' : ''}`);
      if (modelId === 'p/normal' && !req.tools?.length) {
        yield { type: 'token', text: '```html\n<h1>Snorlax</h1>\n```' };
        yield { type: 'done' };
        return;
      }
      yield* m.stream(o, modelId, req, signal);
    };
    let wrote = '';
    const tools = (o: { writeCode?: { write: (p: string, s: AbortSignal) => Promise<string> } }): AgentTool[] => [
      { def: { type: 'function', function: { name: 'write_file', parameters: { type: 'object', properties: {} } } }, label: () => 'Writing', run: async () => ({ text: 'x' }) },
      { def: { type: 'function', function: { name: 'write_code', parameters: { type: 'object', properties: {} } } }, label: () => 'Coder writes', run: async (_a, s) => ((wrote = await o.writeCode!.write('task', s)), { text: 'The coding model wrote index.html' }) },
    ];
    const evs = await turn('make a website', deps({ stream, tools, available: async () => true, settings: () => ({ ...SETTINGS, fastStep: { locked: 'p/fast', unlocked: 'p/fast' } }) }));
    expect(used[0]).toBe('p/fast+tools');
    expect(used).toContain('p/normal');
    expect(wrote).toContain('<h1>Snorlax</h1>');
    expect(m.reqs.find((r) => r.tools?.length)!.tools!.map((t) => t.function.name)).toEqual(['write_code', 'calculate', 'todo', 'ask_user']);
    expect(evs.some((e) => e.type === 'watch' && /Team for this task — fast \(fast\).*normal \(coding model\) writes every code file.*Why:/.test(e.note))).toBe(true);
  });
  it('a cut-off tool call (Ollama 500 "invalid tool call arguments") is retried, not the end of the answer', async () => {
    const log: string[] = [];
    let failed = 0;
    const inner = toolModel([[{ name: 'write_file', arguments: '{"project":"G","path":"index.html","content":"<h1>hi</h1>"}' }]]);
    const stream: ChatAgentDeps['stream'] = async function* (o, modelId, req, signal) {
      if (modelId !== 'p/plan' && req.tools?.length && failed === 0) {
        failed++;
        throw new Error('Ollama: llama-server returned invalid tool call arguments for "write_file": unexpected end of JSON input');
      }
      yield* inner.stream(o, modelId, req, signal);
    };
    const evs = await turn('make the site', deps({ stream, tools: () => projectTools(log) }));
    expect(log).toEqual(['write index.html']);
    expect(evs.some((e) => e.type === 'error')).toBe(false);
    expect(evs.some((e) => e.type === 'status' && /tool call came out broken/.test(e.text))).toBe(true);
    expect(inner.reqs.at(-1)!.numCtx).toBe(32768);
  });
  it('independent tool calls in one step run at the same time; same-file calls keep their order', async () => {
    let inFlight = 0;
    let most = 0;
    const order: string[] = [];
    const slow: AgentTool[] = [
      {
        def: { type: 'function', function: { name: 'write_file', parameters: { type: 'object', properties: {} } } },
        label: (a) => `Writing ${String(a.path)}`,
        run: async (a) => {
          inFlight++;
          most = Math.max(most, inFlight);
          await new Promise((r) => setTimeout(r, 40));
          inFlight--;
          order.push(String(a.path));
          return { text: 'ok' };
        },
      },
    ];
    const three = [{ name: 'write_file', arguments: '{"project":"G","path":"a.html"}' }, { name: 'write_file', arguments: '{"project":"G","path":"b.css"}' }, { name: 'write_file', arguments: '{"project":"G","path":"c.js"}' }];
    const evs = await turn('write the three files', deps({ stream: toolModel([three]).stream, tools: () => slow }));
    expect(most).toBe(3);
    expect(evs.some((e) => e.type === 'status' && /3 tool calls at the same time/.test(e.text))).toBe(true);
    most = 0;
    const same = [{ name: 'write_file', arguments: '{"project":"G","path":"a.html"}' }, { name: 'write_file', arguments: '{"project":"G","path":"a.html","content":"2"}' }];
    await turn('write a twice', deps({ stream: toolModel([same]).stream, tools: () => slow }));
    expect(most).toBe(1);
  });
  it('the same tool call twice in a row is not run again', async () => {
    const log: string[] = [];
    const same = [{ name: 'create_project', arguments: '{"name":"A"}' }];
    const m = toolModel([same, same, same, same]);
    await turn('make project A', deps({ stream: m.stream, tools: () => projectTools(log) }));
    expect(log.length).toBeLessThan(4);
  });
  it('plan-first mode writes a plan without tools, and builds after "yes"', async () => {
    const log: string[] = [];
    const plan = await turn('make a website', deps({ stream: toolModel([]).stream, tools: () => projectTools(log) }), { attachments: [{ kind: 'mode', id: 'plan', name: 'Plan first' }] });
    expect(log).toEqual([]);
    expect(plan.some((e) => e.type === 'done')).toBe(true);
    const m = toolModel([[{ name: 'create_project', arguments: '{"name":"Site"}' }]]);
    await turn('yes', deps({ stream: m.stream, tools: () => projectTools(log) }), { attachments: [{ kind: 'mode', id: 'plan', name: 'Plan first' }] });
    expect(log).toEqual(['create Site']);
  });
  it('an answer that claims files were made without calling a tool is sent back to do the work', async () => {
    const log: string[] = [];
    let calls = 0;
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req) {
      if (modelId === 'p/plan') {
        yield { type: 'token', text: '{"level":"normal","action":"answer"}' };
        yield { type: 'done' };
        return;
      }
      calls++;
      if (calls === 1) yield { type: 'token', text: '### Step 1: Create the Project\n\n**What was created:**\n- ✅ `index.html`' };
      else if (calls === 2) yield { type: 'tool_call', index: 0, id: 'w', name: 'write_file', arguments: '{"project":"G","path":"index.html","content":"<h1>x</h1>"}' };
      else yield { type: 'token', text: 'Wrote index.html.' };
      yield { type: 'done' };
    };
    const evs = await turn('make the site', deps({ stream, tools: () => projectTools(log) }));
    expect(log).toEqual(['write index.html']);
    expect(evs.some((e) => e.type === 'redo' && /without using a tool/.test(e.note))).toBe(true);
    expect(done(evs).message.text).not.toContain('✅');
    expect(done(evs).message.text).toContain('Wrote index.html.');
  });
  it('a model whose tool calls never arrive hands the work to a model that can, and is remembered', async () => {
    const log: string[] = [];
    const used: string[] = [];
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req) {
      if (modelId === 'p/plan') {
        yield { type: 'token', text: '{"level":"normal","action":"answer"}' };
        yield { type: 'done' };
        return;
      }
      used.push(modelId);
      if (modelId === 'p/normal') yield { type: 'token', text: '✅ Creating the Project Now\n\n[Tools that really ran for this answer: Creating project X ✓]' };
      else if (!req.messages.some((m) => m.role === 'tool')) yield { type: 'tool_call', index: 0, id: 'w', name: 'write_file', arguments: '{"project":"G","path":"index.html","content":"x"}' };
      else yield { type: 'token', text: 'Wrote index.html for real.' };
      yield { type: 'done' };
    };
    try {
      const evs = await turn('make the site', deps({ stream, tools: () => projectTools(log) }));
      expect(log).toEqual(['write index.html']);
      // 3 steps + R46's one tiny test call (which also came back without a tool call, so it is listed).
      expect(used.filter((m) => m === 'p/normal')).toHaveLength(4);
      expect(evs.some((e) => e.type === 'watch' && /handing the work to hard/.test(e.note))).toBe(true);
      expect(evs.filter((e) => e.type === 'model').map((e) => (e as { model: string }).model)).toEqual(['p/normal', 'p/hard']);
      expect(done(evs).message.text).toBe('Wrote index.html for real.');
      expect(done(evs).message.meta?.model).toBe('p/hard');
      // The next turn that needs tools goes straight to the model that can call them.
      used.length = 0;
      const next = await turn('add a page', deps({ stream, tools: () => projectTools(log) }));
      expect(used[0]).toBe('p/hard');
      expect(next.some((e) => e.type === 'watch' && /cannot call tools/.test(e.note))).toBe(true);
    } finally {
      NO_TOOLS.clear();
    }
  });
  it('a model writing an endless made-up step list (no tools) is handed over at once, and that is remembered', async () => {
    const saved: string[][] = [];
    const log: string[] = [];
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req) {
      if (modelId === 'p/plan') {
        yield { type: 'token', text: '{"level":"normal","action":"answer"}' };
        yield { type: 'done' };
        return;
      }
      if (modelId === 'p/normal') {
        for (let i = 1; i <= 30; i++) yield { type: 'token', text: `## Step ${i}: Regenerate Picture ${i + 20}\n` };
      } else if (!req.messages.some((m) => m.role === 'tool')) yield { type: 'tool_call', index: 0, id: 'w', name: 'write_file', arguments: '{"project":"G","path":"index.html","content":"x"}' };
      else yield { type: 'token', text: 'Done for real.' };
      yield { type: 'done' };
    };
    try {
      const evs = await turn('fix the site', deps({ stream, tools: () => projectTools(log), noTools: { load: () => [], save: (m) => saved.push(m.map((e) => e.model)) } }));
      expect(log).toEqual(['write index.html']);
      expect(evs.some((e) => e.type === 'watch' && /handing the work to hard/.test(e.note))).toBe(true);
      expect(saved.at(-1)).toEqual(['p/normal']);
      expect(done(evs).message.text).toBe('Done for real.');
    } finally {
      NO_TOOLS.clear();
    }
  });
  // R46: a small model that ignores the rules (claims "✅ Created the project" twice without a call) but whose tool
  // calls DO work — like OmniCoder 9B on Ollama — is not put on the "cannot call tools" list.
  const claimsButCanCall = (probes: number[], save: string[][], probeAnswers: boolean) => {
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req) {
      if (modelId === 'p/plan') {
        yield { type: 'token', text: '{"level":"normal","action":"answer"}' };
        yield { type: 'done' };
        return;
      }
      const probe = req.tools?.length === 1 && req.tools[0].function.name === 'make_pictures';
      if (probe) {
        probes.push(modelId === 'p/normal' ? 1 : 0);
        if (probeAnswers) yield { type: 'tool_call', index: 0, id: 'p', name: 'make_pictures', arguments: '{"prompts":["a red apple"]}' };
        else yield { type: 'token', text: 'Sure! Here is your red apple picture.' };
        yield { type: 'done' };
        return;
      }
      if (modelId === 'p/normal') yield { type: 'thinking', text: 'I should create the project. '.repeat(40) };
      if (modelId === 'p/normal') yield { type: 'token', text: '✅ Creating the Project Now — index.html written.' };
      else if (!req.messages.some((m) => m.role === 'tool')) yield { type: 'tool_call', index: 0, id: 'w', name: 'write_file', arguments: '{"project":"G","path":"index.html","content":"x"}' };
      else yield { type: 'token', text: 'Wrote index.html for real.' };
      yield { type: 'done' };
    };
    return deps({ stream, tools: () => projectTools([]), noTools: { load: () => [], save: (m) => save.push(m.map((e) => e.model)) } });
  };
  it('R46: a model that claims the work but passes the test call is NOT listed, and the real reason is logged', async () => {
    const probes: number[] = [];
    const saved: string[][] = [];
    try {
      const evs = await turn('make the site', claimsButCanCall(probes, saved, true));
      expect(probes).toEqual([1]);
      expect(NO_TOOLS.has('p/normal')).toBe(false);
      expect(saved.flat()).not.toContain('p/normal');
      const note = evs.find((e) => e.type === 'watch' && /test call DID work/.test(e.note)) as { note: string } | undefined;
      expect(note?.note).toMatch(/not listed/);
      expect(note?.note).toMatch(/thinking ate the step/);
      // This turn still gets done.
      expect(done(evs).message.text).toBe('Wrote index.html for real.');
    } finally {
      NO_TOOLS.clear();
    }
  });
  it('R46: only a failed test call lists the model — with the date and the reason, saved as an entry', async () => {
    const probes: number[] = [];
    const saved: string[][] = [];
    try {
      const evs = await turn('make the site', claimsButCanCall(probes, saved, false));
      expect(probes).toEqual([1]);
      expect(NO_TOOLS.has('p/normal')).toBe(true);
      expect(saved.at(-1)).toEqual(['p/normal']);
      expect(evs.some((e) => e.type === 'watch' && /test call also brought no tool call back \(listed for 24 h/.test(e.note))).toBe(true);
    } finally {
      NO_TOOLS.clear();
      NO_TOOLS_INFO.clear();
    }
  });
  it('R46: old plain names are dropped at once and re-tested; a listing older than 24 h is gone', async () => {
    const tested: string[] = [];
    const saved: unknown[][] = [];
    const stored: unknown[] = ['p/normal', 'p/colibri', { model: 'p/old', at: Date.now() - 25 * 3600_000, why: 'x' }, { model: 'p/hard', at: Date.now() - 3600_000, why: 'its test call failed' }];
    const probeTools = async (_o: string, m: string) => (tested.push(m), m === 'p/colibri' ? false : true);
    let used = '';
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req) {
      if (modelId === 'p/plan') {
        yield { type: 'token', text: '{"level":"normal","action":"answer"}' };
        yield { type: 'done' };
        return;
      }
      if (req.tools?.length) used ||= modelId;
      yield { type: 'token', text: 'Done.' };
      yield { type: 'done' };
    };
    try {
      await turn('make the site', deps({ stream, tools: () => projectTools([]), probeTools, noTools: { load: () => stored, save: (e) => saved.push(e) } }));
      await new Promise((r) => setTimeout(r, 20));
      // The 9B (old plain name) did the work itself: it was not switched away.
      expect(used).toBe('p/normal');
      expect(tested.sort()).toEqual(['p/colibri', 'p/normal']);
      expect([...NO_TOOLS].sort()).toEqual(['p/colibri', 'p/hard']);
      const last = saved.at(-1) as { model: string; at: number; why: string }[];
      expect(last.map((e) => e.model).sort()).toEqual(['p/colibri', 'p/hard']);
      expect(last.find((e) => e.model === 'p/colibri')?.why).toMatch(/re-tested/);
    } finally {
      NO_TOOLS.clear();
      NO_TOOLS_INFO.clear();
    }
  });
  it('R46: a tool turn asks for a window that holds the whole prompt and the tool list', async () => {
    const ctx: number[] = [];
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req) {
      if (modelId === 'p/plan') {
        yield { type: 'token', text: '{"level":"normal","action":"answer"}' };
        yield { type: 'done' };
        return;
      }
      if (req.tools?.length && req.numCtx) ctx.push(req.numCtx);
      yield { type: 'token', text: 'Done.' };
      yield { type: 'done' };
    };
    await turn('make the site', deps({ stream, tools: () => projectTools([]) }));
    expect(ctx[0]).toBeGreaterThanOrEqual(32768);
    expect(contextFor([{ content: 'x'.repeat(150_000) }], [])).toBe(65536);
    expect(contextFor([{ content: 'x'.repeat(40_000) }], [{ big: 'y'.repeat(4000) }])).toBe(32768);
  });
  it('the tools note is never shown, also when a model repeats it', () => {
    expect(stripToolNote('Done.\n\n[Tools that really ran for this answer: Creating project X ✓]')).toBe('Done.');
    expect(stripToolNote('Done.\n\n(HiveMind note, not to be repeated: tools that really ran for this answer: a ✓)')).toBe('Done.');
    expect(stripToolNote('Plain [link](x) text')).toBe('Plain [link](x) text');
  });
  it('finds files the answer claims to have changed that no tool wrote', () => {
    const answer = [
      'images/sleeping.png: Updated with the verified result.',
      '- images/picture-24.png: Replaced with the new version.',
      'The website files (index.html, game.html) remain as they were.',
      'Copied picture 3 to images/eating.png.',
    ].join('\n');
    expect(falseFileClaims(answer, new Set(['images/eating.png']))).toEqual(['images/sleeping.png', 'images/picture-24.png']);
    expect(falseFileClaims(answer, new Set(['images/eating.png', 'images/sleeping.png', 'images/picture-24.png']))).toEqual([]);
  });
  it('an unchecked picture is never reported as passed or failed', () => {
    const t = verdictText(24, { problems: [] });
    expect(t).toMatch(/NOT checked/);
    expect(t).toMatch(/check_picture/);
  });
  it('make_pictures can use a checkpoint with LoRAs; list_image_models finds them by name', async () => {
    const all = { checkpoints: ['realgood/waiIllustriousSDXL_v170.safetensors', 'flux/klein.safetensors'], loras: ['char/Snorlax.safetensors', 'char/good/Snorlax__-_Pokemon_Illustrious.safetensors', 'style/Dramatic Lighting Slider.safetensors'] };
    const list = imageModelList(all, 'snorlax');
    expect(list).toContain('Snorlax__-_Pokemon_Illustrious');
    expect(list).not.toContain('Dramatic');
    expect(imageModelList(all, 'light')).toContain('Dramatic Lighting Slider');
    expect(pictureStyle({ prompts: ['x'] })).toBeUndefined();
    expect(pictureStyle({ model: 'm.safetensors', loras: [{ name: 'a', strength: 0.8 }, 'b', { name: '' }], negative: 'nsfw', width: 1217 })).toEqual({
      model: 'm.safetensors',
      loras: [{ name: 'a', strength: 0.8 }, { name: 'b' }],
      negative: 'nsfw',
      width: 1216,
    });
    const styles: unknown[] = [];
    const m = toolModel([
      [{ name: 'list_image_models', arguments: '{"search":"snorlax"}' }],
      [{ name: 'make_pictures', arguments: JSON.stringify({ prompts: ['snorlax, sleeping'], model: all.checkpoints[0], loras: [{ name: all.loras[1], strength: 0.85 }] }) }],
    ]);
    const makeImages: ChatAgentDeps['makeImages'] = async (o) => {
      styles.push(o.style);
      o.onImage({ path: 'chats/c1/picture-1.png', name: 'picture-1.png', prompt: o.prompts[0] });
    };
    const evs = await turn('build a snorlax site', deps({ stream: m.stream, tools: () => projectTools([]), makeImages, imageModels: async () => all }));
    expect(styles).toEqual([{ model: all.checkpoints[0], loras: [{ name: all.loras[1], strength: 0.85 }], negative: expect.stringContaining('costume') }]);
    expect(m.reqs.some((r) => r.messages.some((x) => x.role === 'tool' && /Snorlax__-_Pokemon_Illustrious/.test(String(x.content))))).toBe(true);
    expect(evs.filter((e) => e.type === 'image')).toHaveLength(1);
  });
  it('never asks a second question in a row: the answer to a question is acted on', async () => {
    const asked = { ...msg('assistant', 'What kind of people?'), meta: { buttons: ['General', 'Pros'] } } as ChatTurnMessage;
    const m = fakeModels({ plan: '{"level":"normal","action":"ask","question":"Which age?","buttons":["Young","Old"]}', answers: ['Going ahead.'] });
    const evs = await turn('General', deps({ stream: m.stream }), { history: [msg('user', 'research it'), asked] });
    expect(evs.some((e) => e.type === 'ask')).toBe(false);
    expect(done(evs).message.text).toBe('Going ahead.');
  });
  it('"check the pictures yourself" is done, never answered with a question back', async () => {
    const m = fakeModels({ plan: '{"level":"normal","action":"ask","question":"Which pictures are wrong?","buttons":["5","6"]}', answers: ['Checked them.'] });
    const evs = await turn('check pictures 5 to 8 yourself and tell me which are wrong', deps({ stream: m.stream }));
    expect(evs.some((e) => e.type === 'ask')).toBe(false);
    expect(done(evs).message.text).toBe('Checked them.');
  });
  it('ask buttons written as objects become their text, not [object Object]', async () => {
    const m = fakeModels({ plan: '{"level":"easy","action":"ask","question":"Which?","buttons":[{"label":"Portfolio"},{"text":"Blog"},"Theme"]}' });
    const evs = await turn('make something interesting', deps({ stream: m.stream }));
    expect((evs.find((e) => e.type === 'ask') as { buttons: string[] }).buttons).toEqual(['Portfolio', 'Blog', 'Theme']);
    expect(buttonText({ option: 'x' })).toBe('x');
  });
  it('only one system message, at the start (colibri/Qwen refuse a later one)', async () => {
    const reqs: ChatRequest[] = [];
    const m = fakeModels({ answers: ['ok'] });
    const stream: ChatAgentDeps['stream'] = async function* (o, id, req, sig) {
      reqs.push(req);
      yield* m.stream(o, id, req, sig);
    };
    const summary = { ...msg('summary', 'earlier stuff') } as ChatTurnMessage;
    await turn('hello there friend', deps({ stream }), { history: [summary, msg('user', 'a'), msg('assistant', 'b')] });
    for (const r of reqs) expect(r.messages.slice(1).some((x) => x.role === 'system')).toBe(false);
    const answerReq = reqs.at(-1)!;
    expect(String(answerReq.messages.at(-1)!.content)).toMatch(/^\(Reply in the same language/);
    expect(foldSystem([{ role: 'system', content: 'a' }, { role: 'user', content: 'u' }, { role: 'system', content: 'late' }])).toEqual([
      { role: 'system', content: 'a\n\nlate' },
      { role: 'user', content: 'u' },
    ]);
  });
  it('auto mode: the planner picks the level (and model) for each message', async () => {
    const auto = [{ kind: 'mode', id: 'auto', name: 'Auto' }] as ChatAttachment[];
    const hard = await turn('build me a website', deps({ stream: fakeModels({ plan: '{"level":"hard","action":"answer","why":"code"}' }).stream }), { attachments: auto });
    // Auto now reports the tier it chose (deep for a hard task), not a vague "auto", so the user sees the pick.
    expect(hard.find((e) => e.type === 'model')).toMatchObject({ model: 'p/hard', level: 'hard', mode: 'deep' });
    expect((hard.find((e) => e.type === 'model') as { reason: string }).reason).toMatch(/^Auto picked deep/);
    const easy = await turn('hi!', deps({ stream: fakeModels({ plan: '{"level":"easy","action":"answer","why":"greeting"}' }).stream }), { attachments: auto });
    expect(easy.find((e) => e.type === 'model')).toMatchObject({ model: 'p/easy', level: 'easy' });
    // "keep going" stays on the level of the answer it continues.
    const prev = { ...msg('assistant', 'Part one of the site'), meta: { level: 'hard', model: 'p/hard' } } as ChatTurnMessage;
    const cont = await turn('keep going', deps({ stream: fakeModels({ plan: '{"level":"easy","action":"answer","why":"short"}' }).stream }), { attachments: auto, history: [msg('user', 'build it'), prev] });
    expect(cont.find((e) => e.type === 'model')).toMatchObject({ model: 'p/hard', level: 'hard' });
  });
  it('"keep going" continues the last answer from its last words instead of starting over', async () => {
    const reqs: ChatRequest[] = [];
    const m = fakeModels({ answers: ['the rest'] });
    const stream: ChatAgentDeps['stream'] = async function* (o, id, req, sig) {
      reqs.push(req);
      yield* m.stream(o, id, req, sig);
    };
    await turn('ga door', deps({ stream }), { history: [msg('user', 'write a long guide'), msg('assistant', 'Step 1 done. Step 2: install the')] });
    const sys = String(reqs.at(-1)!.messages[0].content);
    expect(sys).toMatch(/KEEP GOING/);
    expect(sys).toMatch(/Step 2: install the»/);
  });
  it('an answer cut off by the length limit goes on where it stopped', async () => {
    const reqs: ChatRequest[] = [];
    let n = 0;
    const stream: ChatAgentDeps['stream'] = async function* (o, id, req, sig) {
      if (String(req.messages[0]?.content ?? '').startsWith('You plan ONE turn')) {
        yield* fakeModels().stream(o, id, req, sig);
        return;
      }
      reqs.push(req);
      n++;
      if (n === 1) {
        yield { type: 'token', text: 'First half, ' } as StreamChunk;
        yield { type: 'done', inputTokens: 30000, outputTokens: 2000, stopped: 'length' } as StreamChunk;
      } else {
        yield { type: 'token', text: 'second half.' } as StreamChunk;
        yield { type: 'done', inputTokens: 100, outputTokens: 10 } as StreamChunk;
      }
    };
    const evs = await turn('write a long story', deps({ stream }));
    expect(done(evs).message.text).toBe('First half, second half.');
    expect(evs.some((e) => e.type === 'status' && /ran out of room/.test(e.text))).toBe(true);
    expect(String(reqs[1].messages.at(-1)!.content)).toMatch(/cut off mid-answer[\s\S]*First half,»/);
    expect(reqs[1].numCtx).toBe(65536);
  });
  it('earlier answers tell the model which tools really ran', async () => {
    const reqs: ChatRequest[] = [];
    const m = fakeModels({ answers: ['ok'] });
    const stream: ChatAgentDeps['stream'] = async function* (o, id, req, sig) {
      reqs.push(req);
      yield* m.stream(o, id, req, sig);
    };
    const prev = { ...msg('assistant', 'Made your site.'), events: [{ type: 'tool', name: 'Writing index.html', status: 'start' }, { type: 'tool', name: 'Writing index.html', status: 'done' }] } as ChatTurnMessage;
    await turn('change the title please', deps({ stream }), { history: [msg('user', 'make a site'), prev] });
    expect(reqs.at(-1)!.messages.some((x) => x.role === 'assistant' && /tools that really ran for this answer: Writing index.html ✓/i.test(String(x.content)))).toBe(true);
  });
  it('ultra mode: helpers work out the parts first, the main model gets their notes', async () => {
    const reqs: ChatRequest[] = [];
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req) {
      reqs.push(req);
      const sys = String(req.messages[0].content);
      const text = modelId === 'p/plan' ? '{"level":"hard","action":"answer"}' : sys.startsWith('Split the user') ? '{"parts":["layout","css"]}' : /one helper of several/.test(sys) ? 'helper work' : 'final';
      yield { type: 'token', text };
      yield { type: 'done' };
    };
    const evs = await turn('build me a site', deps({ stream }), { attachments: [{ kind: 'mode', id: 'ultra', name: 'Ultra' }] });
    expect(evs.filter((e) => e.type === 'tool' && e.status === 'done').map((e) => (e as { name: string }).name)).toEqual(['Helper 1 of 2: layout', 'Helper 2 of 2: css']);
    expect(String(reqs.at(-1)!.messages[0].content)).toMatch(/<part n="1" task="layout">\nhelper work/);
    expect(reqs.at(-1)!.think).toBe(true);
    expect(done(evs).message.text).toBe('final');
  });
});

describe('chat agent — a retry goes on where it stopped', () => {
  const memoryStore = () => {
    const m = new Map<string, TurnProgress>();
    const store: ProgressStore = { load: (k) => (m.has(k) ? structuredClone(m.get(k)) : undefined), save: (k, p) => void m.set(k, structuredClone(p)), clear: (k) => void m.delete(k) };
    return { m, store };
  };
  it('keeps finished ultra helpers and tools, and only does what is left', async () => {
    const { m, store } = memoryStore();
    const log: string[] = [];
    const helperCalls: string[] = [];
    let crash = true;
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req) {
      const sys = String(req.messages[0].content);
      if (modelId === 'p/plan') yield { type: 'token', text: '{"level":"hard","action":"answer"}' };
      else if (sys.startsWith('Split the user')) yield { type: 'token', text: '{"parts":["layout","css"]}' };
      else if (/one helper of several/.test(sys)) {
        helperCalls.push(String(req.messages.at(-1)!.content));
        yield { type: 'token', text: 'helper work' };
      } else if (crash) {
        // The first time: one file gets written, then the turn dies (a restart, a stop).
        if (!req.messages.some((x) => x.role === 'tool')) yield { type: 'tool_call', index: 0, id: 'a', name: 'write_file', arguments: '{"path":"index.html"}' };
        else throw new Error('connection lost');
      } else {
        if (/THIS REQUEST WAS INTERRUPTED[\s\S]*Writing index.html/.test(sys) && !req.messages.some((x) => x.role === 'tool')) yield { type: 'tool_call', index: 0, id: 'b', name: 'write_file', arguments: '{"path":"style.css"}' };
        else yield { type: 'token', text: 'All done.' };
      }
      yield { type: 'done' };
    };
    const tools = (): AgentTool[] => [
      { def: { type: 'function', function: { name: 'write_file', parameters: { type: 'object', properties: {} } } }, label: (a) => `Writing ${String(a.path)}`, run: async (a) => (log.push(String(a.path)), { text: `Wrote ${String(a.path)}`, link: `/p/${String(a.path)}` }) },
    ];
    const user = msg('user', 'build the site');
    const run = () => collect({ ownerId: 'u1', chat: chat(), history: [], message: user, attachments: [{ kind: 'mode', id: 'ultra', name: 'Ultra' }], signal: new AbortController().signal }, deps({ stream, tools, progress: store }));
    const first = await run();
    expect(first.some((e) => e.type === 'error')).toBe(true);
    expect(helperCalls).toHaveLength(2);
    expect(log).toEqual(['index.html']);
    crash = false;
    const second = await run();
    expect(helperCalls).toHaveLength(2); // the helpers did not run again
    expect(log).toEqual(['index.html', 'style.css']); // index.html was not written again
    expect(second.some((e) => e.type === 'tool' && e.name === 'Writing index.html' && e.detail === 'done before the retry')).toBe(true);
    expect(second.some((e) => e.type === 'model' && e.mode === 'ultra')).toBe(true);
    expect(done(second).message.text).toContain('All done.');
    expect(m.size).toBe(0); // finished: nothing kept
  });
});

describe('chat agent — history and waiting', () => {
  it('numbers the pictures made in the chat with their prompts', () => {
    const a = { ...msg('assistant', 'x', ['a.png', 'b.png']), events: [{ type: 'image', path: 'b.png', name: 'b', prompt: 'a gym' }] } as ChatTurnMessage;
    expect(picturesMadeIn([msg('user', 'hi'), a])).toEqual([{ n: 1, path: 'a.png' }, { n: 2, path: 'b.png', prompt: 'a gym' }]);
  });
  it('after a compaction the agent reads the summary plus the newer messages', () => {
    const m1 = msg('user', 'one');
    const m2 = msg('assistant', 'two');
    const m3 = msg('user', 'three');
    const sum = { ...msg('summary', 'one and two'), meta: { compactedUpTo: m2.id } };
    expect(agentHistory([m1, m2, m3, sum]).map((m) => m.text)).toEqual(['one and two', 'three']);
    expect(agentHistory([m1, m2]).length).toBe(2);
  });
  it('ticks while a slow model loads', async () => {
    const out: unknown[] = [];
    // Loads until two ticks were seen (a fixed 35 ms was too short on a busy PC); 3 s at most.
    async function* slow() {
      for (let i = 0; i < 300 && out.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
      yield 'x';
    }
    for await (const v of ticking(slow(), 10)) out.push(v);
    expect(out.filter((v) => (v as { type?: string }).type === 'tick').length).toBeGreaterThanOrEqual(2);
    expect(out.at(-1)).toBe('x');
  });
});

describe('chat agent — room in a long tool loop', () => {
  it('shortens files already written and old results, keeps the last step whole', () => {
    const big = Array.from({ length: 200 }, (_, i) => `line ${i}`).join('\n');
    const call = (id: string) => ({ id, name: 'write_file', arguments: JSON.stringify({ project: 'p', path: `${id}.html`, content: big }) });
    const msgs: ChatRequest['messages'] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'build it' },
      { role: 'assistant', content: '', toolCalls: [call('a')] },
      { role: 'tool', content: 'x'.repeat(2000), toolCallId: 'a' },
      { role: 'assistant', content: '', toolCalls: [call('b')] },
      { role: 'tool', content: 'y'.repeat(2000), toolCallId: 'b' },
    ];
    const out = compactSteps(msgs, 2);
    expect(JSON.parse(out[2].toolCalls![0].arguments).content).toMatch(/^\(200 lines — already written/);
    expect(out[3].content.length).toBeLessThan(400);
    expect(out[4]).toBe(msgs[4]);
    expect(out[5]).toBe(msgs[5]);
    expect(out[1]).toBe(msgs[1]);
  });
});

// The request of 2026-12-06 that "made one image, then stopped": a game change that also asked for pictures was
// planned as a picture-only turn (no tools), wrote 16 prompts, made only 1 picture and never touched the code.
const GAME_ASK =
  "Okay, the game is functioning now, but I want the game to be feeding Snorlax, the food. Like I grab a feeder and he gets happy or unhappy depending on the food and it's going to be a random. And I need to score like 10 plus food. Every time I feed him one, he should get plus two and he should be happy. If there's images needed for this, make images also.";

describe('chat agent — pictures that are part of code work', () => {
  it('a game change that also wants pictures is a tool turn, not a picture-only turn', () => {
    expect(picturesForWork(GAME_ASK)).toBe(true);
    const p = heuristicPlan(GAME_ASK, false);
    expect(p.action).toBe('answer');
    expect(p.why).toBe('pictures for the work');
    // Plain picture requests stay picture turns.
    expect(heuristicPlan('make 4 pictures of snorlax playing a game', false).action).toBe('images');
    expect(heuristicPlan('make an image of a cat', false).action).toBe('images');
  });
  it('even when the planner says "images", the agent with its tools does the work (no picture-only turn)', async () => {
    let made = 0;
    const m = fakeModels({ plan: '{"level":"normal","action":"images","count":1}', answers: ['I added the feeding mechanic.'] });
    const evs = await turn(GAME_ASK, deps({ stream: m.stream, makeImages: async () => void made++ }));
    expect(made).toBe(0);
    expect(evs.some((e) => e.type === 'tool' && /Making \d+ picture/.test(e.name))).toBe(false);
    expect(done(evs).message.text).toBe('I added the feeding mechanic.');
  });
});

describe('chat agent — ▶ Continue', () => {
  const stopped = (text: string, events: ChatEvent[], meta: ChatTurnMessage['meta'] = {}, images?: string[]) => ({ ...msg('assistant', text, images), meta, events });

  it('builds the done-summary from the stopped turn: tools, links, failures, pictures, error, how it ended', () => {
    const turnMsg = stopped(
      'I wrote the page and started on the game',
      [
        { type: 'tool', name: 'Writing index.html', status: 'start' },
        { type: 'tool', name: 'Writing index.html', status: 'done', link: '/api/projects/preview/x/index.html' },
        { type: 'tool', name: 'Testing Snorlax Web in a browser', status: 'done' },
        { type: 'tool', name: 'Testing Snorlax Web in a browser', status: 'done' },
        { type: 'tool', name: 'Writing js/game.js', status: 'error', detail: 'disk full' },
        { type: 'image', path: 'chats/c1/picture-1.png', name: 'picture-1.png', prompt: 'a berry' },
        { type: 'error', message: 'Stopped.' },
      ],
      { error: 'Stopped.' },
    );
    const c = continueFrom(msg('user', 'rebuild the site'), turnMsg);
    expect(c.request).toBe('rebuild the site');
    expect(c.reason).toBe('Stopped.');
    expect(c.madeImages).toBe(1);
    expect(c.summary).toContain('- Writing index.html — /api/projects/preview/x/index.html');
    expect(c.summary).toContain('Testing Snorlax Web in a browser (2x)');
    expect(c.summary).toContain('Writing js/game.js: disk full');
    expect(c.summary).toContain('picture-1.png — a berry');
    expect(c.summary).toContain('«I wrote the page and started on the game»');
  });

  it('knows why a turn is unfinished (error, out of steps, fewer pictures than prompts) and when it is done', () => {
    expect(turnUnfinished({ role: 'assistant', meta: { error: RESTART_STOP } })).toBe(RESTART_STOP);
    expect(turnUnfinished({ role: 'assistant', events: [{ type: 'watch', level: 'info', note: 'Used all 20 tool steps — it writes a summary' }] })).toMatch(/tool steps/);
    expect(turnUnfinished({ role: 'assistant', text: '```prompt\na\n```\n```prompt\nb\n```', images: ['p1.png'] })).toMatch(/made 1 of the 2/);
    expect(turnUnfinished({ role: 'assistant', text: 'All done.', events: [{ type: 'tool', name: 'Writing a', status: 'done' }] })).toBeUndefined();
    expect(turnUnfinished({ role: 'assistant', meta: { buttons: ['Yes'] } })).toBeUndefined();
  });

  it('a continue turn never asks first or splits into jobs, gets the summary, and works on what is left', async () => {
    const m = fakeModels({
      plan: '{"level":"normal","action":"ask","unclear":"messy","question":"Which one?","buttons":["A","B"],"tasks":["fix menu","fix game"]}',
      answers: ['Finished the game part.'],
    });
    const prevUser = msg('user', 'fix the menu and make the game work');
    const prev = stopped('Fixed the menu.', [{ type: 'tool', name: 'Writing index.html', status: 'done' }, { type: 'watch', level: 'info', note: 'Used all 20 tool steps — it writes a summary of what it did and what is left' }]);
    const from = continueFrom(prevUser, prev);
    const evs = await collect(
      { ownerId: 'u1', chat: chat(), history: [prevUser, prev], message: { ...msg('user', '▶ Continue'), meta: { continueFrom: prev.id } }, attachments: NORMAL, signal: new AbortController().signal, continueFrom: from },
      deps({ stream: m.stream }),
    );
    expect(evs.some((e) => e.type === 'ask')).toBe(false);
    expect(evs.some((e) => e.type === 'job')).toBe(false);
    const answer = m.reqs.find((r) => isAnswer(r, 'p/normal'))!;
    const sys = String(answer.req.messages[0].content);
    expect(sys).toContain('THE USER PRESSED "CONTINUE"');
    expect(sys).toContain('- Writing index.html');
    expect(sys).toContain('«fix the menu and make the game work»');
    expect(sys).toMatch(/Do ONLY what is still left/);
    expect(String(answer.req.messages.at(-1)!.content)).toMatch(/Continue: finish the request that stopped/);
    expect(done(evs).message.text).toBe('Finished the game part.');
  });

  it('a picture turn that made 1 of 4: continue makes only the 3 missing pictures with the prompts it already wrote', async () => {
    const m = fakeModels({ plan: '{"level":"normal","action":"images","count":4}' });
    const prevUser = msg('user', 'make 4 pictures of a cat');
    const prev = stopped(
      ['one', 'two', 'three', 'four'].map((p) => `\`\`\`prompt\ncat ${p}\n\`\`\``).join('\n'),
      [{ type: 'image', path: 'chats/c1/picture-1.png', name: 'picture-1.png', prompt: 'cat one' }, { type: 'tool', name: 'Making 4 pictures', status: 'error', detail: 'ComfyUI went away' }],
      { error: 'ComfyUI went away' },
      ['chats/c1/picture-1.png'],
    );
    let got: string[] = [];
    const evs = await collect(
      { ownerId: 'u1', chat: chat(), history: [prevUser, prev], message: msg('user', '▶ Continue'), attachments: NORMAL, signal: new AbortController().signal, continueFrom: continueFrom(prevUser, prev) },
      deps({
        stream: m.stream,
        makeImages: async (o) => {
          got.push(...o.prompts);
          o.prompts.forEach((p, i) => o.onImage({ path: `chats/c1/picture-${(o.firstNumber ?? 1) + i}.png`, name: `picture-${(o.firstNumber ?? 1) + i}.png`, prompt: p }));
        },
      }),
    );
    expect(got).toEqual(['cat two', 'cat three', 'cat four']);
    // No answer model call: the prompts were already written (the one call left is the R51 closing after the pictures).
    expect(m.reqs.filter((r) => r.modelId !== 'p/plan' && !/You write the last words of a chat turn/.test(String(r.req.messages[0]?.content)))).toHaveLength(0);
    expect(evs.some((e) => e.type === 'tool' && e.name === 'Making 3 pictures')).toBe(true);
    expect(done(evs).message.images).toEqual(['chats/c1/picture-2.png', 'chats/c1/picture-3.png', 'chats/c1/picture-4.png']);
  });

  it('without enough prompts written, continue asks for prompts for only the missing pictures', async () => {
    const m = fakeModels({ plan: '{"level":"normal","action":"images","count":3}', answers: ['```prompt\ndog b\n```\n```prompt\ndog c\n```'] });
    const prevUser = msg('user', 'make 3 pictures of a dog');
    const prev = stopped('```prompt\ndog a\n```', [{ type: 'image', path: 'chats/c1/picture-1.png', name: 'picture-1.png' }, { type: 'error', message: 'Stopped.' }], { error: 'Stopped.' }, ['chats/c1/picture-1.png']);
    let got: string[] = [];
    await collect(
      { ownerId: 'u1', chat: chat(), history: [prevUser, prev], message: msg('user', '▶ Continue'), attachments: NORMAL, signal: new AbortController().signal, continueFrom: continueFrom(prevUser, prev) },
      deps({ stream: m.stream, makeImages: async (o) => (got.push(...o.prompts), o.prompts.forEach((p) => o.onImage({ path: `p-${p}.png`, name: 'x.png', prompt: p }))) }),
    );
    expect(got).toEqual(['dog b', 'dog c']);
    const sys = String(m.reqs.find((r) => isAnswer(r, 'p/normal'))!.req.messages[0].content);
    expect(sys).toMatch(/Write exactly 2 image prompts/);
    expect(sys).toMatch(/make only the 2 missing pictures/);
  });

  it('all pictures already made: continue makes nothing, and the AI says so from the facts', async () => {
    let made = 0;
    const m = fakeModels({ plan: '{"level":"normal","action":"images","count":2}', answers: ['Both of them are there already, so I made nothing new.'] });
    const prevUser = msg('user', 'make 2 pictures');
    const prev = stopped('```prompt\na\n```\n```prompt\nb\n```', [], { error: 'Stopped.' }, ['p1.png', 'p2.png']);
    const evs = await collect(
      { ownerId: 'u1', chat: chat(), history: [prevUser, prev], message: msg('user', '▶ Continue'), attachments: NORMAL, signal: new AbortController().signal, continueFrom: continueFrom(prevUser, prev) },
      deps({ stream: m.stream, makeImages: async () => void made++ }),
    );
    expect(made).toBe(0);
    expect(done(evs).message.text).toBe('Both of them are there already, so I made nothing new.');
    const asked = m.reqs.at(-1)!.req;
    expect(asked.tools).toBeUndefined();
    expect(JSON.stringify(asked.messages)).toMatch(/All 2 pictures of this request were already made/);
  });
});

describe('chat agent — stopped by a restart', () => {
  it('an answer stopped by HiveMind restarting is saved with the restart reason, so the chat offers Continue', async () => {
    const ac = new AbortController();
    const stream: ChatAgentDeps['stream'] = async function* (_o, _m, req) {
      if (String(req.messages[0]?.content ?? '').startsWith('You plan ONE turn')) {
        yield { type: 'token', text: '{"action":"answer"}' } as StreamChunk;
        return;
      }
      yield { type: 'token', text: 'Half an answer' } as StreamChunk;
      ac.abort(RESTART_STOP);
      throw new Error('aborted');
    };
    const evs = await collect({ ownerId: 'u1', chat: chat(), history: [], message: msg('user', 'write a long story'), attachments: NORMAL, signal: ac.signal }, deps({ stream }));
    const d = done(evs).message;
    expect(d.meta?.error).toBe(RESTART_STOP);
    expect(turnUnfinished(d)).toBe(RESTART_STOP);
  });
});

describe('chat agent — ▶ Continue of a dictated request', () => {
  it('does not ask first again, even though the original request looks dictated', async () => {
    const m = fakeModels({ plan: '{"level":"normal","action":"answer"}', answers: ['Did the rest.'] });
    const dictatedAsk = 'ok so we gonna fix the menu thing and then the game thing and also make the scroll work and after that check if the pictures load and then maybe change the colors a bit and test it all together please'.repeat(2);
    const prevUser = msg('user', dictatedAsk);
    const prev = { ...msg('assistant', 'Fixed the menu.'), meta: { error: 'Stopped.' }, events: [{ type: 'tool', name: 'Writing index.html', status: 'done' }] as ChatEvent[] };
    const evs = await collect(
      { ownerId: 'u1', chat: chat(), history: [prevUser, prev], message: msg('user', '▶ Continue'), attachments: NORMAL, signal: new AbortController().signal, continueFrom: continueFrom(prevUser, prev) },
      deps({ stream: m.stream }),
    );
    expect(evs.some((e) => e.type === 'ask')).toBe(false);
    expect(done(evs).message.text).toBe('Did the rest.');
  });
});

describe('chat agent — the CPU desk model directs (GPU models only for their steps)', () => {
  const tools = (log: string[]): AgentTool[] => [
    {
      def: { type: 'function', function: { name: 'write_file', parameters: { type: 'object', properties: {} } } },
      label: (a) => `Writing ${String(a.path)}`,
      run: async (a) => (log.push(`write ${String(a.path)}`), { text: `Wrote ${String(a.path)}` }),
    },
  ];
  const isPlan = (req: ChatRequest) => String(req.messages[0]?.content ?? '').startsWith('You plan ONE turn');

  it('a GPU model unloaded mid-turn: the director (desk model, CPU) carries the turn on with what was already done', async () => {
    const log: string[] = [];
    const seen: { modelId: string; req: ChatRequest }[] = [];
    let gpuCalls = 0;
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req) {
      seen.push({ modelId, req });
      if (modelId === 'p/plan' && isPlan(req)) {
        yield { type: 'token', text: '{"level":"normal","action":"answer"}' };
      } else if (modelId === 'p/normal') {
        gpuCalls++;
        if (gpuCalls === 1) yield { type: 'tool_call', index: 0, id: 'a', name: 'write_file', arguments: '{"path":"index.html"}' };
        // ComfyUI took the GPU: Ollama unloaded the model in the middle of the next step.
        else throw new Error('Ollama: model unloaded (connection reset)');
      } else if (modelId === 'p/plan') {
        yield { type: 'token', text: 'Done: index.html is written and the rest is finished.' };
      }
      yield { type: 'done' };
    };
    const evs = await turn('fix the website', deps({ stream, tools: () => tools(log), isGpuModel: async (_o, id) => id === 'p/normal' }));
    expect(evs.some((e) => e.type === 'error')).toBe(false);
    const notes = evs.filter((e): e is Extract<ChatEvent, { type: 'watch' }> => e.type === 'watch').map((e) => e.note);
    expect(notes.some((n) => /stopped mid-step .*the director .* carries the turn on/.test(n))).toBe(true);
    expect(done(evs).message.text).toContain('Done: index.html is written');
    expect(log).toEqual(['write index.html']); // nothing was done twice
    // The director got the same conversation: the tool result of the GPU model's step is in it.
    const directed = seen.find((x) => x.modelId === 'p/plan' && !isPlan(x.req))!;
    expect(directed.req.messages.some((x) => x.role === 'tool')).toBe(true);
  });

  it('without a GPU model behind it, a broken stream still fails the turn (nothing pretends to go on)', async () => {
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req) {
      if (isPlan(req)) yield { type: 'token', text: '{"level":"normal","action":"answer"}' };
      else throw new Error('connection lost');
      yield { type: 'done' };
    };
    const evs = await turn('fix the website', deps({ stream, tools: () => tools([]) }));
    expect(evs.some((e) => e.type === 'error')).toBe(true);
  });

  it('while the GPU is busy (ComfyUI draws), the step runs on the desk model instead of waiting', async () => {
    const used: string[] = [];
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req) {
      if (isPlan(req)) yield { type: 'token', text: '{"level":"normal","action":"answer"}' };
      else {
        used.push(modelId);
        yield { type: 'token', text: 'Done.' };
      }
      yield { type: 'done' };
    };
    const evs = await turn('fix the website', deps({ stream, tools: () => tools([]), gpuBusy: async () => true }));
    expect(used[0]).toBe('p/plan');
    expect(evs.some((e) => e.type === 'watch' && /Director: the GPU is busy/.test(e.note))).toBe(true);
  });

  it('picture checks run one at a time, and a check that hangs makes the picture "not checked" instead of holding the job', async () => {
    let active = 0;
    let most = 0;
    let checks = 0;
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req, signal) {
      if (isPlan(req)) {
        yield { type: 'token', text: '{"level":"normal","action":"answer"}' };
      } else if (modelId === 'p/eye') {
        checks++;
        active++;
        most = Math.max(most, active);
        try {
          // The second check hangs until its time limit stops it.
          if (checks === 2) await new Promise((_r, rej) => signal.addEventListener('abort', () => rej(new Error('aborted')), { once: true }));
          await new Promise((r) => setTimeout(r, 20));
          yield { type: 'token', text: '{"ok":true,"problems":[]}' };
        } finally {
          active--;
        }
      } else if (!req.messages.some((x) => x.role === 'tool')) {
        yield { type: 'tool_call', index: 0, id: 'a', name: 'make_pictures', arguments: '{"prompts":["a cat","a dog","a cow"],"model":"x.safetensors"}' };
      } else yield { type: 'token', text: 'Done: the pictures are made.' };
      yield { type: 'done' };
    };
    const makeImages: ChatAgentDeps['makeImages'] = async (o) => {
      o.prompts.forEach((pr, i) => o.onImage({ path: `chats/c1/p-${(o.firstNumber ?? 1) + i}.png`, name: `p-${i}.png`, prompt: pr }));
    };
    const evs = await turn('make the farm site with a cat, a dog and a cow', deps({
      stream, tools: () => tools([]), makeImages, pollMs: 5, checkMs: 100,
      pictures: (_o, paths) => paths.map(() => ({ data: Buffer.from('png'), ext: 'png' })),
    }));
    expect(most).toBe(1);
    const notes = evs.filter((e): e is Extract<ChatEvent, { type: 'watch' }> => e.type === 'watch').map((e) => e.note);
    expect(notes.some((n) => /NOT checked/.test(n))).toBe(true);
    expect(evs.some((e) => e.type === 'job' && e.status === 'done')).toBe(true);
  });

  /** A fake GPU studio: ComfyUI renders, the checker takes its turn on the GPU (or not), every step in one log. */
  function gpuStudio(o: { room?: 'none' | 'beside' | 'swap'; busy?: string; eye?: (n: number) => string } = {}) {
    const log: string[] = [];
    const eyeReqs: ChatRequest[] = [];
    let turns = 0;
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req) {
      if (isPlan(req)) {
        yield { type: 'token', text: '{"level":"normal","action":"answer"}' };
      } else if (modelId === 'p/eye') {
        eyeReqs.push(req);
        log.push('check');
        yield { type: 'token', text: o.eye ? o.eye(eyeReqs.length) : '{"ok":true,"problems":[]}' };
      } else if (!req.messages.some((x) => x.role === 'tool')) {
        yield { type: 'tool_call', index: 0, id: 'a', name: 'make_pictures', arguments: '{"prompts":["snorlax eating","snorlax sleeping","snorlax yawning"],"model":"x.safetensors","subject":"one Snorlax"}' };
      } else yield { type: 'token', text: 'Done: the pictures are made.' };
      yield { type: 'done' };
    };
    const shared: boolean[] = [];
    const makeImages: ChatAgentDeps['makeImages'] = async (mo) => {
      shared.push(!!mo.shareGpu);
      log.push('render');
      mo.prompts.forEach((pr, i) => mo.onImage({ path: `chats/c1/p-${(mo.firstNumber ?? 1) + i}.png`, name: `p-${i}.png`, prompt: pr }));
    };
    const freed: string[] = [];
    const d = deps({
      stream,
      tools: () => tools([]),
      makeImages,
      pollMs: 5,
      pictures: (_o, paths) => paths.map(() => ({ data: Buffer.from('png'), ext: 'png' })),
      isGpuModel: async () => true,
      checkerRoom: async () => o.room ?? 'swap',
      checkerTurn: async () => {
        turns++;
        if (o.busy) return { kind: 'busy', holder: o.busy };
        log.push('swap in');
        return { kind: 'gpu', release: async () => void log.push('swap out') };
      },
      freeGpu: async (_o, m) => (freed.push(m), true),
    });
    return { d, log, eyeReqs, shared, freed, turns: () => turns };
  }
  const watchNotes = (evs: ChatEvent[]) => evs.filter((e): e is Extract<ChatEvent, { type: 'watch' }> => e.type === 'watch').map((e) => e.note);

  it('R91: a pictures-only turn shows the live ⏳ "why it waits" line while the check waits for the GPU', async () => {
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req) {
      if (isPlan(req)) yield { type: 'token', text: '{"level":"normal","action":"images","count":1}' };
      else if (modelId === 'p/eye') yield { type: 'token', text: '{"ok":true,"problems":[]}' };
      else yield { type: 'token', text: '```prompt\nhim waving\n```' };
      yield { type: 'done' };
    };
    const d = deps({
      stream,
      makeImages: async (mo) => mo.prompts.forEach((pr, i) => mo.onImage({ path: `chats/c1/p-${(mo.firstNumber ?? 1) + i}.png`, name: `p-${i}.png`, prompt: pr })),
      pictures: () => [{ data: Buffer.from('png'), ext: 'png' }],
      canSee: async () => true,
      isGpuModel: async () => true,
      checkerRoom: async () => 'swap',
      checkerTurn: async (_o, _m, opts) => {
        opts.live?.('⏳ The picture check waits: ComfyUI is busy with another job (waited 5 s)');
        return { kind: 'gpu', release: async () => undefined };
      },
    });
    const evs = await turn('make a picture of him waving', d, { images: ['chats/c1/a.png'] });
    const at = evs.findIndex((e) => e.type === 'status' && e.text.startsWith('⏳ The picture check waits'));
    expect(at).toBeGreaterThan(0);
    // Shown while the pictures run, not only after the turn.
    expect(at).toBeLessThan(evs.findIndex((e) => e.type === 'tool' && /^Making 1 picture/.test(e.name) && e.status === 'done'));
  });

  it('checks take turns with ComfyUI on the GPU: render 1, swap, check, swap back, render the rest, swap, check them in one load', async () => {
    const g = gpuStudio({ room: 'swap' });
    const evs = await turn('make the farm site with a cat, a dog and a cow', g.d);
    // R25: the two pictures after the test picture are ONE ComfyUI queue (one 'render'), then one GPU turn for their checks.
    expect(g.log).toEqual(['render', 'swap in', 'check', 'swap out', 'render', 'swap in', 'check', 'check', 'swap out']);
    // Never on the CPU: every check runs in the GPU turn it was given, and never falls back to the CPU.
    expect(g.eyeReqs).toHaveLength(3);
    expect(g.eyeReqs.every((r) => !r.cpu && r.gpuHeld && r.gpuOnly && r.keepAlive === '2m')).toBe(true);
    const notes = watchNotes(evs);
    const at = (rx: RegExp) => notes.findIndex((n) => rx.test(n));
    expect(at(/Rendering the test picture/)).toBeGreaterThanOrEqual(0);
    expect(at(/Swapping the GPU to the checker \(eye\)/)).toBeGreaterThan(at(/Rendering the test picture/));
    expect(at(/do not both fit on the GPU — they take turns/)).toBeGreaterThan(0);
    expect(at(/Rendering 2 pictures/)).toBeGreaterThan(at(/they take turns/));
    expect(at(/Checking picture 2 \(1 of 2\)…/)).toBeGreaterThan(at(/Rendering 2 pictures/));
    expect(at(/Checking picture 3 \(2 of 2\)…/)).toBeGreaterThan(at(/Checking picture 2 \(1 of 2\)/));
    expect(at(/Checker unloaded — the GPU goes back to ComfyUI/)).toBeGreaterThan(0);
    expect(notes.some((n) => /vision model on the CPU/.test(n))).toBe(false);
    expect(g.shared.every((x) => !x)).toBe(true);
  });

  it('a wrong picture in the batch is said and remade, then checked again in its own GPU turn', async () => {
    let checks = 0;
    const g = gpuStudio({ room: 'swap', eye: () => (++checks === 3 ? '{"ok":false,"problems":["not Snorlax: a person in a costume"]}' : '{"ok":true,"problems":[]}') });
    const evs = await turn('make the farm site with a cat, a dog and a cow', g.d);
    expect(watchNotes(evs).some((n) => /Picture 3 is wrong \(not Snorlax: a person in a costume\) — remaking it/.test(n))).toBe(true);
    expect(g.log.slice(-4)).toEqual(['render', 'swap in', 'check', 'swap out']);
  });

  it('when the checker fits next to ComfyUI it checks while the next picture renders, and is unloaded at the end', async () => {
    const g = gpuStudio({ room: 'beside' });
    const evs = await turn('make the farm site with a cat, a dog and a cow', g.d);
    // The test picture still takes a GPU turn; after it the checker stays beside ComfyUI (no more swaps).
    expect(g.turns()).toBe(1);
    expect(g.eyeReqs.slice(1).every((r) => r.gpuHeld && r.gpuOnly && !r.cpu)).toBe(true);
    expect(g.shared.slice(1).every(Boolean)).toBe(true);
    expect(g.freed).toEqual(['p/eye']);
    expect(watchNotes(evs).some((n) => /fits on the GPU next to ComfyUI/.test(n))).toBe(true);
  });

  it('the GPU stays busy: no check on the CPU, the chat says so and asks wait / CPU / skip', async () => {
    const g = gpuStudio({ room: 'swap', busy: 'a training job' });
    const evs = await turn('make the farm site with a cat, a dog and a cow', g.d);
    expect(g.eyeReqs).toHaveLength(0);
    expect(watchNotes(evs).some((n) => /GPU busy \(a training job\) — picture 1 not checked; the checker does not run on the CPU without asking you/.test(n))).toBe(true);
    const ask = evs.find((e) => e.type === 'ask') as Extract<ChatEvent, { type: 'ask' }>;
    expect(ask.question).toBe('GPU busy — wait, check on the CPU (slow), or skip the check?');
    expect(ask.buttons).toEqual(['Wait for the GPU', 'Check on the CPU (slow)', 'Skip the check']);
    const done = evs.find((e) => e.type === 'done') as Extract<ChatEvent, { type: 'done' }>;
    expect(done.message.text).toMatch(/the GPU stayed busy \(a training job\), so pictures 1, 2, 3 could not be checked/);
    expect(done.message.meta?.buttons).toEqual(['Wait for the GPU', 'Check on the CPU (slow)', 'Skip the check']);
  });

  it('the user answers "Check on the CPU (slow)": the check runs on the CPU then, without taking a GPU turn', async () => {
    const g = gpuStudio({ room: 'swap', busy: 'a training job' });
    const stream: ChatAgentDeps['stream'] = async function* (o, modelId, req, sig) {
      if (!isPlan(req) && modelId !== 'p/eye' && !req.messages.some((x) => x.role === 'tool')) {
        yield { type: 'tool_call', index: 0, id: 'c', name: 'check_picture', arguments: '{"picture":1,"subject":"one Snorlax"}' };
        yield { type: 'done' };
        return;
      }
      yield* g.d.stream(o, modelId, req, sig);
    };
    const history = [
      msg('user', 'make snorlax pictures'),
      { ...msg('assistant', 'Not finished: the GPU stayed busy', ['chats/c1/p-1.png']), meta: { buttons: ['Wait for the GPU', 'Check on the CPU (slow)', 'Skip the check'], stuck: true } },
    ];
    await turn('Check on the CPU (slow)', { ...g.d, stream }, { history });
    expect(g.turns()).toBe(0);
    expect(g.eyeReqs).toHaveLength(1);
    expect(g.eyeReqs[0].cpu).toBe(true);
  });

  /** The local picture check as a fake: every call is one batch (one load + one unload in the real worker). */
  const localCheck = (clipText: number, log?: string[]) => {
    const batches: string[][] = [];
    const pictureCheck: NonNullable<ChatAgentDeps['pictureCheck']> = {
      ready: () => true,
      check: async (_o, b) => {
        batches.push(b.pictures);
        log?.push(`batch ${b.pictures.length}`);
        return { results: b.pictures.map(() => ({ tags: { snorlax: 0.9 }, clipText })), timing: { device: 'cuda' as const, loadS: 4, perPictureS: b.pictures.map(() => 0.5), unloadS: 0.2 } };
      },
    };
    return { pictureCheck, batches };
  };

  it('with the local picture check: the test picture, then the rest in ONE batch, a score line per picture, no vision model', async () => {
    const g = gpuStudio({ room: 'beside' });
    const lc = localCheck(0.33, g.log);
    const evs = await turn('make the farm site with a cat, a dog and a cow', { ...g.d, pictureCheck: lc.pictureCheck });
    expect(lc.batches).toEqual([['chats/c1/p-1.png'], ['chats/c1/p-2.png', 'chats/c1/p-3.png']]);
    // R25: the rest is one queue (one 'render'). R24: no reference pictures, so a text score is never a pass — the vision
    // model takes a second look at each picture (its GPU turns are in the log), it does not pass them on the text alone.
    expect(g.log).toEqual(['render', 'batch 1', 'swap in', 'check', 'swap out', 'render', 'batch 2', 'swap in', 'check', 'check', 'swap out']);
    expect(g.eyeReqs).toHaveLength(3);
    const notes = watchNotes(evs);
    expect(notes.some((n) => /^job1: Picture 1: no reference pictures to compare with — not a pass/.test(n))).toBe(true);
    expect(notes.some((n) => /matches the prompt text/.test(n))).toBe(false);
    expect(notes.some((n) => /Checked in one batch on the GPU: load 4s, 0\.5s per picture, then unloaded/.test(n))).toBe(true);
  });

  it('a score in doubt gets a second look from the vision model, all doubtful pictures of a batch at once', async () => {
    const g = gpuStudio({ room: 'swap' });
    const lc = localCheck(0.27);
    await turn('make the farm site with a cat, a dog and a cow', { ...g.d, pictureCheck: lc.pictureCheck });
    expect(lc.batches.map((b) => b.length)).toEqual([1, 2]);
    // Two GPU turns of the vision model: one for the test picture, one for both doubtful pictures of the batch.
    expect(g.turns()).toBe(2);
    expect(g.eyeReqs).toHaveLength(3);
  });

  it('check_picture with several pictures checks them in ONE call of the local checker', async () => {
    const g = gpuStudio({ room: 'swap' });
    const lc = localCheck(0.33);
    const stream: ChatAgentDeps['stream'] = async function* (o, modelId, req, sig) {
      if (!isPlan(req) && modelId !== 'p/eye' && !req.messages.some((x) => x.role === 'tool')) {
        yield { type: 'tool_call', index: 0, id: 'c', name: 'check_picture', arguments: '{"pictures":[1,2,3],"subject":"one Snorlax"}' };
        yield { type: 'done' };
        return;
      }
      yield* g.d.stream(o, modelId, req, sig);
    };
    const history = [msg('user', 'make snorlax pictures'), msg('assistant', 'Here they are', ['chats/c1/p-1.png', 'chats/c1/p-2.png', 'chats/c1/p-3.png'])];
    await turn('are they right?', { ...g.d, stream, pictureCheck: lc.pictureCheck }, { history });
    expect(lc.batches).toEqual([['chats/c1/p-1.png', 'chats/c1/p-2.png', 'chats/c1/p-3.png']]);
  });

  it('R71: "check only the last picture" checks exactly that picture itself; made-up scores of the AI never reach the user', async () => {
    const g = gpuStudio({ room: 'swap' });
    const lc = localCheck(0.33);
    let modelCalls = 0;
    const stream: ChatAgentDeps['stream'] = async function* (o, modelId, req, sig) {
      if (!isPlan(req) && modelId !== 'p/eye') {
        modelCalls++;
        yield { type: 'token', text: 'Picture 1 (91% passed), picture 2 (91% passed), picture 3 (91% passed)' };
        yield { type: 'done' };
        return;
      }
      yield* g.d.stream(o, modelId, req, sig);
    };
    const history = [msg('user', 'make snorlax pictures'), msg('assistant', 'Here they are', ['chats/c1/p-1.png', 'chats/c1/p-2.png', 'chats/c1/p-3.png'])];
    const evs = await turn('check only the last picture', { ...g.d, stream, pictureCheck: lc.pictureCheck }, { history });
    expect(lc.batches).toEqual([['chats/c1/p-3.png']]);
    // Its answer named pictures and scores the check never gave: asked once more, then the plain facts.
    expect(modelCalls).toBe(2);
    const done = evs.find((e): e is Extract<ChatEvent, { type: 'done' }> => e.type === 'done');
    expect(done?.message.text).toMatch(/^Picture 3: /);
    expect(done?.message.text).not.toMatch(/passed|Picture 1|Picture 2/);
    // R167: words that fit what the check found stay as the AI wrote them.
    const honest: ChatAgentDeps['stream'] = async function* (o, modelId, req, sig) {
      if (isPlan(req) || modelId === 'p/eye') return yield* g.d.stream(o, modelId, req, sig);
      yield { type: 'token', text: 'I looked at the last one again; the result is on its card.' };
      yield { type: 'done' };
    };
    const own = await turn('check only the last picture', { ...g.d, stream: honest, pictureCheck: lc.pictureCheck }, { history });
    expect(own.find((e): e is Extract<ChatEvent, { type: 'done' }> => e.type === 'done')?.message.text).toBe('I looked at the last one again; the result is on its card.');
    const model = evs.find((e): e is Extract<ChatEvent, { type: 'model' }> => e.type === 'model');
    expect(model?.reason ?? '').not.toMatch(/coding task/);
  });

  it('reads the answer to the GPU question', () => {
    const asked = { meta: { buttons: ['Wait for the GPU', 'Check on the CPU (slow)', 'Skip the check'] } };
    expect(gpuChoice(asked, 'Check on the CPU (slow)')).toBe('cpu');
    expect(gpuChoice(asked, 'Skip the check')).toBe('skip');
    expect(gpuChoice(asked, 'Wait for the GPU')).toBe('wait');
    expect(gpuChoice({ meta: { buttons: ['Keep going'] } }, 'use the cpu')).toBeUndefined();
  });
});

describe('chat agent — talks with the user', () => {
  const planOf = (action: 'images' | 'answer', extra = {}) => ({ level: 'normal' as const, action, count: 3, why: 't', ...extra });

  it('a picture request asks the size and style first; a settled one does not ask again', () => {
    const q = creativeAsk({ text: 'make 3 pictures of snorlax', plan: planOf('images'), earlier: [], picturesMade: 0, pictureAttached: false, skills: 0, lookAskedElsewhere: false })!;
    expect(q.question).toMatch(/Size[\s\S]*Style[\s\S]*Transparent/);
    expect(q.buttons).toContain('64×64 pixel art, transparent background');
    expect(q.buttons).toContain('Pick for me');
    expect(creativeAsk({ text: 'make 3 pixel art pictures of snorlax at 64x64', plan: planOf('images'), earlier: [], picturesMade: 0, pictureAttached: false, skills: 0 })).toBeUndefined();
    // Settled earlier in the chat, or by pictures already made: no question.
    expect(creativeAsk({ text: 'make 3 pictures of snorlax', plan: planOf('images'), earlier: ['everything in pixel art please'], picturesMade: 0, pictureAttached: false, skills: 0 })).toBeUndefined();
    expect(creativeAsk({ text: 'make 3 more pictures', plan: planOf('images'), earlier: [], picturesMade: 4, pictureAttached: false, skills: 0 })).toBeUndefined();
    expect(creativeAsk({ text: 'make 3 pictures, pick for me', plan: planOf('images'), earlier: [], picturesMade: 0, pictureAttached: false, skills: 0 })).toBeUndefined();
  });

  it('a game request asks what the game is (rules, controls, goal, look)', () => {
    const q = creativeAsk({ text: 'make me a snorlax game', plan: planOf('answer'), earlier: [], picturesMade: 0, pictureAttached: false, skills: 0 })!;
    expect(q.question).toMatch(/Rules[\s\S]*Controls[\s\S]*Look/);
    expect(q.buttons).toContain('Pick for me');
    expect(creativeAsk({ text: 'make me a snorlax game where you catch berries with the arrow keys', plan: planOf('answer'), earlier: [], picturesMade: 0, pictureAttached: false, skills: 0 })).toBeUndefined();
  });

  it('in a turn: the picture question comes with buttons, nothing is made, and the answer is acted on without asking again', async () => {
    let made = 0;
    const m = fakeModels({ plan: '{"level":"normal","action":"images","count":3}', answers: ['Should Snorlax be anime or more like a photo?', '```prompt\na\n```\n```prompt\nb\n```\n```prompt\nc\n```'] });
    const evs = await turn('make 3 pictures of snorlax', deps({ stream: m.stream, makeImages: async () => void made++ }));
    const ask = evs.find((e) => e.type === 'ask') as Extract<ChatEvent, { type: 'ask' }>;
    // R67: one short look question, the models as buttons, "Pick for me" last. R167: the AI asks it in its own words.
    expect(done(evs).message.text).toBe('Should Snorlax be anime or more like a photo?');
    expect(done(evs).message.meta?.askedFor).toBe('make 3 pictures of snorlax');
    expect(ask.buttons.at(-1)).toBe('Pick for me');
    expect(made).toBe(0);
    const history = [msg('user', 'make 3 pictures of snorlax'), done(evs).message];
    const next = await turn('Pick for me', deps({ stream: m.stream, makeImages: async () => void made++ }), { history });
    expect(next.some((e) => e.type === 'ask')).toBe(false);
  });

  it('says the plan before tool work, and progress lines as parts start and finish', async () => {
    const plan = '{"level":"normal","action":"answer","steps":["Write the game page","Test it in the browser"]}';
    let calls = 0;
    const stream: ChatAgentDeps['stream'] = async function* (_o, _m, req) {
      if (String(req.messages[0]?.content ?? '').startsWith('You plan ONE turn')) yield { type: 'token', text: plan };
      else if (calls++ === 0) yield { type: 'tool_call', index: 0, id: 'a', name: 'write_file', arguments: '{"path":"site/game.html"}' };
      else yield { type: 'token', text: 'Done: game.html is written.' };
      yield { type: 'done' };
    };
    const tools: AgentTool[] = [{ def: { type: 'function', function: { name: 'write_file', parameters: { type: 'object', properties: {} } } }, label: () => 'Writing game.html', run: async () => ({ text: 'Wrote it' }) }];
    const evs = await turn('fix the menu of the website', deps({ stream, tools: () => tools }));
    const says = evs.filter((e): e is Extract<ChatEvent, { type: 'say' }> => e.type === 'say');
    expect(says[0].text).toBe("I'm going to: 1) Write the game page 2) Test it in the browser");
    expect(evs.indexOf(says[0])).toBeLessThan(evs.findIndex((e) => e.type === 'tool'));
    expect(says.map((x) => x.text)).toEqual(expect.arrayContaining(['Writing game.html…', 'game.html written.']));
    expect(planLine({ level: 'normal', action: 'answer', count: 1, why: '' })).toBeUndefined();
    expect(progressLine('make_pictures', { prompts: ['a', 'b', 'c'] }, 'start', { pictures: 2 })).toBe('Now making 3 pictures in the background (2 made so far)…');
    expect(progressLine('read_file', {}, 'start', { pictures: 0 })).toBeUndefined();
  });

  it('stuck: it asks a short question with buttons instead of just ending, and ▶ Continue still shows', async () => {
    const steps = ["I'll make the pictures next.", 'Next I will write the game file.', 'Then I will test it.'];
    let i = 0;
    const stream: ChatAgentDeps['stream'] = async function* (_o, _m, req) {
      if (String(req.messages[0]?.content ?? '').startsWith('You plan ONE turn')) yield { type: 'token', text: '{"level":"normal","action":"answer"}' };
      else if (i++ === 0) yield { type: 'tool_call', index: 0, id: 'a', name: 'write_file', arguments: '{"path":"a.html"}' };
      else yield { type: 'token', text: steps[Math.min(i - 2, 2)] };
      yield { type: 'done' };
    };
    const tools: AgentTool[] = [{ def: { type: 'function', function: { name: 'write_file', parameters: { type: 'object', properties: {} } } }, label: () => 'Writing a.html', run: async () => ({ text: 'Wrote it' }) }];
    const evs = await turn('fix the website menu', deps({ stream, tools: () => tools }));
    const ask = evs.find((e) => e.type === 'ask') as Extract<ChatEvent, { type: 'ask' }>;
    expect(ask.question).toMatch(/^Not done: /);
    expect(ask.buttons[0]).toBe('Find out why and fix it');
    const message = done(evs).message;
    expect(message.meta?.buttons).toEqual(ask.buttons);
    expect(turnUnfinished({ ...message, events: evs })).toMatch(/^It stopped with work left/);
    // Pictures that are the task itself are never "skipped"; a side picture can be left out; going on only where it helps.
    expect(stuckChoices('no picture was made', true)).toEqual(['Find out why and fix it', 'Try a different way', 'Stop here and tell me what you have']);
    expect(stuckChoices('picture 2 failed')).toContain('Do it without pictures');
    expect(stuckChoices('job1 was still running')).toContain('Keep going');
    expect(message.meta?.stuckPlan?.options[0].do).toMatch(/find out WHY/);
  });
});

describe('chat agent — the four coupled fixes (right model, escalate, real completion, compact)', () => {
  const codeTools = (log: string[] = []): AgentTool[] => [
    { def: { type: 'function', function: { name: 'write_file', parameters: { type: 'object', properties: {} } } }, label: (a) => `Writing ${String(a.path)}`, run: async (a) => (log.push(`write ${String(a.path)}`), { text: 'Wrote it' }) },
    { def: { type: 'function', function: { name: 'test_site', parameters: { type: 'object', properties: {} } } }, label: () => 'Testing the site', run: async () => (log.push('test'), { text: 'test_site: no visible problems' }) },
  ];
  const models = (evs: ChatEvent[]) => evs.filter((e): e is Extract<ChatEvent, { type: 'model' }> => e.type === 'model').map((e) => e.model);
  const notes = (evs: ChatEvent[]) => evs.filter((e): e is Extract<ChatEvent, { type: 'watch' }> => e.type === 'watch').map((e) => e.note);

  // A — right model for the job, and don't downgrade.
  it('A: a short coding/rebuild message picks the strong model in Auto, and a Continue never downgrades', async () => {
    expect(isCodingTask('make it again')).toBe(true);
    expect(isCodingTask('rebuild my project')).toBe(true);
    expect(isCodingTask('what is the weather today')).toBe(false);
    expect(maxLevel('easy', 'hard')).toBe('hard');
    expect(maxLevel('hard', 'normal')).toBe('hard');

    // The planner rates a short redo "normal", but a rebuild always gets the strong (hard) model in Auto.
    const auto = [{ kind: 'mode', id: 'auto', name: 'Auto' }] as ChatAttachment[];
    const m = fakeModels({ plan: '{"level":"normal","action":"answer","why":"short"}', answers: ['ok'] });
    const evs = await turn('make it again', deps({ stream: m.stream }), { attachments: auto });
    expect(evs.find((e) => e.type === 'model')).toMatchObject({ model: 'p/hard', level: 'hard' });

    // A Continue inherits the prior turn's higher level even when the fresh plan is lower (and the request is not coding).
    const prevUser = msg('user', 'write me a long poem');
    const prev = { ...msg('assistant', 'Half the poem'), meta: { level: 'hard' as const, model: 'p/hard' } };
    const c = fakeModels({ plan: '{"level":"easy","action":"answer","why":"short"}', answers: ['the rest of the poem'] });
    const cevs = await collect(
      { ownerId: 'u1', chat: chat(), history: [prevUser, prev], message: msg('user', '▶ Continue'), attachments: NORMAL, signal: new AbortController().signal, continueFrom: continueFrom(prevUser, prev) },
      deps({ stream: c.stream }),
    );
    expect(cevs.find((e) => e.type === 'model')).toMatchObject({ level: 'hard', model: 'p/hard' });
  });

  // B — escalate on a bad result (failed verification).
  it('B: a failed skill check escalates once to the stronger model', async () => {
    expect(strongerModel(SETTINGS, 'locked', 'p/normal')).toBe('p/hard');
    expect(strongerModel(SETTINGS, 'locked', 'p/hard')).toBeUndefined();
    const m = fakeModels({ answers: ['bad'], verify: ['{"ok":false,"problems":["still wrong"]}'] });
    const evs = await turn('write a greeting', deps({ stream: m.stream, context: async () => SKILL }));
    expect(models(evs)).toEqual(['p/normal', 'p/hard']); // escalated exactly once
    expect(notes(evs).some((n) => /retrying on the stronger model hard/.test(n))).toBe(true);
    expect(done(evs).message.meta?.model).toBe('p/hard');
  });

  // B — escalate on a bad result (claimed work but no tool call).
  it('B: a claim of work with no tool call escalates once to the stronger model', async () => {
    let n = 0;
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId) {
      if (modelId === 'p/plan') {
        yield { type: 'token', text: '{"level":"normal","action":"answer"}' };
        yield { type: 'done' };
        return;
      }
      yield { type: 'token', text: `I fixed the project and I'm testing it now (step ${n++}).` };
      yield { type: 'done' };
    };
    const evs = await turn('rebuild my project', deps({ stream, tools: () => codeTools() }));
    expect(models(evs)).toEqual(['p/normal', 'p/hard']);
    expect(notes(evs).filter((n) => /retrying on the stronger model/.test(n))).toHaveLength(1);
    expect(done(evs).message.text).toMatch(/Not finished/);
  });

  // C — real completion check: a "testing now" with no tool call is re-prompted, then unfinished.
  it('C: a "testing now" claim with no tool call is re-prompted and ends unfinished', async () => {
    expect(claimsUntakenAction('All good — testing it now.')).toBe(true);
    expect(claimsUntakenAction('Here is a poem about the sea.')).toBe(false);
    const seen: string[] = [];
    let n = 0;
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req) {
      if (modelId === 'p/plan') {
        yield { type: 'token', text: '{"level":"normal","action":"answer"}' };
        yield { type: 'done' };
        return;
      }
      seen.push(String(req.messages.at(-1)!.content));
      yield { type: 'token', text: `All good — testing it now (step ${n++}).` };
      yield { type: 'done' };
    };
    // Deep mode runs on the strongest model already, so there is nothing stronger to escalate to: it ends unfinished.
    const evs = await turn('fix the game', deps({ stream, tools: () => codeTools() }), { attachments: [{ kind: 'mode', id: 'deep', name: 'Deep thinking' }] });
    expect(notes(evs).some((n) => /called no tool — telling it to actually do it now/.test(n))).toBe(true);
    expect(seen.some((c) => /you called no tool, so nothing actually happened\. The user.s request, and nothing else, is: "fix the game"/.test(c))).toBe(true);
    expect(notes(evs).some((n) => /Not finished: it said it would test but ran nothing/.test(n))).toBe(true);
    expect(done(evs).message.text).toMatch(/Not finished/);
    expect(models(evs)).toHaveLength(1); // no escalation: already the strongest
  });

  // D — auto-compress context.
  it('D: a big history is summarised so the live prompt stays under budget', async () => {
    const big = Array.from({ length: 24 }, (_, i) => msg(i % 2 ? 'assistant' : 'user', 'x'.repeat(6000) + ` message ${i}`));
    const reqs: { modelId: string; req: ChatRequest }[] = [];
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req) {
      reqs.push({ modelId, req });
      const sys = String(req.messages[0]?.content ?? '');
      if (sys.startsWith('You plan ONE turn')) yield { type: 'token', text: '{"level":"normal","action":"answer"}' };
      else if (sys.startsWith('Summarise this conversation')) yield { type: 'token', text: 'Short summary of the earlier chat.' };
      else yield { type: 'token', text: 'answer' };
      yield { type: 'done' };
    };
    const evs = await turn('what should we do next', deps({ stream }), { history: big });
    // The summariser ran.
    expect(reqs.some((r) => String(r.req.messages[0]?.content ?? '').startsWith('Summarise this conversation'))).toBe(true);
    expect(notes(evs).some((n) => /summarised \d+ earlier messages/.test(n))).toBe(true);
    // The assembled answer prompt is well under the threshold (not the ~36k tokens the raw history would be).
    const answerReq = reqs.find((r) => isAnswer(r, 'p/normal'))!.req;
    const estTokens = answerReq.messages.reduce((n, mm) => n + String(mm.content).length, 0) / 4;
    expect(estTokens).toBeLessThan(HISTORY_FLOOR);
  });
});

describe('chat agent — understanding and open-ended steps', () => {
  it('reads intents like a person (several at once), never a default project', () => {
    expect(intentsOf('what is a mew?')).toEqual(['answer']);
    expect(intentsOf('make a picture of mew')).toEqual(['picture']);
    expect(intentsOf('make 5 pictures of mew in different poses')).toContain('pictures');
    expect(intentsOf('build me a website for my bakery')).toContain('project');
    expect(intentsOf('fix the bug in game.js')).toContain('code');
    expect(intentsOf('search the latest ollama version')).toContain('search');
    expect(intentsOf('how does this game work?')).not.toContain('project');
    expect(intentNote(['answer'])).toMatch(/NOT a project/);
    expect(intentNote(['project'])).not.toMatch(/NOT a project/);
  });

  it('the planner intents reach the system prompt', async () => {
    const m = fakeModels({ plan: '{"level":"normal","action":"answer","intents":["search"],"why":"t"}' });
    await turn('tell me about mew', deps({ stream: m.stream }));
    const sys = String(m.reqs.find((r) => r.modelId === 'p/normal')!.req.messages[0].content);
    expect(sys).toMatch(/WHAT THE USER WANTS[^\n]*search/);
  });

  it('keeps a to-do list: plan line, added steps, steps done', () => {
    const t = new TodoList();
    expect(t.set([{ text: 'Write it', status: 'todo' }, { text: 'Test it', status: 'todo' }])).toBe(0);
    expect(t.take()[0]).toMatch(/^My to-do list: 1\) Write it 2\) Test it/);
    expect(t.set([{ text: 'Write it', status: 'done' }, { text: 'Test it', status: 'doing' }, { text: 'Fix the menu', status: 'todo' }])).toBe(1);
    const lines = t.take();
    expect(lines.join('\n')).toMatch(/Added 1 step: Fix the menu/);
    expect(lines.join('\n')).toMatch(/✓ Write it \(1 of 3 done\)/);
    expect(t.open().map((i) => i.text)).toEqual(['Test it', 'Fix the menu']);
    t.set([{ text: 'x', status: 'completed' }]);
    expect(t.items[0].status).toBe('done');
  });

  it('no fixed step count: it stops after 3 steps without progress and asks', async () => {
    const reqs: ChatRequest[] = [];
    const stream: ChatAgentDeps['stream'] = async function* (_o, id, req) {
      reqs.push(req);
      if (id === 'p/plan') {
        yield { type: 'token', text: '{"level":"normal","action":"answer"}' };
      } else if (req.tools?.length) yield { type: 'tool_call', index: 0, id: `c${reqs.length}`, name: 'write_file', arguments: `{"path":"a${reqs.length}.html"}` };
      else yield { type: 'token', text: 'I got stuck on writing the file. 1) try again 2) skip it' };
      yield { type: 'done' };
    };
    const broken: AgentTool[] = [{ def: { type: 'function', function: { name: 'write_file', parameters: { type: 'object', properties: {} } } }, label: () => 'Writing', run: async () => { throw new Error('disk full'); } }];
    const evs = await turn('build a site', deps({ stream, tools: () => broken }));
    // R86: 3 failed calls in a row are 3 mistakes: it stops, says why (with the latest error) and asks.
    expect(evs.some((e) => e.type === 'watch' && /3 mistakes in a row \(3 tool calls that failed\).*disk full/.test(e.note))).toBe(true);
    expect(reqs.filter((r) => r.tools?.length)).toHaveLength(3);
    expect(String(reqs.at(-1)!.messages.at(-1)!.content)).toMatch(/Your last 3 tool calls went wrong/);
    expect(evs.some((e) => e.type === 'ask' && e.buttons.join('|') === 'Try another approach|Stop')).toBe(true);
    expect(done(evs).message.text).toContain('I got stuck');
  });

  it('R139: "your pictures are still being made" is no mistake, and one step with the same error 3 times is one', async () => {
    const go = async (error: string) => {
      let n = 0;
      const stream: ChatAgentDeps['stream'] = async function* (_o, id, req) {
        if (id === 'p/plan') yield { type: 'token', text: '{"level":"normal","action":"answer"}' };
        else if (req.tools?.length && n++ === 0) for (const i of [0, 1, 2]) yield { type: 'tool_call', index: i, id: `c${i}`, name: 'write_file', arguments: `{"path":"a${i}.html"}` };
        else yield { type: 'token', text: 'All fine now.' };
        yield { type: 'done' };
      };
      const tool: AgentTool[] = [{ def: { type: 'function', function: { name: 'write_file', parameters: { type: 'object', properties: {} } } }, label: () => 'Writing', run: async () => { throw new Error(error); } }];
      return turn('build a site', deps({ stream, tools: () => tool }));
    };
    for (const error of ['job2 is still making the pictures of this request — do NOT start another picture job.', 'disk full'])
      expect((await go(error)).some((e) => e.type === 'watch' && /mistakes in a row/.test(e.note))).toBe(false);
  });
  it('a slow planner never leaves the user waiting in silence: the keyword plan goes ahead', async () => {
    const m = fakeModels();
    const stream: ChatAgentDeps['stream'] = async function* (o, id, req, sig) {
      if (id === 'p/plan') {
        await new Promise((r) => sig.addEventListener('abort', r));
        return;
      }
      yield* m.stream(o, id, req, sig);
    };
    const evs = await turn('what is a mew?', deps({ stream, plannerMs: 30 }));
    expect(evs.some((e) => e.type === 'watch' && /planner .* took over/.test(e.note))).toBe(true);
    expect(done(evs).message.text).toBe('hello');
  });

  it('ask_user: it asks the user itself, the turn ends with the question and its choices', async () => {
    const reqs: ChatRequest[] = [];
    const stream: ChatAgentDeps['stream'] = async function* (_o, id, req) {
      reqs.push(req);
      if (id === 'p/plan') yield { type: 'token', text: '{"level":"normal","action":"answer"}' };
      else if (req.tools?.length) yield { type: 'tool_call', index: 0, id: 'a1', name: 'ask_user', arguments: '{"question":"Pixel art or cartoon?","options":["Pixel art","Cartoon"]}' };
      yield { type: 'done' };
    };
    const one: AgentTool[] = [{ def: { type: 'function', function: { name: 'list_files', parameters: { type: 'object', properties: {} } } }, label: () => 'Looking', run: async () => ({ text: '' }) }];
    const evs = await turn('fix the menu of my site', deps({ stream, tools: () => one }));
    expect(evs.find((e) => e.type === 'ask')).toMatchObject({ question: 'Pixel art or cartoon?', buttons: ['Pixel art', 'Cartoon'] });
    expect(reqs.filter((r) => r.tools?.length)).toHaveLength(1);
    expect(done(evs).message.meta).toMatchObject({ buttons: ['Pixel art', 'Cartoon'] });
    expect(done(evs).message.meta?.stuck).toBeUndefined();
  });

  it('"go ahead" after the question round: it starts and asks nothing more', async () => {
    const m = fakeModels({ plan: '{"level":"normal","action":"ask","question":"Which colour?","why":"t"}' });
    const evs = await turn('go ahead', deps({ stream: m.stream }), { history: [msg('user', 'make a logo'), msg('assistant', 'Which colour should it be?')] });
    expect(evs.some((e) => e.type === 'ask')).toBe(false);
    const sys = String(m.reqs.find((r) => r.modelId === 'p/normal')!.req.messages[0].content);
    expect(sys).toMatch(/SAID GO AHEAD/);
  });
});

// Round 4 (v1.0.78), from the Gengar-site run of 2026-12-11: R22 (a runaway tool call is stopped) and R24 (a named
// character's references are fetched before its first picture).
describe('round 4 — runaway tool calls and references before the first picture', () => {
  const planOnly = (req: ChatRequest) => String(req.messages[0]?.content ?? '').startsWith('You plan ONE turn');
  const writeFile = (log: string[]): AgentTool[] => [
    {
      def: { type: 'function', function: { name: 'write_file', parameters: { type: 'object', properties: {} } } },
      label: (a) => `Writing ${String(a.path)}`,
      run: async (a) => (log.push(`write ${String(a.path)}`), { text: 'Wrote it' }),
    },
  ];

  it('R22 — a write_file that streams past the size cap is not run, the user is told why, and the step is asked again in small pieces', async () => {
    const log: string[] = [];
    let calls = 0;
    const stream: ChatAgentDeps['stream'] = async function* (_o, _m, req) {
      if (planOnly(req)) {
        yield { type: 'token', text: '{"level":"normal","action":"answer"}' };
      } else {
        calls++;
        // The runaway: argument chunks that never end. Before, every chunk reset the stall watchdog, so it ran for 22 minutes.
        if (calls === 1) for (let i = 0; i < 2000; i++) yield { type: 'tool_call', index: 0, id: 'a', name: 'write_file', arguments: (i === 0 ? '{"path":"big.html","content":"' : '') + `line ${i}: value ${i * 7}, compute ${i * 13}\\n` };
        else if (calls === 2) yield { type: 'tool_call', index: 0, id: 'b', name: 'write_file', arguments: '{"path":"index.html","content":"hi"}' };
        else yield { type: 'token', text: 'Done.' };
      }
      yield { type: 'done' };
    };
    const evs = await turn('build a small page', deps({ stream, tools: () => writeFile(log) }));
    expect(log).toEqual(['write index.html']);
    const notes = evs.filter((e): e is Extract<ChatEvent, { type: 'watch' }> => e.type === 'watch').map((e) => e.note);
    expect(notes.some((n) => /the write_file call has grown to \d+ KB .*stopped it and asked for smaller pieces \(1 of 2\)/.test(n))).toBe(true);
    expect(done(evs).message.text).toBe('Done.');
  });

  it('R22 — a tool call still streaming after its time limit is stopped on the next tick, not run', async () => {
    const log: string[] = [];
    let calls = 0;
    const stream: ChatAgentDeps['stream'] = async function* (_o, _m, req) {
      if (planOnly(req)) {
        yield { type: 'token', text: '{"level":"normal","action":"answer"}' };
      } else {
        calls++;
        if (calls === 1) {
          // A call that starts and then goes quiet-but-open past its limit (the watchdog ticks every 5 s).
          yield { type: 'tool_call', index: 0, id: 'a', name: 'write_file', arguments: '{"path":"slow.html","content":"a"' };
          await new Promise((r) => setTimeout(r, 5300));
          yield { type: 'tool_call', index: 0, id: 'a', name: 'write_file', arguments: ', "more":"b"}' };
        } else if (calls === 2) yield { type: 'tool_call', index: 0, id: 'b', name: 'write_file', arguments: '{"path":"index.html","content":"hi"}' };
        else yield { type: 'token', text: 'Done.' };
      }
      yield { type: 'done' };
    };
    const evs = await turn('build a small page', deps({ stream, tools: () => writeFile(log), toolCallMaxMs: 1000 }));
    expect(log).toEqual(['write index.html']);
    const notes = evs.filter((e): e is Extract<ChatEvent, { type: 'watch' }> => e.type === 'watch').map((e) => e.note);
    expect(notes.some((n) => /the write_file call has been writing for \d+ s without finishing .*stopped it/.test(n))).toBe(true);
  }, 20_000);

  it('R24 — make_pictures of a named character fetches its references before the first picture, and the check compares with them', async () => {
    const order: string[] = [];
    const pictureCheck = {
      ready: () => true,
      references: async (_o: string, _c: Chat, subject: string) => (order.push(`refs ${subject}`), [`chats/c1/ref-1.png`, `chats/c1/ref-2.png`]),
      check: async (_o: string, b: { pictures: string[] }) => ({
        results: b.pictures.map(() => ({ tags: { gengar: 0.9 }, clipText: 0.3, clipRefs: [0.85, 0.84] })),
        timing: { device: 'cuda' as const, loadS: 1, perPictureS: b.pictures.map(() => 0.5), unloadS: 0 },
      }),
    } as unknown as NonNullable<ChatAgentDeps['pictureCheck']>;
    const stream: ChatAgentDeps['stream'] = async function* (_o, _m, req) {
      if (planOnly(req)) yield { type: 'token', text: '{"level":"normal","action":"answer"}' };
      else if (!req.messages.some((x) => x.role === 'tool')) {
        yield { type: 'tool_call', index: 0, id: 'a', name: 'make_pictures', arguments: '{"prompts":["Gengar from below, anime style"],"model":"x.safetensors"}' };
      } else yield { type: 'token', text: '```prompt\nGengar from below, anime style\n```\nDone: the picture is made.' };
      yield { type: 'done' };
    };
    const makeImages: ChatAgentDeps['makeImages'] = async (o) => {
      order.push('render');
      o.prompts.forEach((pr, i) => o.onImage({ path: `chats/c1/picture-${(o.firstNumber ?? 1) + i}.png`, name: `picture-${(o.firstNumber ?? 1) + i}.png`, prompt: pr }));
    };
    // Size and style settled in the request, so the turn makes the picture instead of asking first.
    const evs = await turn('make a Gengar picture in anime style, 1216 by 832, from below', deps({ stream, tools: () => writeFile([]), makeImages, pictureCheck, pollMs: 5 }));
    expect(order).toEqual(['refs Gengar', 'render']);
    const notes = evs.filter((e): e is Extract<ChatEvent, { type: 'watch' }> => e.type === 'watch').map((e) => e.note);
    expect(notes.some((n) => /Finding reference pictures of Gengar before the first picture/.test(n))).toBe(true);
    expect(notes.some((n) => /matches the prompt text/.test(n))).toBe(false);
  });

  it('R24 — the make_pictures tool path does the same: references first, then the pictures', async () => {
    const order: string[] = [];
    const pictureCheck = {
      ready: () => true,
      references: async (_o: string, _c: Chat, subject: string) => (order.push(`refs ${subject}`), ['chats/c1/ref-1.png']),
      check: async (_o: string, b: { pictures: string[] }) => ({
        results: b.pictures.map(() => ({ tags: { gengar: 0.9 }, clipText: 0.3, clipRefs: [0.85] })),
        timing: { device: 'cuda' as const, loadS: 1, perPictureS: b.pictures.map(() => 0.5), unloadS: 0 },
      }),
    } as unknown as NonNullable<ChatAgentDeps['pictureCheck']>;
    const stream: ChatAgentDeps['stream'] = async function* (_o, _m, req) {
      if (planOnly(req)) yield { type: 'token', text: '{"level":"normal","action":"answer"}' };
      else if (!req.messages.some((x) => x.role === 'tool')) yield { type: 'tool_call', index: 0, id: 'a', name: 'make_pictures', arguments: '{"prompts":["Gengar from below, anime style"],"model":"x.safetensors"}' };
      else yield { type: 'token', text: 'Done: the site has its picture.' };
      yield { type: 'done' };
    };
    const makeImages: ChatAgentDeps['makeImages'] = async (o) => {
      order.push('render');
      o.prompts.forEach((pr, i) => o.onImage({ path: `chats/c1/picture-${(o.firstNumber ?? 1) + i}.png`, name: `picture-${(o.firstNumber ?? 1) + i}.png`, prompt: pr }));
    };
    // The name comes from the prompt (the request itself names no character).
    await turn('make the farm site with a cat, a dog and a cow', deps({ stream, tools: () => writeFile([]), makeImages, pictureCheck, pollMs: 5 }));
    expect(order).toEqual(['refs Gengar', 'render']);
  });
});
