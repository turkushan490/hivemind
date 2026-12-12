// Round 6 part 2 (v1.0.85, chat "Blastoise watercolor" steps 3-6): "stop here", "Now make it pixel art style.", the
// auto-continue that followed, the level that was always "normal", and "Make a small website with these 6 pictures".
// Fixed in code and tested with a small model that ignores the rules.
import { describe, expect, it } from 'vitest';
import type { Chat, ChatEvent, ChatModelSettings, ChatTurnMessage } from '@hivemind/shared';
import { chatModeOf, CHAT_MODES, isStopMessage, turnUnfinished } from '@hivemind/shared';
import type { ChatRequest } from '../src/providers/types.js';
import { chatAgentTurn, errText, stopChatWork, type AgentTool, type ChatAgentDeps } from '../src/agent/chatAgent.js';
import { DEFAULT_CHAT_MODEL_SETTINGS } from '../src/agent/chatModelSettings.js';
import { keepPromptBlocks, picturesForSite, sitePictureCount, styleChangeCount, usesChatPictures } from '../src/agent/pictureRecipe.js';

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
function chat(id = 'c7'): Chat {
  return { id, title: 'Blastoise watercolor', lock: 'locked', preset: 'agent', attachments: [], artifacts: [], createdAt: at, updatedAt: at };
}
const user = (text: string): ChatTurnMessage => ({ id: `u-${Math.random()}`, role: 'user', text, createdAt: at });
const WATER = { model: 'realgood/wai.safetensors', loras: [{ name: 'char/XLBlastoiseV2.safetensors', strength: 0.9 }, { name: 'style/Water-Color.safetensors', strength: 0.6 }] };
const PIXEL = { model: 'realgood/wai.safetensors', loras: [{ name: 'char/XLBlastoiseV2.safetensors', strength: 0.9 }] };

/** Six good watercolor pictures, then one good pixel-art picture (7). */
function history(): ChatTurnMessage[] {
  const pics = [1, 2, 3, 4, 5, 6, 7];
  const images = pics.map((n) => `chats/c7/picture-${n}.png`);
  const events: ChatEvent[] = [
    ...pics.map((n) => ({ type: 'image' as const, path: images[n - 1], name: `picture-${n}.png`, prompt: `blastoise ${n}`, recipe: { ...(n === 7 ? PIXEL : WATER), subject: 'Blastoise' } })),
    ...pics.map((n) => ({ type: 'verdict' as const, n, path: images[n - 1], ok: true, score: 90, problems: [] })),
  ];
  return [user('Make 6 pictures of Blastoise in watercolor style.'), { id: 'a1', role: 'assistant', text: 'Here they are.', images, createdAt: at, meta: { model: 'p/9b', level: 'normal' }, events } as ChatTurnMessage];
}

async function run(text: string, d: ChatAgentDeps, h: ChatTurnMessage[], o: { chatId?: string; signal?: AbortSignal } = {}): Promise<ChatEvent[]> {
  const out: ChatEvent[] = [];
  for await (const ev of chatAgentTurn({ ownerId: 'u1', chat: chat(o.chatId), history: h, message: user(text), attachments: [], signal: o.signal ?? new AbortController().signal }, d)) out.push(ev);
  return out;
}
const done = (evs: ChatEvent[]) => evs.find((e) => e.type === 'done') as Extract<ChatEvent, { type: 'done' }>;
const noTools = (): AgentTool[] => [
  { def: { type: 'function', function: { name: 'list_projects', parameters: { type: 'object', properties: {} } } }, label: () => 'Looking at your projects', run: async () => ({ text: 'No projects.' }) },
];

