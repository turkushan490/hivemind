// Round 7, R50-R51 (v1.0.88): picture lists as ONE clean gallery card from the stored events, tidy model lists, and a
// short friendly closing after picture work — tested with a 4B that ignores the rules (it writes a wall, a status line,
// a second list of every picture, made-up numbers, or nothing).
import { beforeEach, describe, expect, it } from 'vitest';
import type { Chat, ChatEvent, ChatModelSettings, ChatTurnMessage } from '@hivemind/shared';
import { galleryText, pictureGallery, tidyMarkdown } from '@hivemind/shared';
import type { ChatRequest } from '../src/providers/types.js';
import { chatAgentTurn, NO_TOOLS, pictureSummary, type ChatAgentDeps } from '../src/agent/chatAgent.js';
import { DEFAULT_CHAT_MODEL_SETTINGS } from '../src/agent/chatModelSettings.js';
import { cleanClosing, closingFacts, endsWithWrapUp, factsHold, finishClosing, listPicturesAsk } from '../src/agent/pictureClosing.js';
import { runPictureJob } from '../src/agent/picturePlan.js';

const SETTINGS: ChatModelSettings = {
  ...DEFAULT_CHAT_MODEL_SETTINGS,
  locked: { easy: 'p/4b', normal: 'p/4b', hard: 'p/8b' },
  unlocked: { easy: 'p/4b', normal: 'p/4b', hard: 'p/8b' },
  pictureReader: { locked: 'p/eye', unlocked: 'p/eye' },
  pictureChecker: { locked: 'p/eye', unlocked: 'p/eye' },
  planner: { locked: 'p/plan', unlocked: 'p/plan' },
  fastStep: { locked: 'p/4b', unlocked: 'p/4b' },
};
const at = new Date().toISOString();
const user = (text: string): ChatTurnMessage => ({ id: `u-${Math.random()}`, role: 'user', text, createdAt: at });
const chat = (id = 'r8'): Chat => ({ id, title: 'Blastoise watercolor', lock: 'locked', preset: 'agent', attachments: [], artifacts: [], createdAt: at, updatedAt: at });
const done = (evs: ChatEvent[]) => evs.find((e) => e.type === 'done') as Extract<ChatEvent, { type: 'done' }>;
async function run(text: string, d: ChatAgentDeps, history: ChatTurnMessage[] = [], id = 'r8'): Promise<ChatEvent[]> {
  const out: ChatEvent[] = [];
  for await (const ev of chatAgentTurn({ ownerId: 'u1', chat: chat(id), history, message: user(text), attachments: [], signal: new AbortController().signal }, d)) out.push(ev);
  return out;
}
beforeEach(() => NO_TOOLS.clear());

const RECIPE = { model: 'realgood/waiIllustriousSDXL_v170.safetensors', loras: [{ name: 'char/XLBlastoiseV2.safetensors', strength: 0.9 }, { name: 'style/needtesting/Water-Color-Style-000007.safetensors', strength: 0.8 }] };
const PROMPTS = ['Blastoise emerging from a gentle wave, watercolor', 'Blastoise swimming through a calm pond, watercolor', 'Blastoise resting on a rock at a waterfall, watercolor', 'Blastoise diving into a stormy lake, watercolor'];
/** The test chat of 2026-12-12 as events (as stored before v1.0.88: no remakeOf): #3 wrong (logged twice), remade as #5. */
function testChatEvents(t0 = Date.parse('2026-12-12T05:44:00Z')): ChatEvent[] {
  const img = (n: number, prompt: string, strength = 0.9): ChatEvent => ({ type: 'image', path: `chats/r8/picture-${n}.png`, name: `picture-${n}.png`, prompt, recipe: { ...RECIPE, loras: [{ ...RECIPE.loras[0], strength }, RECIPE.loras[1]] }, at: t0 + n * 30_000 });
  const v = (n: number, ok: boolean, score: number, problems: string[], next: string): ChatEvent => ({ type: 'verdict', n, path: `chats/r8/picture-${n}.png`, ok, score, problems, next });
  return [
    img(1, PROMPTS[0]),
    v(1, true, 97, ['missing "closed mouth"'], 'kept'),
    img(2, PROMPTS[1]),
    img(3, PROMPTS[2]),
    img(4, PROMPTS[3]),
    v(2, true, 85, ['missing "standing"'], 'kept'),
    v(3, false, 72, ['missing "solo"', 'missing "standing"', 'missing "shell"', 'missing "cannon"'], 'made again with a better prompt'),
    v(4, true, 94, ['missing "cannon"'], 'kept'),
    v(3, false, 72, ['missing "solo"', 'missing "standing"', 'missing "shell"', 'missing "cannon"'], 'next try: character LoRA stronger (1.05)'),
    img(5, `${PROMPTS[2]}, accurate character design, solo, standing`, 1.05),
    v(5, true, 87, ['missing "solo"'], 'kept'),
  ];
}

