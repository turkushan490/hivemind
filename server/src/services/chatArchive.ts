// Chat archive: "Archive chats" takes chats out of the chat list and keeps them in the memory folder — per chat a
// Markdown summary (title, dates, what was asked and done, decisions, files and pictures with links) and, next to it,
// the full chat compressed (.jsonl.gz: the chat row and every message with its events). Locked chats go to
// memory/<user>/chat-archive/<yyyy-mm>/, unlocked chats to the hidden memory (memory-hidden/<user>/chat-archive/…).
// Files and pictures the chat made stay where they are. The chat agent searches the archive (summaries first, then the
// full text), and Restore puts a chat back whole (same id, same messages).
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { Chat, ChatEvent } from '@hivemind/shared';
import { db } from '../db/index.js';
import { getChat, listMessages, type StoredMessage } from './chatStore.js';
import { memoryRoot, write as writeMemory, type Space } from './memoryFiles.js';

export const ARCHIVE_DIR = 'chat-archive';
const err = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });

/** Where a chat of this lock is archived: the normal memory (locked) or the hidden memory (unlocked). */
export const spaceOfLock = (lock: string): Space => (lock === 'unlocked' ? 'hidden' : false);
/** The archives a chat may search: a locked chat only the locked one, an unlocked chat both. */
const searchable = (lock: 'locked' | 'unlocked'): Space[] => (lock === 'unlocked' ? ['hidden', false] : [false]);

/** A file-name part from a title: ascii letters, digits and "-" only (memory paths allow nothing else). */
export const titleSlug = (title: string) =>
  title
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50) || 'chat';

const fileLink = (path: string) => `/api/files/raw?path=${encodeURIComponent(path)}&inline=1`;

export interface ArchivedChat {
  id: string;
  title: string;
  lock: 'locked' | 'unlocked';
  /** The summary's memory path, e.g. "chat-archive/2026-12/gengar-site-abc.md". */
  path: string;
  /** The compressed chat next to it. */
  gz: string;
  createdAt: string;
  archivedAt: string;
  messages: number;
}

interface ArchiveRecord {
  kind: 'chat' | 'message' | 'archive';
  [k: string]: unknown;
}

// ---- Writing --------------------------------------------------------------------------------------------------------

/** Every picture / file a chat holds, once: message pictures, image events and file/image artifacts. */
function filesOf(chat: Chat, messages: StoredMessage[]): { name: string; path: string }[] {
  const seen = new Map<string, string>();
  for (const m of messages) {
    for (const p of m.images ?? []) seen.set(p, p.split('/').pop() ?? p);
    for (const e of m.events ?? []) if (e.type === 'image') seen.set(e.path, e.path.split('/').pop() ?? e.path);
  }
  for (const a of chat.artifacts) if ((a.kind === 'file' || a.kind === 'image') && a.path) seen.set(a.path, a.name);
  return [...seen].map(([path, name]) => ({ path, name }));
}

const oneLine = (t: string, n: number) => {
  const s = t.replace(/\s+/g, ' ').trim();
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
};

/** The plain extract (no model): what was asked, what the answers said, which tools ran. Never fails. */
export function plainSummary(chat: Chat, messages: StoredMessage[]): string {
  const asked = messages.filter((m) => m.role === 'user' && m.text.trim()).map((m) => `- ${oneLine(m.text, 200)}`);
  const answers = messages.filter((m) => m.role === 'assistant' && m.text.trim());
  const tools = new Map<string, number>();
  for (const m of messages) for (const e of m.events ?? []) if (e.type === 'tool' && e.status === 'done') tools.set(e.name, (tools.get(e.name) ?? 0) + 1);
  const summaries = messages.filter((m) => m.role === 'summary').map((m) => m.text.trim());
  const out: string[] = [];
  if (summaries.length) out.push('### Earlier summary', summaries.at(-1)!, '');
  out.push('### What was asked', ...(asked.length ? asked.slice(0, 20) : ['- (nothing)']));
  if (asked.length > 20) out.push(`- …and ${asked.length - 20} more`);
  if (tools.size) out.push('', '### What was done', ...[...tools].map(([n, c]) => `- ${n}${c > 1 ? ` (${c}x)` : ''}`));
  if (answers.length) out.push('', '### Last answer', oneLine(answers.at(-1)!.text, 1200));
  void chat;
  return out.join('\n');
}

