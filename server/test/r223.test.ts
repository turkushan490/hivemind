// R223 (2026-12-27): something tried once in one chat (an X-ray effect) was remembered and came back in other chats.
// Only what the user states as lasting is saved by itself, and an earlier chat must be about the subject of the message.
import { beforeAll, describe, expect, it } from 'vitest';
import type { Chat, ChatEvent, ChatModelSettings } from '@hivemind/shared';
import type { ChatAgentDeps } from '../src/agent/chatAgent.js';
import type { RecallDoc } from '../src/services/memoryRecall.js';
import { testApp } from './helpers.js';

let agent: typeof import('../src/agent/chatAgent.js');
let base: ChatAgentDeps;
let cat: typeof import('../src/services/memoryCatch.js');
let ext: typeof import('../src/services/memoryExtract.js');
let hive: typeof import('../src/services/hivebotNight.js');
let lessons: typeof import('../src/agent/lessons3d.js');
let mem: typeof import('../src/services/chatMemory.js');
let night: typeof import('../src/services/nightlyMemory.js');
let prefs: typeof import('../src/agent/picturePrefs.js');
let recall: typeof import('../src/services/memoryRecall.js');
let store: typeof import('../src/services/chatStore.js');

beforeAll(async () => {
  await testApp('r223', [['u1', 'admin'], ['n1', 'user']]);
  agent = await import('../src/agent/chatAgent.js');
  base = (await import('../src/agent/chatAgentDeps.js')).defaultChatDeps();
  cat = await import('../src/services/memoryCatch.js');
  ext = await import('../src/services/memoryExtract.js');
  hive = await import('../src/services/hivebotNight.js');
  lessons = await import('../src/agent/lessons3d.js');
  mem = await import('../src/services/chatMemory.js');
  night = await import('../src/services/nightlyMemory.js');
  prefs = await import('../src/agent/picturePrefs.js');
  recall = await import('../src/services/memoryRecall.js');
  store = await import('../src/services/chatStore.js');
}, 30_000);

const ONE_OFFS = [
  'I want you to add an X-ray effect to Grumbor.',
  'I need you to put a kettle on the bench.',
  'I would like a red kettle.',
  "I'd rather have the bench in blue.",
  'Ik wil liever een blauwe ketel.',
  'No, I meant the bench, not the kettle.',
  "That's wrong. Grumbor has three horns.",
  'I like the X-ray effect in this picture.',
  'I prefer it in green.',
  "Don't forget the horns on Grumbor.",
  'Remember to add a kettle.',
  'Grumbor walks through a city in the future.',
  'Grumbor says, <d>I love kettles<d>',
  'The sign reads "I hate benches".',
];
const LASTING = [
  'From now on use short prompts.',
  'I always want short answers.',
  'Never use emojis in answers, always write plain text.',
  'I love pixel art.',
  'I hate neon colours.',
  'Ik hou van aquarel.',
  'Vanaf nu graag korte antwoorden.',
  'Remember that Grumbor is my own monster.',
  'My name is Sam.',
  'Please answer in Dutch.',
];

