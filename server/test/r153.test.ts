import { describe, expect, it } from 'vitest';
import { cleanPrompt, lookAlikeName, readRefusals, shows, strayThing } from '../src/agent/promptClean.js';
import { readWishes, WishGuard } from '../src/agent/wishes.js';
import { judgeLocal, type CommonTag } from '../src/agent/pictureVerdict.js';
import { fixStep, newPictureFix } from '../src/agent/pictureFix.js';
import { learnFrom } from '../src/agent/picturePlan.js';
import type { Chat, ChatEvent, ChatModelSettings, ChatTurnMessage } from '@hivemind/shared';
import { chatAgentTurn, type ChatAgentDeps } from '../src/agent/chatAgent.js';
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
const user = (text: string): ChatTurnMessage => ({ id: `u-${Math.random()}`, role: 'user', text, createdAt: at });

describe('R153: in the agent — the render is cleaned and a picture with ice cream is wrong', () => {
  it('a refused ice cream: out of the prompt, weighted in the negative, the caption makes the picture WRONG and it is made again', async () => {
    const rendered: string[] = [];
    const styles: { negative?: string }[] = [];
    const makeImages: ChatAgentDeps['makeImages'] = async (o) => {
      styles.push(o.style ?? {});
      o.prompts.forEach((pr, i) => {
        rendered.push(pr);
        o.onImage({ path: `chats/c153/picture-${(o.firstNumber ?? 1) + i}.png`, name: `picture-${(o.firstNumber ?? 1) + i}.png`, prompt: pr });
      });
    };
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId) {
      if (modelId === 'p/eye') {
        yield { type: 'token', text: '{"ok":true,"problems":[],"seen":"a purple creature on a beach"}' };
        yield { type: 'done' };
        return;
      }
      yield {
        type: 'token',
        text: modelId === 'p/plan' ? '{"level":"easy","action":"images","count":1,"why":"one more"}' : '```prompt\nmasterpiece, purple pokemon, cream belly, drill-like horn, on a beach, no ice cream cone\n```',
      };
      yield { type: 'done' };
    };
    const common = ['horn', 'purple_skin', 'claws'];
    const pictureCheck: NonNullable<ChatAgentDeps['pictureCheck']> = {
      ready: () => true,
      check: async (_o, b) => ({
        results: b.pictures.map((p) => ({
          clipRefs: [0.9, 0.9, 0.9],
          clipText: 0.32,
          tags: Object.fromEntries(common.map((t) => [t, 0.9])),
          caption: /picture-2\.png/.test(p) ? 'A purple creature on a beach. She is holding a swirled ice cream cone in her right hand.' : 'A purple creature standing on a sandy beach, no ice cream is visible.',
        })),
        timing: { device: 'cuda' as const, loadS: 1, perPictureS: b.pictures.map(() => 0.5), unloadS: 0.1 },
      }),
    };
    const chat: Chat = { id: 'c153', title: 'Purple pokemon', lock: 'locked', preset: 'agent', attachments: [], artifacts: [], createdAt: at, updatedAt: at };
    const recipe = { model: 'realgood/waiIllustriousSDXL_v170.safetensors', subject: 'purple pokemon' };
    const events: ChatEvent[] = [
      { type: 'tool', name: 'Making 1 picture', status: 'start' },
      { type: 'image', path: 'chats/c153/picture-1.png', name: 'picture-1.png', prompt: 'purple pokemon on a beach', recipe },
      { type: 'verdict', n: 1, path: 'chats/c153/picture-1.png', ok: true, score: 90, problems: [] },
      { type: 'tool', name: 'Making 1 picture', status: 'done' },
    ];
    const history = [user('make a purple pokemon on a beach'), { id: 'a1', role: 'assistant', text: 'Here it is.', images: ['chats/c153/picture-1.png'], createdAt: at, meta: { model: 'p/4b', level: 'easy' }, events } as ChatTurnMessage];
    const evs: ChatEvent[] = [];
    const deps: ChatAgentDeps = { settings: () => SETTINGS, stream, makeImages, pictures: (_o, paths) => paths.map(() => ({ data: Buffer.from('png'), ext: 'png' })), pictureCheck, pollMs: 5 } as ChatAgentDeps;
    for await (const ev of chatAgentTurn({ ownerId: 'u1', chat, history, message: user('stop with the icecream, make one more'), attachments: [], signal: new AbortController().signal }, deps)) evs.push(ev);
    const notes = evs.flatMap((e) => (e.type === 'watch' ? [e.note] : []));
    // The render: no "cream", no "no ice cream" in the positive; the refused thing weighted in the negative.
    expect(rendered[0]).not.toMatch(/cream|\bno ice\b/);
    expect(rendered[0]).toContain('beige belly');
    expect(styles[0]?.negative ?? '').toMatch(/\(ice cream:1\.3\)/);
    expect(notes.some((n) => /🧹 Prompt cleaned before rendering: .*beige/.test(n))).toBe(true);
    // The caption names the ice cream: WRONG whatever the score, and made again.
    const verdicts = evs.filter((e): e is Extract<ChatEvent, { type: 'verdict' }> => e.type === 'verdict');
    expect(verdicts.find((v) => v.n === 2)).toMatchObject({ ok: false });
    expect(verdicts.find((v) => v.n === 2)?.problems.join(' ')).toMatch(/has ice cream, you said no/);
    expect(rendered.length).toBeGreaterThanOrEqual(2);
    expect(verdicts.some((v) => v.n > 2 && v.ok === true)).toBe(true);
    // The remake has it stronger in the negative.
    expect(styles[1]?.negative ?? '').toMatch(/\(ice cream:1\.5\)/);
  });
});

