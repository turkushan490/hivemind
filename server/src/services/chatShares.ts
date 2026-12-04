// Shared chat links: one link opens one locked chat for people without a login, read only ('read') or with prompting
// ('prompt'). The owner turns links on/off and deletes them (Shared links tab); every guest request checks the link
// again, and guests that are busy are cut off at once when their link stops (see cutOff).
import { newId, randomToken } from '../crypto.js';
import { db } from '../db/index.js';

export type ShareKind = 'read' | 'prompt';

export interface ChatShare {
  id: string;
  token: string;
  chatId: string;
  chatTitle: string;
  kind: ShareKind;
  active: boolean;
  createdAt: string;
  lastUsedAt: string | null;
}

interface ShareRow {
  id: string;
  token: string;
  owner_id: string;
  chat_id: string;
  kind: string;
  active: number;
  created_at: string;
  last_used_at: string | null;
  title: string;
}

const err = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });

const toShare = (r: ShareRow): ChatShare => ({
  id: r.id,
  token: r.token,
  chatId: r.chat_id,
  chatTitle: r.title,
  kind: r.kind === 'prompt' ? 'prompt' : 'read',
  active: !!r.active,
  createdAt: r.created_at,
  lastUsedAt: r.last_used_at,
});

// Only links of locked chats are ever listed or opened: an unlocked (hidden) chat is never shared.
const SELECT = "SELECT s.*, c.title FROM chat_shares s JOIN chats c ON c.id = s.chat_id AND c.lock = 'locked'";

/** A new link for one of the owner's locked chats (not in the trash). */
export function createShare(ownerId: string, chatId: string, kind: unknown): ChatShare {
  const chat = db.prepare('SELECT lock, deleted_at FROM chats WHERE id = ? AND owner_id = ?').get(chatId, ownerId) as { lock: string; deleted_at: string | null } | undefined;
  if (!chat) throw err(404, 'Chat not found');
  if (chat.lock !== 'locked') throw err(403, 'An unlocked chat can never be shared');
  if (chat.deleted_at) throw err(400, 'This chat is in the trash');
  const k: ShareKind = kind === 'prompt' ? 'prompt' : 'read';
  const id = newId();
  db.prepare('INSERT INTO chat_shares (id, token, owner_id, chat_id, kind) VALUES (?, ?, ?, ?, ?)').run(id, randomToken(32), ownerId, chatId, k);
  return getOwnShare(ownerId, id);
}

function getOwnShare(ownerId: string, id: string): ChatShare {
  const r = db.prepare(`${SELECT} WHERE s.id = ? AND s.owner_id = ?`).get(id, ownerId) as ShareRow | undefined;
  if (!r) throw err(404, 'Link not found');
  return toShare(r);
}

/** The owner's links, newest first; `chatId` = only the links of one chat. */
export function listShares(ownerId: string, chatId?: string): ChatShare[] {
  const rows = chatId
    ? db.prepare(`${SELECT} WHERE s.owner_id = ? AND s.chat_id = ? ORDER BY s.created_at DESC, s.rowid DESC`).all(ownerId, chatId)
    : db.prepare(`${SELECT} WHERE s.owner_id = ? ORDER BY s.created_at DESC, s.rowid DESC`).all(ownerId);
  return (rows as unknown as ShareRow[]).map(toShare);
}

export function setShareActive(ownerId: string, id: string, active: boolean): ChatShare {
  getOwnShare(ownerId, id);
  db.prepare('UPDATE chat_shares SET active = ? WHERE id = ?').run(active ? 1 : 0, id);
  if (!active) cutOff([id]);
  return getOwnShare(ownerId, id);
}

export function deleteShare(ownerId: string, id: string): void {
  const r = db.prepare('SELECT id FROM chat_shares WHERE id = ? AND owner_id = ?').get(id, ownerId);
  if (!r) throw err(404, 'Link not found');
  db.prepare('DELETE FROM chat_shares WHERE id = ?').run(id);
  cutOff([id]);
}

