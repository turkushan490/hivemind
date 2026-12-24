// Round 6 (v1.0.84): "Make 4 pictures of Blastoise in watercolor style." then "Make it six." — fixed in code, tested with
// a small model that ignores the rules (it asks for 6 pictures, then 6 again, then 1 more, and says "waiting…").
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Chat, ChatEvent, ChatModelSettings, ChatTurnMessage } from '@hivemind/shared';
import type { ChatRequest } from '../src/providers/types.js';
import {
  chatAgentTurn,
  dropStaleProgress,
  goodChatPictures,
  modelChoice,
  modelSwitchQuestion,
  NO_TOOLS,
  pictureDoneLine,
  picturesOnlyAsk,
  pictureSummary,
  progressLine,
  type AgentTool,
  type ChatAgentDeps,
} from '../src/agent/chatAgent.js';
import { DEFAULT_CHAT_MODEL_SETTINGS } from '../src/agent/chatModelSettings.js';
import { echoesPrompt, judgeLocal, otherCharacter } from '../src/agent/pictureVerdict.js';
import { bearer, testApp } from './helpers.js';

const SETTINGS: ChatModelSettings = {
  ...DEFAULT_CHAT_MODEL_SETTINGS,
  locked: { easy: 'p/4b', normal: 'p/9b', hard: 'p/8b' },
  unlocked: { easy: 'p/4b', normal: 'p/9b', hard: 'p/8b' },
  pictureReader: { locked: 'p/eye', unlocked: 'p/eye' },
  pictureChecker: { locked: 'p/eye', unlocked: 'p/eye' },
  planner: { locked: 'p/plan', unlocked: 'p/plan' },
  fastStep: { locked: 'p/4b', unlocked: 'p/4b' },
};

function chat(): Chat {
  const now = new Date().toISOString();
  return { id: 'c1', title: 'Blastoise watercolor', lock: 'locked', preset: 'agent', attachments: [], artifacts: [], createdAt: now, updatedAt: now };
}
const at = new Date().toISOString();
const user = (text: string): ChatTurnMessage => ({ id: `u-${Math.random()}`, role: 'user', text, createdAt: at });

/** Step 1 of the test chat: pictures 1-5, picture 4 failed its check (remade as 5) — 4 good ones. */
function stepOne(model = 'p/9b'): ChatTurnMessage[] {
  const images = [1, 2, 3, 4, 5].map((n) => `chats/c1/picture-${n}.png`);
  const events: ChatEvent[] = [
    ...images.map((path, i) => ({ type: 'image' as const, path, name: `picture-${i + 1}.png`, prompt: `blastoise watercolor ${i + 1}` })),
    ...images.map((path, i) => ({ type: 'verdict' as const, n: i + 1, path, ok: i !== 3, score: i === 3 ? 70 : 90, problems: [] })),
  ];
  return [user('Make 4 pictures of Blastoise in watercolor style.'), { id: 'a1', role: 'assistant', text: 'Here they are.', images, createdAt: at, meta: { model, level: 'normal' }, events } as ChatTurnMessage];
}

/** A 4B that ignores the rules: it runs the tool calls of each step in order, whatever the results say. */
function smallModel(steps: { name: string; arguments: string }[][], final = 'Waiting for picture generation to complete. All 6 pictures are done.') {
  const reqs: { modelId: string; req: ChatRequest }[] = [];
  let step = 0;
  const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req) {
    reqs.push({ modelId, req });
    if (modelId === 'p/plan') {
      yield { type: 'token', text: '{"level":"normal","action":"answer","why":"more pictures"}' };
      yield { type: 'done' };
      return;
    }
    if (String(req.messages[0]?.content ?? '').startsWith("You check an assistant's answer")) {
      yield { type: 'token', text: '{"ok":true,"problems":[]}' };
      yield { type: 'done' };
      return;
    }
    const now = req.tools?.length ? steps[step++] : undefined;
    if (now) for (const [i, c] of now.entries()) yield { type: 'tool_call', index: i, id: `c${step}${i}`, name: c.name, arguments: c.arguments };
    else yield { type: 'token', text: final };
    yield { type: 'done', outputTokens: 5 };
  };
  return { stream, reqs };
}

