// HiveMind Chat storage (own chat, not HiveBot): chats + their messages, one owner at a time. The chat API
// (api/chats.ts) and the chat agent turn speak the `@hivemind/shared` chat contract through this module.
import { takeKeysOut } from './vault.js';
import { hasKeyBlock } from './vaultKeys.js';
import type { Chat, ChatArtifact, ChatAttachment, ChatEvent, ChatLock, ChatTurnMessage } from '@hivemind/shared';
import { AGENT_PRESET, CHAT_BEHAVIORS, CHAT_WORKS } from '@hivemind/shared';
import { existsSync, unlinkSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { newId } from '../crypto.js';
import { db, getSetting, setSetting } from '../db/index.js';
import { config } from '../config.js';
import { removeChatFolder } from './chatFolder.js';

const err = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });
export const chatNotFound = () => err(404, 'Chat not found');

const ATTACHMENT_KINDS = new Set<ChatAttachment['kind']>(['skill', 'project', 'memory', 'model', 'workflow', 'file', 'mode', 'behavior', 'work']);
const BEHAVIORS = new Set(CHAT_BEHAVIORS.map((b) => b.id as string));
const ARTIFACT_KINDS = new Set<ChatArtifact['kind']>(['workflow', 'file', 'image', 'skill']);

/** A stored message is the shared contract message plus the event stream of the turn (so the page re-renders chips on reload). */
export type StoredMessage = ChatTurnMessage & { events?: ChatEvent[] };

interface ChatRow {
  id: string;
  owner_id: string;
  title: string;
  title_set: number;
  lock: string;
  preset: string;
  pinned: number;
  attachments: string;
  artifacts: string;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
}

interface MessageRow {
  id: string;
  role: string;
  text: string;
  images: string | null;
  meta: string | null;
  events: string | null;
  created_at: string;
}

/** R296: a chat's model is unloaded after each answer, unless the user switched that off: the ids of those chats. */
const KEEP_LOADED_KEY = 'chats.unloadWhenDoneOff';
const keepLoadedSet = (): Set<string> => {
  try {
    return new Set(JSON.parse(getSetting(KEEP_LOADED_KEY) ?? '[]') as string[]);
  } catch {
    return new Set();
  }
};
export function setUnloadWhenDone(ownerId: string, id: string, on: boolean): Chat {
  ownRow(ownerId, id);
  const s = keepLoadedSet();
  if (on) s.delete(id);
  else s.add(id);
  setSetting(KEEP_LOADED_KEY, JSON.stringify([...s]));
  return getChat(ownerId, id);
}

