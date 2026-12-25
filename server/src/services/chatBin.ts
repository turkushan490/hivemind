// The bin and its log. Nothing here runs by itself: a chat goes to the bin only when it is deleted, and leaves it only when
// the owner restores it or deletes it for good on the page. Own chats use their trash (chatStore.ts), same rules.
import type { User } from '../api/auth.js';
import { db } from '../db/index.js';
import { removeChatFolder } from './chatFolder.js';

export type BinStep = 'bin' | 'restored' | 'deleted';

/** By what a chat was deleted: the page, the robot, or an API token (its name when known). */
export const byWhat = (u: User): string => (u.scope?.robot ? 'the robot' : u.scope ? 'an API token' : 'the page');

export function logBin(ownerId: string, kind: 'chat' | 'hivebot', chatId: string, what: BinStep, by: string, hidden = false) {
  db.prepare('INSERT INTO chat_bin_log (owner_id, kind, chat_id, hidden, what, by_what, at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(ownerId, kind, chatId, hidden ? 1 : 0, what, by, Date.now());
}
/** The newest log lines. A hidden (unlocked) chat's lines only while unlocked. */
export function binLog(ownerId: string, unlocked: boolean, limit = 100) {
  return db
    .prepare(`SELECT kind, chat_id AS chatId, what, by_what AS byWhat, at FROM chat_bin_log WHERE owner_id = ? ${unlocked ? '' : 'AND hidden = 0'} ORDER BY id DESC LIMIT ?`)
    .all(ownerId, limit) as { kind: string; chatId: string; what: BinStep; byWhat: string; at: number }[];
}

export function restoreHiveBotChat(ownerId: string, id: string, by: string): boolean {
  const ok = db.prepare('UPDATE hivebot_chats SET deleted_at = NULL WHERE id = ? AND owner_id = ? AND deleted_at IS NOT NULL').run(id, ownerId).changes > 0;
  if (ok) logBin(ownerId, 'hivebot', id, 'restored', by);
  return ok;
}
/** For good: only a chat that is in the bin. Its messages (cascade) and its own files go with it; project files stay. */
export function purgeHiveBotChat(ownerId: string, id: string, by: string): boolean {
  const ok = db.prepare('DELETE FROM hivebot_chats WHERE id = ? AND owner_id = ? AND deleted_at IS NOT NULL').run(id, ownerId).changes > 0;
  if (!ok) return false;
  try {
    removeChatFolder(id);
  } catch {
    /* no files */
  }
  logBin(ownerId, 'hivebot', id, 'deleted', by);
  return true;
}
export function emptyHiveBotBin(ownerId: string, by: string): number {
  const ids = (db.prepare('SELECT id FROM hivebot_chats WHERE owner_id = ? AND deleted_at IS NOT NULL').all(ownerId) as { id: string }[]).map((x) => x.id);
  return ids.filter((id) => purgeHiveBotChat(ownerId, id, by)).length;
}