describe('R50: one clean gallery card from the stored picture events', () => {
  it('the test chat: sorted, the recipe once, no second verdict list, the wrong #3 folded under its remake #5', () => {
    const g = pictureGallery(testChatEvents());
    expect(g.recipe).toBe('waiIllustriousSDXL_v170 + XLBlastoiseV2 + Water-Color-Style');
    expect(g.rows.map((r) => r.n)).toEqual([1, 2, 4, 5]);
    expect(g.rows.every((r) => r.style === undefined)).toBe(true);
    const five = g.rows.find((r) => r.n === 5)!;
    expect(five.replaced.map((r) => r.n)).toEqual([3]);
    expect(five.replaced[0]).toMatchObject({ ok: false, score: 72, why: 'missing solo, missing standing, missing shell' });
    // A "why" only on a wrong picture; a good one with small notes has none.
    expect(g.rows.find((r) => r.n === 1)).toMatchObject({ ok: true, score: 97 });
    expect(g.rows.find((r) => r.n === 1)!.why).toBeUndefined();
    expect(g.rows[0].at).toBe(Date.parse('2026-12-12T05:44:00Z') + 30_000);
    const text = galleryText(g);
    expect(text.split('\n')).toEqual([
      'All made with waiIllustriousSDXL_v170 + XLBlastoiseV2 + Water-Color-Style.',
      '- #1 97% ✓',
      '- #2 85% ✓',
      '- #4 94% ✓',
      '- #5 87% ✓ · remake of #3 (72% ✕ missing solo, missing standing, missing shell)',
    ]);
  });

  it('remakeOf from the job wins; numbers out of order come back sorted; different recipes are shown per picture', () => {
    const evs: ChatEvent[] = [
      { type: 'image', path: 'p/picture-12.png', name: 'picture-12.png', recipe: { model: 'a.safetensors' } },
      { type: 'image', path: 'p/picture-6.png', name: 'picture-6.png', recipe: { model: 'b.safetensors' } },
      { type: 'verdict', n: 6, path: 'p/picture-6.png', ok: false, score: 40, problems: ['wrong character'] },
      { type: 'image', path: 'p/picture-14.png', name: 'picture-14.png', recipe: { model: 'a.safetensors' }, remakeOf: 6 },
      { type: 'image', path: 'p/picture-10.png', name: 'picture-10.png', recipe: { model: 'a.safetensors' } },
    ];
    const g = pictureGallery(evs);
    expect(g.recipe).toBeUndefined();
    expect(g.rows.map((r) => r.n)).toEqual([10, 12, 14]);
    expect(g.rows.find((r) => r.n === 14)!.replaced.map((r) => r.n)).toEqual([6]);
    expect(g.rows.find((r) => r.n === 10)!.style).toBe('a');
  });

  it('the picture job says which picture a remake replaces (no guessing from the prompt)', async () => {
    const seen: { prompt: string; remakeOf?: number }[] = [];
    let n = 0;
    await runPictureJob(
      { prompts: ['a blastoise', 'b blastoise', 'c blastoise'], style: { model: 'm' }, triggers: [] },
      {
        render: async (prompt, _st, remakeOf) => {
          seen.push({ prompt, ...(remakeOf !== undefined && { remakeOf }) });
          return { n: ++n, path: `p${n}.png`, prompt };
        },
        // Picture 3 (the third slot's first try) is wrong once.
        check: async (pic) => (pic.n === 3 ? { ok: false, problems: ['missing "shell"'] } : { ok: true, problems: [] }),
        note: () => {},
        signal: new AbortController().signal,
      },
    );
    const remake = seen.find((s) => s.remakeOf !== undefined);
    expect(remake?.remakeOf).toBe(3);
    expect(remake?.prompt).toMatch(/^c blastoise/);
  });

  it('the answer text no longer carries the per-picture list (the card does), and the "Use" numbers are in order', () => {
    const verdicts = new Map([6, 7, 8, 12, 10, 11, 14, 13].map((n) => [n, { ok: true, problems: [], score: 90 }]));
    const good = [6, 7, 8, 12, 10, 11, 14, 13].map((n) => ({ n }));
    const all = pictureSummary({ good, bad: [], replaced: [], unchecked: [], learned: [], switched: [] }, verdicts, new Map(), 8);
    expect(all.text).toBe('');
    expect(all.list).toMatch(/Picture 6 — 90%, ✓ good/);
    const six = pictureSummary({ good, bad: [], replaced: [{ n: 9 }, { n: 5 }], unchecked: [], learned: [], switched: [] }, verdicts, new Map(), 2, { total: 6, earlier: [3, 1, 2] });
    expect(six.text).toBe('**Use:** pictures 1, 2, 3, 6, 7, 8 — the 6 you asked for (1, 2, 3 from before). Not needed: 10, 11, 12, 13, 14. Pictures 5, 9 were wrong and made again.');
  });

  it('"make a list of the images you made" is the card from the events, in code — a list the model writes never shows', async () => {
    expect(listPicturesAsk('make a list of the images you made')).toBe(true);
    expect(listPicturesAsk('Which pictures have you made so far?')).toBe(true);
    expect(listPicturesAsk('geef een lijst van de afbeeldingen die je gemaakt hebt')).toBe(true);
    expect(listPicturesAsk('make 4 pictures of Blastoise')).toBe(false);
    expect(listPicturesAsk('make a list of 5 picture ideas')).toBe(false);
    expect(listPicturesAsk('make 3 more images like the ones you made')).toBe(false);
    const asked: string[] = [];
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId) {
      asked.push(modelId);
      // The 4B would write the mess from the test chat.
      yield { type: 'token', text: '1. picture-6 waiIllustriousSDXL_v170 (illustrious checkpoint + LoRA XLBlastoiseV2)\n✓ good · 94% · missing cannon\nWaiting for picture generation to complete.' };
      yield { type: 'done' };
    };
    const history: ChatTurnMessage[] = [user('Make 4 pictures of Blastoise in watercolor style.'), { id: 'a1', role: 'assistant', text: 'Here they are.', images: [1, 2, 3, 4, 5].map((n) => `chats/r8/picture-${n}.png`), createdAt: at, meta: { model: 'p/4b', level: 'normal' }, events: testChatEvents() } as ChatTurnMessage];
    for (const mode of ['fast', 'plan'] as const) {
      const evs: ChatEvent[] = [];
      for await (const ev of chatAgentTurn({ ownerId: 'u1', chat: chat(), history, message: user('make a list of the images you made'), attachments: [{ kind: 'mode', id: mode, name: mode }], signal: new AbortController().signal }, { settings: () => SETTINGS, stream }))
        evs.push(ev);
      const card = evs.find((e) => e.type === 'gallery') as Extract<ChatEvent, { type: 'gallery' }>;
      expect(card.gallery.rows.map((r) => r.n)).toEqual([1, 2, 4, 5]);
      expect(done(evs).message.text).toBe('The 4 pictures made in this chat (1 wrong one that was made again is folded under the remake):');
      expect(evs.some((e) => e.type === 'closing')).toBe(false);
    }
    // R167: the AI writes the words. This one wrote made-up numbers twice, so the plain facts were shown (above).
    expect(asked).toHaveLength(4);
  });

  it('the model still reads the pictures of an earlier turn (number, score, ✓/✕) though the text has no list', async () => {
    const reqs: ChatRequest[] = [];
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req) {
      reqs.push(req);
      yield { type: 'token', text: modelId === 'p/plan' ? '{"level":"easy","action":"answer","why":"chat"}' : 'Blastoise is a water type.' };
      yield { type: 'done' };
    };
    const history: ChatTurnMessage[] = [user('Make 4 pictures of Blastoise.'), { id: 'a1', role: 'assistant', text: 'Here they are.', images: ['chats/r8/picture-1.png'], createdAt: at, meta: { model: 'p/4b', level: 'normal' }, events: testChatEvents() } as ChatTurnMessage];
    await run('what type is Blastoise?', { settings: () => SETTINGS, stream }, history);
    const said = reqs.flatMap((r) => r.messages.map((m) => String(m.content))).join('\n');
    expect(said).toMatch(/pictures made \(shown as a card\): All made with .*#1 97% ✓; #2 85% ✓; #4 94% ✓; #5 87% ✓ · remake of #3/);
  });
});