function rowToChat(r: ChatRow): Chat {
  return {
    id: r.id,
    title: r.title,
    lock: (r.lock === 'unlocked' ? 'unlocked' : 'locked') as ChatLock,
    // R218: every chat runs as the agent, whatever preset its row still says (the rows are not rewritten).
    preset: AGENT_PRESET,
    attachments: parseList<ChatAttachment>(r.attachments),
    artifacts: parseList<ChatArtifact>(r.artifacts),
    ...(r.pinned ? { pinned: true } : {}),
    unloadWhenDone: !keepLoadedSet().has(r.id),
    deletedAt: r.deleted_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function parseList<T>(json: string | null): T[] {
  if (!json) return [];
  try {
    const v = JSON.parse(json);
    return Array.isArray(v) ? (v as T[]) : [];
  } catch {
    return [];
  }
}

/** The chat row of this owner, or a 404 (never another owner's chat). Trashed chats are returned too (so they can be restored). */
function ownRow(ownerId: string, id: string): ChatRow {
  const row = db.prepare('SELECT * FROM chats WHERE id = ? AND owner_id = ?').get(id, ownerId) as ChatRow | undefined;
  if (!row) throw chatNotFound();
  return row;
}

const touch = (id: string) => db.prepare("UPDATE chats SET updated_at = datetime('now') WHERE id = ?").run(id);

/** A chat title from the first message: one line, trimmed, capped. */
export function titleFrom(text: string): string {
  const t = text.replace(/\s+/g, ' ').trim().slice(0, 60);
  return t || 'New chat';
}

function cleanLock(lock: unknown): ChatLock {
  return lock === 'unlocked' ? 'unlocked' : 'locked';
}

function cleanAttachments(list: unknown): ChatAttachment[] {
  if (!Array.isArray(list)) throw err(400, 'attachments must be a list');
  const out = list.slice(0, 50).map((a) => {
    const x = (a ?? {}) as Record<string, unknown>;
    if (!ATTACHMENT_KINDS.has(x.kind as ChatAttachment['kind'])) throw err(400, `Not an attachment kind: ${String(x.kind)}`);
    const id = String(x.id ?? '').trim();
    const name = String(x.name ?? '').trim();
    if (!id) throw err(400, 'An attachment needs an id');
    // R218: a way of working ("/prompt", "/builder"…) and the behaviour must be ones the agent knows.
    if (x.kind === 'work' && !CHAT_WORKS.some((w) => w.id === id)) throw err(400, `Not a way of working: ${id}. Use one of: ${CHAT_WORKS.map((w) => w.id).join(', ')}`);
    if (x.kind === 'behavior' && !BEHAVIORS.has(id)) throw err(400, `Not a behaviour: ${id}`);
    return { kind: x.kind as ChatAttachment['kind'], id: id.slice(0, 200), name: (name || id).slice(0, 200) };
  });
  // One way of working and one behaviour at a time: the last one wins.
  return out.filter((a, i) => (a.kind !== 'work' && a.kind !== 'behavior') || !out.slice(i + 1).some((b) => b.kind === a.kind));
}

function cleanArtifact(a: unknown): ChatArtifact {
  const x = (a ?? {}) as Record<string, unknown>;
  if (!ARTIFACT_KINDS.has(x.kind as ChatArtifact['kind'])) throw err(400, `Not an artifact kind: ${String(x.kind)}`);
  const id = String(x.id ?? '').trim();
  if (!id) throw err(400, 'An artifact needs an id');
  return {
    kind: x.kind as ChatArtifact['kind'],
    id: id.slice(0, 200),
    name: (String(x.name ?? '').trim() || id).slice(0, 200),
    ...(typeof x.path === 'string' && x.path ? { path: x.path.slice(0, 400) } : {}),
  };
}

// ---- Chats ----

export function createChat(ownerId: string, opts: { preset?: unknown; lock?: unknown; title?: unknown } = {}): Chat {
  const id = newId();
  // R218: every new chat is an agent; an old or missing preset in the request changes nothing.
  const preset = AGENT_PRESET;
  const lock = cleanLock(opts.lock);
  const titleIn = opts.title === undefined || opts.title === null ? '' : String(opts.title).trim();
  const title = titleIn ? titleIn.slice(0, 120) : 'New chat';
  db.prepare('INSERT INTO chats (id, owner_id, title, title_set, lock, preset) VALUES (?, ?, ?, ?, ?, ?)').run(
    id,
    ownerId,
    title,
    titleIn ? 1 : 0,
    lock,
    preset,
  );
  return getChat(ownerId, id);
}

export function getChat(ownerId: string, id: string): Chat {
  return rowToChat(ownRow(ownerId, id));
}

/** The owner's chats, pinned first then newest; `trash` switches between live chats and the trash. */
export function listChats(ownerId: string, opts: { trash?: boolean } = {}): Chat[] {
  const where = opts.trash ? 'deleted_at IS NOT NULL' : 'deleted_at IS NULL';
  const rows = db
    .prepare(`SELECT * FROM chats WHERE owner_id = ? AND ${where} ORDER BY pinned DESC, updated_at DESC`)
    .all(ownerId) as unknown as ChatRow[];
  return rows.map(rowToChat);
}

export function renameChat(ownerId: string, id: string, title: unknown): Chat {
  ownRow(ownerId, id);
  const t = String(title ?? '').trim().slice(0, 120) || 'New chat';
  db.prepare("UPDATE chats SET title = ?, title_set = 1, updated_at = datetime('now') WHERE id = ?").run(t, id);
  return getChat(ownerId, id);
}

export function pinChat(ownerId: string, id: string, pinned: boolean): Chat {
  ownRow(ownerId, id);
  db.prepare('UPDATE chats SET pinned = ? WHERE id = ?').run(pinned ? 1 : 0, id);
  return getChat(ownerId, id);
}

export function setLock(ownerId: string, id: string, lock: unknown): Chat {
  ownRow(ownerId, id);
  db.prepare('UPDATE chats SET lock = ? WHERE id = ?').run(cleanLock(lock), id);
  return getChat(ownerId, id);
}

export function setAttachments(ownerId: string, id: string, attachments: unknown): Chat {
  ownRow(ownerId, id);
  // One model at a time: a newly attached model replaces the one before it.
  const list = cleanAttachments(attachments);
  const lastModel = list.map((a) => a.kind).lastIndexOf('model');
  const lastMode = list.map((a) => a.kind).lastIndexOf('mode');
  const kept = list.filter((a, i) => (a.kind !== 'model' || i === lastModel) && (a.kind !== 'mode' || i === lastMode));
  db.prepare("UPDATE chats SET attachments = ?, updated_at = datetime('now') WHERE id = ?").run(JSON.stringify(kept), id);
  return getChat(ownerId, id);
}

export function setArtifacts(ownerId: string, id: string, artifacts: unknown): Chat {
  ownRow(ownerId, id);
  if (!Array.isArray(artifacts)) throw err(400, 'artifacts must be a list');
  db.prepare("UPDATE chats SET artifacts = ?, updated_at = datetime('now') WHERE id = ?").run(JSON.stringify(artifacts.map(cleanArtifact)), id);
  return getChat(ownerId, id);
}

/** Adds artifacts a turn made, keeping one per kind+id (a later run of the same workflow replaces the entry). */
export function addArtifacts(ownerId: string, id: string, add: ChatArtifact[]): Chat {
  const row = ownRow(ownerId, id);
  if (!add.length) return rowToChat(row);
  const have = parseList<ChatArtifact>(row.artifacts);
  const byKey = new Map(have.map((a) => [`${a.kind}:${a.id}`, a]));
  for (const a of add) byKey.set(`${a.kind}:${a.id}`, cleanArtifact(a));
  db.prepare("UPDATE chats SET artifacts = ?, updated_at = datetime('now') WHERE id = ?").run(JSON.stringify([...byKey.values()]), id);
  return getChat(ownerId, id);
}

export function trashChat(ownerId: string, id: string): Chat {
  ownRow(ownerId, id);
  db.prepare("UPDATE chats SET deleted_at = datetime('now') WHERE id = ?").run(id);
  return getChat(ownerId, id);
}

export function restoreChat(ownerId: string, id: string): Chat {
  ownRow(ownerId, id);
  db.prepare('UPDATE chats SET deleted_at = NULL WHERE id = ?').run(id);
  return getChat(ownerId, id);
}

/**
 * Deletes a chat for good (its messages go with it: ON DELETE CASCADE). With `deleteArtifacts`, the file/image
 * artifacts it made are removed from the data folder too. Workflow/skill artifacts belong to other subsystems
 * (a parallel lane owns their deletion), so they are only reported back, not deleted here.
 */
export function deleteChat(ownerId: string, id: string, opts: { deleteArtifacts?: boolean; only?: string[] } = {}): { artifacts: ChatArtifact[]; chatFiles: { count: number; bytes: number } } {
  const row = ownRow(ownerId, id);
  const artifacts = parseList<ChatArtifact>(row.artifacts);
  // only: the artifacts the user said yes to (per artifact); the rest stay. Project files always stay (R60).
  if (opts.deleteArtifacts)
    for (const a of artifacts) if ((a.kind === 'file' || a.kind === 'image') && a.path && !/^[/\\]*projects[/\\]/.test(a.path) && (!opts.only || opts.only.includes(a.id))) safeUnlinkInData(a.path);
  db.prepare('DELETE FROM chats WHERE id = ?').run(id);
  // R60: deleting a chat for good takes its whole folder (pictures and files) with it; trash and archive keep it.
  let chatFiles = { count: 0, bytes: 0 };
  try {
    chatFiles = removeChatFolder(id);
  } catch {
    /* no folder (or a test id): the chat is gone anyway */
  }
  return { artifacts, chatFiles };
}

/** Unlinks a path only when it resolves inside the data folder (an artifact can't point the delete at any other file). */
function safeUnlinkInData(path: string) {
  try {
    // Chat pictures/files live in the files folder (files/chats/<id>/…); older paths were relative to the data folder.
    const rel = path.replace(/^[/\\]+/, '');
    const root = resolve(config.dataDir); // normalised (DATA_DIR may use / on Windows)
    const inFiles = resolve(root, 'files', rel);
    const full = existsSync(inFiles) ? inFiles : resolve(root, rel);
    if (!full.startsWith(root + sep)) return;
    unlinkSync(full);
  } catch {
    // Already gone or not a file: deleting the chat still succeeds.
  }
}

// ---- Messages ----

function msgRowToMessage(r: MessageRow): StoredMessage {
  return {
    id: r.id,
    role: r.role as ChatTurnMessage['role'],
    text: r.text,
    ...(r.images ? { images: parseList<string>(r.images) } : {}),
    createdAt: r.created_at,
    ...(r.meta ? { meta: JSON.parse(r.meta) as ChatTurnMessage['meta'] } : {}),
    ...(r.events ? { events: parseList<ChatEvent>(r.events) } : {}),
  };
}

export function listMessages(ownerId: string, chatId: string): StoredMessage[] {
  ownRow(ownerId, chatId);
  const rows = db.prepare('SELECT id, role, text, images, meta, events, created_at FROM chat_messages WHERE chat_id = ? ORDER BY seq').all(chatId) as unknown as MessageRow[];
  sweepKeys(ownerId, chatId, rows);
  return rows.map(msgRowToMessage);
}

/**
 * R179: a private key block in a stored message (one from before the vault, or put there some other way) is taken out
 * the first time the chat is read: the owner's own message puts it in his vault, any other just hides it.
 */
function sweepKeys(ownerId: string, chatId: string, rows: MessageRow[]) {
  for (const r of rows) {
    if (![r.text, r.meta, r.events].some((s) => hasKeyBlock(s))) continue;
    const o = { ownerId, save: r.role === 'user', from: 'taken out of an older chat message' };
    r.text = takeKeysOut(r.text, o).text;
    if (r.meta) r.meta = takeKeysOut(r.meta, o).text;
    if (r.events) r.events = takeKeysOut(r.events, o).text;
    db.prepare('UPDATE chat_messages SET text = ?, meta = ?, events = ? WHERE id = ? AND chat_id = ?').run(r.text, r.meta, r.events, r.id, chatId);
  }
}

/**
 * Chats (not in the trash) whose LAST message is a user message sent since `sinceIso`: a question without an answer.
 * Used once at start, when no turn can be running: those answers were cut off by a crash or a hard restart.
 */
export function danglingUserMessages(sinceIso: string): { ownerId: string; chatId: string; messageId: string }[] {
  const rows = db
    .prepare(
      `SELECT c.owner_id AS ownerId, c.id AS chatId, m.id AS messageId FROM chats c
       JOIN chat_messages m ON m.seq = (SELECT MAX(seq) FROM chat_messages WHERE chat_id = c.id)
       WHERE c.deleted_at IS NULL AND m.role = 'user' AND m.created_at >= ?`,
    )
    .all(sinceIso) as unknown as { ownerId: string; chatId: string; messageId: string }[];
  return rows.map((r) => ({ ownerId: r.ownerId, chatId: r.chatId, messageId: r.messageId }));
}

export interface AppendMessage {
  id?: string;
  role: ChatTurnMessage['role'];
  text: string;
  images?: string[];
  meta?: ChatTurnMessage['meta'];
  events?: ChatEvent[];
}

/** Appends a message and bumps the chat. The first user message names an as-yet-unnamed chat. */
/**
 * Adds events that came in after a turn was saved (pictures a background job finished after the turn ended) to that
 * stored answer: image events also join its pictures, so they show in the chat instead of only lying in the folder.
 */
export function appendLateEvents(ownerId: string, chatId: string, messageId: string, add: ChatEvent[]): boolean {
  ownRow(ownerId, chatId);
  const row = db.prepare('SELECT images, events FROM chat_messages WHERE id = ? AND chat_id = ?').get(messageId, chatId) as { images: string | null; events: string | null } | undefined;
  if (!row || !add.length) return false;
  const events = [...parseList<ChatEvent>(row.events), ...add];
  const images = parseList<string>(row.images);
  for (const e of add) if (e.type === 'image' && !images.includes(e.path)) images.push(e.path);
  db.prepare('UPDATE chat_messages SET images = ?, events = ? WHERE id = ?').run(images.length ? JSON.stringify(images) : null, JSON.stringify(events), messageId);
  touch(chatId);
  return true;
}

export function appendMessage(ownerId: string, chatId: string, msg0: AppendMessage): StoredMessage {
  const row = ownRow(ownerId, chatId);
  // R179: a private key in a message never gets stored: the owner's own message puts it in his vault.
  let msg = msg0;
  // The meta too: an edited message keeps its earlier versions there.
  if (hasKeyBlock(msg.text) || (msg.meta && hasKeyBlock(JSON.stringify(msg.meta))) || (msg.events?.length && hasKeyBlock(JSON.stringify(msg.events)))) {
    const o = { ownerId, save: msg.role === 'user' };
    msg = {
      ...msg,
      text: takeKeysOut(msg.text, o).text,
      ...(msg.meta && { meta: JSON.parse(takeKeysOut(JSON.stringify(msg.meta), o).text) as AppendMessage['meta'] }),
      ...(msg.events?.length && { events: JSON.parse(takeKeysOut(JSON.stringify(msg.events), { ownerId, save: false }).text) as ChatEvent[] }),
    };
  }
  const id = msg.id ?? newId();
  const createdAt = new Date().toISOString();
  db.prepare('INSERT INTO chat_messages (id, chat_id, role, text, images, meta, events, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    id,
    chatId,
    msg.role,
    msg.text,
    msg.images?.length ? JSON.stringify(msg.images) : null,
    msg.meta ? JSON.stringify(msg.meta) : null,
    msg.events?.length ? JSON.stringify(msg.events) : null,
    createdAt,
  );
  if (msg.role === 'user' && !row.title_set && msg.text.trim()) {
    db.prepare("UPDATE chats SET title = ?, title_set = 1, updated_at = datetime('now') WHERE id = ?").run(titleFrom(msg.text), chatId);
  } else {
    touch(chatId);
  }
  return msgRowToMessage({ id, role: msg.role, text: msg.text, images: msg.images?.length ? JSON.stringify(msg.images) : null, meta: msg.meta ? JSON.stringify(msg.meta) : null, events: msg.events?.length ? JSON.stringify(msg.events) : null, created_at: createdAt });
}

/** Removes the messages after (and including) one message: "try again" drops the answer before it runs again. */
export function deleteMessagesFrom(ownerId: string, chatId: string, messageId: string): number {
  ownRow(ownerId, chatId);
  const row = db.prepare('SELECT seq FROM chat_messages WHERE chat_id = ? AND id = ?').get(chatId, messageId) as { seq: number } | undefined;
  if (!row) throw err(404, 'Message not found');
  return Number(db.prepare('DELETE FROM chat_messages WHERE chat_id = ? AND seq >= ?').run(chatId, row.seq).changes);
}
