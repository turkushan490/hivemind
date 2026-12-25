// R68: messages typed while a chat's answer runs wait in line ON THE SERVER, per chat: they survive switching chats or
// tabs, a reload and a phone that sleeps, and the next one goes out as soon as that chat's answer ends.
import type { ChatFile, Model3dMarks } from '@hivemind/shared';
import { randomUUID } from 'node:crypto';
import { db, getSetting, setSetting } from '../db/index.js';
import { takeKeysOut } from './vault.js';

/** R179: a private key in a waiting message goes into the chat owner's vault before the message is kept. */
const noKeys = (chatId: string, text: string) => {
  const owner = (db.prepare('SELECT owner_id FROM chats WHERE id = ?').get(chatId) as { owner_id: string } | undefined)?.owner_id;
  return takeKeysOut(text, { ownerId: owner, save: !!owner }).text;
};

export interface QueuedMessage {
  /** R159: marks painted on a 3D model (already checked), kept until the message goes out. */
  marks?: Model3dMarks;
  id: string;
  text: string;
  /** Saved picture paths (data-folder paths). */
  images: string[];
  /** Files from the PC, already saved in the chat's files. */
  files: ChatFile[];
  at: string;
}

/** At most this many waiting messages per chat. */
export const QUEUE_MAX = 20;

const key = (chatId: string) => `chatqueue:${chatId}`;

export function listQueue(chatId: string): QueuedMessage[] {
  try {
    const v = JSON.parse(getSetting(key(chatId)) ?? '[]') as QueuedMessage[];
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

function save(chatId: string, list: QueuedMessage[]) {
  if (list.length) setSetting(key(chatId), JSON.stringify(list));
  else db.prepare('DELETE FROM settings WHERE key = ?').run(key(chatId));
}

export function addToQueue(chatId: string, m: { text: string; images?: string[]; files?: ChatFile[]; marks?: Model3dMarks }): QueuedMessage {
  const list = listQueue(chatId);
  if (list.length >= QUEUE_MAX) throw Object.assign(new Error(`At most ${QUEUE_MAX} messages can wait for one chat`), { statusCode: 409 });
  const item: QueuedMessage = { id: randomUUID(), text: noKeys(chatId, m.text), images: m.images ?? [], files: m.files ?? [], at: new Date().toISOString(), ...(m.marks && { marks: m.marks }) };
  save(chatId, [...list, item]);
  return item;
}

export function removeFromQueue(chatId: string, id: string): boolean {
  const list = listQueue(chatId);
  const rest = list.filter((m) => m.id !== id);
  save(chatId, rest);
  return rest.length !== list.length;
}

/** R77: change a waiting message's text before it goes out (its pictures and files stay). False: it already went out. */
export function editQueued(chatId: string, id: string, text: string): boolean {
  const list = listQueue(chatId);
  const item = list.find((m) => m.id === id);
  if (!item) return false;
  item.text = noKeys(chatId, text);
  save(chatId, list);
  return true;
}

/** Takes the first waiting message off the line. */
export function shiftQueue(chatId: string): QueuedMessage | undefined {
  const [first, ...rest] = listQueue(chatId);
  if (first) save(chatId, rest);
  return first;
}

export const clearQueue = (chatId: string) => save(chatId, []);