/** The summary document: a fixed head (title, dates, links) + the summary body + the files list. */
export function summaryMarkdown(chat: Chat, messages: StoredMessage[], body: string, by: string): string {
  const files = filesOf(chat, messages);
  const last = messages.at(-1)?.createdAt ?? chat.updatedAt;
  const out = [
    `# ${chat.title}`,
    '',
    `- Chat id: ${chat.id}`,
    `- ${chat.lock === 'unlocked' ? 'Unlocked' : 'Locked'} chat · ${messages.length} messages · preset ${chat.preset}`,
    `- Started: ${chat.createdAt.replace('T', ' ').slice(0, 16)} · last message: ${String(last).replace('T', ' ').slice(0, 16)}`,
    `- Archived: ${new Date().toISOString().replace('T', ' ').slice(0, 16)} · summary by ${by}`,
    '',
    '## Summary',
    '',
    body.trim() || '(empty chat)',
    '',
  ];
  if (files.length) out.push('## Files and pictures', '', ...files.slice(0, 200).map((f) => `- [${f.name}](${fileLink(f.path)}) — \`${f.path}\``), '');
  const other = chat.artifacts.filter((a) => a.kind === 'workflow' || a.kind === 'skill');
  if (other.length) out.push('## Made in HiveMind', '', ...other.map((a) => `- ${a.kind}: ${a.name}`), '');
  out.push('## Full chat', '', '_Kept next to this file (.jsonl.gz). Restore it from the Memory page._', '');
  return out.join('\n');
}

const tableColumns = (table: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);

/** The chat's raw rows (every column, so a later column survives the trip), as .jsonl lines. */
function rawLines(chatId: string): string {
  const row = db.prepare('SELECT * FROM chats WHERE id = ?').get(chatId) as Record<string, unknown>;
  const msgs = db.prepare('SELECT * FROM chat_messages WHERE chat_id = ? ORDER BY seq').all(chatId) as Record<string, unknown>[];
  const lines: ArchiveRecord[] = [
    { kind: 'archive', version: 1, archivedAt: new Date().toISOString() },
    { kind: 'chat', ...row },
    ...msgs.map((m) => {
      const { seq: _seq, ...rest } = m;
      return { kind: 'message' as const, ...rest };
    }),
  ];
  return `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`;
}

