// Round 7 (v1.0.86 → v1.0.87, memory): R48 the chat memory saved almost nothing (0 memory_save calls in 59 archived
// turns: only the model could save, and the 4B/8B chat models never did); R49 "Extract to memory" on the Memory page.
// Tested with a small model that ignores every rule (it never calls memory_save and makes facts up).
import type { FastifyInstance } from 'fastify';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Chat, ChatEvent, ChatModelSettings, ChatTurnMessage } from '@hivemind/shared';
import { bearer, testApp } from './helpers.js';
import type { ChatAgentDeps } from '../src/agent/chatAgent.js';

let app: FastifyInstance;
let agent: typeof import('../src/agent/chatAgent.js');
let deps: typeof import('../src/agent/chatAgentDeps.js');
let mem: typeof import('../src/services/chatMemory.js');
let cat: typeof import('../src/services/memoryCatch.js');
let ext: typeof import('../src/services/memoryExtract.js');
let store: typeof import('../src/services/chatStore.js');
let arc: typeof import('../src/services/chatArchive.js');

beforeAll(async () => {
  ({ app } = await testApp('round7mem', [['u1', 'admin'], ['x1', 'user'], ['x2', 'user'], ['x3', 'user']]));
  agent = await import('../src/agent/chatAgent.js');
  deps = await import('../src/agent/chatAgentDeps.js');
  mem = await import('../src/services/chatMemory.js');
  cat = await import('../src/services/memoryCatch.js');
  ext = await import('../src/services/memoryExtract.js');
  store = await import('../src/services/chatStore.js');
  arc = await import('../src/services/chatArchive.js');
});

const at = new Date().toISOString();
const SETTINGS = {
  locked: { easy: 'p/4b', normal: 'p/4b', hard: 'p/4b' },
  unlocked: { easy: 'p/4b', normal: 'p/4b', hard: 'p/4b' },
  planner: { locked: 'p/plan', unlocked: 'p/plan' },
} as unknown as ChatModelSettings;
const chat = (lock: 'locked' | 'unlocked' = 'locked'): Chat => ({ id: `c-${Math.random()}`, title: 'Test', lock, preset: 'agent', attachments: [], artifacts: [], createdAt: at, updatedAt: at });
const user = (text: string): ChatTurnMessage => ({ id: `u-${Math.random()}`, role: 'user', text, createdAt: at });

/** A 4B that never calls a tool: it answers "Sure!" to everything (and the planner always says "answer"). */
function tiny(): ChatAgentDeps {
  return {
    settings: () => SETTINGS,
    chatMemory: deps.defaultChatDeps().chatMemory,
    stream: async function* (_o: string, id: string) {
      yield { type: 'token' as const, text: id === 'p/plan' ? '{"level":"easy","action":"answer","intents":["answer"]}' : 'Sure! I will keep that in mind.' };
      yield { type: 'done' as const };
    },
  } as unknown as ChatAgentDeps;
}

async function turn(owner: string, text: string, d = tiny(), c = chat()): Promise<ChatEvent[]> {
  const out: ChatEvent[] = [];
  for await (const ev of agent.chatAgentTurn({ ownerId: owner, chat: c, history: [], message: user(text), attachments: [], signal: new AbortController().signal }, d)) out.push(ev);
  return out;
}
const savedLines = (evs: ChatEvent[]) => evs.filter((e): e is Extract<ChatEvent, { type: 'tool' }> => e.type === 'tool' && e.name.startsWith('Saved to memory:'));