async function run(text: string, d: ChatAgentDeps, history: ChatTurnMessage[]): Promise<ChatEvent[]> {
  const out: ChatEvent[] = [];
  for await (const ev of chatAgentTurn({ ownerId: 'u1', chat: chat(), history, message: user(text), attachments: [], signal: new AbortController().signal }, d)) out.push(ev);
  return out;
}
const done = (evs: ChatEvent[]) => evs.find((e) => e.type === 'done') as Extract<ChatEvent, { type: 'done' }>;
/** The project tools are not under test here: one harmless tool, so the agent gets its tool loop (and make_pictures). */
const noTools = (): AgentTool[] => [
  { def: { type: 'function', function: { name: 'list_projects', parameters: { type: 'object', properties: {} } } }, label: () => 'Looking at your projects', run: async () => ({ text: 'No projects.' }) },
];

beforeEach(() => NO_TOOLS.clear());

describe('R34: "make it six" makes only the missing pictures, one job at a time', () => {
  it('counts the good pictures of the chat (a failed one does not count)', () => {
    expect(goodChatPictures(stepOne())).toEqual([1, 2, 3, 5]);
  });

  it('a 4B asking for 6, then 6, then 1 more makes 2 pictures in all', async () => {
    const m = smallModel([
      [{ name: 'make_pictures', arguments: JSON.stringify({ prompts: ['a', 'b', 'c', 'd', 'e', 'f'], subject: 'Blastoise' }) }],
      [{ name: 'make_pictures', arguments: JSON.stringify({ prompts: ['a', 'b', 'c', 'd', 'e', 'f'], subject: 'Blastoise' }) }],
      [{ name: 'make_pictures', arguments: JSON.stringify({ prompts: ['g'], subject: 'Blastoise' }) }],
    ]);
    const rendered: string[] = [];
    const makeImages: ChatAgentDeps['makeImages'] = async (o) => {
      await new Promise((r) => setTimeout(r, 20));
      o.prompts.forEach((pr, i) => {
        rendered.push(pr);
        o.onImage({ path: `chats/c1/picture-${(o.firstNumber ?? 1) + i}.png`, name: `picture-${(o.firstNumber ?? 1) + i}.png`, prompt: pr });
      });
    };
    const evs = await run('Make it six.', { settings: () => SETTINGS, stream: m.stream, tools: noTools, makeImages, pollMs: 5 }, stepOne());
    expect(rendered).toHaveLength(2);
    const errors = evs.filter((e) => e.type === 'tool' && e.status === 'error').map((e) => (e as { detail?: string }).detail ?? '');
    expect(errors).toHaveLength(2);
    expect(errors.join('\n')).toMatch(/still making the pictures of this request|already has 4 good pictures and this request made the 2 missing ones — 6 in total/);
    expect(evs.filter((e) => e.type === 'job' && e.status === 'running' && /picking/.test(e.detail ?? ''))).toHaveLength(1);
  });

  it('the picture-only path ("images") writes only the missing prompts, and none when the chat has enough', async () => {
    const reqs: ChatRequest[] = [];
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req) {
      reqs.push(req);
      yield { type: 'token', text: modelId === 'p/plan' ? '{"level":"normal","action":"images","count":6,"why":"pictures"}' : '```prompt\na\n```\n```prompt\nb\n```' };
      yield { type: 'done' };
    };
    const evs = await run('Make it six.', { settings: () => SETTINGS, stream }, stepOne());
    expect(reqs.some((r) => /The user wants 2 pictures made/.test(String(r.messages[0]?.content)))).toBe(true);
    expect(evs.some((e) => e.type === 'watch' && /making only the 2 missing ones, 6 in total/.test(e.note))).toBe(true);
    const enough = await run('make it four', { settings: () => SETTINGS, stream }, stepOne());
    // The fake only writes prompts: that is no answer here (nothing is made), so the plain facts are shown after two tries.
    expect(done(enough).message.text).toMatch(/already has 4 good pictures \(#1, #2, #3, #5\)/);
    expect(enough.some((e) => e.type === 'image' || (e.type === 'tool' && /^Making/.test(e.name)))).toBe(false);
    const said = await run('make it four', { settings: () => SETTINGS, stream: async function* (_o, id) { yield { type: 'token', text: id === 'p/plan' ? '{"level":"normal","action":"images","count":4}' : 'You have all four already.' }; yield { type: 'done' }; } }, stepOne());
    expect(done(said).message.text).toBe('You have all four already.');
  });
});

describe('R35: the chat model is never switched without asking', () => {
  it('a model marked "cannot call tools" that the user saw is kept until the user answers Keep / Switch', async () => {
    NO_TOOLS.add('p/9b');
    const m = smallModel([]);
    const evs = await run('Make it six.', { settings: () => SETTINGS, stream: m.stream, tools: noTools, makeImages: async () => {} }, stepOne('p/9b'));
    const ask = evs.find((e) => e.type === 'ask') as Extract<ChatEvent, { type: 'ask' }>;
    expect(ask.buttons).toEqual(['Keep 9b', 'Switch to 8b']);
    expect(done(evs).message.meta?.modelAsk).toEqual({ keep: 'p/9b', other: 'p/8b' });
    expect(evs.filter((e) => e.type === 'model').map((e) => (e as { model: string }).model)).toEqual(['p/9b']);
    expect(m.reqs.filter((r) => r.req.tools?.length)).toHaveLength(0);
    // "Keep 9b": the 9B does the work — no stand-in, no 4B for the steps.
    const asked = { ...done(evs).message, events: evs } as ChatTurnMessage;
    const m2 = smallModel([[{ name: 'check_jobs', arguments: '{}' }]], 'Done.');
    const evs2 = await run('Keep 9b', { settings: () => SETTINGS, stream: m2.stream, tools: noTools, makeImages: async () => {}, available: async () => true }, [...stepOne('p/9b'), user('Make it six.'), asked]);
    expect(new Set(m2.reqs.filter((r) => r.req.tools?.length).map((r) => r.modelId))).toEqual(new Set(['p/9b']));
    expect(evs2.some((e) => e.type === 'ask')).toBe(false);
    // It called a tool: it is no "cannot call tools" model any more.
    expect(NO_TOOLS.has('p/9b')).toBe(false);
  });

  it('"Switch" takes the stand-in, which is never the easy or fast-step 4B', async () => {
    NO_TOOLS.add('p/9b');
    const q = modelSwitchQuestion('p/9b', 'p/8b');
    const last = { text: q.question, meta: { buttons: q.buttons } };
    expect(modelChoice(last, 'Switch to 8b')).toBe('switch');
    expect(modelChoice(last, 'Keep 9b')).toBe('keep');
    // A picture-model question with the same kind of buttons is another question.
    expect(modelChoice({ text: 'Keep wai or switch?', meta: { buttons: ['Keep wai', 'Switch to flux'] } }, 'Keep wai')).toBeUndefined();
    const m = smallModel([[{ name: 'check_jobs', arguments: '{}' }]], 'Done.');
    const history = [...stepOne('p/9b'), user('Make it six.'), { id: 'q', role: 'assistant', text: q.question, createdAt: at, meta: { model: 'p/9b', level: 'normal', buttons: q.buttons, askedFor: 'Make it six.' } } as ChatTurnMessage];
    await run('Switch to 8b', { settings: () => SETTINGS, stream: m.stream, tools: noTools, makeImages: async () => {}, available: async () => true }, history);
    expect(new Set(m.reqs.filter((r) => r.req.tools?.length).map((r) => r.modelId))).toEqual(new Set(['p/8b']));
  });

  it('a tool turn that is not code stays on the chat model (no 4B fast-step model)', async () => {
    const m = smallModel([[{ name: 'check_jobs', arguments: '{}' }]], 'Done.');
    await run('Make it six.', { settings: () => SETTINGS, stream: m.stream, tools: noTools, makeImages: async () => {}, available: async () => true }, stepOne('p/9b'));
    const used = new Set(m.reqs.filter((r) => r.req.tools?.length).map((r) => r.modelId));
    expect(used.has('p/4b')).toBe(false);
    expect(used.has('p/9b')).toBe(true);
  });
});

describe('R36: a caption that names another character fails', () => {
  const r = { clipRefs: [0.85, 0.84, 0.83], tags: { water: 0.9 }, caption: 'Digital illustration of the Pokémon character Nidoqueen. She is a blue, turtle-like creature with a brown shell.' };
  it('Nidoqueen for Blastoise is wrong whatever the score', () => {
    expect(otherCharacter(r, 'Blastoise in watercolor style')).toBe('Nidoqueen');
    const v = judgeLocal(r, { subject: 'Blastoise in watercolor style', common: [{ tag: 'water', share: 1, score: 0.9 }] });
    expect(v.ok).toBe(false);
    expect(v.problems[0]).toBe('shows Nidoqueen, not Blastoise');
  });
  it('the subject itself, or no name, passes as before', () => {
    const ok = { ...r, caption: 'Digital illustration of the Pokémon character Blastoise, a blue turtle with two water cannons.' };
    expect(otherCharacter(ok, 'Blastoise')).toBeUndefined();
    expect(judgeLocal(ok, { subject: 'Blastoise', common: [{ tag: 'water', share: 1, score: 0.9 }] }).ok).toBe(true);
    expect(otherCharacter({ caption: 'A blue turtle in a pond.' }, 'Blastoise')).toBeUndefined();
    expect(otherCharacter({ caption: 'Illustration of Blastoise’s face' }, 'Blastoise')).toBeUndefined();
    // The tagger's character tag counts too.
    expect(otherCharacter({ characters: ['nidoqueen_(pokemon)'] }, 'Blastoise')).toBe('Nidoqueen');
    expect(otherCharacter({ characters: ['blastoise_(pokemon)'] }, 'Blastoise')).toBeUndefined();
    // A subject without a name: nothing to compare.
    expect(otherCharacter(r, 'a blue turtle')).toBeUndefined();
  });
});

describe('R37: a "caption" that only repeats the prompt is no check', () => {
  it('sees the echo', () => {
    const prompt = "Close-up portrait of Blastoise's face, detailed eyes and shell texture, watercolor painting, soft focus background, classic blue and cream tones, red eyes";
    expect(echoesPrompt("A watercolor-style close-up of Blastoise's face with detailed eyes, shell texture, and red eyes, as requested.", prompt)).toBe(true);
    expect(echoesPrompt('Digital illustration of the Pokémon character Blastoise standing on a pink rock in rippling water.', prompt)).toBe(false);
    expect(echoesPrompt(undefined, prompt)).toBe(false);
  });
  it('a vision answer that echoes the prompt does not pass a picture', async () => {
    const m = smallModel([[{ name: 'make_pictures', arguments: JSON.stringify({ prompts: ['blastoise face close-up, watercolor'], subject: 'Blastoise' }) }]], 'Done.');
    const stream: ChatAgentDeps['stream'] = async function* (o, id, req, sig) {
      if (id === 'p/eye') {
        yield { type: 'token', text: '{"ok":true,"problems":[],"seen":"A Blastoise face close-up in watercolor, as requested."}' };
        yield { type: 'done' };
        return;
      }
      yield* m.stream(o, id, req, sig);
    };
    const makeImages: ChatAgentDeps['makeImages'] = async (o) => o.prompts.forEach((pr, i) => o.onImage({ path: `chats/c1/new-${i}.png`, name: 'x.png', prompt: pr }));
    const evs = await run('Make it six.', { settings: () => SETTINGS, stream, tools: noTools, makeImages, pictures: (_o, paths) => paths.map(() => ({ data: Buffer.from('png'), ext: 'png' })), pollMs: 5 }, stepOne());
    const verdicts = evs.filter((e) => e.type === 'verdict') as Extract<ChatEvent, { type: 'verdict' }>[];
    expect(verdicts.length).toBeGreaterThan(0);
    expect(verdicts.some((v) => v.ok === true)).toBe(false);
  });
});

describe('R39: the final answer comes from the finished jobs only', () => {
  it('drops stale progress lines', () => {
    expect(dropStaleProgress('Done. Pictures 6, 7 passed. Picture 9 was remade and is now being checked.\nWaiting for picture generation to complete.\nAll good.')).toBe('Done. Pictures 6, 7 passed.\nAll good.');
  });
  it('the "Use" list is the count asked for: the earlier good ones plus only the new ones needed', () => {
    const good = [6, 7, 8, 10, 11, 12].map((n) => ({ n }));
    const verdicts = new Map(good.map((p) => [p.n, { ok: true, problems: [], score: 95 }]));
    const sum = pictureSummary({ good, bad: [], replaced: [], unchecked: [], learned: [], switched: [] }, verdicts, new Map(), 2, { total: 6, earlier: [1, 2, 3, 5] });
    expect(sum.text).toMatch(/\*\*Use:\*\* pictures 1, 2, 3, 5, 6, 7 — the 6 you asked for \(1, 2, 3, 5 from before\)\. Not needed: 8, 10, 11, 12\./);
    expect(pictureDoneLine({ good: [{ n: 6 }, { n: 7 }], bad: [], replaced: [] }, verdicts, { total: 6, earlier: [1, 2, 3, 5] })).toBe('Made 2 new pictures that passed the check (6, 7). With the 4 from before you now have the 6 you asked for.');
  });
  it('a picture-only turn answers with the job results, not the 4B\'s "waiting…" text', async () => {
    expect(picturesOnlyAsk('Make it six.')).toBe(true);
    expect(picturesOnlyAsk('Make a site with 6 pictures')).toBe(false);
    expect(picturesOnlyAsk('Make 2 pictures and explain watercolor')).toBe(false);
    const m = smallModel([[{ name: 'make_pictures', arguments: JSON.stringify({ prompts: ['a', 'b', 'c', 'd', 'e', 'f'], subject: 'Blastoise' }) }]]);
    const makeImages: ChatAgentDeps['makeImages'] = async (o) => o.prompts.forEach((pr, i) => o.onImage({ path: `chats/c1/picture-${(o.firstNumber ?? 1) + i}.png`, name: 'x.png', prompt: pr }));
    const evs = await run('Make it six.', { settings: () => SETTINGS, stream: m.stream, tools: noTools, makeImages, pollMs: 5 }, stepOne());
    const text = done(evs).message.text;
    expect(text).not.toMatch(/Waiting for picture generation|All 6 pictures are done/);
    expect(text).toMatch(/^Made \d+ new picture/);
  });
});

describe("R38: pictures go into the chat's project, one file each, only good ones and no more than asked", () => {
  let app: FastifyInstance;
  let db: Awaited<ReturnType<typeof testApp>>['db'];
  beforeAll(async () => {
    ({ app, db } = await testApp('round6', [['admin', 'admin']]));
  });
  afterAll(() => app?.close());

  it("copies into the chat's new project when the name is made up, skips failed and extra pictures, and the site link opens", async () => {
    const { chatTools } = await import('../src/agent/chatTools.js');
    const { safePath } = await import('../src/services/files.js');
    const u = db.prepare("SELECT * FROM users WHERE id = 'admin'").get() as unknown as Parameters<typeof chatTools>[0]['user'];
    const pics = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({ n, path: `chats/r6/picture-${n}.png` }));
    for (const p of pics) {
      const full = safePath(p.path);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, Buffer.from(`png ${p.n}`));
    }
    const now = new Date().toISOString();
    const tools = chatTools({
      user: u,
      chat: { id: 'r6', title: 'Blastoise watercolor', lock: 'locked', preset: 'agent', attachments: [], artifacts: [], createdAt: now, updatedAt: now },
      model: 'x',
      chatPictures: pics,
      scope: { text: 'Make it six.', ids: [] },
      pictureInfo: { ok: (n) => n !== 4, wanted: () => 6 },
    });
    const copy = tools.find((t) => t.def.function.name === 'copy_chat_picture')!;
    const r = await copy.run({ project: 'HiveMind', pictures: 'all', path: 'images/pictures-1-to-8.png' }, new AbortController().signal);
    expect(r.text).toMatch(/^Copied 6 pictures into Blastoise watercolor, one file each: images\/picture-1\.png, images\/picture-2\.png, images\/picture-3\.png, images\/picture-5\.png, images\/picture-6\.png, images\/picture-7\.png\./);
    expect(r.text).toMatch(/Not copied: picture 4 \(failed the picture check\)/);
    expect(r.text).toMatch(/Not copied: picture 8 \(more than the 6 pictures the user asked for\)/);
    expect(progressLine('copy_chat_picture', { pictures: 'all', path: 'images/pictures-1-to-8.png' }, 'done', { pictures: 8 })).toBe('Pictures copied in, one file each.');
    // The site link of a project with only pictures opens (no index.html): a page with its pictures.
    const id = /\/api\/projects\/site\/([^/]+)\//.exec(r.link ?? '')![1];
    const site = await app.inject({ method: 'GET', url: `/api/projects/site/${id}/`, headers: bearer('admin') });
    expect(site.statusCode, site.body).toBe(200);
    expect(site.body).toContain('images/picture-1.png');
    // Full: copying more is refused.
    await expect(copy.run({ project: 'Blastoise watercolor', picture: 8 }, new AbortController().signal)).rejects.toThrow(/already has 6 pictures/);
  });
});