const ownIds = (ownerId: string) => (db.prepare('SELECT id FROM chat_shares WHERE owner_id = ?').all(ownerId) as { id: string }[]).map((r) => r.id);

/** Stop all: every link of the owner turned off. */
export function stopAllShares(ownerId: string): number {
  const ids = ownIds(ownerId);
  db.prepare('UPDATE chat_shares SET active = 0 WHERE owner_id = ?').run(ownerId);
  cutOff(ids);
  return ids.length;
}

export function deleteAllShares(ownerId: string): number {
  const ids = ownIds(ownerId);
  db.prepare('DELETE FROM chat_shares WHERE owner_id = ?').run(ownerId);
  cutOff(ids);
  return ids.length;
}

/** All links of a chat go (the chat became unlocked or went to the trash). */
export function deleteSharesOfChat(chatId: string): void {
  const ids = (db.prepare('SELECT id FROM chat_shares WHERE chat_id = ?').all(chatId) as { id: string }[]).map((r) => r.id);
  if (!ids.length) return;
  db.prepare('DELETE FROM chat_shares WHERE chat_id = ?').run(chatId);
  cutOff(ids);
}

/** What a guest's link opens: only an active link of a locked chat that is not in the trash. */
export interface OpenShare {
  id: string;
  ownerId: string;
  chatId: string;
  kind: ShareKind;
}

export function openShare(token: string): OpenShare | undefined {
  // Tokens are 43 base64url characters; anything else is not a link.
  if (!/^[A-Za-z0-9_-]{40,64}$/.test(token)) return;
  const r = db
    .prepare(
      "SELECT s.id, s.owner_id, s.chat_id, s.kind FROM chat_shares s JOIN chats c ON c.id = s.chat_id WHERE s.token = ? AND s.active = 1 AND c.lock = 'locked' AND c.deleted_at IS NULL",
    )
    .get(token) as { id: string; owner_id: string; chat_id: string; kind: string } | undefined;
  if (!r) return;
  return { id: r.id, ownerId: r.owner_id, chatId: r.chat_id, kind: r.kind === 'prompt' ? 'prompt' : 'read' };
}

export function touchShare(id: string): void {
  db.prepare("UPDATE chat_shares SET last_used_at = datetime('now') WHERE id = ?").run(id);
}

// ---- Busy guests: their open answer streams, so stopping or deleting a link cuts them off ----

const busy = new Map<string, Set<() => void>>();

/** Registers a guest stream of this link; returns the function to call when it ends by itself. */
export function onCutOff(shareId: string, stop: () => void): () => void {
  let set = busy.get(shareId);
  if (!set) busy.set(shareId, (set = new Set()));
  const mine = set;
  mine.add(stop);
  return () => {
    mine.delete(stop);
    if (!mine.size && busy.get(shareId) === mine) busy.delete(shareId);
  };
}

function cutOff(ids: string[]) {
  for (const id of ids) {
    const set = busy.get(id);
    if (!set) continue;
    busy.delete(id);
    for (const stop of set) stop();
  }
}

// ---- Rate limit for guest prompts ----

const WINDOW = 10 * 60_000;
const PER_GUEST = 10; // one IP on one link: 10 prompts per 10 minutes
const PER_LINK = 30; // all guests of one link together: 30 per 10 minutes
const hits = new Map<string, number[]>();

/** Counts a guest prompt; false = too many, try again later. */
export function allowPrompt(shareId: string, ip: string, now = Date.now()): boolean {
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.some((t) => t > now - WINDOW)) hits.delete(k);
  const recent = (k: string) => (hits.get(k) ?? []).filter((t) => t > now - WINDOW);
  const g = recent(`${shareId}|${ip}`);
  const l = recent(shareId);
  if (g.length >= PER_GUEST || l.length >= PER_LINK) return false;
  hits.set(`${shareId}|${ip}`, [...g, now]);
  hits.set(shareId, [...l, now]);
  return true;
}

/** Tests: forget the counted prompts. */
export function resetShareLimits() {
  hits.clear();
}