describe('R48: code catches what is worth keeping', () => {
  it('preferences, choices, languages, corrections and explicit asks; not questions, one-off tasks or "I like this one"', () => {
    const kinds = (t: string) => cat.catchFromUser(t).map((c) => `${c.kind}: ${c.line}`);
    expect(kinds('From now on always ask before switching models.')).toEqual(['preference: From now on always ask before switching models.']);
    expect(kinds('I prefer watercolor style for Pokémon pictures.')[0]).toMatch(/^preference: I prefer watercolor/);
    expect(kinds('Please answer in Dutch.')[0]).toMatch(/^preference:/);
    expect(kinds('Use the 9B for code, never use the 4B for code.')[0]).toMatch(/^preference:.*never use the 4B/);
    expect(kinds("That's wrong. Use the Water-Color LoRA at 0.6, not 1.0.")).toEqual(["correction: That's wrong. Use the Water-Color LoRA at 0.6, not 1.0."]);
    expect(kinds('No, I meant Blastoise, not Squirtle.')[0]).toMatch(/^correction:/);
    expect(kinds('Remember that my Gengar site is called Ghost House.')).toEqual(['note: my Gengar site is called Ghost House.']);
    expect(kinds('onthoud dat ik liever pixel art heb')[0]).toMatch(/^preference: ik liever pixel art/);
    for (const t of ['Do you like watercolor?', 'Make 4 pictures of Blastoise.', 'ok', 'go on', 'I like this one, make 4 more.', 'never mind', 'Explain what a LoRA is.']) expect(kinds(t), t).toEqual([]);
  });

  it('never a password, token or key', () => {
    for (const t of ['Remember that my password is hunter2.', 'From now on use api key sk-abcdef1234567890.', 'I prefer the token ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.']) expect(cat.catchFromUser(t), t).toEqual([]);
  });

  it('what worked: a character + model + LoRAs whose pictures passed the check, and a project that was made', () => {
    const events: ChatEvent[] = [
      { type: 'image', path: 'a.png', name: 'a.png', recipe: { model: 'sdxl/wai.safetensors', loras: [{ name: 'char/XLBlastoiseV2.safetensors', strength: 0.9 }], subject: 'Blastoise', width: 1024, height: 1024 } },
      { type: 'image', path: 'b.png', name: 'b.png', recipe: { model: 'sdxl/bad.safetensors', subject: 'Blastoise' } },
      { type: 'verdict', n: 1, path: 'a.png', ok: true, problems: [] },
      { type: 'verdict', n: 2, path: 'b.png', ok: false, problems: ['wrong character'] },
      { type: 'tool', name: 'Creating project Blastoise-Site', status: 'done' },
    ];
    expect(cat.catchFromEvents(events).map((c) => c.line)).toEqual(['Blastoise: model wai + LoRA XLBlastoiseV2 0.9 (1024x1024) — the pictures passed the check', 'Project "Blastoise-Site" was made']);
  });

  it('a 4B that never calls memory_save: the facts are saved anyway, dated, one line each, shown in the chat, no repeats', async () => {
    const evs = await turn('r48a', 'From now on always ask before switching models. I prefer watercolor style. Answer in Dutch please.');
    expect(evs.some((e) => e.type === 'tool' && /^Remembering:/.test(e.name))).toBe(false); // the model saved nothing
    const shown = savedLines(evs);
    expect(shown).toHaveLength(3);
    expect(shown[0].link).toBe('/?tab=memory&chatmem=locked&fact=preferences.md');
    // The lines come before the answer's 'done', so they are stored with the turn.
    expect(evs.findIndex((e) => e.type === 'done')).toBeGreaterThan(evs.indexOf(shown[2]));
    const f = mem.readFact('r48a', 'locked', 'preferences.md')!;
    expect(f.body.split('\n')).toHaveLength(3);
    for (const l of f.body.split('\n')) expect(l).toMatch(/^- \d{4}-\d{2}-\d{2}: /);
    // Said again (a little differently) in a later chat: nothing new.
    const again = await turn('r48a', 'from now on, always ask me before switching models!');
    expect(savedLines(again)).toHaveLength(0);
    expect(mem.readFact('r48a', 'locked', 'preferences.md')!.body.split('\n')).toHaveLength(3);
    expect(mem.memoryIndex('r48a', 'locked')).toMatch(/preferences\.md: Preferences and choices/);
  });

  it('an unlocked chat saves to the unlocked memory only; a stop or a plain question saves nothing', async () => {
    await turn('r48b', 'I really like dark fantasy art.', tiny(), chat('unlocked'));
    expect(mem.listFacts('r48b', 'locked')).toHaveLength(0);
    expect(mem.readFact('r48b', 'unlocked', 'preferences.md')!.body).toMatch(/dark fantasy/);
    expect(savedLines(await turn('r48c', 'stop'))).toHaveLength(0);
    expect(savedLines(await turn('r48c', 'What is a LoRA?'))).toHaveLength(0);
    expect(mem.listFacts('r48c', 'locked')).toHaveLength(0);
  });
});

function archived(owner: string, title: string, lock: 'locked' | 'unlocked', msgs: string[]) {
  const c = store.createChat(owner, { title, lock });
  for (const m of msgs) {
    store.appendMessage(owner, c.id, { role: 'user', text: m });
    store.appendMessage(owner, c.id, { role: 'assistant', text: 'Sure.', meta: { model: 'p/4b' } });
  }
  return arc.archiveChat(owner, c.id);
}

