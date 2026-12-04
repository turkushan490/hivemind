import { describe, expect, it } from 'vitest';
import type { Chat, ChatAttachment, ChatEvent, ChatModelSettings, ChatTurnMessage } from '@hivemind/shared';
import type { ChatRequest, StreamChunk } from '../src/providers/types.js';
import { chatAgentTurn, countIn, heuristicPlan, promptBlocks, resolvePromptVars, ThinkSplitter, type ChatAgentDeps, type LoopChecker, type TurnContext } from '../src/agent/chatAgent.js';
import { DEFAULT_CHAT_MODEL_SETTINGS } from '../src/agent/chatModelSettings.js';

const SETTINGS: ChatModelSettings = {
  ...DEFAULT_CHAT_MODEL_SETTINGS,
  locked: { easy: 'p/easy', normal: 'p/normal', hard: 'p/hard' },
  unlocked: { easy: 'p/uneasy', normal: 'p/unnormal', hard: 'p/unhard' },
  pictureReader: { locked: 'p/eye', unlocked: 'p/eye' },
  planner: { locked: 'p/plan', unlocked: 'p/unplan' },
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
  collect({ ownerId: 'u1', chat: o.c ?? chat(), history: o.history ?? [], message: msg('user', text, o.images), attachments: o.attachments ?? [], signal: new AbortController().signal }, d);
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
  it("the planner picks the level; that level's model answers", async () => {
    const m = fakeModels({ plan: '{"level":"hard","action":"answer","why":"code"}' });
    const evs = await turn('refactor this', deps({ stream: m.stream }));
    expect(evs.find((e) => e.type === 'model')).toMatchObject({ model: 'p/hard', level: 'hard' });
    expect(m.reqs[0].modelId).toBe('p/plan');
    expect(done(evs).message.text).toBe('hello');
  });
  it('an unlocked chat uses the unlocked models', async () => {
    const m = fakeModels({ plan: '{"level":"easy","action":"answer"}' });
    const evs = await turn('hi', deps({ stream: m.stream }), { c: chat('unlocked') });
    expect(m.reqs[0].modelId).toBe('p/unplan');
    expect(evs.find((e) => e.type === 'model')).toMatchObject({ model: 'p/uneasy' });
  });
  it('a model attached with / wins (the last one when there are more)', async () => {
    const m = fakeModels();
    const evs = await turn('hi', deps({ stream: m.stream }), { attachments: [{ kind: 'model', id: 'x/one', name: 'one' }, { kind: 'model', id: 'x/two', name: 'two' }] });
    expect(evs.find((e) => e.type === 'model')).toMatchObject({ model: 'x/two' });
  });
  it('a model that is not there falls back to the desk model and says so', async () => {
    const m = fakeModels();
    const evs = await turn('hello there friend', deps({ stream: m.stream, available: async (_o, id) => id === 'p/plan' }));
    const ev = evs.find((e) => e.type === 'model') as Extract<ChatEvent, { type: 'model' }>;
    expect(ev.model).toBe('p/plan');
    expect(ev.reason).toMatch(/isn't available/);
  });
  it('a broken planner falls back to keywords', async () => {
    const m = fakeModels({ plan: 'not json' });
    const evs = await turn('hi', deps({ stream: m.stream }));
    expect(evs.find((e) => e.type === 'model')).toMatchObject({ level: 'easy' });
  });
  it('asks back with buttons only when the planner asks', async () => {
    const m = fakeModels({ plan: '{"level":"normal","action":"ask","question":"Which room?","buttons":["Kitchen","Bedroom"]}' });
    const evs = await turn('turn on the light', deps({ stream: m.stream }));
    expect(evs.find((e) => e.type === 'ask')).toMatchObject({ question: 'Which room?', buttons: ['Kitchen', 'Bedroom'] });
    expect(done(evs).message.meta?.buttons).toEqual(['Kitchen', 'Bedroom']);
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
    await turn('make a prompt', deps({ stream: m.stream, context: async () => SKILL }));
    const sys = String(m.reqs.find((r) => isAnswer(r, 'p/normal'))!.req.messages[0].content);
    expect(sys).toContain('They are RULES');
    expect(sys).toContain('<skill name="sfw">');
  });
  it('a broken skill rule: says why, writes it again with the feedback, then passes', async () => {
    const m = fakeModels({ answers: ['a man waves', '${main=man} waves, ${main} smiles'], verify: ['{"ok":false,"problems":["Does not start with ${main=...}"]}', '{"ok":true,"problems":[]}'] });
    const evs = await turn('make a prompt', deps({ stream: m.stream, context: async () => SKILL }));
    expect(evs.filter((e) => e.type === 'redo')).toHaveLength(1);
    const retry = m.reqs.filter((r) => isAnswer(r, 'p/normal'))[1].req;
    expect(String(retry.messages.at(-1)!.content)).toContain('Does not start with ${main=...}');
    expect(done(evs).message.text).toBe('${main=man} waves, ${main} smiles');
    expect(done(evs).message.meta?.verified).toBe(true);
  });
  it('stops after 3 tries and says what is still wrong', async () => {
    const m = fakeModels({ answers: ['bad'], verify: ['{"ok":false,"problems":["still wrong"]}'] });
    const evs = await turn('make a prompt', deps({ stream: m.stream, context: async () => SKILL }));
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
    let got: { prompts: string[]; reference?: unknown } | undefined;
    const evs = await turn(
      'make 2 pictures of him in different poses',
      deps({
        stream: m.stream,
        pictures: () => [PIC],
        canSee: async () => true,
        makeImages: async (o) => {
          got = o;
          o.prompts.forEach((p, i) => o.onImage({ path: `chats/c1/picture-${i + 1}.png`, name: `picture-${i + 1}.png`, prompt: p }));
        },
      }),
      { images: ['chats/c1/a.png'] },
    );
    expect(got?.prompts).toEqual(['mechanic crouching, mechanic holds a wrench', 'mechanic standing']);
    expect(got?.reference).toBe(PIC);
    expect(evs.filter((e) => e.type === 'image')).toHaveLength(2);
    expect(done(evs).message.images).toEqual(['chats/c1/picture-1.png', 'chats/c1/picture-2.png']);
  });
  it('the picture from an earlier message is still the reference', async () => {
    const m = fakeModels({ plan: '{"action":"images","count":1}', answers: ['```prompt\nhim waving\n```'] });
    let ref: unknown;
    await turn('now make an image of him waving', deps({ stream: m.stream, pictures: (_o, p) => (p[0] === 'old.png' ? [PIC] : []), makeImages: async (o) => void (ref = o.reference) }), {
      history: [msg('user', 'this is my guy', ['old.png']), msg('assistant', 'nice')],
    });
    expect(ref).toBe(PIC);
  });
  it('too few prompts is a broken rule: it writes them again', async () => {
    const m = fakeModels({ plan: '{"action":"images","count":2}', answers: ['```prompt\none\n```', '```prompt\none\n```\n```prompt\ntwo\n```'] });
    const evs = await turn('make 2 images', deps({ stream: m.stream, makeImages: async () => {} }));
    expect(evs.filter((e) => e.type === 'redo')).toHaveLength(1);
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