describe('R223 saving: a one-off is not kept, what the user states as lasting is', () => {
  it('from the words of the user', () => {
    for (const t of ONE_OFFS) expect(cat.catchFromUser(t, true), t).toEqual([]);
    for (const t of LASTING) expect(cat.catchFromUser(t, true), t).toHaveLength(1);
  });

  it('a picture that passed the check is no preference; a project that was made is kept', () => {
    const events: ChatEvent[] = [
      { type: 'image', path: 'a.png', name: 'a.png', recipe: { model: 'x/base.safetensors', loras: [{ name: 'xray.safetensors' }], subject: 'Grumbor' } },
      { type: 'verdict', n: 1, path: 'a.png', ok: true, problems: [] },
      { type: 'tool', name: 'Creating project Kettle-Shop', status: 'done' },
    ];
    expect(cat.catchFromEvents(events, true).map((c) => c.line)).toEqual(['Project "Kettle-Shop" was made']);
    // The Extract list still offers it: there the user ticks what is saved.
    expect(cat.catchFromEvents(events)).toHaveLength(2);
  });

  it('a whole turn: the one-off is not in the memory, the lasting wish is; the AI is told the rule', async () => {
    const sent: string[] = [];
    const at = new Date().toISOString();
    const turn = async (text: string) => {
      const chat: Chat = { id: 'c1', title: 'Test', lock: 'locked', preset: 'agent', attachments: [], artifacts: [], createdAt: at, updatedAt: at };
      const deps = {
        settings: () => ({ locked: { easy: 'p/s', normal: 'p/s', hard: 'p/s' }, unlocked: { easy: 'p/s', normal: 'p/s', hard: 'p/s' }, planner: { locked: 'p/plan', unlocked: 'p/plan' } }) as unknown as ChatModelSettings,
        chatMemory: base.chatMemory,
        stream: async function* (_o: string, id: string, req: { messages: { content: unknown }[] }) {
          if (id !== 'p/plan') sent.push(String(req.messages[0].content));
          yield { type: 'token' as const, text: id === 'p/plan' ? '{"level":"easy","action":"answer","intents":["answer"]}' : 'Fine.' };
          yield { type: 'done' as const };
        },
      } as unknown as ChatAgentDeps;
      const evs: ChatEvent[] = [];
      for await (const e of agent.chatAgentTurn({ ownerId: 'u1', chat, history: [], message: { id: 'm', role: 'user', text, createdAt: at }, attachments: [], signal: new AbortController().signal }, deps)) evs.push(e);
      return evs;
    };
    await turn('I want you to tell a story where Grumbor gets an X-ray effect on the bench.');
    expect(mem.knownLines('u1', 'locked')).toEqual([]);
    await turn('From now on keep your stories short.');
    expect(mem.knownLines('u1', 'locked').join('\n')).toMatch(/keep your stories short/);
    expect(sent.join('\n')).toContain(cat.ONE_OFF_RULE);
    const save = agent.memoryTools(base.chatMemory!, 'u1', 'locked').find((t) => t.def.function.name === 'memory_save')!;
    expect(save.def.function.description).toContain(cat.ONE_OFF_RULE);
  });

  it('the night run: a line the model writes about a one-off is dropped by code', async () => {
    const c = store.createChat('n1', { title: 'Grumbor', lock: 'locked' });
    for (const text of ['Make a picture of Grumbor with an X-ray effect on the bench.', 'I want the kettle to glow.', 'I work in a bicycle shop.', 'We decided that the shop website becomes green.'])
      store.appendMessage('n1', c.id, { role: 'user', text });
    let prompt = '';
    const ask = async (p: string) => {
      prompt = p;
      return 'PREFERENCE: Grumbor with an X-ray effect\nFACT: Grumbor on the bench\nPREFERENCE: kettle should glow\nFACT: work in a bicycle shop\nFACT: decided the shop website becomes green';
    };
    await night.runNightly('n1', { busy: () => false, ask });
    const saved = mem.knownLines('n1', 'locked').join('\n');
    expect(saved).toMatch(/bicycle shop/);
    expect(saved).toMatch(/website becomes green/);
    expect(saved).not.toMatch(/Grumbor|X-ray|glow/);
    expect(prompt).toContain(ext.NIGHTLY_PROMPT);
    expect(ext.NIGHTLY_PROMPT).toContain(cat.ONE_OFF_RULE);
  });

  it('the HiveBot night: the same', () => {
    const source = 'Owner: test a prompt with an X-ray effect for Grumbor. My garden has a green bench.';
    const got = hive.parseNightLines('SHARED: a prompt with an X-ray effect for Grumbor\nSHARED: The garden has a green bench', source, new Set());
    expect(got.shared).toEqual(['The garden has a green bench']);
    expect(hive.NIGHT_PROMPT).toContain(cat.ONE_OFF_RULE);
  });

  it('a 3D lesson never holds the character of this chat', () => {
    const rounds = [
      { name: 'grumbor-v2', figure: true, changed: 'first build: horns', verdict: 'first' as const, result: 'ok' },
      { name: 'grumbor-v2', figure: true, changed: '+ horns 0.2', verdict: 'better' as const, result: 'horns attached' },
    ];
    const said = '{"new":[{"lesson":"Sink the horns of Grumbor 0.02 of the height into the head so they touch.","tries":[2]}]}';
    expect(lessons.readLearned(said, rounds, [], false, 'Grumbor needs better horns').fresh[0].text).toMatch(/horns of the model/);
  });

  it('a new request is no "I like it" about the last picture', () => {
    expect(prefs.likesPicture('make a beautiful kettle')).toBe(false);
    expect(prefs.likesPicture('perfect, make 4 more')).toBe(true);
    expect(prefs.likesPicture('I love it')).toBe(true);
  });
});

