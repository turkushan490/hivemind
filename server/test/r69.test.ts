// R69: code pulls the best matching memories into every turn (smart search: words, typos, Dutch/English, meaning),
// and a locked chat never sees unlocked data.
import type { FastifyInstance } from 'fastify';
import { beforeAll, describe, expect, it } from 'vitest';
import { bearer, testApp } from './helpers.js';

let app: FastifyInstance;
let db: import('node:sqlite').DatabaseSync;
let recall: typeof import('../src/services/memoryRecall.js');
let mem: typeof import('../src/services/chatMemory.js');
let agent: typeof import('../src/agent/chatAgent.js');
let block: typeof import('../src/services/recallBlock.js');

beforeAll(async () => {
  ({ app, db } = (await testApp('r69')) as never);
  recall = await import('../src/services/memoryRecall.js');
  mem = await import('../src/services/chatMemory.js');
  agent = await import('../src/agent/chatAgent.js');
  block = await import('../src/services/recallBlock.js');
});

type Doc = import('../src/services/memoryRecall.js').RecallDoc;
const doc = (key: string, text: string, o: Partial<Doc> = {}): Doc => ({ key, source: 'fact', space: 'locked', title: key, date: '2026-12-01', text, ...o });
const DOCS: Doc[] = [
  doc('soup', 'The user loves potato soup with leek on Sundays.'),
  doc('car', 'Drives an old red Volvo.'),
  doc('gengar', 'The Gengar site uses purple and black colours.'),
  doc('secret', 'Hidden potato project in the unlocked space.', { space: 'unlocked' }),
];
const titles = (items: { title: string }[]) => items.map((i) => i.title);

describe('R69 smart search: words, word forms, typos, Dutch + English', () => {
  it('word forms and typos match (potato / potatoes / patatos)', async () => {
    expect(recall.stem('potatoes')).toBe('potato');
    expect(recall.stem('aardappelen')).toBe('aardappel');
    expect(recall.wordMatch('patato', 'potato')).toBeGreaterThan(0);
    for (const q of ['tell me about potatoes', 'patatos again', 'Potato!']) expect(titles(await recall.recallMemories('x', 'locked', q, { docs: DOCS }))).toEqual(['soup']);
  });

  it('Dutch finds English and English finds Dutch', async () => {
    expect(titles(await recall.recallMemories('x', 'locked', 'wat weet je over aardappelen?', { docs: DOCS }))).toEqual(['soup']);
    const nl = [doc('kat', 'Mijn kat heet Mimi en is zwart.'), doc('other', 'Iets heel anders over werk.')];
    expect(titles(await recall.recallMemories('x', 'locked', 'what is my cat called?', { docs: nl }))).toEqual(['kat']);
    expect(titles(await recall.recallMemories('x', 'locked', 'Gengar kleuren', { docs: DOCS }))[0]).toBe('gengar');
  });

  it('nothing that does not match, and nothing for small talk', async () => {
    expect(await recall.recallMemories('x', 'locked', 'what is the weather in Paris', { docs: DOCS })).toEqual([]);
    expect(await recall.recallMemories('x', 'locked', 'ok thanks', { docs: DOCS })).toEqual([]);
  });

  it('by meaning with an embedding model; word search alone without one or when it fails', async () => {
    // A stand-in embedding model: "spud" means potato.
    const concept = (t: string) => [/potato|spud/i.test(t) ? 1 : 0, /car|volvo/i.test(t) ? 1 : 0, /gengar/i.test(t) ? 1 : 0, 0.05];
    const embed = async (_m: string, texts: string[]) => texts.map(concept);
    expect(await recall.recallMemories('x', 'locked', 'any spud recipes?', { docs: DOCS })).toEqual([]);
    const found = await recall.recallMemories('x', 'locked', 'any spud recipes?', { docs: DOCS, embed, model: 't/emb' });
    expect(titles(found)).toEqual(['soup']);
    expect(found[0].why).toBe('meaning');
    const broken = async (): Promise<number[][]> => {
      throw new Error('ollama down');
    };
    expect(titles(await recall.recallMemories('x', 'locked', 'potatoes', { docs: DOCS, embed: broken, model: 't/emb' }))).toEqual(['soup']);
  });

  it('a locked chat never sees unlocked pieces; an unlocked chat sees both', async () => {
    expect(titles(await recall.recallMemories('x', 'locked', 'potato project', { docs: DOCS }))).not.toContain('secret');
    expect(titles(await recall.recallMemories('x', 'unlocked', 'potato project', { docs: DOCS }))).toContain('secret');
  });

  it('picture turns always get the picture preferences', async () => {
    const prefs = Array.from({ length: 8 }, (_, i) => doc(`fact:locked:preferences.md#${i}`, `[2026-12-0${i + 1}] likes watercolor style ${i}`, { title: 'Preferences and choices' }));
    const got = await recall.recallMemories('x', 'locked', 'make 4 pictures of a dragon', { docs: [...DOCS, ...prefs], pictures: true });
    expect(got[0]).toMatchObject({ why: 'pictures', title: 'Preferences and choices' });
    expect(got[0].text).toMatch(/watercolor style 7/);
  });
});