describe('R50 (generic): model-written lists and tables are tidy', () => {
  it('the messy picture list: in order, the long recipe once, no "1. 1. 1."', () => {
    const messy = [
      '6. picture-6 waiIllustriousSDXL_v170 (illustrious checkpoint + LoRA XLBlastoiseV2 + Water-Color-Style-000007) — good',
      '7. picture-7 waiIllustriousSDXL_v170 (illustrious checkpoint + LoRA XLBlastoiseV2 + Water-Color-Style-000007) — good',
      '12. picture-12 waiIllustriousSDXL_v170 (illustrious checkpoint + LoRA XLBlastoiseV2 + Water-Color-Style-000007) — remade',
      '10. picture-10 waiIllustriousSDXL_v170 (illustrious checkpoint + LoRA XLBlastoiseV2 + Water-Color-Style-000007) — good',
    ].join('\n');
    const t = tidyMarkdown(messy);
    expect(t.split('\n')).toEqual(['All: waiIllustriousSDXL_v170 (illustrious checkpoint + LoRA XLBlastoiseV2 + Water-Color-Style-000007)', '', '- **#6** picture-6 — good', '- **#7** picture-7 — good', '- **#10** picture-10 — good', '- **#12** picture-12 — remade']);
    // In order and without gaps, a numbered list stays numbered.
    expect(tidyMarkdown('2. b\n1. a\n3. c')).toBe('1. a\n2. b\n3. c');
    expect(tidyMarkdown(t)).toBe(t);
    expect(tidyMarkdown('1. a\n1. b\n1. c')).toBe('1. a\n2. b\n3. c');
    // A numbered list split by a paragraph goes on where it was.
    expect(tidyMarkdown('1. a\n   more about a\n2. b')).toBe('1. a\n   more about a\n2. b');
    // Plain prose items that share words are no "repeated name".
    const prose = '- open the settings page in the menu\n- close the settings page in the menu\n- save the settings page in the menu';
    expect(tidyMarkdown(prose)).toBe(prose);
  });

  it('a table gets the same number of cells in every row and a separator; code blocks are left alone', () => {
    const t = tidyMarkdown('| # | score | ok |\n| 1 | 97% |\n| 2 | 85% | ✓ | extra |');
    const rows = t.split('\n');
    expect(rows).toHaveLength(4);
    expect(rows[1]).toMatch(/^\| -+ \| -+ \| -+ \|$/);
    expect(rows.every((r) => r.split('|').length === 5)).toBe(true);
    const code = '```\n3. x\n1. y\n```';
    expect(tidyMarkdown(code)).toBe(code);
  });
});