describe('R223 recall: an earlier chat must be about the subject of the message', () => {
  const doc = (key: string, text: string, o: Partial<RecallDoc> = {}): RecallDoc => ({ key, source: 'chat', space: 'locked', title: key, date: '2026-12-01', text, group: key, ...o });
  const DOCS = [
    doc('monster', 'User: Grumbor sits on a bench with an X-ray effect. Assistant: Grumbor glows on the bench.'),
    doc('kettle', 'User: my copper kettle leaks at the spout. Assistant: solder the spout of the kettle.'),
    doc('fact', 'Has a wooden bench in the garden.', { source: 'fact' }),
  ];
  const titles = async (q: string, o: object = {}) => (await recall.recallMemories('x', 'locked', q, { docs: DOCS, ...o })).map((r) => r.title);

  it('one common word brings up the saved fact, not the earlier chat', async () => {
    expect(await titles('how do I paint a wooden bench white?')).toEqual(['fact']);
  });
  it('the title of this chat does not bring up an earlier chat', async () => {
    expect(await titles('what paint is waterproof?', { topic: 'Grumbor bench' })).not.toContain('monster');
  });
  it('the same subject, one single subject word, pointing back, and a name still find it', async () => {
    expect(await titles('the spout of my kettle drips')).toContain('kettle');
    expect(await titles('kettle?')).toContain('kettle');
    expect(await titles('remember the kettle and what it cost?')).toContain('kettle');
    expect(await titles('how tall is Grumbor supposed to be?')).toContain('monster');
  });
  it('by meaning: an earlier chat is compared with the message alone', async () => {
    // A stand-in embedding: the first number is "monster", the second "paint".
    const embed = async (_m: string, texts: string[]) => texts.map((t) => [/Grumbor/.test(t) ? 1 : 0, /paint/.test(t) ? 1 : 0, 0.01]);
    expect(await titles('what paint is waterproof?', { topic: 'Grumbor', embed, model: 't/e' })).not.toContain('monster');
    expect(await titles('Grumbor', { embed, model: 't/e' })).toContain('monster');
  });
  it('old one-off lines stay stored but no longer come along with every picture', () => {
    const text = ['- 2026-12-01: I want you to add an X-ray effect', '- 2026-12-02: Grumbor: model base + LoRA xray — the pictures passed the check', '- 2026-12-03: I love watercolor'].join('\n');
    expect(prefs.prefsForMessage(text, 'a kettle on a table')).toBe('- 2026-12-03: I love watercolor');
    expect(prefs.prefsForMessage(text, 'Grumbor again')).toMatch(/LoRA xray/);
    const liked = prefs.prefLine({ kind: 'liked', model: 'base', loras: [], style: 'other', for: 'pictures', prompt: 'an X-ray effect', date: '2026-12-01' });
    expect(prefs.prefsForMessage(liked, 'a kettle')).toMatch(/liked: model=base/);
    expect(prefs.prefsForMessage(liked, 'a kettle')).not.toMatch(/X-ray/);
  });
});
