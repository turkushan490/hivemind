import { describe, expect, it } from 'vitest';
import type { Chat, ChatAttachment, ChatEvent, ChatModelSettings, ChatTurnMessage, PictureRecipe } from '@hivemind/shared';
import { pictureGallery, votesOf } from '@hivemind/shared';
import type { StreamChunk } from '../src/providers/types.js';
import { chatAgentTurn, pictureAskFor, picturesMadeIn, systemPrompt, type ChatAgentDeps } from '../src/agent/chatAgent.js';
import { DEFAULT_CHAT_MODEL_SETTINGS } from '../src/agent/chatModelSettings.js';
import { bestPref, dislikedModels, isDisliked, parsePrefs, withPref } from '../src/agent/picturePrefs.js';
import { askAfterPictures, askAnswer, prefFromVote, reasonWords } from '../src/agent/pictureVotes.js';
import { chatTools } from '../src/agent/chatTools.js';

// R73: 👍/👎 on every picture, saved in the R67 preferences; after pictures the agent ASKS ("Is this what you want?" /
// "I'd go with #N — is that right?") and never calls a passed check a success.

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
const chat = (lock: Chat['lock'] = 'locked'): Chat => ({ id: 'c73', title: 'Test', lock, preset: 'agent', attachments: [], artifacts: [], createdAt: now, updatedAt: now });
const msg = (role: ChatTurnMessage['role'], text: string, extra: Partial<ChatTurnMessage> = {}): ChatTurnMessage => ({ id: `m-${Math.random()}`, role, text, createdAt: now, ...extra });

const WAI = 'realgood/waiIllustriousSDXL_v170.safetensors';
const REAL = 'irl/epiCRealismXL-Pure_fix.safetensors';
const recipe = (model = WAI, subject = 'Snorlax'): PictureRecipe => ({ model, loras: [{ name: 'snorlax_xl.safetensors', strength: 0.8 }], width: 832, height: 1216, steps: 28, cfg: 6, subject });
const img = (n: number, r = recipe()): ChatEvent => ({ type: 'image', path: `chats/c73/picture-${n}.png`, name: `picture-${n}.png`, prompt: `snorlax sitting in a field ${n}`, recipe: r });
const verdict = (n: number, ok: boolean | undefined, score?: number): ChatEvent =>
  ({ type: 'verdict', path: `chats/c73/picture-${n}.png`, n, ok, ...(score !== undefined && { score }), problems: ok === false ? ['wrong character'] : [] }) as unknown as ChatEvent;

function models(answer = 'hello') {
  const calls: string[] = [];
  const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req) {
    calls.push(modelId);
    const sys = String(req.messages[0]?.content ?? '');
    const text = sys.startsWith('You plan ONE turn') ? '{"level":"normal","action":"answer","why":"test"}' : sys.startsWith("You check an assistant's answer") ? '{"ok":true,"problems":[]}' : answer;
    yield { type: 'token', text } as StreamChunk;
    yield { type: 'done', inputTokens: 5, outputTokens: 5, genMs: 10 };
  };
  return { stream, calls };
}
const memory = () => {
  const files = new Map<string, string>();
  return {
    files,
    mem: {
      index: () => '',
      read: (_o: string, lock: string, f: string) => files.get(`${lock}/${f}`),
      save: (_o: string, lock: string, f: { name: string; body: string }) => (files.set(`${lock}/picture-preferences.md`, f.body), 'picture-preferences.md'),
      forget: () => false,
    },
  };
};
async function turn(text: string, d: ChatAgentDeps, c = chat(), history: ChatTurnMessage[] = []) {
  const out: ChatEvent[] = [];
  for await (const ev of chatAgentTurn({ ownerId: 'u1', chat: c, history, message: msg('user', text), attachments: NORMAL, signal: new AbortController().signal }, d)) out.push(ev);
  return out;
}
const done = (evs: ChatEvent[]) => evs.find((e) => e.type === 'done') as Extract<ChatEvent, { type: 'done' }>;

/** An earlier turn that made pictures 1 and 2 and asked "Is this what you want?" about #2 and #1. */
function pictureHistory(): ChatTurnMessage[] {
  const events = [img(1), verdict(1, true, 84), img(2), verdict(2, true, 91)];
  const answer = msg('assistant', 'Done: 2 Snorlax pictures.\nIs this what you want?', {
    images: ['chats/c73/picture-1.png', 'chats/c73/picture-2.png'],
    meta: { buttons: ["👍 Yes, that's it", '👎 No', 'Closer, but…'], pictureAsk: { paths: ['chats/c73/picture-2.png', 'chats/c73/picture-1.png'], ns: [2, 1] } },
  });
  return [msg('user', 'make 2 anime pictures of Snorlax'), Object.assign(answer, { events })];
}

