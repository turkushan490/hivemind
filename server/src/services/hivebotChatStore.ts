// R180: the storage side of agent turns in HiveBot chats (the hivebot_chat_* tables of r173, never the chats tables).
// The chat agent itself never touches storage: the HiveBot runner (hivebotTurn.ts) gives it a history from here and
// saves its answer here, as api/chats.ts does with chatStore for the own chats.
import { randomBytes } from 'node:crypto';
import type { Chat, ChatEvent, ChatTurnMessage, HiveBotStoredMessage } from '@hivemind/shared';
import { RESTART_STOP } from '@hivemind/shared';
import { db } from '../db/index.js';
import { listMessages } from './chatStore.js';
import { stripMarks } from './workMark.js';
import { cleanDevice, currentChat, getChat, ownsHiveBotChat, scrubPin, setDevice, type ChatKind, type HiveBotChat } from './hivebotChats.js';

type Row = Record<string, unknown>;
const err = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });
const MAX_TEXT = 20_000;
/** Saved events of one answer are capped (a long agent turn can have thousands). */
const MAX_EVENTS_JSON = 2_000_000;

const parse = <T>(v: unknown): T | undefined => {
  if (typeof v !== 'string' || !v) return undefined;
  try {
    return JSON.parse(v) as T;
  } catch {
    return undefined;
  }
};

const STATUSES = ['done', 'running', 'stopped', 'error'] as const;
type Status = (typeof STATUSES)[number];

export const toStored = (r: Row): HiveBotStoredMessage => {
  // Answers stored before R302 can still hold a mark.
  const clean = (v: unknown) => (r.role === 'assistant' && typeof v === 'string' ? stripMarks(v) : v);
  const events = parse<ChatEvent[]>(clean(r.events));
  const meta = parse<HiveBotStoredMessage['meta']>(r.meta);
  return {
    id: Number(r.id),
    role: r.role === 'assistant' ? 'assistant' : 'user',
    ...(r.character ? { character: r.character as string } : {}),
    text: (clean(r.text) as string) ?? '',
    ...(r.turn_id ? { turnId: r.turn_id as string } : {}),
    ...(r.message_id ? { messageId: r.message_id as string } : {}),
    status: (STATUSES as readonly string[]).includes(r.status as string) ? (r.status as Status) : 'done',
    ...(events?.length && { events }),
    ...(meta && { meta }),
    createdAt: Number(r.created_at),
  };
};

/** Every stored message of a chat with its events and meta (the last `last`). */
export function storedMessages(chatId: string, last?: number): HiveBotStoredMessage[] {
  const n = Math.max(1, Math.min(Math.floor(Number(last)) || 10_000, 10_000));
  return (db.prepare('SELECT * FROM (SELECT * FROM hivebot_chat_messages WHERE chat_id = ? ORDER BY id DESC LIMIT ?) ORDER BY id').all(chatId, n) as Row[]).map(toStored);
}

/** R302: the messages of any chat of this user for the tools: a HiveBot chat ("hb-…") or an own chat. */
export const messagesOfAnyChat = (ownerId: string, chatId: string): ChatTurnMessage[] =>
  chatId.startsWith('hb-') ? (ownsHiveBotChat(ownerId, chatId) ? storedMessages(chatId).map(asTurnMessage) : []) : listMessages(ownerId, chatId);

