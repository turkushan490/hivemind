// R187: messages waiting behind a running HiveBot answer are kept in hivebot_chat_queue, so a restart doesn't lose
// them. hivebotTurn.ts writes a row when a message has to wait and removes it when its turn starts; at start,
// resumeHiveBotQueue runs what was left, per chat in order (follow them with GET …/:id/live).
import { db } from '../db/index.js';
import type { SentAlong } from './hivebotChatStore.js';

export interface QueuedPayload {
  text: string;
  character?: string;
  mode: 'talk' | 'agent' | 'auto';
  messageId?: string;
  along?: SentAlong;
  robotId?: string;
  locked: boolean;
  /** The message came by voice (the spoken-choice check already ran when it was sent). */
  spoken?: boolean;
}

export interface QueuedRow {
  id: number;
  chatId: string;
  ownerId: string;
  payload: QueuedPayload;
}

export function saveQueued(ownerId: string, chatId: string, p: QueuedPayload): number {
  const r = db.prepare('INSERT INTO hivebot_chat_queue (chat_id, owner_id, payload, created_at) VALUES (?, ?, ?, ?)').run(chatId, ownerId, JSON.stringify(p), Date.now());
  return Number(r.lastInsertRowid);
}

export const dropQueued = (id: number) => void db.prepare('DELETE FROM hivebot_chat_queue WHERE id = ?').run(id);

/** A message with this messageId already waits in this chat (a retry while it waits). */
export function queuedMessageId(chatId: string, messageId: string): boolean {
  return (db.prepare('SELECT payload FROM hivebot_chat_queue WHERE chat_id = ?').all(chatId) as { payload: string }[]).some((r) => {
    try {
      return (JSON.parse(r.payload) as QueuedPayload).messageId === messageId;
    } catch {
      return false;
    }
  });
}

/** Everything still waiting, oldest first (unreadable rows are dropped). */
export function queuedRows(): QueuedRow[] {
  const out: QueuedRow[] = [];
  for (const r of db.prepare('SELECT id, chat_id, owner_id, payload FROM hivebot_chat_queue ORDER BY id').all() as { id: number; chat_id: string; owner_id: string; payload: string }[]) {
    try {
      const payload = JSON.parse(r.payload) as QueuedPayload;
      if (typeof payload.text !== 'string' || !payload.text.trim()) throw new Error('empty');
      out.push({ id: Number(r.id), chatId: r.chat_id, ownerId: r.owner_id, payload });
    } catch {
      dropQueued(Number(r.id));
    }
  }
  return out;
}

/** At start: run what was waiting, one chat after another message in order; `run` does one message (hivebotTurn). */
export async function resumeHiveBotQueue(run: (row: QueuedRow) => Promise<void>): Promise<number> {
  const rows = queuedRows();
  const byChat = new Map<string, QueuedRow[]>();
  for (const r of rows) byChat.set(r.chatId, [...(byChat.get(r.chatId) ?? []), r]);
  await Promise.all(
    [...byChat.values()].map(async (list) => {
      for (const row of list) await run(row).catch(() => dropQueued(row.id));
    }),
  );
  return rows.length;
}