function parseGz(file: string): ArchiveRecord[] {
  return gunzipSync(readFileSync(file))
    .toString('utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as ArchiveRecord);
}

/** chat-archive/<yyyy-mm>/<title>-<id>.md */
function archivePath(chat: Chat): string {
  return `${ARCHIVE_DIR}/${chat.createdAt.slice(0, 7) || 'undated'}/${titleSlug(chat.title)}-${chat.id.replace(/[^A-Za-z0-9_-]/g, '')}.md`;
}

export interface ArchiveResult {
  chat: Chat;
  path: string;
  space: Space;
  messages: StoredMessage[];
}

/**
 * Archive one chat: write the summary (plain extract; a model summary can replace it later) and the compressed chat,
 * check the compressed copy reads back whole, then take the chat out of the database. Files stay where they are.
 */
export function archiveChat(ownerId: string, chatId: string): ArchiveResult {
  const chat = getChat(ownerId, chatId);
  const messages = listMessages(ownerId, chat.id);
  const space = spaceOfLock(chat.lock);
  const path = archivePath(chat);
  const base = memoryRoot(ownerId, space);
  const gzFull = join(base, path.replace(/\.md$/, '.jsonl.gz'));
  mkdirSync(join(gzFull, '..'), { recursive: true });
  writeFileSync(gzFull, gzipSync(rawLines(chat.id)));
  // Never drop a chat whose copy does not read back whole.
  const back = parseGz(gzFull);
  if (back.filter((r) => r.kind === 'message').length !== messages.length || !back.some((r) => r.kind === 'chat' && r.id === chat.id)) {
    rmSync(gzFull, { force: true });
    throw err(500, `Could not keep a whole copy of "${chat.title}"; it was not archived`);
  }
  writeMemory(ownerId, path, summaryMarkdown(chat, messages, plainSummary(chat, messages), 'a plain extract'), { by: 'chat archive', guest: space });
  db.prepare('DELETE FROM chats WHERE id = ? AND owner_id = ?').run(chat.id, ownerId);
  return { chat, path, space, messages };
}

/** Swap the summary body for a better one (from a model), keeping the head, the files list and the rest. */
export function replaceSummary(ownerId: string, space: Space, path: string, body: string, by: string): boolean {
  const full = join(memoryRoot(ownerId, space), path);
  if (!existsSync(full) || !body.trim()) return false;
  const text = readFileSync(full, 'utf8');
  const start = text.indexOf('\n## Summary\n');
  if (start < 0) return false;
  const after = text.indexOf('\n## ', start + 5);
  const tail = after >= 0 ? text.slice(after) : '\n';
  const head = text.slice(0, start).replace(/summary by [^\n]*/, `summary by ${by}`);
  writeMemory(ownerId, path, `${head}\n## Summary\n\n${body.trim()}\n${tail}`, { by: 'chat archive', guest: space });
  return true;
}

// ---- Reading ----------------------------------------------------------------------------------------------------------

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

/** Every archived chat in one space, newest archive first. */
export function listArchived(ownerId: string, space: Space): ArchivedChat[] {
  const base = memoryRoot(ownerId, space);
  const out: ArchivedChat[] = [];
  for (const gz of walk(join(base, ARCHIVE_DIR)).filter((f) => f.endsWith('.jsonl.gz'))) {
    try {
      const recs = parseGz(gz);
      const c = recs.find((r) => r.kind === 'chat');
      if (!c) continue;
      const rel = relative(base, gz).split(sep).join('/');
      out.push({
        id: String(c.id),
        title: String(c.title ?? 'Chat'),
        lock: c.lock === 'unlocked' ? 'unlocked' : 'locked',
        path: rel.replace(/\.jsonl\.gz$/, '.md'),
        gz: rel,
        createdAt: String(c.created_at ?? ''),
        archivedAt: String(recs.find((r) => r.kind === 'archive')?.archivedAt ?? ''),
        messages: recs.filter((r) => r.kind === 'message').length,
      });
    } catch {
      /* a broken file never hides the rest */
    }
  }
  return out.sort((a, b) => b.archivedAt.localeCompare(a.archivedAt));
}

/** The archived chat's messages as plain text (for the agent to read). */
function fullText(recs: ArchiveRecord[]): string {
  return recs
    .filter((r) => r.kind === 'message')
    .map((r) => {
      let events: ChatEvent[] = [];
      try {
        events = JSON.parse(String(r.events ?? '[]')) as ChatEvent[];
      } catch {}
      const links = (Array.isArray(events) ? events : []).flatMap((e) => (e.type === 'tool' && e.link ? [`${e.name}: ${e.link}`] : e.type === 'image' ? [`picture: ${e.path}`] : []));
      const who = r.role === 'user' ? 'USER' : r.role === 'summary' ? 'SUMMARY' : 'ASSISTANT';
      return `${who} (${String(r.created_at ?? '').slice(0, 16)}): ${String(r.text ?? '')}${links.length ? `\n  [${links.join(' · ')}]` : ''}`;
    })
    .join('\n\n');
}

const words = (q: string) => [...new Set(q.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 2))];

function snippet(text: string, terms: string[]): string {
  const lower = text.toLowerCase();
  const at = terms.map((t) => lower.indexOf(t)).filter((x) => x >= 0);
  const i = at.length ? Math.min(...at) : 0;
  return text.slice(Math.max(0, i - 120), i + 280).replace(/\s+/g, ' ').trim();
}

export interface ArchiveHit {
  id: string;
  title: string;
  path: string;
  space: 'locked' | 'unlocked';
  /** "summary" when the summary matched, "full text" when only the whole chat did. */
  where: 'summary' | 'full text';
  snippet: string;
}

/**
 * Search the archived chats this chat may see: the summaries first, then the full text of the chats whose summary
 * did not match. A chat matches when most of the query's words are in it.
 */
export function searchArchive(ownerId: string, lock: 'locked' | 'unlocked', query: string, limit = 6): ArchiveHit[] {
  const terms = words(query);
  if (!terms.length) return [];
  const need = Math.max(1, Math.ceil(terms.length * 0.6));
  const score = (text: string) => {
    const l = text.toLowerCase();
    return terms.filter((t) => l.includes(t)).length;
  };
  const hits: (ArchiveHit & { score: number })[] = [];
  const rest: { a: ArchivedChat; space: Space }[] = [];
  for (const space of searchable(lock)) {
    const base = memoryRoot(ownerId, space);
    for (const a of listArchived(ownerId, space)) {
      let summary = '';
      try {
        summary = readFileSync(join(base, a.path), 'utf8');
      } catch {}
      const s = score(summary);
      if (s >= need) hits.push({ id: a.id, title: a.title, path: a.path, space: space === 'hidden' ? 'unlocked' : 'locked', where: 'summary', snippet: snippet(summary, terms), score: s + 100 });
      else rest.push({ a, space });
    }
  }
  if (hits.length < limit)
    for (const { a, space } of rest) {
      try {
        const text = fullText(parseGz(join(memoryRoot(ownerId, space), a.gz)));
        const s = score(text);
        if (s >= need) hits.push({ id: a.id, title: a.title, path: a.path, space: space === 'hidden' ? 'unlocked' : 'locked', where: 'full text', snippet: snippet(text, terms), score: s });
      } catch {}
    }
  return hits
    .sort((x, y) => y.score - x.score)
    .slice(0, limit)
    .map(({ score: _s, ...h }) => h);
}