/** The user message sent with this messageId (a retry) and the answer after it, if any. */
export function byMessageId(chatId: string, messageId: string): { user: HiveBotStoredMessage; answer?: HiveBotStoredMessage } | undefined {
  const u = db.prepare("SELECT * FROM hivebot_chat_messages WHERE chat_id = ? AND message_id = ? AND role = 'user'").get(chatId, messageId) as Row | undefined;
  if (!u) return undefined;
  const a = db.prepare("SELECT * FROM hivebot_chat_messages WHERE chat_id = ? AND message_id = ? AND role = 'assistant'").get(chatId, `${messageId}:answer`) as Row | undefined;
  // R302: an answer cut off by a restart went on in a row of its own: that one is the answer.
  const next = db.prepare("SELECT MIN(id) AS id FROM hivebot_chat_messages WHERE chat_id = ? AND id > ? AND role = 'user'").get(chatId, Number(u.id)) as { id: number | null };
  const later = a?.status === 'stopped' ? (db.prepare("SELECT * FROM hivebot_chat_messages WHERE chat_id = ? AND id > ? AND id < ? AND role = 'assistant' ORDER BY id DESC LIMIT 1").get(chatId, Number(a.id), next.id ?? 1e15) as Row | undefined) : undefined;
  const best = later ?? a;
  return { user: toStored(u), ...(best && { answer: toStored(best) }) };
}

/** The chat a message with this messageId went to before (any chat of this owner), for a retry without chatId. */
export function chatOfMessageId(ownerId: string, messageId: string): string | undefined {
  return (
    db
      .prepare("SELECT c.id FROM hivebot_chat_messages m JOIN hivebot_chats c ON c.id = m.chat_id WHERE c.owner_id = ? AND c.deleted_at IS NULL AND m.message_id = ? AND m.role = 'user' LIMIT 1")
      .get(ownerId, messageId) as { id: string } | undefined
  )?.id;
}

const titleOf = (q: string) => {
  const t = q.replace(/\s+/g, ' ').trim();
  if (t.length <= 60) return t;
  const cut = t.slice(0, 60);
  const sp = cut.lastIndexOf(' ');
  return `${sp > 30 ? cut.slice(0, sp) : cut}…`;
};

/**
 * The chat a message goes to: chatId (another owner's = 404; one of the other lock = 403 without a title), else the
 * device's current chat of the same lock, else a new one. The lock of a chat never changes.
 */
export function chatForMessage(
  ownerId: string,
  o: { device: string; kind: ChatKind; chatId?: string; guest: boolean; character?: string; firstText: string },
): { chat: HiveBotChat; isNew: boolean } {
  const device = cleanDevice(o.device) || 'unknown';
  if (o.chatId) {
    const got = getChat(ownerId, o.chatId, { last: 1 });
    if (!got) throw err(404, 'No such HiveBot chat');
    if (got.chat.guest !== o.guest) throw err(403, 'Locked: only guest chats can be opened');
    setDevice(ownerId, device, got.chat.id, true);
    return { chat: got.chat, isNew: false };
  }
  const cur = currentChat(ownerId, device, o.guest);
  if (cur) return { chat: cur, isNew: false };
  const id = `hb-${randomBytes(9).toString('base64url')}`;
  const now = Date.now();
  db.prepare('INSERT INTO hivebot_chats (id, owner_id, title, kind, device, character, lock, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    id,
    ownerId,
    titleOf(scrubPin(ownerId, o.firstText)) || 'HiveBot talk',
    o.kind,
    device,
    o.character ?? null,
    o.guest ? 'locked' : 'unlocked',
    now,
    now,
  );
  setDevice(ownerId, device, id, false);
  return { chat: getChat(ownerId, id, { last: 1 })!.chat, isNew: true };
}

/** R187: what was sent along with a message: pictures, files of the chat's folder, marks painted on a 3D model. */
export interface SentAlong {
  images?: string[];
  /** R302: not typed by the user: the chat's agenda (this plan id) sent it. */
  planned?: string;
  files?: NonNullable<HiveBotStoredMessage['meta']>['files'];
  marks?: NonNullable<HiveBotStoredMessage['meta']>['marks'];
}

