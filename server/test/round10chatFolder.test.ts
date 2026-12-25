// R60 (v1.0.92): every chat has its own file folder (files/chats/<id>/). The right panel lists it, files copy or move
// into a project (API and the agent's copy_chat_file), the agent reads what is there, and the folder goes only when
// the chat is deleted for good — project files always stay.
import type { Chat, ChatFolderEntry, Project } from '@hivemind/shared';
import type { FastifyInstance } from 'fastify';
import { existsSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { bearer, testApp } from './helpers.js';

let app: FastifyInstance;
let db: Awaited<ReturnType<typeof testApp>>['db'];
let folder: typeof import('../src/services/chatFolder.js');
let files: typeof import('../src/services/files.js');
let store: typeof import('../src/services/chatStore.js');
let projects: typeof import('../src/services/projects.js');

beforeAll(async () => {
  ({ app, db } = await testApp('r60', [['f1', 'user'], ['f2', 'user']]));
  folder = await import('../src/services/chatFolder.js');
  files = await import('../src/services/files.js');
  store = await import('../src/services/chatStore.js');
  projects = await import('../src/services/projects.js');
});

const call = (who: string, method: 'GET' | 'POST' | 'DELETE', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: bearer(who), ...(payload !== undefined && { payload: payload as Record<string, unknown> }) });
const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const newChat = async (who = 'f1', title = 'R60 chat') => (await call(who, 'POST', '/api/chats', { preset: 'chat', title })).json() as Chat;
const newProject = async (name: string, who = 'f1') => (await call(who, 'POST', '/api/projects', { name })).json() as Project;
const listOf = async (id: string, who = 'f1') => (await call(who, 'GET', `/api/chats/${id}/files`)).json() as { files: ChatFolderEntry[]; count: number; bytes: number };
const projectText = (id: string, path: string) => projects.readProjectFile({ id }, path).toString('utf8');

describe('R60: the chat folder', () => {
  it('saves into chats/<id>/files/ (never overwriting, hidden for an unlocked chat) and lists pictures and files', async () => {
    const c = await newChat();
    const a = folder.saveInChatFolder('f1', c, 'notes.md', '# notes');
    const b = folder.saveInChatFolder('f1', c, '../../evil/notes.md', '# again');
    expect(a).toBe(`chats/${c.id}/files/notes.md`);
    expect(b).toBe(`chats/${c.id}/files/notes (2).md`);
    files.writeUnique(`chats/${c.id}/picture-1.png`, png, 'f1');
    const l = await listOf(c.id);
    expect(l.count).toBe(3);
    expect(l.files.map((f) => f.name).sort()).toEqual(['notes (2).md', 'notes.md', 'picture-1.png']);
    expect(l.files.find((f) => f.name === 'picture-1.png')!.picture).toBe(true);
    expect(l.bytes).toBe(7 + 7 + png.length);

    const hiddenChat = store.createChat('f1', { title: 'night', lock: 'unlocked' });
    const h = folder.saveInChatFolder('f1', hiddenChat, 'x.txt', 'x');
    expect((db.prepare('SELECT hidden FROM files WHERE path = ?').get(h) as { hidden: number }).hidden).toBe(1);
  });

  it("someone else's chat files are not found; a path outside the chat cannot be deleted", async () => {
    const c = await newChat();
    folder.saveInChatFolder('f1', c, 'mine.txt', 'mine');
    expect((await call('f2', 'GET', `/api/chats/${c.id}/files`)).statusCode).toBe(404);
    const other = files.writeUnique('outputs/r60-keep.txt', 'keep', 'f1');
    expect((await call('f1', 'DELETE', `/api/chats/${c.id}/files?path=${encodeURIComponent(other)}`)).statusCode).toBe(400);
    expect(existsSync(files.safePath(other))).toBe(true);
    const r = await call('f1', 'DELETE', `/api/chats/${c.id}/files?path=${encodeURIComponent(`chats/${c.id}/files/mine.txt`)}`);
    expect(r.json()).toMatchObject({ ok: true, count: 0 });
  });

  it('copies and moves chat files into a project; a picture the chat shows stays on a move', async () => {
    const c = await newChat();
    const p = await newProject('r60-move');
    const doc = folder.saveInChatFolder('f1', c, 'about.md', '# about me');
    const shown = files.writeUnique(`chats/${c.id}/picture-1.png`, png, 'f1');
    store.appendMessage('f1', c.id, { role: 'assistant', text: 'Here', images: [shown] });

    let r = await call('f1', 'POST', `/api/chats/${c.id}/files/to-project`, { paths: [doc], project: p.id, move: false, to: 'docs/' });
    expect(r.json()).toMatchObject({ project: { id: p.id }, done: [{ from: doc, to: 'docs/about.md', moved: false }], failed: [], count: 2 });
    expect(projectText(p.id, 'docs/about.md')).toBe('# about me');

    r = await call('f1', 'POST', `/api/chats/${c.id}/files/to-project`, { paths: [doc, shown, 'nope.txt'], project: 'r60-move', move: true });
    const j = r.json() as { done: { to: string; moved: boolean; kept?: string }[]; failed: { from: string; error: string }[]; count: number };
    expect(j.done).toEqual([
      { from: doc, to: 'about.md', moved: true },
      { from: shown, to: 'images/picture-1.png', moved: false, kept: expect.stringMatching(/chat shows it/) },
    ]);
    expect(j.failed[0]).toMatchObject({ from: 'nope.txt', error: expect.stringMatching(/no file "nope.txt"/) });
    expect(j.count).toBe(1); // only the shown picture is left in the chat
    expect(existsSync(files.safePath(doc))).toBe(false);
  });

  it('delete rule: trash keeps the folder, deleting for good removes it and never a project file', async () => {
    const c = await newChat();
    const p = await newProject('r60-keep');
    const doc = folder.saveInChatFolder('f1', c, 'plan.md', 'plan');
    files.writeUnique(`chats/${c.id}/picture-1.png`, png, 'f1');
    await call('f1', 'POST', `/api/chats/${c.id}/files/to-project`, { paths: [doc], project: p.id, move: false });
    // An artifact that points into the project: "delete its files too" must still leave it alone.
    store.addArtifacts('f1', c.id, [{ kind: 'file', id: 'proj', name: 'plan.md', path: `projects/${p.id}/plan.md` }]);

    await call('f1', 'POST', `/api/chats/${c.id}/trash`);
    expect((await listOf(c.id)).count).toBe(2); // the trash keeps everything (the confirm counts it)
    await call('f1', 'POST', `/api/chats/${c.id}/restore`);
    expect((await listOf(c.id)).count).toBe(2);

    await call('f1', 'POST', `/api/chats/${c.id}/trash`); // for good only from the bin
    const del = await call('f1', 'DELETE', `/api/chats/${c.id}?only=proj`);
    expect(del.json()).toMatchObject({ ok: true, chatFiles: { count: 2 } });
    expect(existsSync(files.safePath(`chats/${c.id}`))).toBe(false);
    expect((db.prepare('SELECT COUNT(*) AS n FROM files WHERE path LIKE ?').get(`chats/${c.id}/%`) as { n: number }).n).toBe(0);
    expect(projectText(p.id, 'plan.md')).toBe('plan');
  });
});

