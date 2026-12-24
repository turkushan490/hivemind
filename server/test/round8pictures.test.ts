// Round 8 (v1.0.89, test chat "Blastoise watercolor" msgs 494-502): "Make 10 more pictures" made 8 (R52), the picture
// check failed right pictures on small details and a vision answer it threw away (R53), "promised but did nothing" and a
// retry button that did not switch (R54), "make it pixel art" made 1 (R55), "go back to watercolor" built a project and
// ran 3 background rounds (R56). Fixed in code and tested with small models that ignore the rules.
import { describe, expect, it } from 'vitest';
import type { Chat, ChatEvent, ChatModelSettings, ChatTurnMessage } from '@hivemind/shared';
import type { ChatRequest } from '../src/providers/types.js';
import { chatAgentTurn, countIn, fillPrompts, MAX_PICTURES, type AgentTool, type ChatAgentDeps } from '../src/agent/chatAgent.js';
import { DEFAULT_CHAT_MODEL_SETTINGS } from '../src/agent/chatModelSettings.js';
import { closingFacts, factsHold, finishClosing } from '../src/agent/pictureClosing.js';
import { styleKey } from '../src/agent/picturePlan.js';
import { lastPictureSet, restyleCount } from '../src/agent/pictureRecipe.js';
import { echoesPrompt, judgeLocal, loraFitsSubject } from '../src/agent/pictureVerdict.js';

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
const chat = (id = 'c8'): Chat => ({ id, title: 'Blastoise watercolor', lock: 'locked', preset: 'agent', attachments: [], artifacts: [], createdAt: at, updatedAt: at });
const user = (text: string): ChatTurnMessage => ({ id: `u-${Math.random()}`, role: 'user', text, createdAt: at });
const WAI = 'realgood/waiIllustriousSDXL_v170.safetensors';
const WATER = { model: WAI, loras: [{ name: 'char/XLBlastoiseV2.safetensors', strength: 0.9 }, { name: 'style/Water-Color-Style-000007.safetensors', strength: 0.6 }] };

/** A set of `n` good watercolor pictures, made by the picture path ("Making n pictures"), as the last answer. */
function setOf(n: number, o: { extraAnswer?: boolean; chatId?: string } = {}): ChatTurnMessage[] {
  const id = o.chatId ?? 'c8';
  const pics = Array.from({ length: n }, (_, i) => i + 1);
  const events: ChatEvent[] = [
    { type: 'tool', name: `Making ${n} pictures`, status: 'start' },
    ...pics.map((k) => ({ type: 'image' as const, path: `chats/${id}/picture-${k}.png`, name: `picture-${k}.png`, prompt: `blastoise watercolor ${k}`, recipe: { ...WATER, subject: 'Blastoise' } })),
    ...pics.map((k) => ({ type: 'verdict' as const, n: k, path: `chats/${id}/picture-${k}.png`, ok: true, score: 90, problems: [] })),
    { type: 'tool', name: `Making ${n} pictures`, status: 'done' },
  ];
  const h: ChatTurnMessage[] = [
    user(`Make ${n} pictures of Blastoise in watercolor style.`),
    { id: 'a1', role: 'assistant', text: 'Here they are.', images: pics.map((k) => `chats/${id}/picture-${k}.png`), createdAt: at, meta: { model: 'p/4b', level: 'easy' }, events } as ChatTurnMessage,
  ];
  if (o.extraAnswer) h.push(user('what is a LoRA?'), { id: 'a2', role: 'assistant', text: 'A LoRA is a small add-on model.', createdAt: at, meta: { model: 'p/4b', level: 'easy' } } as ChatTurnMessage);
  return h;
}

