// R65 (v1.0.94): everything an unlocked chat holds or makes stays private — only its owner sees it, only while unlock
// mode is on (or through an unlocked chat). Locked chats, other users, admins and API tokens never see it.
import type { Chat, Project } from '@hivemind/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bearer, testApp } from './helpers.js';

let app: FastifyInstance;
let db: Awaited<ReturnType<typeof testApp>>['db'];
let store: typeof import('../src/services/chatStore.js');
let folder: typeof import('../src/services/chatFolder.js');
let projects: typeof import('../src/services/projects.js');
let unlock: typeof import('../src/services/unlock.js');
let memory: typeof import('../src/services/chatMemory.js');
let tools: typeof import('../src/agent/chatTools.js');

/** A screen login (session cookie): the only kind that can use unlock mode. */
const screen = { cookies: { hm_session: 'screen' } };
const OWNER = { id: 'u1', role: 'admin' };

beforeAll(async () => {
  ({ app, db } = await testApp('r65', [['u1', 'admin'], ['a2', 'admin'], ['u2', 'user']]));
  store = await import('../src/services/chatStore.js');
  folder = await import('../src/services/chatFolder.js');
  projects = await import('../src/services/projects.js');
  unlock = await import('../src/services/unlock.js');
  memory = await import('../src/services/chatMemory.js');
  tools = await import('../src/agent/chatTools.js');
  const { sha256 } = await import('../src/crypto.js');
  db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)').run(sha256('screen'), 'u1', Date.now() + 3_600_000);
});
afterAll(() => app.close());

const get = (url: string, auth: object) => app.inject({ method: 'GET', url, ...auth });
const unlocked = (on: boolean) => unlock.setUnlocked({ id: 'u1' } as Parameters<typeof unlock.setUnlocked>[0], on);
const toolsFor = (chat: Chat) => tools.chatTools({ user: OWNER as never, chat, model: 'p/m', chatPictures: [] });
const runTool = async (chat: Chat, name: string, args: Record<string, unknown>) => {
  const t = toolsFor(chat).find((x) => x.def.function.name === name)!;
  return t.run(args, new AbortController().signal);
};

describe('R65: unlocked chats', () => {
  it('are listed and opened only by the owner with unlock mode on — never with a token or a locked screen', async () => {
    const hidden = store.createChat('u1', { title: 'night chat', lock: 'unlocked' });
    const normal = store.createChat('u1', { title: 'day chat' });
    folder.saveInChatFolder('u1', hidden, 'secret.txt', 'hidden text');
    unlocked(false);
    for (const auth of [screen, { headers: bearer('u1') }]) {
      const ids = ((await get('/api/chats', auth)).json() as { chats: Chat[] }).chats.map((c) => c.id);
      expect(ids).toContain(normal.id);
      expect(ids).not.toContain(hidden.id);
      for (const url of [`/api/chats/${hidden.id}`, `/api/chats/${hidden.id}/messages`, `/api/chats/${hidden.id}/files`, `/api/chats/${hidden.id}/export.zip`, `/api/chats/${hidden.id}/live`])
        expect((await get(url, auth)).statusCode, url).toBe(403);
      const turn = await app.inject({ method: 'POST', url: `/api/chats/${hidden.id}/turn`, payload: { text: 'read my hidden memory' }, ...auth });
      expect(turn.statusCode).toBe(403);
    }
    // Another user never finds it.
    expect((await get(`/api/chats/${hidden.id}`, { headers: bearer('u2') })).statusCode).toBe(404);
    unlocked(true);
    expect(((await get('/api/chats', screen)).json() as { chats: Chat[] }).chats.map((c) => c.id)).toContain(hidden.id);
    expect((await get(`/api/chats/${hidden.id}/files`, screen)).statusCode).toBe(200);
    // An API token stays locked even then.
    expect((await get(`/api/chats/${hidden.id}`, { headers: bearer('u1') })).statusCode).toBe(403);
    unlocked(false);
  });

  it('the lock goes one way: unlocking needs unlock mode, an unlocked chat never turns back into a locked one', async () => {
    const c = store.createChat('u1', { title: 'flip' });
    const patch = (lock: string) => app.inject({ method: 'PATCH', url: `/api/chats/${c.id}`, payload: { lock }, ...screen });
    unlocked(false);
    expect((await patch('unlocked')).statusCode).toBe(403);
    unlocked(true);
    expect((await patch('unlocked')).json()).toMatchObject({ lock: 'unlocked' });
    expect((await patch('locked')).statusCode).toBe(409);
    expect(store.getChat('u1', c.id).lock).toBe('unlocked');
    unlocked(false);
  });
});