/** The user's message (PIN taken out), with what was sent along (R187). Returns its row id. */
export function addUserMessage(ownerId: string, chatId: string, text: string, messageId: string | undefined, along?: SentAlong): number {
  const now = Date.now();
  const meta = along && (along.images?.length || along.files?.length || along.marks || along.planned) ? JSON.stringify({ ...(along.planned && { planned: along.planned }), ...(along.images?.length && { images: along.images }), ...(along.files?.length && { files: along.files }), ...(along.marks && { marks: along.marks }) }) : null;
  const r = db
    .prepare("INSERT INTO hivebot_chat_messages (chat_id, role, text, turn_id, message_id, status, meta, created_at) VALUES (?, 'user', ?, ?, ?, 'done', ?, ?)")
    .run(chatId, scrubPin(ownerId, text.slice(0, MAX_TEXT)), messageId ?? null, messageId ?? null, meta, now);
  // R191: somebody talks in an archived chat: it goes back to the list.
  db.prepare('UPDATE hivebot_chats SET updated_at = ?, archived_at = NULL WHERE id = ?').run(now, chatId);
  return Number(r.lastInsertRowid);
}

/** An answer that is being written (status running): the chat is complete also when HiveMind restarts mid-turn. */
export function startAnswer(chatId: string, character: string | undefined, messageId: string | undefined): number {
  const r = db
    .prepare("INSERT INTO hivebot_chat_messages (chat_id, role, character, text, turn_id, message_id, status, created_at) VALUES (?, 'assistant', ?, '', ?, ?, 'running', ?)")
    .run(chatId, character ?? null, messageId ?? null, messageId ? `${messageId}:answer` : null, Date.now());
  return Number(r.lastInsertRowid);
}

/** The answer is done (or broke off): its text (PIN taken out), events, meta and status. */
export function finishAnswer(ownerId: string, rowId: number, a: { text: string; events?: ChatEvent[]; meta?: HiveBotStoredMessage['meta']; status: Status; character?: string }) {
  let events = a.events?.length ? JSON.stringify(a.events) : null;
  if (events && events.length > MAX_EVENTS_JSON) events = JSON.stringify(a.events!.filter((e) => e.type !== 'live' && e.type !== 'thinking' && e.type !== 'token'));
  db.prepare('UPDATE hivebot_chat_messages SET text = ?, events = ?, meta = ?, status = ?, character = COALESCE(?, character) WHERE id = ?').run(
    scrubPin(ownerId, stripMarks(a.text).slice(0, MAX_TEXT * 5)),
    events,
    a.meta ? JSON.stringify(a.meta) : null,
    a.status,
    a.character ?? null,
    rowId,
  );
  const chatId = (db.prepare('SELECT chat_id FROM hivebot_chat_messages WHERE id = ?').get(rowId) as { chat_id: string } | undefined)?.chat_id;
  if (chatId) db.prepare('UPDATE hivebot_chats SET character = COALESCE(?, character), updated_at = ? WHERE id = ?').run(a.character ?? null, Date.now(), chatId);
}

/** R187: events added to a saved answer later (a 👍/👎 on one of its pictures). */
export function addAnswerEvents(rowId: number, add: ChatEvent[]) {
  const row = db.prepare("SELECT events FROM hivebot_chat_messages WHERE id = ? AND role = 'assistant'").get(rowId) as { events: string | null } | undefined;
  if (!row) return;
  const events = [...(parse<ChatEvent[]>(row.events) ?? []), ...add];
  db.prepare('UPDATE hivebot_chat_messages SET events = ? WHERE id = ?').run(JSON.stringify(events), rowId);
}

/**
 * At start: answers still marked running were cut off by a restart. They become stopped (text and events stay), so the
 * chat is complete and "go on" continues the work. Only rows not running in this process (`skip`).
 */
export function closeInterruptedHiveBotTurns(skip: (rowId: number) => boolean = () => false): number {
  const rows = db.prepare("SELECT id, meta FROM hivebot_chat_messages WHERE status = 'running'").all() as { id: number; meta: string | null }[];
  let n = 0;
  for (const r of rows) {
    if (skip(Number(r.id))) continue;
    const meta = { ...(parse<Record<string, unknown>>(r.meta) ?? {}), error: RESTART_STOP, ending: { kind: 'stopped', reason: 'HiveMind restarted' } };
    db.prepare("UPDATE hivebot_chat_messages SET status = 'stopped', meta = ? WHERE id = ?").run(JSON.stringify(meta), r.id);
    n++;
  }
  return n;
}

