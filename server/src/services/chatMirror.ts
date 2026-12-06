// Every chat is also kept as a Markdown file, always up to date (written after each answer, rename, lock change or
// delete — no nightly job): <data>/chats-md/<user>/<locked|unlocked>/<YYYY-MM>/<title>-<id>.md, with a README.md tree
// of all of them per user. The database stays the source; this is the readable copy.
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { Chat } from '@hivemind/shared';
import { config } from '../config.js';
import { db } from '../db/index.js';
import type { User } from '../api/auth.js';
import { buildChatExport, safeName } from './chatExport.js';
import { listChats } from './chatStore.js';

const root = () => join(config.dataDir, 'chats-md');
const userDir = (user: { id: string; username?: string }) => join(root(), safeName(user.username || user.id));
const fileOf = (user: { id: string; username?: string }, chat: Pick<Chat, 'id' | 'title' | 'lock' | 'createdAt'>) =>
  join(userDir(user), chat.lock === 'unlocked' ? 'unlocked' : 'locked', chat.createdAt.slice(0, 7), `${safeName(chat.title).slice(0, 60)}-${chat.id}.md`);

/** Where a chat's Markdown copy is, relative to the data folder (shown on the map). */
export function mirrorPath(user: { id: string; username?: string }, chat: Pick<Chat, 'id' | 'title' | 'lock' | 'createdAt'>): string {
  return relative(config.dataDir, fileOf(user, chat)).replace(/\\/g, '/');
}

/** Every file under a folder (to find an old copy after a rename or lock change). */
function walk(dir: string, out: string[] = []): string[] {
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const n of names) {
    const p = join(dir, n);
    try {
      if (statSync(p).isDirectory()) walk(p, out);
      else out.push(p);
    } catch {
      /* gone */
    }
  }
  return out;
}

const removeOld = (user: User, chatId: string, keep?: string) => {
  for (const f of walk(userDir(user))) if (f.endsWith(`-${chatId}.md`) && f !== keep) rmSync(f, { force: true });
};

const pending = new Map<string, NodeJS.Timeout>();

/** Writes (or rewrites) one chat's Markdown copy and the user's tree. Never throws: a copy is a nice-to-have. */
export function mirrorChat(user: User, chatId: string): void {
  try {
    const ex = buildChatExport(user, chatId);
    const file = fileOf(user, ex.chat);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, ex.markdown);
    removeOld(user, chatId, file);
    writeIndexSoon(user);
  } catch {
    /* the chat is gone or can't be read: nothing to copy */
  }
}

/** A chat was deleted: its copy goes too. */
export function unmirrorChat(user: User, chatId: string): void {
  try {
    removeOld(user, chatId);
    writeIndexSoon(user);
  } catch {
    /* nothing there */
  }
}

/** The user's README.md: a tree of every chat copy (locked / unlocked → month → chat). Debounced. */
function writeIndexSoon(user: User) {
  clearTimeout(pending.get(user.id));
  pending.set(
    user.id,
    setTimeout(() => {
      pending.delete(user.id);
      try {
        const chats = listChats(user.id);
        const lines = [`# Chats of ${user.username}`, '', `${chats.length} chats, kept in step with HiveMind (updated ${new Date().toISOString().slice(0, 16).replace('T', ' ')}).`, ''];
        for (const lock of ['locked', 'unlocked'] as const) {
          const mine = chats.filter((c) => (c.lock === 'unlocked' ? 'unlocked' : 'locked') === lock);
          lines.push(`## ${lock === 'locked' ? 'Locked' : 'Unlocked'} (${mine.length})`, '');
          const months = new Map<string, Chat[]>();
          for (const c of mine) (months.get(c.createdAt.slice(0, 7)) ?? months.set(c.createdAt.slice(0, 7), []).get(c.createdAt.slice(0, 7))!).push(c);
          for (const [m, list] of [...months.entries()].sort((a, b) => b[0].localeCompare(a[0]))) {
            lines.push(`- ${m}`);
            for (const c of list) lines.push(`  - [${c.title.replace(/[[\]]/g, '')}](${relative(userDir(user), fileOf(user, c)).replace(/\\/g, '/')})`);
          }
          lines.push('');
        }
        mkdirSync(userDir(user), { recursive: true });
        writeFileSync(join(userDir(user), 'README.md'), lines.join('\n'));
      } catch {
        /* next change writes it again */
      }
    }, 1500),
  );
}

/** At start: every chat of every user gets its copy (catches up on chats from before this existed). */
export function mirrorAll(): void {
  try {
    const users = db.prepare('SELECT * FROM users').all() as unknown as User[];
    for (const u of users) for (const c of listChats(u.id)) mirrorChat(u, c.id);
  } catch {
    /* tried again at the next start */
  }
}