function findArchived(ownerId: string, spaces: Space[], idOrPath: string): { a: ArchivedChat; space: Space } | undefined {
  const key = idOrPath.trim();
  for (const space of spaces) {
    const a = listArchived(ownerId, space).find((x) => x.id === key || x.path === key || x.gz === key);
    if (a) return { a, space };
  }
  return undefined;
}

/** One archived chat's summary + full text, for the agent (only the archives this chat may see). */
export function readArchived(ownerId: string, lock: 'locked' | 'unlocked', idOrPath: string, max = 30_000): string | undefined {
  const f = findArchived(ownerId, searchable(lock), idOrPath);
  if (!f) return undefined;
  const base = memoryRoot(ownerId, f.space);
  let summary = '';
  try {
    summary = readFileSync(join(base, f.a.path), 'utf8');
  } catch {}
  const text = fullText(parseGz(join(base, f.a.gz)));
  return `${summary}\n\n---\nFULL CHAT\n\n${text.length > max ? `${text.slice(0, max)}\n…(cut)` : text}`;
}

/** R49: one archived chat in one space, in parts: its summary, what the user wrote, and the assistant's events. */
export function archivedParts(ownerId: string, space: Space, idOrPath: string): { a: ArchivedChat; summary: string; userTexts: string[]; events: ChatEvent[] } | undefined {
  const f = findArchived(ownerId, [space], idOrPath);
  if (!f) return undefined;
  const base = memoryRoot(ownerId, space);
  let summary = '';
  try {
    summary = readFileSync(join(base, f.a.path), 'utf8');
  } catch {}
  const userTexts: string[] = [];
  const events: ChatEvent[] = [];
  for (const r of parseGz(join(base, f.a.gz))) {
    if (r.kind !== 'message') continue;
    if (r.role === 'user') userTexts.push(String(r.text ?? ''));
    else if (r.role === 'assistant')
      try {
        const ev = typeof r.events === 'string' ? JSON.parse(r.events || '[]') : r.events;
        if (Array.isArray(ev)) events.push(...(ev as ChatEvent[]));
      } catch {}
  }
  return { a: f.a, summary, userTexts, events };
}

// ---- Restoring --------------------------------------------------------------------------------------------------------

/**
 * Put an archived chat back whole: the chat row and every message (same ids, times and events), then remove it from
 * the archive. A chat whose id is in the chat list already is refused.
 */
export function restoreArchived(ownerId: string, space: Space, idOrPath: string): Chat {
  const f = findArchived(ownerId, [space], idOrPath);
  if (!f) throw err(404, 'No such archived chat');
  const base = memoryRoot(ownerId, space);
  const recs = parseGz(join(base, f.a.gz));
  const chat = recs.find((r) => r.kind === 'chat');
  if (!chat) throw err(400, 'That archive holds no chat');
  if (db.prepare('SELECT 1 FROM chats WHERE id = ?').get(String(chat.id))) throw err(409, 'That chat is in the chat list already');
  const insert = (table: string, rec: Record<string, unknown>) => {
    const cols = tableColumns(table).filter((c) => c !== 'seq' && c in rec);
    db.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => (rec[c] ?? null) as string | number | null));
  };
  db.exec('BEGIN');
  try {
    insert('chats', { ...chat, owner_id: ownerId, deleted_at: null });
    for (const m of recs.filter((r) => r.kind === 'message')) insert('chat_messages', m);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  rmSync(join(base, f.a.gz), { force: true });
  rmSync(join(base, f.a.path), { force: true });
  try {
    rmSync(join(base, '.meta', `${f.a.path}.json`), { force: true });
  } catch {}
  return getChat(ownerId, String(chat.id));
}