describe('R41: "stop" stops, it never becomes work', () => {
  it('knows a stop message, and a longer request that only contains the word is not one', () => {
    for (const t of ['stop', 'stop here', 'Stop here.', 'STOP!', 'ok stop', 'cancel', 'wait', "that's enough", 'please stop now', 'hou op', 'wacht', 'nevermind']) expect(isStopMessage(t), t).toBe(true);
    for (const t of ['stop making the background blue and use red', 'Wait for the GPU', 'make it stop raining in picture 2', 'Keep it', '']) expect(isStopMessage(t), t).toBe(false);
  });

  it('a 4B that "acknowledges the stop" and then starts 24 pictures never gets to: no planner, no model, no tools', async () => {
    const reqs: string[] = [];
    let made = 0;
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId) {
      reqs.push(modelId);
      yield { type: 'tool_call', index: 0, id: 'x', name: 'make_pictures', arguments: JSON.stringify({ prompts: Array.from({ length: 24 }, (_, i) => `p${i}`) }) };
      yield { type: 'done' };
    };
    const evs = await run('stop here', { settings: () => SETTINGS, stream, tools: noTools, makeImages: async () => void made++ }, history());
    expect(reqs).toEqual([]);
    expect(made).toBe(0);
    expect(evs.some((e) => e.type === 'redo' || e.type === 'tool')).toBe(false);
    expect(done(evs).message.text).toMatch(/^Stopped/);
    // The stop answer is complete: nothing auto-continues it.
    expect(turnUnfinished({ ...done(evs).message, events: evs })).toBeUndefined();
  });

  it('"stop" ends a picture turn mid-queue: it is saved as stopped and never hangs (the lost ▶ Continue answer)', async () => {
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId) {
      yield { type: 'token', text: modelId === 'p/plan' ? '{"level":"normal","action":"images","count":2,"why":"pictures"}' : '```prompt\nBlastoise on a beach\n```\n\n```prompt\nBlastoise in the rain\n```' };
      yield { type: 'done' };
    };
    let aborted = false;
    let rendering!: () => void;
    const started = new Promise<void>((r) => (rendering = r));
    // The first picture comes out, then the queue waits until it is stopped and rejects with the stop reason: a plain
    // string, not an Error (reading e.message then threw, so the turn never ended and was never saved).
    const makeImages: ChatAgentDeps['makeImages'] = (o) =>
      new Promise((_res, rej) => {
        o.onImage({ path: 'chats/c7late/picture-8.png', name: 'picture-8.png', prompt: o.prompts[0] });
        rendering();
        o.signal?.addEventListener('abort', () => {
          aborted = true;
          rej(o.signal!.reason);
        });
      });
    const evs: ChatEvent[] = [];
    const turn = (async () => {
      for await (const ev of chatAgentTurn(
        { ownerId: 'u1', chat: chat('c7late'), history: history(), message: user('make 2 more pictures of Blastoise'), attachments: [], signal: new AbortController().signal },
        { settings: () => SETTINGS, stream, makeImages },
      ))
        evs.push(ev);
    })();
    await started;
    const stopEvs = await run('stop', { settings: () => SETTINGS, stream }, [], { chatId: 'c7late' });
    await turn;
    expect(aborted).toBe(true);
    expect(done(stopEvs).message.text).toMatch(/^Stopped — the picture jobs that were still running are cancelled/);
    expect(done(evs).message.meta?.error).toBe('Stopped: you said stop.');
    expect(done(evs).message.images).toEqual(['chats/c7late/picture-8.png']);
    // Nothing is left registered for the chat.
    expect(stopChatWork('c7late', 'again')).toBe(0);
  });

  it('a stop reason that is a string never throws when it is read', () => {
    expect(errText('Stopped by you (the Stop button).')).toBe('Stopped by you (the Stop button).');
    expect(errText(new Error('boom'))).toBe('boom');
    expect(errText(undefined)).toBe('stopped');
  });
});