describe('R73 — the preferences keep 👍 liked examples and 👎 disliked recipes', () => {
  it('a liked example keeps model, LoRAs, settings and the prompt; a dislike keeps what was wrong', () => {
    const liked = prefFromVote({ vote: 'up', recipe: recipe(), prompt: 'snorlax sitting; in a field' })!;
    let body = withPref(undefined, { ...liked, date: '2026-12-13' });
    expect(body).toBe(
      '- liked: model=realgood/waiIllustriousSDXL_v170.safetensors; loras=snorlax_xl.safetensors; style=anime; for=Snorlax; settings=832x1216, 28 steps, cfg 6; prompt=snorlax sitting in a field (2026-12-13)',
    );
    expect(parsePrefs(body)[0]).toMatchObject({ kind: 'liked', settings: '832x1216, 28 steps, cfg 6', prompt: 'snorlax sitting in a field' });
    const disliked = prefFromVote({ vote: 'down', recipe: recipe(REAL), why: 'Wrong style' })!;
    body = withPref(body, { ...disliked, date: '2026-12-13' });
    expect(parsePrefs(body)[1]).toMatchObject({ kind: 'disliked', model: REAL, why: 'Wrong style' });
    expect(prefFromVote({ vote: 'up' })).toBeUndefined();
  });

  it('old R67 lines still read the same', () => {
    expect(parsePrefs('- picked: model=a.safetensors; loras=; style=anime; for=Snorlax (2026-12-12)')).toEqual([{ kind: 'picked', model: 'a.safetensors', loras: [], style: 'anime', for: 'Snorlax', date: '2026-12-12' }]);
  });

  it('a 👎 replaces the 👍 of the same recipe (the newest vote wins) and is never started with', () => {
    const up = { ...prefFromVote({ vote: 'up', recipe: recipe() })!, date: '2026-12-13' };
    const down = { ...prefFromVote({ vote: 'down', recipe: recipe(), why: 'Bad anatomy' })!, date: '2026-12-13' };
    const body = withPref(withPref(undefined, up), down);
    expect(parsePrefs(body)).toHaveLength(1);
    expect(parsePrefs(body)[0].kind).toBe('disliked');
    expect(bestPref(parsePrefs(body), { subject: 'snorlax', installed: [WAI, REAL] })).toBeUndefined();
    expect(isDisliked(parsePrefs(body), 'waiIllustriousSDXL_v170')).toBe(true);
    // A 👍 on it again (without the LoRA) keeps the model.
    const again = withPref(body, { ...prefFromVote({ vote: 'up', recipe: { ...recipe(), loras: [] } })!, date: '2026-12-13' });
    expect(dislikedModels(parsePrefs(again))).toEqual([]);
    expect(bestPref(parsePrefs(again), { subject: 'snorlax', installed: [WAI] })).toMatchObject({ kind: 'liked', loras: [] });
  });
});