async function finished(owner: string, space: 'locked' | 'unlocked') {
  for (let i = 0; i < 300; i++) {
    const j = ext.extractJob(owner, space);
    if (j && j.status !== 'running') return j;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('extract never finished');
}

describe('R49: Extract to memory from archived chats', () => {
  it('code finds the plain ones; the 4B adds only what is really in the chat; repeats of the memory are left out', async () => {
    archived('u1', 'Blastoise watercolor', 'locked', ['Make 6 pictures of Blastoise.', "That's wrong. Use the Water-Color LoRA at 0.6.", 'I prefer square pictures for sprites.']);
    archived('u1', 'Gengar site', 'locked', ['Make a Gengar fan site, purple please.', 'From now on always ask before switching models.']);
    mem.addCaught('u1', 'locked', [{ kind: 'preference', line: 'Always ask before switching models' }]);
    const ask = async (prompt: string) => {
      // A 4B: one real fact, one made up, chatter, a secret, and a line in no known form.
      if (/Gengar/.test(prompt)) return 'Sure! Here you go:\nPREFERENCE: Gengar fan site in purple\nFACT: user lives in Amsterdam and owns three cats\nNONE';
      return 'PREFERENCE: square pictures for sprites\nWORKED: Water-Color LoRA at 0.6\nCORRECTION: password is hunter2\nthe user is nice';
    };
    // The API starts a run (no model is free in a test, so code alone); then a run with the fake 4B.
    const res = await app.inject({ method: 'POST', url: '/api/chat-memory/extract', headers: bearer(), payload: { space: 'locked' } });
    expect(res.statusCode, res.body).toBe(200);
    await finished('u1', 'locked');
    ext.startExtract('u1', 'locked', undefined, { ask });
    const job = await finished('u1', 'locked');
    expect(job.status).toBe('done');
    expect(job.total).toBe(2);
    const lines = job.candidates.map((c) => `${c.kind}|${c.by}|${c.line}`);
    expect(lines.some((l) => /^correction\|code\|That's wrong\. Use the Water-Color LoRA at 0\.6/.test(l)), lines.join('\n')).toBe(true);
    expect(lines.some((l) => /^preference\|code\|I prefer square pictures/.test(l)), lines.join('\n')).toBe(true);
    expect(lines.some((l) => /Gengar fan site in purple/.test(l)), lines.join('\n')).toBe(true); // grounded: the words are in the chat
    expect(lines.some((l) => /Amsterdam|cats|hunter2|nice/.test(l))).toBe(false); // made up, a secret, chatter
    expect(lines.some((l) => /switching models/.test(l))).toBe(false); // in the memory already
    expect(lines.filter((l) => /square pictures/.test(l)), lines.join('\n')).toHaveLength(1); // code and model found it: once

    // The user unticks one; the rest is saved.
    const keep = job.candidates.filter((c) => !/Gengar/.test(c.line));
    const save = await app.inject({ method: 'POST', url: '/api/chat-memory/extract/save', headers: bearer(), payload: { space: 'locked', items: keep.map((c) => ({ kind: c.kind, line: c.line })) } });
    expect(save.json()).toEqual({ added: keep.length });
    expect(mem.readFact('u1', 'locked', 'corrections.md')!.body).toMatch(/Water-Color LoRA at 0\.6/);
    expect(mem.knownLines('u1', 'locked').some((l) => /Gengar/.test(l))).toBe(false);
  });

  it('one chat only (the per-chat Extract); with no model, code alone does it', async () => {
    const a = archived('x1', 'One', 'locked', ['I love pixel art for game sprites.']);
    archived('x1', 'Two', 'locked', ['Please answer in English.']);
    ext.startExtract('x1', 'locked', [a.chat.id], {});
    const job = await finished('x1', 'locked');
    expect(job.total).toBe(1);
    expect(job.candidates.map((c) => c.line)).toEqual(['I love pixel art for game sprites.']);
    expect(job.note).toMatch(/code alone/);
  });

  it('while a chat is busy the model is not asked', async () => {
    archived('x2', 'Busy', 'locked', ['I prefer anime style.']);
    let asked = 0;
    ext.startExtract('x2', 'locked', undefined, { ask: async () => (asked++, 'PREFERENCE: anime style'), busy: () => true });
    const job = await finished('x2', 'locked');
    expect(asked).toBe(0);
    expect(job.candidates).toHaveLength(1);
  });

  it('unlocked archives only into the unlocked memory, and only in unlock mode', async () => {
    archived('x3', 'Hidden', 'unlocked', ['I prefer dark themes.']);
    ext.startExtract('x3', 'locked', undefined, {});
    expect((await finished('x3', 'locked')).total).toBe(0);
    ext.startExtract('x3', 'unlocked', undefined, {});
    expect((await finished('x3', 'unlocked')).candidates.map((c) => c.line)).toEqual(['I prefer dark themes.']);
    expect((await app.inject({ method: 'POST', url: '/api/chat-memory/extract', headers: bearer(), payload: { space: 'unlocked' } })).statusCode).toBe(403);
  });
});