async function run(text: string, d: ChatAgentDeps, h: ChatTurnMessage[], chatId = 'c8'): Promise<ChatEvent[]> {
  const out: ChatEvent[] = [];
  for await (const ev of chatAgentTurn({ ownerId: 'u1', chat: chat(chatId), history: h, message: user(text), attachments: [], signal: new AbortController().signal }, d)) out.push(ev);
  return out;
}
const done = (evs: ChatEvent[]) => evs.find((e) => e.type === 'done') as Extract<ChatEvent, { type: 'done' }>;
const notes = (evs: ChatEvent[]) => evs.flatMap((e) => (e.type === 'watch' ? [e.note] : []));
const tools = (evs: ChatEvent[]) => evs.flatMap((e) => (e.type === 'tool' && e.status === 'start' ? [e.name] : []));
const noTools = (): AgentTool[] => [
  { def: { type: 'function', function: { name: 'list_projects', parameters: { type: 'object', properties: {} } } }, label: () => 'Looking at your projects', run: async () => ({ text: 'No projects.' }) },
];
const POSES = ['swimming in a pond', 'firing water cannons at a rock', 'sleeping on a mossy log', 'standing on a sandy beach', 'jumping out of a wave', 'under a waterfall at dawn', 'in the rain by a river', 'diving under a stone bridge', 'resting in reeds at sunset', 'splashing in a forest stream'];
const prompts = (k: number, look = 'watercolor') => Array.from({ length: k }, (_, i) => `\`\`\`prompt\nBlastoise ${POSES[i % POSES.length]}, ${look}\n\`\`\``).join('\n\n');
/** ComfyUI stand-in: one picture per prompt, numbered on from the chat. */
function studio(chatId = 'c8') {
  const rendered: string[] = [];
  const styles: unknown[] = [];
  const makeImages: ChatAgentDeps['makeImages'] = async (o) => {
    styles.push(o.style);
    o.prompts.forEach((pr, i) => {
      rendered.push(pr);
      o.onImage({ path: `chats/${chatId}/picture-${(o.firstNumber ?? 1) + i}.png`, name: `picture-${(o.firstNumber ?? 1) + i}.png`, prompt: pr });
    });
  };
  return { rendered, styles, makeImages };
}
const pictures: ChatAgentDeps['pictures'] = (_o, paths) => paths.map(() => ({ data: Buffer.from('png'), ext: 'png' }));

describe('R52: "Make 10 more pictures" makes 10, not 8', () => {
  it('reads numbers above 8 and fills the prompts up to the count', () => {
    expect(countIn('Make 10 more pictures')).toBe(10);
    expect(countIn('make ten pictures of it')).toBe(10);
    expect(countIn('make 40 pictures')).toBe(MAX_PICTURES);
    const filled = fillPrompts(['a', 'b', 'c'], 7);
    expect(filled).toHaveLength(7);
    expect(filled.slice(0, 3)).toEqual(['a', 'b', 'c']);
    expect(new Set(filled).size).toBe(7);
    expect(fillPrompts(['a', 'b'], 1)).toEqual(['a']);
  });

  it('a 4B that writes only 8 prompts for "Make 10 more pictures" still gets 10 pictures made', async () => {
    const s = studio('c52');
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId) {
      // The planner (a small one) says 8; the words say 10 — the words win.
      yield { type: 'token', text: modelId === 'p/plan' ? '{"level":"easy","action":"images","count":8,"why":"make 10 more pictures"}' : `Here are the prompts:\n\n${prompts(8)}` };
      yield { type: 'done' };
    };
    const evs = await run('Make 10 more pictures', { settings: () => SETTINGS, stream, makeImages: s.makeImages }, setOf(4, { chatId: 'c52' }), 'c52');
    expect(s.rendered).toHaveLength(10);
    expect(tools(evs)).toContain('Making 10 pictures');
    expect(notes(evs).some((n) => /The model wrote 8 prompts for 10 pictures/.test(n))).toBe(true);
    // No "write exactly 10 prompts" redo the 4B would fail again.
    expect(evs.some((e) => e.type === 'verify' && e.ok === false)).toBe(false);
  });
});