describe('R65: projects an unlocked chat makes are hidden', () => {
  it('create_project from an unlocked chat makes a hidden project; locked chats, admins and a locked screen never see it', async () => {
    const night = store.createChat('u1', { title: 'night', lock: 'unlocked' });
    const day = store.createChat('u1', { title: 'day' });
    await runTool(night, 'create_project', { name: 'night-site' });
    const row = db.prepare('SELECT id, hidden FROM projects WHERE name = ?').get('night-site') as { id: string; hidden: number };
    expect(row.hidden).toBe(1);
    await runTool(night, 'write_file', { project: 'night-site', path: 'index.html', content: '<p>private</p>' });

    unlocked(true); // even with unlock mode on, a locked chat sees nothing of it
    expect(projects.listProjects({ ...OWNER, space: 'locked' }).map((p) => p.name)).not.toContain('night-site');
    await expect(runTool(day, 'read_file', { project: row.id, path: 'index.html' })).rejects.toThrow();
    expect(String((await runTool(day, 'list_projects', {})).text)).not.toContain('night-site');
    // Another admin, and the owner with unlock mode off: not found.
    expect(projects.listProjects({ id: 'a2', role: 'admin' }).map((p) => p.name)).not.toContain('night-site');
    expect(() => projects.getProject({ id: 'a2', role: 'admin' }, row.id)).toThrow(/not found/);
    expect(((await get('/api/projects', screen)).json() as Project[]).map((p) => p.name)).toContain('night-site');
    unlocked(false);
    expect(((await get('/api/projects', screen)).json() as Project[]).map((p) => p.name)).not.toContain('night-site');
    expect((await get(`/api/projects/${row.id}`, screen)).statusCode).toBe(404);
    // It never goes online.
    expect(() => projects.setProjectOnline({ ...OWNER, space: 'unlocked' }, row.id, true)).toThrow(/private/);
  });

  it('an unlocked chat never writes into a normal project, and hidden chat files never go into one', async () => {
    const night = store.createChat('u1', { title: 'night 2', lock: 'unlocked' });
    const normal = projects.createProject(OWNER, 'day-site');
    await expect(runTool(night, 'write_file', { project: normal.id, path: 'leak.txt', content: 'x' })).rejects.toThrow(/unlocked/);
    const file = folder.saveInChatFolder('u1', night, 'secret.md', '# secret');
    expect(() => folder.chatFileToProject(night.id, file, { id: normal.id })).toThrow(/private/);
    const hiddenProject = projects.createProject({ ...OWNER, space: 'unlocked' }, 'night-files');
    expect(folder.chatFileToProject(night.id, file, { id: hiddenProject.id }).change.path).toBe('secret.md');
    // Over the API too (unlock mode on, a normal project): refused.
    unlocked(true);
    const r = await app.inject({ method: 'POST', url: `/api/chats/${night.id}/files/to-project`, payload: { project: normal.id, paths: [file] }, ...screen });
    const body = r.json() as { done?: unknown[]; failed?: { error: string }[] };
    expect(body.done ?? []).toEqual([]);
    expect(body.failed?.[0]?.error).toMatch(/private/);
    expect(projects.projectTree({ id: normal.id }).map((f) => f.path)).not.toContain('secret.md');
    unlocked(false);
  });
});

describe('R65: a locked chat gets nothing of the unlocked data', () => {
  it('the unlocked chat memory never reaches a locked chat ("my hidden memory" = nothing)', () => {
    memory.saveFact('u1', 'unlocked', { name: 'Secret liking', description: 'private', body: 'likes something private' });
    memory.saveFact('u1', 'locked', { name: 'Name', description: 'who', body: 'is called Test' });
    expect(memory.memoryIndex('u1', 'locked')).not.toMatch(/Secret liking/);
    expect(memory.memoryIndex('u1', 'locked')).toMatch(/Name/);
    expect(memory.knownLines('u1', 'locked').join('\n')).not.toMatch(/private/);
    expect(memory.memoryIndex('u1', 'unlocked')).toMatch(/Secret liking/);
  });

  it("a locked chat cannot read an unlocked chat's pictures or files", async () => {
    const files = await import('../src/services/files.js');
    const night = store.createChat('u1', { title: 'night 3', lock: 'unlocked' });
    const pic = files.writeUnique(`chats/${night.id}/picture-1.png`, Buffer.from('png'), 'u1', { hidden: true });
    unlocked(false);
    expect(() => files.readOwnFile(OWNER, pic)).toThrow();
    expect((await get(`/api/files/raw?path=${encodeURIComponent(pic)}`, screen)).statusCode).toBeGreaterThanOrEqual(400);
  });
});