describe('R60: the agent knows the chat folder', () => {
  it('lists the files in its context and copy_chat_file copies or moves them (by name, several, or all)', async () => {
    const c = await newChat('f1', 'Site from chat');
    const p = await newProject('r60-agent');
    folder.saveInChatFolder('f1', c, 'about-me.md', '# me');
    folder.saveInChatFolder('f1', c, 'data.csv', 'a,b');
    for (let i = 1; i <= 10; i++) files.writeUnique(`chats/${c.id}/picture-${i}.png`, png, 'f1');

    const note = folder.chatFolderNote(c.id)!;
    expect(note).toMatch(/holds 12 files \(10 pictures\)/);
    expect(note).toMatch(/- about-me\.md \(4 B\) — chats\/.+\/files\/about-me\.md/);
    expect(note).toMatch(/…and 2 more pictures/);
    expect(note).toMatch(/copy_chat_file/);
    expect(folder.chatFolderNote((await newChat()).id)).toBeUndefined();

    const { chatTools } = await import('../src/agent/chatTools.js');
    const user = db.prepare("SELECT * FROM users WHERE id = 'f1'").get() as unknown as Parameters<typeof chatTools>[0]['user'];
    const tools = chatTools({ user, chat: c, model: 'x', chatPictures: [] });
    const tool = tools.find((t) => t.def.function.name === 'copy_chat_file')!;
    expect(tool.label!({ file: 'about-me.md', project: 'r60-agent', move: true })).toBe('Moving chat file about-me.md into r60-agent');
    const run = (args: Record<string, unknown>) => tool.run(args, new AbortController().signal);

    let r = await run({ project: p.id, file: 'ABOUT-ME.md, data.csv', to: 'notes/' });
    expect(r.text).toMatch(/Copied 2 chat files into r60-agent: notes\/about-me\.md, notes\/data\.csv/);
    expect(projectText(p.id, 'notes/data.csv')).toBe('a,b');
    r = await run({ project: p.id, file: 'data.csv', move: true });
    expect(r.text).toMatch(/Moved 1 chat file into r60-agent: data\.csv/);
    expect(folder.listChatFolder(c.id).some((f) => f.name === 'data.csv')).toBe(false);
    r = await run({ project: p.id, file: 'all' });
    expect(r.text).toMatch(/Copied 11 chat files/);
    await expect(run({ project: p.id, file: 'missing.txt' })).rejects.toThrow(/no file "missing.txt"/);
  });
});