const notOf = (text: string, earlier: string[] = []) => readWishes(text, earlier).filter((w) => w.kind === 'not');

describe('R153: refusals in all the usual shapes', () => {
  it('reads the real sentences of the chat as "not ice cream"', () => {
    for (const s of ['wy does still have ice ccream remove that', 'stop with the icecream', 'Why is there a fucking ice cream cone?', 'remove the ice cream', 'get rid of the ice cream cone', 'why does it still have ice cream', 'it still has ice cream', "I don't want ice cream", 'haal het ijsje weg', 'geen ijsje meer', 'waarom zit er nog een ijsje in?'])
      expect(notOf(s).map((w) => w.value), s).toContain('ice cream');
  });
  it('"remove that" is the thing named in the same message, else the last one complained about', () => {
    expect(readRefusals('why does it still have a hat, remove that').map((r) => r.thing)).toEqual(['hat']);
    const w = notOf('remove that', ['make a purple pokemon on a beach', 'why is there an umbrella?']);
    expect(w.map((x) => x.value)).toContain('umbrella');
  });
  it('a complaint about something that must be there is no refusal', () => {
    expect(readRefusals('why is there no tail')).toEqual([]);
    expect(readRefusals('why does it have no horn?')).toEqual([]);
    expect(notOf('why is there no tail?')).toEqual([]);
  });
  it('"why does it still have X, remove that" is an order, not a question', () => {
    expect(readWishes('why does it still have ice cream, remove that').some((w) => w.kind === 'answer')).toBe(false);
    expect(readWishes('wy does still have ice ccream remove that').some((w) => w.kind === 'answer')).toBe(false);
  });
  it('a refusal stands until the user asks for the thing again', () => {
    const earlier = ['make a purple pokemon on a beach', 'stop with the icecream'];
    expect(notOf('make 2 more', earlier)).toEqual([expect.objectContaining({ value: 'ice cream', standing: true, back: true })]);
    expect(notOf('now give her an ice cream', earlier)).toEqual([]);
    expect(notOf('make 2 more', [...earlier, 'ok now she can hold an icecream'])).toEqual([]);
  });
  it('"no ice cream cone" in a request is the same thing as "ice cream"', () => {
    expect(notOf('make it again, no ice cream cone, no food').map((w) => w.value)).toEqual(['ice cream', 'food']);
  });
  it('old behaviour stays: "no hats" → hat, "no problem" is nothing', () => {
    expect(readWishes('make 2 pictures, no hats')).toEqual(expect.arrayContaining([{ kind: 'not', words: 'no hats', value: 'hat' }]));
    expect(notOf('no problem, make 3 pictures')).toEqual([]);
  });
});