describe('R53: the picture check fails only real problems', () => {
  const common = ['pokemon_(creature)', 'no_humans', 'claws', 'solo', 'standing', 'shell', 'cannon', 'closed_mouth', 'brown_eyes'].map((tag) => ({ tag, share: 0.9, score: 0.8 }));
  const tags = (have: string[]) => Object.fromEntries(have.map((t) => [t, 0.8]));
  const LORAS = ['char/XLBlastoiseV2.safetensors', 'style/Water-Color-Style-000007.safetensors'];

  it('knows a LoRA made for the subject', () => {
    expect(loraFitsSubject(LORAS, 'Blastoise')).toBe(true);
    expect(loraFitsSubject(['style/Water-Color-Style-000007.safetensors'], 'Blastoise')).toBe(false);
    expect(loraFitsSubject(LORAS, 'Make 10 more pictures')).toBe(false);
  });

  it('a look-alike name from the captioner is no fault when the Blastoise LoRA drew it and the shape fits', () => {
    const r = { clipRefs: [0.8, 0.79, 0.78], clipText: 0.3, tags: tags(['pokemon_(creature)', 'no_humans', 'claws', 'solo', 'standing', 'shell']), caption: 'Digital illustration of the Pokémon character Slowking, a blue turtle-like creature with a brown shell.' };
    const withLora = judgeLocal(r, { common, subject: 'Blastoise', loras: LORAS });
    expect(withLora.problems.some((p) => /Slowking/.test(p))).toBe(false);
    expect(withLora.ok).not.toBe(false);
    // Without the character LoRA the other name still counts (R36).
    expect(judgeLocal(r, { common, subject: 'Blastoise' }).ok).toBe(false);
  });

  it('small details (cannon, eye colour, closed mouth, standing) never fail a picture on their own; a human or a second copy does', () => {
    const details = judgeLocal({ clipRefs: [0.78, 0.76, 0.75], clipText: 0.28, tags: tags(['pokemon_(creature)', 'no_humans', 'claws', 'solo']) }, { common, subject: 'Blastoise', loras: LORAS });
    expect(details.ok).not.toBe(false);
    expect(details.real).toBeFalsy();
    const human = judgeLocal({ clipRefs: [0.7, 0.68, 0.66], clipText: 0.22, tags: tags(['pokemon_(creature)', 'claws', 'shell']) }, { common, subject: 'Blastoise', loras: LORAS });
    expect(human.real).toBe(true);
  });

  it('an honest description that shares the long prompt\'s words is no echo; a copy is', () => {
    const prompt = 'Blastoise standing in a shallow stream with reeds, brown shell, two water cannons, watercolor style, soft gradients of teal and silver, accurate character design, shell, cannon, closed mouth, brown eyes';
    expect(echoesPrompt('Blastoise, a blue turtle with a brown shell and two water cannons, standing in a shallow stream.', prompt)).toBe(false);
    expect(echoesPrompt('Blastoise standing in a shallow stream with reeds, brown shell, two water cannons, watercolor style.', prompt)).toBe(true);
  });

  it('a vision model that gives no answer leaves a picture under the bar NOT SURE (R153: never good) and says why it had no verdict', async () => {
    const s = studio('c53');
    const eyeAsks: number[] = [];
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId) {
      if (modelId === 'p/eye') {
        eyeAsks.push(1);
        yield { type: 'done' }; // nothing at all
        return;
      }
      yield { type: 'token', text: modelId === 'p/plan' ? '{"level":"easy","action":"images","count":1,"why":"one more"}' : prompts(1) };
      yield { type: 'done' };
    };
    const pictureCheck: NonNullable<ChatAgentDeps['pictureCheck']> = {
      ready: () => true,
      references: async () => ['chats/c53/ref-1.png', 'chats/c53/ref-2.png', 'chats/c53/ref-3.png'],
      check: async (_o, b) => ({
        results: b.pictures.map((p) =>
          p.includes('/ref-')
            ? { tags: tags(common.map((c) => c.tag)) }
            : { clipRefs: [0.8, 0.79, 0.78], clipText: 0.28, tags: tags(['pokemon_(creature)', 'no_humans', 'claws', 'solo', 'standing']), caption: 'Digital illustration of a blue turtle-like Pokémon, Slowpoke, in a pond.' },
        ),
        timing: { device: 'cuda' as const, loadS: 1, perPictureS: b.pictures.map(() => 0.5), unloadS: 0.1 },
      }),
    };
    const evs = await run('Make 1 more picture of Blastoise', { settings: () => SETTINGS, stream, makeImages: s.makeImages, pictures, pictureCheck, pollMs: 5 }, setOf(2, { chatId: 'c53' }), 'c53');
    const v = evs.filter((e): e is Extract<ChatEvent, { type: 'verdict' }> => e.type === 'verdict').pop()!;
    // R153: no answer is never "good" with a picture under the bar: not sure (kept, not counted as good).
    expect(v.ok).toBeUndefined();
    expect(v.problems.join(' ')).toMatch(/not sure: \d+%, under the 80% bar, and the vision model gave no answer/);
    expect(v.problems.join(' ')).not.toMatch(/Slowpoke/);
    // It asked twice (one retry), then said why there was no verdict.
    expect(eyeAsks.length).toBe(2);
    expect(notes(evs).some((n) => /gave no verdict for picture 3: an empty answer/.test(n))).toBe(true);
  });
});