describe('R73 — after pictures it asks, it does not decide', () => {
  const g = (events: ChatEvent[]) => pictureGallery(events);

  it('a passed check is "the checker thinks", never "this is what you want"', () => {
    const a = askAfterPictures(g([img(1), verdict(1, true, 84), img(2), verdict(2, true, 91)]))!;
    expect(a.kind).toBe('confirm');
    expect(a.question).toBe('The checker thinks #2 is 91% alike, but that is only its guess — you decide. Is this what you want?');
    expect(a.buttons).toEqual(["👍 Yes, that's it", '👎 No', 'Closer, but…']);
    expect(a.ns).toEqual([2, 1]);
  });

  it('"I\'d go with #N — is that right?" for a new subject, a check in doubt, or after 2 failed tries', () => {
    expect(askAfterPictures(g([img(1), verdict(1, true, 91)]), { newSubject: true })!.question).toBe(
      "The checker thinks #1 is 91% alike, but that is only its guess — you decide. I'd go with #1 (waiIllustriousSDXL_v170 + snorlax_xl) — is that right?",
    );
    expect(askAfterPictures(g([img(1), verdict(1, undefined)]))!.question).toMatch(/^The check is not sure about #1\. I'd go with #1 .*is that right\?$/);
    const tries = askAfterPictures(g([img(1), verdict(1, false, 40), img(2), verdict(2, false, 45), img(3), verdict(3, true, 88)]))!;
    expect(tries.kind).toBe('goWith');
    expect(tries.ns).toEqual([3]);
    expect(askAfterPictures(g([img(1), verdict(1, true, 91)]), { lang: 'Dutch' })!.question).toMatch(/^De controle denkt dat #1 voor 91% klopt.* Is dit wat je wilt\?$/);
  });

  it('nothing to ask: every picture wrong, or the only good one already got 👎', () => {
    expect(askAfterPictures(g([img(1), verdict(1, false, 30)]))).toBeUndefined();
    expect(askAfterPictures(g([img(1), verdict(1, true, 90), { type: 'vote', path: 'chats/c73/picture-1.png', vote: 'down' }]))).toBeUndefined();
  });

  it('reads the answer: buttons, words, Dutch', () => {
    for (const t of ["👍 Yes, that's it", 'yes', 'Ja', 'klopt', 'perfect!', '👍']) expect(askAnswer(t), t).toBe('yes');
    for (const t of ['👎 No', 'no', 'nee', 'not really', 'wrong']) expect(askAnswer(t), t).toBe('no');
    for (const t of ['Closer, but the eyes are blue', 'Bijna, maar groter', 'almost']) expect(askAnswer(t), t).toBe('closer');
    expect(askAnswer('make a picture of Gengar')).toBeUndefined();
    expect(reasonWords('Verkeerde stijl')).toBe('Wrong style');
  });

  it('a picture turn ends with the question and its buttons (pictureAsk on the answer)', () => {
    const input = { ownerId: 'u1', chat: chat(), history: [], message: msg('user', 'make 2 anime pictures of Snorlax'), attachments: NORMAL, signal: new AbortController().signal };
    const seen = [img(1), verdict(1, true, 84), img(2), verdict(2, true, 91)];
    const a = pictureAskFor(input, seen, msg('assistant', 'Done.'))!;
    expect(a.kind).toBe('goWith'); // the first Snorlax pictures of this chat
    expect(a.paths[0]).toBe('chats/c73/picture-2.png');
    // Not when the turn already asks with buttons, or for a picture list.
    expect(pictureAskFor(input, seen, msg('assistant', 'Done.', { meta: { buttons: ['Retry'] } }))).toBeUndefined();
    expect(pictureAskFor(input, [...seen, { type: 'gallery', gallery: pictureGallery(seen) }], msg('assistant', 'Done.'))).toBeUndefined();
    // The same subject and model as before: a plain "Is this what you want?".
    expect(pictureAskFor({ ...input, history: pictureHistory() }, [img(3), verdict(3, true, 90)], msg('assistant', 'Done.'))!.kind).toBe('confirm');
  });
});

describe("R73 — the answer is the user's: 👍 saves, 👎 asks what is wrong, the reason remakes", () => {
  it('"👍 Yes, that\'s it" votes up, saves a liked example in the chat\'s space, and the AI answers', async () => {
    const m = models('Nice, I will remember that look!');
    const { mem, files } = memory();
    const d = { settings: () => SETTINGS, stream: m.stream, chatMemory: mem } as unknown as ChatAgentDeps;
    const evs = await turn("👍 Yes, that's it", d, chat('unlocked'), pictureHistory());
    expect(evs.filter((e) => e.type === 'vote')).toEqual([
      { type: 'vote', path: 'chats/c73/picture-2.png', vote: 'up' },
      { type: 'vote', path: 'chats/c73/picture-1.png', vote: 'up' },
    ]);
    expect(files.get('unlocked/picture-preferences.md')).toMatch(
      /^- liked: model=realgood\/waiIllustriousSDXL_v170.safetensors; loras=snorlax_xl.safetensors; style=anime; for=Snorlax; settings=832x1216, 28 steps, cfg 6; prompt=snorlax sitting in a field/,
    );
    expect(files.has('locked/picture-preferences.md')).toBe(false);
    expect(done(evs).message.text).toBe('Nice, I will remember that look!');
    expect(m.calls).toHaveLength(1);
  });

  it('"👎 No" votes down, saves a dislike and asks "what\'s wrong?" with the reason buttons; the reason remakes', async () => {
    const m = models('Oh no! What is off about it?');
    const { mem, files } = memory();
    const d = { settings: () => SETTINGS, stream: m.stream, chatMemory: mem } as unknown as ChatAgentDeps;
    const evs = await turn('👎 No', d, chat(), pictureHistory());
    expect(evs.filter((e) => e.type === 'vote').map((e) => (e as { vote: string }).vote)).toEqual(['down', 'down']);
    expect(files.get('locked/picture-preferences.md')).toMatch(/^- disliked: model=realgood/);
    const q = done(evs).message;
    expect(q.text).toBe('Oh no! What is off about it?');
    expect(q.meta?.buttons).toEqual(['Wrong character', 'Wrong style', 'Bad anatomy', 'Not what I asked', 'Something else…']);
    expect(q.meta?.pictureWhy?.ns).toEqual([2, 1]);
    expect(m.calls).toHaveLength(1);

    // The reason: the dislike gets it, and the turn goes on as a real turn (the remake of exactly those pictures).
    const history = [...pictureHistory(), msg('user', '👎 No'), Object.assign(q, { events: evs.filter((e) => e.type !== 'done' && e.type !== 'token') })];
    const m2 = models('I will make it again.');
    const d2 = { settings: () => SETTINGS, stream: m2.stream, chatMemory: mem } as unknown as ChatAgentDeps;
    const evs2 = await turn('Wrong style', d2, chat(), history);
    expect(evs2.filter((e) => e.type === 'vote')).toContainEqual({ type: 'vote', path: 'chats/c73/picture-2.png', vote: 'down', why: 'Wrong style' });
    expect(files.get('locked/picture-preferences.md')).toMatch(/disliked: .*why=Wrong style/);
    expect(m2.calls.length).toBeGreaterThan(0);
    const pics = picturesMadeIn([...history, Object.assign(done(evs2).message, { events: evs2 })]);
    expect(pics.find((p) => p.n === 2)).toMatchObject({ vote: 'down', voteWhy: 'Wrong style' });
  });

  it('the system prompt shows the votes and says a check is only a guess', () => {
    const pics = picturesMadeIn([
      ...pictureHistory(),
      Object.assign(msg('assistant', 'ok'), { events: [{ type: 'vote', path: 'chats/c73/picture-1.png', vote: 'down', why: 'Bad anatomy' }] as ChatEvent[] }),
    ]);
    const sys = systemPrompt(chat(), { skills: [], notes: [] } as never, { level: 'normal', action: 'answer', count: 1, intents: ['answer'], why: 't' } as never, '', pics);
    expect(sys).toMatch(/picture-1\.png .*\[👎 the user does NOT like it: Bad anatomy\]/);
    expect(sys).toMatch(/only the checker's guess/);
  });
});

describe('R73 — a 👎 picture is never copied into a project as a good result', () => {
  it('copy_chat_picture refuses it (before any project is made)', async () => {
    const pics = picturesMadeIn([
      ...pictureHistory(),
      Object.assign(msg('assistant', 'ok'), { events: [{ type: 'vote', path: 'chats/c73/picture-1.png', vote: 'down' }] as ChatEvent[] }),
    ]);
    const tools = chatTools({ user: { id: 'u1', role: 'admin' } as never, chat: chat(), model: 'p/normal', chatPictures: pics });
    const copy = tools.find((t) => t.def.function.name === 'copy_chat_picture')!;
    await expect(copy.run({ project: 'r73-test-site', picture: 1 }, new AbortController().signal)).rejects.toThrow(/the user gave it 👎 — never copy it in/);
  });

  it('votes in events: the newest wins, "none" takes it back; the gallery shows them', () => {
    const p = 'chats/c73/picture-1.png';
    expect(votesOf([{ type: 'vote', path: p, vote: 'up' }, { type: 'vote', path: p, vote: 'down', why: 'x' }]).get(p)).toEqual({ vote: 'down', why: 'x' });
    expect(votesOf([{ type: 'vote', path: p, vote: 'up' }, { type: 'vote', path: p, vote: 'none' }]).has(p)).toBe(false);
    const gal = pictureGallery([img(1), verdict(1, true, 90), { type: 'vote', path: p, vote: 'down', why: 'Wrong style' }]);
    expect(gal.rows[0]).toMatchObject({ vote: 'down', voteWhy: 'Wrong style' });
  });
});