describe('R153: the prompt is cleaned in code before every render', () => {
  const real = 'masterpiece, purple pokemon, cream belly, drill-like horn, on a beach, black eyes, closed eyes or small fangs, no ice cream cone, no food';
  it('the real prompt of the chat', () => {
    const r = cleanPrompt(real, 'closed eyes, lowres', { asked: 'a purple pokemon on a beach. stop with the icecream', refused: [{ thing: 'ice cream', weight: 1.3 }] });
    expect(r.prompt).not.toMatch(/cream|ice|\bno\b|closed eyes/);
    expect(r.prompt).toContain('beige belly');
    expect(r.prompt).toContain('small fangs');
    expect(r.prompt).toContain('black eyes');
    expect(r.negative).toContain('(ice cream:1.3)');
    expect(r.negative).toContain('food');
    expect(r.negative).toContain('closed eyes');
    expect(r.changes.join(' ')).toMatch(/beige/);
  });
  it('"no X" / "without X" / "not X" go to the negative; "no humans" stays', () => {
    const r = cleanPrompt('nidoking, no humans, solo, standing without a hat, not smiling', '', {});
    expect(r.prompt).toBe('nidoking, no humans, solo, standing');
    expect(r.negative.split(', ')).toEqual(expect.arrayContaining(['hat', 'smiling']));
  });
  it('food colours become plain colours only as a colour', () => {
    expect(cleanPrompt('cream-colored belly, chocolate fur, mint green eyes', '').prompt).toBe('beige belly, dark brown fur, pale green eyes');
    expect(cleanPrompt('purple and cream body', '').prompt).toBe('purple and beige body');
    expect(cleanPrompt('cream-colored', '').prompt).toBe('beige');
  });
  it('nothing changes when the user asked for the food, a character, "no humans" or an orange cat', () => {
    for (const [p, asked] of [
      ['pikachu eating an ice cream, cream on its face', 'make pikachu eating an ice cream'],
      ['Cream the Rabbit, sitting in a field', 'draw Cream the Rabbit'],
      ['charmander, no humans, solo', 'charmander'],
      ['orange cat, sleeping on a sofa', 'an orange cat'],
      ['a chocolate cake on a table', 'a chocolate cake'],
    ]) {
      const r = cleanPrompt(p, 'lowres', { asked });
      expect(r.prompt, p).toBe(p);
      expect(r.changes, p).toEqual([]);
    }
  });
  it('a thing in both the prompt and the negative: the user wins, then the references, else the negative', () => {
    expect(cleanPrompt('snorlax, closed eyes, sleeping', 'closed eyes', { asked: 'snorlax sleeping with closed eyes' })).toMatchObject({ prompt: 'snorlax, closed eyes, sleeping', negative: '' });
    expect(cleanPrompt('nidoking, horn', 'horn', { refTags: ['horn'] }).negative).toBe('');
    expect(cleanPrompt('nidoking, sitting', 'sitting', {}).prompt).toBe('nidoking');
    // Safety words of the negative never go.
    expect(cleanPrompt('pokemon, navel', 'navel', { refTags: ['navel'], keepNegative: ['navel'] }).negative).toBe('navel');
  });
  it('opposites: open and closed eyes cannot both be there', () => {
    expect(cleanPrompt('nidoking, open eyes, closed eyes', '').prompt).toBe('nidoking, open eyes');
    expect(cleanPrompt('snorlax, open eyes, closed eyes', '', { asked: 'snorlax with closed eyes' }).prompt).toBe('snorlax, closed eyes');
    expect(cleanPrompt('x, open mouth, closed mouth', '', { refTags: ['closed_mouth'] }).prompt).toBe('x, closed mouth');
  });
  it('a refused thing leaves the prompt; one weight per word; no weights for FLUX', () => {
    const r = cleanPrompt('nidoking holding an ice cream, beach', 'ice cream', { refused: [{ thing: 'ice cream', weight: 1.5 }] });
    expect(r.prompt).toBe('nidoking, beach');
    expect(r.negative).toBe('(ice cream:1.5), (ice cream cone:1.5)');
    expect(cleanPrompt('nidoking, beach', '', { refused: [{ thing: 'ice cream', weight: 1.3 }], flux: true }).negative).toBe('ice cream, ice cream cone');
    // A cone-shaped horn is no ice cream.
    expect(cleanPrompt('nidoking, cone-shaped horn', '', { refused: [{ thing: 'ice cream' }] }).prompt).toBe('nidoking, cone-shaped horn');
  });
});