describe('R54: a promise is no work, and "Try another model or LoRA" really switches', () => {
  it('a 9B that writes the prompts as text and calls no tool is sent back to make the pictures', async () => {
    let calls = 0;
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req: ChatRequest) {
      if (modelId === 'p/plan') {
        yield { type: 'token', text: '{"level":"normal","action":"answer","intents":["pictures"],"why":"more with the same LoRA"}' };
      } else if (req.tools?.length) {
        calls++;
        if (calls === 1) yield { type: 'token', text: `New Blastoise pictures with the same LoRA:\n\n${prompts(2)}` };
        else if (calls === 2) yield { type: 'tool_call', index: 0, id: 't1', name: 'make_pictures', arguments: JSON.stringify({ prompts: ['Blastoise pose 1', 'Blastoise pose 2'], subject: 'Blastoise' }) };
        else yield { type: 'token', text: 'Made 2 new pictures.' };
      } else yield { type: 'token', text: '{"ok":true,"problems":[]}' };
      yield { type: 'done' };
    };
    const s = studio('c54');
    const evs = await run('More with the same LoRA', { settings: () => SETTINGS, stream, tools: noTools, makeImages: s.makeImages, pollMs: 5 }, setOf(2, { chatId: 'c54' }), 'c54');
    expect(evs.some((e) => e.type === 'redo' && /only promised/.test(e.note))).toBe(true);
    expect(s.rendered.length).toBeGreaterThanOrEqual(2);
  });

  it('the retry switches to another model + LoRA set and says which', async () => {
    const s = studio('c55');
    const stream: ChatAgentDeps['stream'] = async function* () {
      yield { type: 'done' };
    };
    const imageCatalog: ChatAgentDeps['imageCatalog'] = async () => ({ checkpoints: [WAI], loras: [{ name: 'char/XLBlastoiseV2.safetensors', family: 'illustrious', triggers: ['blastoise'] }] });
    const h = setOf(2, { chatId: 'c55' });
    const tried = { model: WAI, loras: [{ name: 'char/XLBlastoiseV2.safetensors', strength: 0.9 }] };
    (h[1].meta as Record<string, unknown>).pictureRetry = { request: 'Make 2 pictures of Blastoise', prompts: ['Blastoise pose 1', 'Blastoise pose 2'], models: [WAI], styles: [styleKey(tried)] };
    const evs = await run('Try another model or LoRA', { settings: () => SETTINGS, stream, makeImages: s.makeImages, imageCatalog, pollMs: 5 }, h, 'c55');
    expect(s.rendered).toHaveLength(2);
    expect(styleKey(s.styles[0] as typeof tried)).not.toBe(styleKey(tried));
    expect(done(evs).message.text).toMatch(/Switching to |No other model or LoRA/);
  });
});

