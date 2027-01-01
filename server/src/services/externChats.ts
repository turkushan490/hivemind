import { createHash, randomBytes } from 'node:crypto';
import { db } from '../db/index.js';

/** What outside programs (Claude Code, scripts, games) asked through /v1, kept as chats the owner can read back. Kept until deleted. */

export interface ExternTool { name: string; arguments: string }
export interface ExternMessage { role: 'system' | 'user' | 'assistant' | 'tool'; text: string; tools?: ExternTool[] }
export interface ExternChat { id: string; title: string; client: string; createdAt: number; updatedAt: number; messages: number; busy: boolean; archivedAt?: number }
export interface ExternRow extends ExternMessage { id: number; model?: string; tokens?: number; tokensPerSec?: number; ms?: number; status: string; at: number }

const MAX_TEXT = 200_000;
const BUSY_MS = 2 * 3600_000;
const RESUME_MS = 2 * 3600_000;

// eslint-disable-next-line no-control-regex
const cleanName = (s: string | undefined) => (s ?? '').replace(/[\x00-\x1f\x7f-\x9f]/g, '').trim().slice(0, 40).trim();

/** The name a program gave itself wins; else it comes from its user agent. */
export function clientName(given: string | undefined, userAgent: string | undefined): string {
  const own = cleanName(given);
  if (own) return own;
  const agent = cleanName(userAgent?.split('/')[0]);
  if (/^claude-(cli|code)/i.test(agent)) return 'Claude Code';
  if (/^(python|curl)\b/i.test(agent)) return 'Script';
  return agent || 'Unknown program';
}

/** The session given, else one made from the first question: programs send the whole conversation again each time. */
export function sessionOf(given: string | undefined, messages: ExternMessage[]): string {
  const own = given?.trim().slice(0, 100);
  if (own) return own;
  return createHash('sha256').update(messages.find((m) => m.role === 'user')?.text ?? '').digest('hex').slice(0, 24);
}

const cutText = (t: string) => (t.length <= MAX_TEXT ? t : `${t.slice(0, MAX_TEXT)}\n… (cut)`);

function titleOf(messages: ExternMessage[]): string {
  const line = (messages.find((m) => m.role === 'user')?.text ?? '').trim().split(/\r?\n/)[0].replace(/\s+/g, ' ').trim();
  return line.length > 80 ? `${line.slice(0, 80)}…` : line || '(no text)';
}

/** Programs write a tool's arguments back with other spacing, or "" as "{}". */
function sameArgs(a: string): unknown {
  try {
    return JSON.parse(a || '{}');
  } catch {
    return a;
  }
}
const toolsKey = (tools: ExternTool[] | undefined) => JSON.stringify((tools ?? []).map((t) => [t.name, sameArgs(t.arguments)]));

type StoredRow = { role: string; text: string; tools: string | null };
const same = (sent: ExternMessage, row: StoredRow) =>
  sent.role === row.role && cutText(sent.text).trim() === row.text.trim() && toolsKey(sent.tools) === toolsKey(row.tools ? (JSON.parse(row.tools) as ExternTool[]) : undefined);

/**
 * The sent messages that are not stored yet. The system text is compared on its own (agents put the date in it, and one
 * changed word would store the whole conversation again). Answers the program did not send back (a repeated or failed
 * request) are passed over.
 */
function newOnes(stored: StoredRow[], sent: ExternMessage[]): ExternMessage[] {
  const lastSystem = stored.filter((r) => r.role === 'system').at(-1);
  const system = sent.filter((m) => m.role === 'system' && !(lastSystem && same(m, lastSystem)));
  const rows = stored.filter((r) => r.role !== 'system');
  const talk = sent.filter((m) => m.role !== 'system');
  let at = 0;
  let known = 0;
  for (; known < talk.length; known++) {
    let i = at;
    while (i < rows.length && rows[i].role === 'assistant' && !same(talk[known], rows[i])) i++;
    if (i >= rows.length || !same(talk[known], rows[i])) break;
    at = i + 1;
  }
  return [...system, ...talk.slice(known)];
}

/** Whether this call is kept: made with an API token (not the web session, a robot or the HiveBot app) that keeps its chats. */
export function keepsExtern(user: { tokenId?: string; scope?: { robot?: string; hivebotChats?: boolean } }): boolean {
  if (!user.tokenId || user.scope?.robot || user.scope?.hivebotChats) return false;
  return !!(db.prepare('SELECT keep_chats AS keep FROM api_tokens WHERE id = ?').get(user.tokenId) as { keep: number } | undefined)?.keep;
}