/** The message id the agent sees for a stored row (stable, so its progress store finds a stopped turn again). */
export const agentMessageId = (rowId: number) => `hbm-${rowId}`;

/** A stored message as the agent's ChatTurnMessage (with events and meta: files, workflows and what was not finished). */
export function asTurnMessage(m: HiveBotStoredMessage): ChatTurnMessage & { events?: ChatEvent[] } {
  const meta = { ...(m.meta ?? {}) } as NonNullable<HiveBotStoredMessage['meta']>;
  delete meta.spoken;
  delete meta.mode;
  const images = meta.images;
  delete meta.images;
  if (m.status === 'stopped' && !meta.error) meta.error = 'It was stopped before it was done.';
  return {
    id: agentMessageId(m.id),
    role: m.role,
    text: m.text,
    ...(images?.length && { images }),
    createdAt: new Date(m.createdAt).toISOString(),
    ...(Object.keys(meta).length && { meta }),
    ...(m.events?.length && { events: m.events }),
  };
}

export interface ChatSummary {
  text: string;
  /** The row id of the last message the summary covers. */
  upTo: number;
}
export const summaryOf = (chatId: string): ChatSummary | undefined => {
  const s = parse<ChatSummary>((db.prepare('SELECT summary FROM hivebot_chats WHERE id = ?').get(chatId) as { summary: string | null } | undefined)?.summary);
  return s && typeof s.text === 'string' && Number(s.upTo) > 0 ? s : undefined;
};
export const setSummary = (chatId: string, s: ChatSummary) => db.prepare('UPDATE hivebot_chats SET summary = ? WHERE id = ?').run(JSON.stringify(s), chatId);

/**
 * The stored messages the agent gets: after the stored summary (C4: long chats are summarised for the model, the
 * messages stay), with events and meta. `before` = leave out this row and later ones (the message being answered).
 */
export function historyRows(chatId: string, before?: number): HiveBotStoredMessage[] {
  const all = storedMessages(chatId).filter((m) => (before ? m.id < before : true) && !(m.role === 'assistant' && m.status === 'running'));
  const s = summaryOf(chatId);
  return s ? all.filter((m) => m.id > s.upTo) : all;
}

/** R190 (§6): "Ultron" for "ultron" (the name an answer starts with in another character's history). */
const nameOf = (c: string) => c.charAt(0).toUpperCase() + c.slice(1);

/**
 * historyRows as the agent's history, the summary first. R190 (§6): with `forCharacter`, an answer another character
 * gave starts with its name in brackets ("[Ultron] …"), so the one answering now knows who did what.
 */
export function agentHistoryOf(chatId: string, before?: number, forCharacter?: string): ChatTurnMessage[] {
  const msgs = historyRows(chatId, before).map((m) => {
    const t = asTurnMessage(m);
    return forCharacter && m.role === 'assistant' && m.character && m.character !== forCharacter ? { ...t, text: `[${nameOf(m.character)}] ${t.text}` } : t;
  });
  const s = summaryOf(chatId);
  return s ? [{ id: `hbs-${chatId}`, role: 'summary', text: s.text, createdAt: new Date().toISOString() }, ...msgs] : msgs;
}

/**
 * What the chat agent sees as "the chat": always `lock: 'locked'` in HiveMind's sense, so hidden memory, hidden files,
 * locked skills and hidden workflows never exist for a HiveBot chat — also an unlocked one, also in unlock mode (C5).
 * R296: its model stays loaded after an answer (unloadWhenDone false): the next words must not wait for a load.
 */
export function agentChatOf(c: HiveBotChat): Chat {
  const iso = (ms: number) => new Date(ms).toISOString();
  return { id: c.id, title: c.title, lock: 'locked', preset: 'agent', attachments: [], artifacts: [], unloadWhenDone: false, createdAt: iso(c.createdAt), updatedAt: iso(c.updatedAt) };
}