describe('R55: "make it pixel art" right after a set redoes the set', () => {
  it('counts the last set and asks when it is unclear', () => {
    expect(lastPictureSet(setOf(8))).toEqual({ n: 8, recent: true });
    expect(lastPictureSet(setOf(8, { extraAnswer: true }))).toEqual({ n: 8, recent: false });
    expect(restyleCount('Make it pixel art', { chatPictures: 8, last: { n: 8, recent: true } })).toMatchObject({ count: 8 });
    expect(restyleCount('make picture 3 and 5 pixel art', { chatPictures: 8, last: { n: 8, recent: true } })).toMatchObject({ count: 2, named: [3, 5] });
    expect(restyleCount('make 3 in pixel art', { chatPictures: 8, last: { n: 8, recent: true } })).toMatchObject({ count: 3 });
    expect(restyleCount('Make it pixel art', { chatPictures: 8, last: { n: 8, recent: false } })).toMatchObject({ buttons: ['Redo all 8 pictures', 'Just 1 picture', '4 pictures'] });
    expect(restyleCount('make a pixel art website', { chatPictures: 8, last: { n: 8, recent: true } })).toBeUndefined();
    expect(restyleCount('Make it pixel art', { chatPictures: 0 })).toBeUndefined();
  });

  it('a 9B that writes 3 pixel prompts after a set of 8 makes 8, and the AI is told why', async () => {
    const s = studio('c56');
    let note = '';
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req) {
      if (/THIS MESSAGE/.test(JSON.stringify(req.messages))) note += JSON.stringify(req.messages);
      yield { type: 'token', text: modelId === 'p/plan' ? '{"level":"normal","action":"images","count":1,"why":"pixel art"}' : prompts(3, 'pixel art') };
      yield { type: 'done' };
    };
    const evs = await run('Make it pixel art', { settings: () => SETTINGS, stream, makeImages: s.makeImages }, setOf(8, { chatId: 'c56' }), 'c56');
    expect(s.rendered).toHaveLength(8);
    expect(note).toMatch(/pictures of this chat in a new look: 8 \(the same number as the last set \(8\)\)/);
    expect(evs.some((e) => e.type === 'say')).toBe(false);
  });

  it('not right after the set: asks with buttons, and the answer "Just 1 picture" makes 1', async () => {
    const s = studio('c57');
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req) {
      if (/OPEN POINT:/.test(JSON.stringify(req.messages))) {
        yield { type: 'token', text: 'All eight of them, or just one to try?' };
        yield { type: 'done' };
        return;
      }
      yield { type: 'token', text: modelId === 'p/plan' ? '{"level":"normal","action":"images","count":1,"why":"pixel art"}' : prompts(4, 'pixel art') };
      yield { type: 'done' };
    };
    const h = setOf(8, { extraAnswer: true, chatId: 'c57' });
    const evs = await run('Make it pixel art', { settings: () => SETTINGS, stream, makeImages: s.makeImages }, h, 'c57');
    expect(s.rendered).toHaveLength(0);
    const asked = done(evs).message;
    expect(asked.meta?.buttons).toEqual(['Redo all 8 pictures', 'Just 1 picture', '4 pictures']);
    const evs2 = await run('Just 1 picture', { settings: () => SETTINGS, stream, makeImages: s.makeImages }, [...h, user('Make it pixel art'), asked], 'c57');
    expect(s.rendered).toHaveLength(1);
    expect(done(evs2).message.text).not.toMatch(/How many pictures/);
  });
});

describe('R56: "go back to watercolor" is one set, never a project', () => {
  it('a 4B that claims a project and starts background rounds never gets to: one set of the last count, no project tools', async () => {
    const s = studio('c58');
    const toolCalls: string[] = [];
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req) {
      if (modelId === 'p/plan') yield { type: 'token', text: '{"level":"easy","action":"answer","why":"revert to the previous style"}' };
      else if (req.tools?.length) {
        toolCalls.push('agent');
        yield { type: 'tool_call', index: 0, id: 'x', name: 'create_project', arguments: JSON.stringify({ name: 'Blastoise-Watercolor-Project' }) };
      } else yield { type: 'token', text: `I've created the Blastoise-Watercolor-Project ✅\n\n${prompts(2)}` };
      yield { type: 'done' };
    };
    const evs = await run('Go back to watercolor', { settings: () => SETTINGS, stream, tools: noTools, makeImages: s.makeImages }, setOf(4, { chatId: 'c58' }), 'c58');
    expect(toolCalls).toEqual([]);
    expect(tools(evs).some((t) => /project|background/i.test(t))).toBe(false);
    expect(s.rendered).toHaveLength(4);
    expect(evs.some((e) => e.type === 'job')).toBe(false);
  });

  it('the closing never offers to remake a picture that was already remade (#27 → #29)', () => {
    const g = {
      rows: [
        { n: 28, path: 'p28', ok: true, score: 90, replaced: [] },
        { n: 29, path: 'p29', ok: true, score: 92, replaced: [{ n: 27, path: 'p27', ok: false, why: 'a second copy' }] },
      ],
    } as unknown as Parameters<typeof closingFacts>[0];
    const f = closingFacts(g);
    expect(factsHold('Done: 2 watercolor pictures. Want me to remake #27 with a new pose?', f)).toBe(false);
    expect(factsHold('Done: 2 watercolor pictures, the best is #29. Want another style?', f)).toBe(true);
    expect(finishClosing('Want me to remake picture 27?', f, 'English').text).not.toMatch(/27\?/);
  });
});