describe('R153: the check sees what the user refused', () => {
  it('finds it in the caption or the tags, not in "no ice cream is visible"', () => {
    expect(shows('She is holding a swirled ice cream cone in her right hand.', {}, 'ice cream')).toBeTruthy();
    expect(shows('A purple creature on a beach.', { ice_cream: 0.8 }, 'ice cream')).toBe('tag "ice cream"');
    expect(shows('A purple creature on a beach, no ice cream is visible.', {}, 'ice cream')).toBeUndefined();
    expect(shows('There is no ice cream in the picture.', {}, 'ice cream')).toBeUndefined();
    expect(shows('The ice cream is not visible.', {}, 'ice cream')).toBeUndefined();
    expect(shows('A creature with a cone-shaped horn.', {}, 'ice cream')).toBeUndefined();
  });
  it('a refused thing goes up the fix ladder: out of the prompt, into the negative', () => {
    const fix = newPictureFix();
    const step = fixStep(['has ice cream, you said no ("stop with the icecream")'], fix, { made: 'nidoking holding an ice cream' });
    expect(fix.negative.has('ice cream')).toBe(true);
    expect(fix.drop!.has('ice cream')).toBe(true);
    expect(step.changes.join(' ')).toMatch(/stronger in the negative/);
    const l = learnFrom(['has ice cream, you said no ("x")'], { model: 'm.safetensors' }, newPictureFix(), true, false, { made: 'nidoking, ice cream' });
    expect(l.style?.negative).toContain('ice cream');
    expect(l.note).toMatch(/you said no/);
  });
  it('the wish guard still refuses a prompt with the refused thing', () => {
    const g = new WishGuard(readWishes('stop with the icecream'));
    expect(g.check('make_pictures', { prompts: ['nidoking holding an ice cream'] })).toMatch(/ice cream/);
    expect(g.check('make_pictures', { prompts: ['nidoking, beige belly'] })).toBeUndefined();
  });
});

describe('R153: something nobody asked for', () => {
  it('an object in the hand is said; a rock, water or its own tail is not', () => {
    expect(strayThing('She is holding a swirled ice cream cone in her right hand.', { asked: 'purple pokemon on a beach' })).toMatchObject({ held: true, thing: 'swirled ice cream cone' });
    expect(strayThing('A purple creature holding a rock on the beach.', {})).toBeUndefined();
    expect(strayThing('It is holding its tail, water around it.', {})).toBeUndefined();
    expect(strayThing('A pikachu holding an ice cream cone.', { asked: 'pikachu eating an ice cream' })).toBeUndefined();
    expect(strayThing('Nidoking next to another Pokémon on the beach.', {})).toMatchObject({ held: true });
    expect(strayThing('Nidoking next to another Pokémon on the beach.', { others: true })).toBeUndefined();
  });
});

describe('R153: a look-alike name in the caption is never "looks right" by itself', () => {
  const common: CommonTag[] = [
    { tag: 'horn', share: 1, score: 0.9 },
    { tag: 'purple_skin', share: 1, score: 0.9 },
    { tag: 'claws', share: 0.8, score: 0.9 },
  ];
  const r = { clipRefs: [0.9, 0.88, 0.87], clipText: 0.3, tags: { horn: 0.9, purple_skin: 0.9, claws: 0.8 }, caption: 'A purple Nidoqueen stands on a sandy beach.' };
  it('finds the look-alike', () => {
    expect(lookAlikeName('A purple Nidoqueen stands on a sandy beach.', 'Nidoking')).toBe('Nidoqueen');
    expect(lookAlikeName("Nidoking stands on the beach. Nidoking's horn is long.", 'Nidoking')).toBeUndefined();
    expect(lookAlikeName('A blue creature blasting water.', 'Blastoise')).toBeUndefined();
  });
  it('with the LoRA and a high score it is in doubt (second look), not a pass', () => {
    const v = judgeLocal(r, { common, subject: 'nidoking', loras: ['XL_Nidoking.safetensors'] });
    expect(v.ok).toBeUndefined();
    expect(v.doubt).toBe(true);
    expect(v.lookAlike).toBe('Nidoqueen');
    expect(v.problems.join(' ')).toMatch(/caption names Nidoqueen, not Nidoking/);
  });
  it('the tagger naming the subject breaks the tie', () => {
    const v = judgeLocal({ ...r, characters: ['nidoking_(pokemon)'] }, { common, subject: 'nidoking', loras: ['XL_Nidoking.safetensors'] });
    expect(v.ok).toBe(true);
  });
  it('R53 stays: a LoRA picture whose caption names an unrelated creature is not held back', () => {
    const v = judgeLocal({ ...r, caption: 'Digital illustration of a Pokémon, Slowpoke, on a beach.' }, { common, subject: 'nidoking', loras: ['XL_Nidoking.safetensors'] });
    expect(v.lookAlike).toBeUndefined();
  });
});
