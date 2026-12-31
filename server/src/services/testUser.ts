// R313: the test user of "Test HiveMind": made only by a press on the page, without a password (nobody can log in as it),
// no admin, only local models. What it owns is what the test made; "Remove test user" takes away exactly that.
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { ChatAgentDeps } from '../agent/chatAgent.js';
import type { User } from '../api/auth.js';
import { config } from '../config.js';
import { db } from '../db/index.js';
import { unmirrorChat } from './chatMirror.js';
import { clearQueue } from './chatQueue.js';
import { deleteChat, listChats } from './chatStore.js';
import { deleteFile } from './files.js';
import { deleteProject } from './projects.js';
import { deleteSkill } from './skills.js';
import { TEST_USER, TEST_USER_NAME, testToolAllowed } from './testUserId.js';

export const testUser = (): User => ({ id: TEST_USER, username: TEST_USER_NAME, role: 'user' });
export const testUserMade = () => !!db.prepare('SELECT 1 FROM users WHERE id = ?').get(TEST_USER);

export function makeTestUser(): void {
  if (testUserMade()) return;
  // '-' is no password hash: no password fits it. What it may use is decided in access.ts, not by a profile.
  db.prepare("INSERT INTO users (id, username, pw_hash, role, profile_id) VALUES (?, ?, '-', 'user', 'everything')").run(TEST_USER, TEST_USER_NAME);
}

const quoted = (name: string) => `"${name.replace(/"/g, '""')}"`;

/** Takes away everything the test user owns (chats, projects, workflows, files, memory) and nothing of anybody else. */
export function emptyTestUser(): void {
  const me = testUser();
  for (const c of [...listChats(TEST_USER), ...listChats(TEST_USER, { trash: true })]) {
    clearQueue(c.id);
    unmirrorChat(me, c.id);
    deleteChat(TEST_USER, c.id);
  }
  const ids = (table: 'projects' | 'skills') => (db.prepare(`SELECT id FROM ${table} WHERE owner_id = ?`).all(TEST_USER) as { id: string }[]).map((r) => r.id);
  for (const id of ids('projects')) deleteProject(me, id);
  for (const id of ids('skills')) deleteSkill(me, id);
  for (const f of db.prepare('SELECT path FROM files WHERE owner_id = ?').all(TEST_USER) as { path: string }[]) deleteFile(me, f.path);
  for (const dir of ['chat-memory', 'chat-memory-unlocked', 'memory', 'memory-hidden']) rmSync(join(config.dataDir, dir, TEST_USER), { recursive: true, force: true });
  // Every other table that says who owns a row, also ones added later.
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name <> 'users'").all() as { name: string }[])
    for (const c of db.prepare(`PRAGMA table_info(${quoted(name)})`).all() as { name: string }[])
      if (c.name === 'owner_id' || c.name === 'user_id') db.prepare(`DELETE FROM ${quoted(name)} WHERE ${quoted(c.name)} = ?`).run(TEST_USER);
}

export function removeTestUser(): void {
  if (!testUserMade()) return;
  emptyTestUser();
  db.prepare('DELETE FROM settings WHERE instr(key, ?) > 0').run(TEST_USER);
  db.prepare('DELETE FROM users WHERE id = ?').run(TEST_USER);
}

/** The tools a chat of the test user really ran, by name (the chat itself only keeps their labels). */
const ran = new Map<string, string[]>();
export const toolsRan = (chatId: string): string[] => ran.get(chatId) ?? [];
export const forgetTools = () => ran.clear();

/** The chat's own deps, cut down to what the test user may do. */
export function testUserDeps(deps: ChatAgentDeps): ChatAgentDeps {
  return {
    ...deps,
    tools: (x) =>
      (deps.tools?.(x) ?? [])
        .filter((t) => testToolAllowed(t.def.function.name))
        .map((t) => ({
          ...t,
          run: (...a: Parameters<typeof t.run>) => {
            ran.set(x.chat.id, [...toolsRan(x.chat.id), t.def.function.name]);
            return t.run(...a);
          },
        })),
    allowTool: (name) => testToolAllowed(name) && (deps.allowTool?.(name) ?? true),
    downloadLora: undefined,
    findLora: undefined,
    // A test is no real work: it never changes the scores that choose the owner's models.
    noteReal: undefined,
  };
}
