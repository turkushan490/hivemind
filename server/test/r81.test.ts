// R81 (2026-12-13): projects a chat made on its own go under "Chat-made projects" (apart from My projects), can be
// kept ("Move to My projects"), and deleted or archived all at once without ever touching My projects.
import type { Chat, Project } from '@hivemind/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bearer, testApp } from './helpers.js';

let app: FastifyInstance;
let db: Awaited<ReturnType<typeof testApp>>['db'];
let store: typeof import('../src/services/chatStore.js');
let tools: typeof import('../src/agent/chatTools.js');
let agent: typeof import('../src/agent/chatAgent.js');
let MIGRATIONS: string[];
const OWNER = { id: 'u1', role: 'admin' };

beforeAll(async () => {
  ({ app, db } = await testApp('r81', [['u1', 'admin'], ['u2', 'user']]));
  store = await import('../src/services/chatStore.js');
  tools = await import('../src/agent/chatTools.js');
  agent = await import('../src/agent/chatAgent.js');
  ({ MIGRATIONS } = await import('../src/db/index.js'));
});
afterAll(() => app.close());

const call = (who: string, method: 'GET' | 'POST', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: bearer(who), ...(payload !== undefined && { payload: payload as Record<string, unknown> }) });
const list = async (prefix: string, who = 'u1') => ((await call(who, 'GET', '/api/projects')).json() as Project[]).filter((p) => p.name.startsWith(prefix));
const runTool = (chat: Chat, name: string, args: Record<string, unknown>, asked = false) =>
  tools
    .chatTools({ user: OWNER as never, chat, model: 'p/m', chatPictures: [], scope: { text: String(args.name ?? ''), ids: [], ...(asked && { asked: true }) } })
    .find((x) => x.def.function.name === name)!
    .run(args, new AbortController().signal);

describe('R81: who made a project', () => {
  it('a project the agent makes on its own is chat-made (with its chat); one the user asked for, or made on the page, is theirs', async () => {
    const chat = store.createChat('u1', { title: 'snorlax walk' });
    await runTool(chat, 'create_project', { name: 'r81-auto' });
    await runTool(chat, 'create_project', { name: 'r81-asked' }, true);
    await call('u1', 'POST', '/api/projects', { name: 'r81-page' });
    const got = await list('r81-');
    expect(got.find((p) => p.name === 'r81-auto')).toMatchObject({ madeBy: 'chat', chatId: chat.id });
    expect(got.find((p) => p.name === 'r81-asked')?.madeBy).toBeUndefined();
    expect(got.find((p) => p.name === 'r81-page')?.madeBy).toBeUndefined();
  });

  it('reads "make a project" in the message as asked for — pictures alone are not', () => {
    expect(agent.asksForProject('make a project for these pictures')).toBe(true);
    expect(agent.asksForProject('start a new project called Snorlax site')).toBe(true);
    expect(agent.asksForProject('maak een project voor de website')).toBe(true);
    expect(agent.asksForProject('make 4 pictures of Snorlax walking')).toBe(false);
    expect(agent.asksForProject('copy picture 3 into the project')).toBe(false);
  });
});

describe('R81: the Chat-made folder', () => {
  it('"Move to My projects" keeps one; "delete all chat-made" never touches My projects, whatever ids come along', async () => {
    const chat = store.createChat('u1', { title: 'chat-made test' });
    await runTool(chat, 'create_project', { name: 'r81b-chat1' });
    await runTool(chat, 'create_project', { name: 'r81b-chat2' });
    await runTool(chat, 'create_project', { name: 'r81b-chat3' });
    const mine = (await call('u1', 'POST', '/api/projects', { name: 'r81b-mine' })).json() as Project;
    const id = async (name: string) => (await list('r81b-')).find((p) => p.name === name)!.id;

    expect((await call('u1', 'POST', '/api/projects/bulk', { ids: [await id('r81b-chat1')], action: 'keep' })).json()).toEqual({ done: 1, failed: [] });
    expect((await list('r81b-')).find((p) => p.name === 'r81b-chat1')?.madeBy).toBeUndefined();

    const r = (await call('u1', 'POST', '/api/projects/bulk', { ids: [await id('r81b-chat2'), mine.id, await id('r81b-chat1')], action: 'delete', onlyChatMade: true })).json() as {
      done: number;
      failed: { id: string; error: string }[];
    };
    expect(r.done).toBe(1);
    expect(r.failed.map((f) => f.error)).toEqual(['Not a chat-made project: left alone', 'Not a chat-made project: left alone']);
    expect((await list('r81b-')).map((p) => p.name).sort()).toEqual(['r81b-chat1', 'r81b-chat3', 'r81b-mine']);

    // Archive all chat-made: archived, not gone, and restorable.
    expect((await call('u1', 'POST', '/api/projects/bulk', { ids: [await id('r81b-chat3')], action: 'archive', onlyChatMade: true })).json()).toEqual({ done: 1, failed: [] });
    expect((await list('r81b-')).find((p) => p.name === 'r81b-chat3')).toMatchObject({ archived: true, madeBy: 'chat' });
    // Another user's chat-made project is not theirs to touch.
    expect(((await call('u2', 'POST', '/api/projects/bulk', { ids: [await id('r81b-chat3')], action: 'delete', onlyChatMade: true })).json() as { done: number }).done).toBe(0);
  });

  it('older projects are sorted in once by their name: chats/<id>, "Chat pictures", a chat\'s title — never a GitHub or outside one', () => {
    const chat = store.createChat('u1', { title: 'Old Pikachu chat' });
    const add = (id: string, name: string, extra = '') =>
      db.prepare(`INSERT INTO projects (id, owner_id, name, folder${extra ? ', github_repo' : ''}) VALUES (?, ?, ?, ?${extra ? ', ?' : ''})`).run(...([id, 'u1', name, `projects/${id}`, ...(extra ? [extra] : [])] as [string, string, string, string]));
    add('old1', `chats/${chat.id}`);
    add('old2', 'Chat pictures');
    add('old3', 'Old Pikachu chat');
    add('old4', 'My real site');
    add('old5', 'Old Pikachu chat copy', '');
    db.prepare("INSERT INTO projects (id, owner_id, name, folder, github_repo) VALUES ('old6', 'u1', 'Chat pictures 2', 'projects/old6', 'me/repo')").run();
    db.prepare("UPDATE projects SET origin = 'user', origin_chat = NULL WHERE id LIKE 'old%'").run();
    const m = MIGRATIONS.find((x) => x.includes('R81:'))!;
    db.exec(m.slice(m.indexOf('UPDATE projects')));
    const rows = db.prepare("SELECT id, origin, origin_chat FROM projects WHERE id LIKE 'old%' ORDER BY id").all() as { id: string; origin: string; origin_chat: string | null }[];
    expect(rows).toEqual([
      { id: 'old1', origin: 'chat', origin_chat: chat.id },
      { id: 'old2', origin: 'chat', origin_chat: null },
      { id: 'old3', origin: 'chat', origin_chat: chat.id },
      { id: 'old4', origin: 'user', origin_chat: null },
      { id: 'old5', origin: 'user', origin_chat: null },
      { id: 'old6', origin: 'user', origin_chat: null },
    ]);
  });
});