describe('R69 over the real stores (facts, archive, older chats) and the locked rule', () => {
  const chat = (id: string, lock: string, title: string, texts: string[]) => {
    db.prepare("INSERT INTO chats (id, owner_id, title, lock, preset) VALUES (?, 'u1', ?, ?, 'agent')").run(id, title, lock);
    texts.forEach((t, i) => db.prepare('INSERT INTO chat_messages (id, chat_id, role, text, created_at) VALUES (?, ?, ?, ?, ?)').run(`${id}-${i}`, id, i % 2 ? 'assistant' : 'user', t, new Date().toISOString()));
  };

  beforeAll(async () => {
    mem.saveFact('u1', 'locked', { name: 'Garden', body: 'Grows potatoes in the back garden.' });
    mem.saveFact('u1', 'unlocked', { name: 'Hidden taste', body: 'Potato fan art, unlocked only.' });
    chat('c-lock', 'locked', 'Soup planning', ['Which aardappelen for soup?', 'Use floury ones like Bintje.']);
    chat('c-unl', 'unlocked', 'Night chat', ['Secret potato story', 'Here it is.']);
    chat('c-now', 'locked', 'This chat', ['potato potato']);
    // An archived chat: the full text holds the typo "patatoes".
    const { archiveChat } = await import('../src/services/chatArchive.js');
    chat('c-arc', 'locked', 'Old kitchen chat', ['How long do I boil patatoes?', 'About 20 minutes.']);
    archiveChat('u1', 'c-arc');
  });

  it('finds facts, older chats and archived chats; never the current chat', async () => {
    const got = await recall.recallMemories('u1', 'locked', 'potatoes', { chatId: 'c-now', limit: 10, budget: 20_000 });
    const src = got.map((g) => `${g.source}:${g.title}`);
    expect(src).toContain('fact:Garden');
    expect(src).toContain('chat:Soup planning');
    expect(src).toContain('archive:Old kitchen chat');
    expect(src.some((s) => s.includes('This chat'))).toBe(false);
  });

  it('a locked chat never sees unlocked facts or unlocked chats', async () => {
    const locked = await recall.recallMemories('u1', 'locked', 'potato', { limit: 20, budget: 20_000 });
    expect(locked.length).toBeGreaterThan(0);
    expect(locked.every((g) => g.space === 'locked')).toBe(true);
    expect(locked.map((g) => g.title)).not.toContain('Hidden taste');
    expect(locked.map((g) => g.title)).not.toContain('Night chat');
    const unlocked = await recall.recallMemories('u1', 'unlocked', 'potato', { limit: 20, budget: 20_000 });
    expect(unlocked.map((g) => g.title)).toEqual(expect.arrayContaining(['Hidden taste', 'Night chat']));
  });

  it('indexes vectors in the app DB, re-embeds only what changed, and uses them for meaning', async () => {
    recall.setMemorySearchSettings('u1', { model: 'ollama/nomic-embed-text' });
    let calls = 0;
    const embed = async (_m: string, texts: string[]) => {
      calls += texts.length;
      return texts.map((t) => [/potato|spud|aardappel|patato/i.test(t) ? 1 : 0, /soup/i.test(t) ? 1 : 0, 0.1]);
    };
    const first = await recall.indexMemory('u1', embed);
    expect(first.error).toBeUndefined();
    expect(first.indexed).toBeGreaterThan(3);
    const n = (db.prepare("SELECT COUNT(*) AS n FROM memory_vectors WHERE owner_id = 'u1'").get() as { n: number }).n;
    expect(n).toBe(first.total);
    calls = 0;
    expect((await recall.indexMemory('u1', embed)).indexed).toBe(0);
    expect(calls).toBe(0);
    const got = await recall.recallMemories('u1', 'locked', 'spud', { embed });
    expect(got.length).toBeGreaterThan(0);
    expect(got.every((g) => g.space === 'locked')).toBe(true);
    recall.setMemorySearchSettings('u1', { model: '' });
  });

  it('Settings API: model, Rebuild and a try-it search', async () => {
    const get = await app.inject({ method: 'GET', url: '/api/chat/memory-search', headers: bearer() });
    expect(get.json()).toMatchObject({ model: '', running: false });
    expect((await app.inject({ method: 'PUT', url: '/api/chat/memory-search', headers: bearer(), payload: { model: 'nope' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/chat/memory-search/rebuild', headers: bearer() })).statusCode).toBe(400);
    const tried = (await app.inject({ method: 'GET', url: '/api/chat/memory-search/try?q=aardappelen', headers: bearer() })).json();
    expect(tried.items.length).toBeGreaterThan(0);
    expect(tried.items.every((i: { space: string }) => i.space === 'locked')).toBe(true);
  });
});

describe('R69 every path gets the memories', () => {
  it('the agent turn: a 4B stand-in that never calls memory tools still gets the memory, and the turn shows "used N"', async () => {
    const reqs: string[] = [];
    const d = {
      settings: () => ({ locked: { easy: 'p/e', normal: 'p/n', hard: 'p/h' }, unlocked: { easy: 'p/e', normal: 'p/n', hard: 'p/h' }, planner: { locked: 'p/plan', unlocked: 'p/plan' } }) as never,
      recall: async (_o: string, lock: string, text: string, o: { chatId?: string }) => recall.recallMemories('u1', lock as 'locked', text, o),
      stream: async function* (_o: string, id: string, req: { messages: { content: unknown }[] }) {
        if (id !== 'p/plan') reqs.push(String(req.messages[0].content));
        yield { type: 'token' as const, text: id === 'p/plan' ? '{"level":"easy","action":"answer"}' : 'Bintje.' };
        yield { type: 'done' as const };
      },
    };
    const now = new Date().toISOString();
    const evs: { type: string; items?: { title: string; space: string }[] }[] = [];
    for await (const ev of agent.chatAgentTurn(
      {
        ownerId: 'u1',
        chat: { id: 'c-now', title: 'This chat', lock: 'locked', preset: 'agent', attachments: [], artifacts: [], createdAt: now, updatedAt: now },
        history: [],
        message: { id: 'm', role: 'user', text: 'which patatoes again?', createdAt: now },
        attachments: [],
        signal: new AbortController().signal,
      },
      d as never,
    ))
      evs.push(ev as never);
    expect(reqs.length, JSON.stringify(evs.map((e) => e.type))).toBeGreaterThan(0);
    expect(reqs[0]).toMatch(/FROM MEMORY[\s\S]*Garden/);
    expect(reqs[0]).not.toMatch(/Hidden taste|Night chat/);
    const m = evs.find((e) => e.type === 'memories');
    expect(m?.items?.length).toBeGreaterThan(0);
    expect(m!.items!.every((i) => i.space === 'locked')).toBe(true);
  });

  it('/v1 chat and HiveBot: {{vars.memory}} and {{system}} carry the memories (locked unless unlocked); memory "false" = none', async () => {
    const graph = {
      nodes: [
        { id: 'q', type: 'input', position: { x: 0, y: 0 }, config: {} },
        { id: 't', type: 'template', position: { x: 0, y: 0 }, config: { prompt: 'MEM<<{{vars.memory}}>> SYS<<{{system}}>>' } },
        { id: 'out', type: 'output', position: { x: 0, y: 0 }, config: {} },
      ],
      edges: [
        { id: 'a', source: 'q', target: 't' },
        { id: 'b', source: 't', target: 'out' },
      ],
    };
    db.prepare("INSERT INTO canvases (id, owner_id, name, graph) VALUES ('mc', 'u1', 'memcanvas', ?)").run(JSON.stringify(graph));
    const res = await app.inject({ method: 'POST', url: '/v1/chat/completions', headers: bearer(), payload: { model: 'mc', messages: [{ role: 'user', content: 'how are my potatoes doing?' }] } });
    expect(res.statusCode, res.body).toBe(200);
    const out = res.json().choices[0].message.content as string;
    expect(out).toMatch(/MEM<<FROM MEMORY[\s\S]*Garden/);
    expect(out).toMatch(/SYS<<FROM MEMORY/);
    expect(out).not.toMatch(/Hidden taste|Night chat/);
    const hb = await app.inject({ method: 'POST', url: '/v1/chat/completions', headers: bearer(), payload: { model: 'mc', messages: [{ role: 'user', content: 'potatoes?' }], hivemind_vars: { session: 'r69-tab', locked: 'false' } } });
    expect(hb.json().choices[0].message.content).not.toMatch(/Hidden taste|Night chat/);
    const off = await app.inject({ method: 'POST', url: '/v1/chat/completions', headers: bearer(), payload: { model: 'mc', messages: [{ role: 'user', content: 'potatoes' }], hivemind_vars: { memory: 'false' } } });
    expect(off.json().choices[0].message.content).toBe('MEM<<>> SYS<<>>');
  });

  it('the context block names where each memory came from and its date', () => {
    const b = block.recallBlock([{ source: 'archive', title: 'Old kitchen chat', date: '2026-11-02', text: 'boil 20 min', space: 'locked', why: 'words', score: 1 }]);
    expect(b).toMatch(/^FROM MEMORY/);
    expect(b).toContain('archived chat "Old kitchen chat" (2026-11-02)');
  });
});