describe('R51: a short friendly closing after picture work, written by the chat model, checked by code', () => {
  const g = pictureGallery(testChatEvents());
  const facts = closingFacts(g, { subject: 'watercolor Blastoise' });

  it('facts from the card: passed, best, remade and why', () => {
    expect(facts).toMatchObject({ made: 5, passed: [1, 2, 4, 5], best: { n: 1, score: 97 }, remade: [[3, 5]], numbers: [1, 2, 3, 4, 5] });
  });

  it('a good closing is kept as it is; one without a question gets the offer', () => {
    const good = 'Done: 4 watercolor Blastoise pictures, the best is #1.\n#3 showed the wrong character, so it was made again as #5.\nWant more, another style, or a fix on one of them?';
    expect(finishClosing(good, facts, 'English')).toEqual({ text: good, by: 'model' });
    expect(finishClosing('Done: 4 watercolor Blastoise pictures, the best is #1.', facts, 'English').text).toBe('Done: 4 watercolor Blastoise pictures, the best is #1.\nWant more, another style, or a fix on one of them?');
  });

  it('what a 4B writes instead — a status line, nothing, a list of every picture again, a wall, made-up numbers — never gets through', () => {
    for (const raw of ['Waiting for picture generation to complete.', '', '<think>ok</think>', '- Picture 1 — 97%, ✓ good\n- Picture 2 — 85%, ✓ good\n- Picture 3 — 72%, ✕ wrong', '```prompt\nblastoise\n```', 'Here are 4 Blastoise prompts:']) {
      const r = finishClosing(raw, facts, 'English');
      expect(r.by).toBe('code');
      expect(r.text).toBe('Done: 4 watercolor Blastoise pictures, the best is #1.\nMade again: #3 → #5 (missing solo, missing standing, missing shell).\nWant more, another style, or a fix on one of them?');
    }
    expect(factsHold('All 6 pictures are done!', facts)).toBe(false);
    expect(finishClosing('All 6 pictures are done! Picture #9 is the best. Want more?', facts, 'English').by).toBe('code');
    const wall = `${'Blastoise looks great in watercolor, with soft blue washes and gentle light. '.repeat(12)}Want another style?`;
    const c = cleanClosing(wall);
    expect(c.length).toBeLessThanOrEqual(330);
    expect(c).toMatch(/Want another style\?$/);
  });

  it('in Dutch when the user writes Dutch; when the turn asks with buttons, it ends with that question', () => {
    expect(finishClosing('', facts, 'Dutch').text).toBe('Klaar: 4 watercolor Blastoise afbeeldingen, de beste is #1.\nOpnieuw gemaakt: #3 → #5 (missing solo, missing standing, missing shell).\nWil je er meer, een andere stijl, of een verbetering aan een ervan?');
    const ask = 'Only 1 of 2 pictures passed. Try again with another model or LoRA, keep the best one, or stop?';
    const f2 = closingFacts(g, { ask });
    expect(finishClosing('Done: 4 pictures, the best is #1. Want more?', f2, 'English').text).toBe(`Done: 4 pictures, the best is #1.\n${ask}`);
  });

  it('a picture turn on a 4B ends with the closing AFTER the pictures, never empty, never a status line', async () => {
    const reqs: { modelId: string; system: string }[] = [];
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req) {
      const system = String(req.messages[0]?.content ?? '');
      reqs.push({ modelId, system });
      if (modelId === 'p/plan') yield { type: 'token', text: '{"level":"normal","action":"images","count":2,"why":"pictures"}' };
      else if (/You write the last words of a chat turn/.test(system)) yield { type: 'token', text: 'Waiting for picture generation to complete. All 6 pictures are done.' };
      else yield { type: 'token', text: '```prompt\nBlastoise on a beach, watercolor\n```\n\n```prompt\nBlastoise in the rain, watercolor\n```' };
      yield { type: 'done' };
    };
    const makeImages: ChatAgentDeps['makeImages'] = async (o) =>
      o.prompts.forEach((pr, i) => o.onImage({ path: `chats/r8b/picture-${(o.firstNumber ?? 1) + i}.png`, name: `picture-${(o.firstNumber ?? 1) + i}.png`, prompt: pr }));
    const evs = await run('Make 2 pictures of Blastoise in watercolor style.', { settings: () => SETTINGS, stream, makeImages }, [], 'r8b');
    const closing = evs.find((e) => e.type === 'closing') as Extract<ChatEvent, { type: 'closing' }>;
    expect(closing).toBeDefined();
    // The chat model was asked to write it, with the facts.
    expect(reqs.some((r) => r.modelId === 'p/4b' && /You write the last words/.test(r.system))).toBe(true);
    expect(closing.text).not.toMatch(/Waiting|All 6/);
    expect(closing.text).toMatch(/\?$/);
    expect(closing.text.split('\n').length).toBeLessThanOrEqual(3);
    const lastImage = evs.map((e) => e.type).lastIndexOf('image');
    expect(evs.indexOf(closing)).toBeGreaterThan(lastImage);
    expect(evs.indexOf(closing)).toBeLessThan(evs.indexOf(done(evs)));
    expect(done(evs).message.text.trimEnd().endsWith(closing.text)).toBe(true);
    // No per-picture verdict list in the answer: the card shows the pictures.
    expect(done(evs).message.text).not.toMatch(/\*\*Pictures\*\*|- Picture \d+ —/);
  });

  it('other long tool work gets a wrap-up only when its answer does not end with one', () => {
    expect(endsWithWrapUp('I made the site. Open it here: /sites/x. Want changes?')).toBe(true);
    expect(endsWithWrapUp('Writing index.html…')).toBe(false);
    expect(endsWithWrapUp('Files:\n\n- index.html\n- style.css\n- app.js\n- logo.png')).toBe(false);
    expect(endsWithWrapUp('')).toBe(false);
    expect(finishClosing('', closingFacts(undefined, { work: '3 files written (index.html, style.css, app.js)' }), 'English').text).toBe('Done: 3 files written (index.html, style.css, app.js).\nWant me to change anything?');
  });
});