describe('R42: "make it pixel art style" is ONE picture, not the set again', () => {
  it('a look change without a number on an existing set is 1; a number, "all of them" or nothing made yet is not', () => {
    expect(styleChangeCount('Now make it pixel art style.', 7)).toBe(1);
    expect(styleChangeCount('make it anime', 3)).toBe(1);
    expect(styleChangeCount('make all of them pixel art', 7)).toBeUndefined();
    expect(styleChangeCount('make 3 in pixel art', 7)).toBeUndefined();
    expect(styleChangeCount('Now make it pixel art style.', 0)).toBeUndefined();
    expect(styleChangeCount('make a pixel art website', 7)).toBeUndefined();
  });

  // R55 (v1.0.89) replaced "one picture": a look change right after a set redoes the set (7 here), never 24.
  it('a 9B that writes 24 pixel prompts makes the last set again (7), and the answer keeps only those prompts (no auto-continue)', async () => {
    const reqs: { modelId: string; req: ChatRequest }[] = [];
    const POSES = ['swimming in a pond', 'firing water cannons', 'sleeping on a rock', 'standing on a beach', 'jumping out of a wave', 'eating berries', 'under a waterfall', 'in the rain', 'on a mountain top', 'in a forest clearing', 'at sunset by the sea', 'in a snowy field', 'racing a boat', 'in a city park', 'guarding a cave', 'under the stars', 'in a desert oasis', 'climbing cliffs', 'near a lighthouse', 'in a flower meadow', 'on a pirate ship', 'in a hot spring', 'by a campfire', 'in a coral reef'];
    const prompts = POSES.map((p) => `\`\`\`prompt\nBlastoise ${p}, pixel art style, 16-bit retro palette\n\`\`\``).join('\n\n');
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req) {
      reqs.push({ modelId, req });
      yield { type: 'token', text: modelId === 'p/plan' ? '{"level":"normal","action":"images","count":24,"why":"pixel art pictures"}' : `Here are 24 pixel art Blastoise prompts:\n\n${prompts}` };
      yield { type: 'done' };
    };
    const rendered: string[] = [];
    const makeImages: ChatAgentDeps['makeImages'] = async (o) => {
      o.prompts.forEach((pr, i) => {
        rendered.push(pr);
        o.onImage({ path: `chats/c7/picture-${(o.firstNumber ?? 1) + i}.png`, name: `picture-${(o.firstNumber ?? 1) + i}.png`, prompt: pr });
      });
    };
    const evs = await run('Now make it pixel art style.', { settings: () => SETTINGS, stream, makeImages }, history());
    expect(rendered).toHaveLength(7);
    expect(reqs.some((r) => r.modelId !== 'p/plan' && /Write exactly 7 image prompts\b/.test(String(r.req.messages[0]?.content)))).toBe(true);
    const msg = done(evs).message;
    expect(msg.text.match(/```prompt/g)).toHaveLength(7);
    expect(msg.text).toMatch(/Here are 7 pixel art/);
    // R43: the saved turn is finished, so the page does not auto-continue it.
    expect(turnUnfinished({ ...msg, events: evs })).toBeUndefined();
  });
});

describe('R43: a finished picture turn is never auto-continued', () => {
  it('extra prompts leave the answer; a turn that made what was asked is not "unfinished"', () => {
    const text = 'Here are 3 prompts:\n\n```prompt\na\n```\n\n```prompt\nb\n```\n\n```prompt\nc\n```';
    const kept = keepPromptBlocks(text, 1);
    expect(kept.match(/```prompt/g)).toHaveLength(1);
    expect(kept).toMatch(/^Here are 1 prompts/);
    expect(turnUnfinished({ role: 'assistant', text, images: ['x.png'] })).toMatch(/made 1 of the 3/);
    expect(turnUnfinished({ role: 'assistant', text: kept, images: ['x.png'] })).toBeUndefined();
    expect(keepPromptBlocks(text, 3)).toBe(text);
  });
});