/** Starts one request: its chat (found or made), the messages not stored yet, and an empty answer that is 'running'. */
export function startExtern(ownerId: string, o: { client: string; session: string; messages: ExternMessage[]; model: string }): { chatId: string; answerId: number; resume?: string } {
  const now = Date.now();
  db.exec('BEGIN');
  try {
    let chatId = (db.prepare('SELECT id FROM extern_chats WHERE owner_id = ? AND client = ? AND session = ? AND deleted_at IS NULL').get(ownerId, o.client, o.session) as { id: string } | undefined)?.id;
    if (chatId) db.prepare('UPDATE extern_chats SET updated_at = ? WHERE id = ?').run(now, chatId);
    else {
      chatId = randomBytes(9).toString('base64url');
      db.prepare('INSERT INTO extern_chats (id, owner_id, title, client, session, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(chatId, ownerId, titleOf(o.messages), o.client, o.session, now, now);
    }
    // Asked again after it was archived: back in the list.
    db.prepare('UPDATE extern_chats SET archived_at = NULL WHERE id = ?').run(chatId);
    const stored = db.prepare('SELECT role, text, tools, status, at FROM extern_messages WHERE chat_id = ? ORDER BY id').all(chatId) as unknown as (StoredRow & { status: string; at: number })[];
    const add = db.prepare('INSERT INTO extern_messages (chat_id, role, text, tools, model, status, at) VALUES (?, ?, ?, ?, ?, ?, ?)');
    const fresh = newOnes(stored, o.messages);
    // R335: the same question again after a restart cut its answer off: go on from the last whole line.
    const last = stored.at(-1);
    const cut = !fresh.length && last?.status === 'restarted' && !last.tools && now - last.at < RESUME_MS ? last.text.slice(0, Math.max(0, last.text.lastIndexOf('\n'))) : '';
    for (const m of fresh) add.run(chatId, m.role, cutText(m.text), m.tools?.length ? JSON.stringify(m.tools) : null, null, 'done', now);
    const answerId = Number(add.run(chatId, 'assistant', '', null, o.model, 'running', now).lastInsertRowid);
    db.exec('COMMIT');
    return { chatId, answerId, ...(cut.trim() && { resume: cut }) };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/** Fills in the answer. */
export function endExtern(answerId: number, o: { text: string; tools?: ExternTool[]; tokens?: number; tokensPerSec?: number; ms: number; status: 'done' | 'stopped' | 'failed' | 'restarted' }): void {
  db.prepare("UPDATE extern_messages SET text = ?, tools = ?, tokens = ?, tokens_per_sec = ?, ms = ?, status = ? WHERE id = ? AND status <> 'restarted'").run(
    cutText(o.text),
    o.tools?.length ? JSON.stringify(o.tools) : null,
    o.tokens ?? null,
    o.tokensPerSec ?? null,
    o.ms,
    o.status,
    answerId,
  );
  db.prepare('UPDATE extern_chats SET updated_at = ? WHERE id = (SELECT chat_id FROM extern_messages WHERE id = ?)').run(Date.now(), answerId);
}

/** At startup nothing can be running: those answers were cut off by a restart. */
export const stopLeftExtern = () => Number(db.prepare("UPDATE extern_messages SET status = 'stopped' WHERE status = 'running'").run().changes);

const CHAT = `SELECT c.id, c.title, c.client, c.created_at AS createdAt, c.updated_at AS updatedAt, c.archived_at AS archivedAt,
  (SELECT COUNT(*) FROM extern_messages m WHERE m.chat_id = c.id) AS messages,
  EXISTS (SELECT 1 FROM extern_messages m WHERE m.chat_id = c.id AND m.status = 'running' AND m.at > ?) AS busy
  FROM extern_chats c WHERE c.owner_id = ?`;
const asChat = (r: unknown): ExternChat => ({ ...(r as ExternChat), busy: !!(r as ExternChat).busy });

/** Newest first, without the ones in the bin; q searches titles and message texts. At most 200. */
export function listExtern(ownerId: string, q?: string, archived = false): ExternChat[] {
  const like = q?.trim() ? `%${q.trim().replace(/[\\%_]/g, '\\$&')}%` : undefined;
  const search = like ? "AND (c.title LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM extern_messages m WHERE m.chat_id = c.id AND m.text LIKE ? ESCAPE '\\'))" : '';
  return db.prepare(`${CHAT} AND c.deleted_at IS NULL AND c.archived_at IS ${archived ? 'NOT NULL' : 'NULL'} ${search} ORDER BY c.updated_at DESC LIMIT 200`).all(Date.now() - BUSY_MS, ownerId, ...(like ? [like, like] : [])).map(asChat);
}

/** One chat with its messages, or undefined when it is not this owner's. */
export function getExtern(ownerId: string, id: string): { chat: ExternChat; messages: ExternRow[] } | undefined {
  const chat = db.prepare(`${CHAT} AND c.id = ?`).get(Date.now() - BUSY_MS, ownerId, id);
  if (!chat) return undefined;
  const rows = db.prepare('SELECT id, role, text, tools, model, tokens, tokens_per_sec AS tokensPerSec, ms, status, at FROM extern_messages WHERE chat_id = ? ORDER BY id').all(id) as Record<string, unknown>[];
  return {
    chat: asChat(chat),
    messages: rows.map((r) => ({ ...(Object.fromEntries(Object.entries(r).filter(([, v]) => v !== null)) as unknown as ExternRow), ...(r.tools ? { tools: JSON.parse(r.tools as string) as ExternTool[] } : {}) })),
  };
}

/** Into the bin or back; false when it is not this owner's. A chat in the bin loses its session: the program starts a new chat. */
export function binExtern(ownerId: string, id: string, away: boolean): boolean {
  const sql = away
    ? "UPDATE extern_chats SET session = CASE WHEN deleted_at IS NULL THEN session || '#' || ? ELSE session END, deleted_at = ? WHERE id = ? AND owner_id = ?"
    : 'UPDATE extern_chats SET deleted_at = NULL WHERE id = ? AND owner_id = ?';
  return db.prepare(sql).run(...(away ? [randomBytes(6).toString('base64url'), Date.now()] : []), id, ownerId).changes > 0;
}