describe('R44: the level is Auto unless the user picked one', () => {
  it('a chat without a pick (new or old) is auto; the user pick sticks', () => {
    expect(chatModeOf([])).toBe('auto');
    expect(chatModeOf([{ kind: 'skill', id: 's', name: 's' }])).toBe('auto');
    expect(chatModeOf([{ kind: 'mode', id: 'normal', name: 'Normal' }])).toBe('normal');
    expect(chatModeOf([{ kind: 'mode', id: 'deep', name: 'Deep' }])).toBe('deep');
    expect(chatModeOf([{ kind: 'mode', id: 'nonsense', name: '?' }])).toBe('auto');
    expect(CHAT_MODES.find((m) => /default/.test(m.hint))?.id).toBe('auto');
  });

  it('a turn in a chat without a pick reports the Auto choice, not a fixed "normal" mode', async () => {
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId) {
      yield { type: 'token', text: modelId === 'p/plan' ? '{"level":"easy","action":"answer","why":"a plain answer"}' : 'Hi there.' };
      yield { type: 'done' };
    };
    const evs = await run('hello, how are you?', { settings: () => SETTINGS, stream }, []);
    const m = evs.find((e) => e.type === 'model') as Extract<ChatEvent, { type: 'model' }>;
    expect(m.reason).toMatch(/^Auto picked/);
    expect(m.model).toBe('p/4b');
  });
});

describe('R45: a site "with these pictures" uses the pictures the chat has', () => {
  it('reads the ask and picks the pictures (newest look when there are enough, else the newest good ones)', () => {
    expect(usesChatPictures('Make a small website with these 6 pictures and give me the link.')).toBe(true);
    expect(usesChatPictures('Make a website with 6 new pictures of Blastoise')).toBe(false);
    expect(usesChatPictures('Make 4 pictures of Blastoise')).toBe(false);
    expect(sitePictureCount('Make a small website with these 6 pictures')).toBe(6);
    const h = history();
    const pics = h[1].images!.map((path, i) => ({ n: i + 1, path, recipe: { ...(i === 6 ? PIXEL : WATER) } }));
    expect(picturesForSite(pics, [1, 2, 3, 4, 5, 6, 7], 6)).toEqual([2, 3, 4, 5, 6, 7]);
    expect(picturesForSite(pics, [1, 2, 3, 4, 5, 6, 7], 1)).toEqual([7]);
    expect(picturesForSite(pics, [1, 2, 3, 5, 6], undefined)).toEqual([1, 2, 3, 5, 6]);
  });

  it('a 4B that calls make_pictures for the site is refused and told which pictures to copy; the picture path never runs', async () => {
    const reqs: { modelId: string; req: ChatRequest }[] = [];
    let step = 0;
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req) {
      reqs.push({ modelId, req });
      if (modelId === 'p/plan') yield { type: 'token', text: '{"level":"normal","action":"images","count":6,"why":"site pictures"}' };
      else if (req.tools?.length && step++ === 0) yield { type: 'tool_call', index: 0, id: 'm', name: 'make_pictures', arguments: JSON.stringify({ prompts: ['a', 'b', 'c', 'd', 'e', 'f', 'g'], subject: 'Blastoise' }) };
      else yield { type: 'token', text: 'Done.' };
      yield { type: 'done' };
    };
    let made = 0;
    const evs = await run('Make a small website with these 6 pictures and give me the link.', { settings: () => SETTINGS, stream, tools: noTools, makeImages: async () => void made++, pollMs: 5 }, history());
    expect(made).toBe(0);
    const err = evs.find((e) => e.type === 'tool' && e.status === 'error') as { detail?: string } | undefined;
    expect(err?.detail).toMatch(/Make NO pictures: copy pictures 2, 3, 4, 5, 6, 7 with copy_chat_picture/);
    const sys = String(reqs.find((r) => r.req.tools?.length)?.req.messages[0]?.content ?? '');
    expect(sys).toMatch(/THE PICTURES FOR THIS SITE ALREADY EXIST/);
    expect(evs.some((e) => e.type === 'watch' && /uses the pictures this chat already has/.test(e.note))).toBe(true);
  });
});
