// R173: every HiveBot talk (the robot, the Windows app, the browser page) is written into a HiveBot chat the owner can
// read and continue later. Strictly apart from the own HiveMind chats: own tables (hivebot_chats,
// hivebot_chat_messages), never the chats tables, so the chat list, its search, shares, chat memory, nightly memory
// and chat exports never see them. Kept until deleted. A PIN said out loud never gets stored.
import { stripMarks } from './workMark.js';
import { logBin } from './chatBin.js';
import { createHash, randomBytes } from 'node:crypto';
import { db } from '../db/index.js';
import { rulesFor } from './hivebotRules.js';

export type ChatKind = 'robot' | 'pc' | 'browser';
export const KINDS: ChatKind[] = ['robot', 'pc', 'browser'];

export interface HiveBotChat {
  id: string;
  title: string;
  titleSet: boolean;
  kind: ChatKind;
  device: string;
  /** Who spoke last. */
  character?: string;
  /** From `lock` in the database (one truth): 'locked' = a guest's or a locked device's, 'unlocked' = the owner's. */
  guest: boolean;
  lock: 'locked' | 'unlocked';
  pinned: boolean;
  createdAt: number;
  updatedAt: number;
  /** Questions and answers in it. */
  messages?: number;
  /** R191: in the archive (never deleted: it comes back to the list when somebody talks in it or opens it). */
  archived?: boolean;
  archivedAt?: number;
  /** R191: a search hit: a short piece of text around the match, and where it was found. */
  snippet?: string;
  found?: 'title' | 'text' | 'made';
}

export interface HiveBotMessage {
  id: number;
  role: 'user' | 'assistant';
  character?: string;
  text: string;
  turnId?: string;
  createdAt: number;
}

const err = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });
const MAX_TEXT = 20_000;
/** How many messages a conversation gives as history (as the old sessions: the last 60). */
export const HISTORY_MESSAGES = 60;

type Row = Record<string, unknown>;
const toChat = (r: Row): HiveBotChat => ({
  id: r.id as string,
  title: (r.title as string) || 'HiveBot talk',
  titleSet: !!r.title_set,
  kind: (KINDS.includes(r.kind as ChatKind) ? r.kind : 'browser') as ChatKind,
  device: (r.device as string) ?? '',
  ...(r.character ? { character: r.character as string } : {}),
  guest: !!r.guest,
  lock: r.guest ? 'locked' : 'unlocked',
  pinned: !!r.pinned,
  createdAt: Number(r.created_at),
  updatedAt: Number(r.updated_at),
  ...(r.messages !== undefined && { messages: Number(r.messages) }),
  ...(r.archived_at ? { archived: true, archivedAt: Number(r.archived_at) } : {}),
});
const toMessage = (r: Row): HiveBotMessage => ({
  id: Number(r.id),
  role: r.role === 'assistant' ? 'assistant' : 'user',
  ...(r.character ? { character: r.character as string } : {}),
  text: r.role === 'assistant' ? stripMarks(r.text as string) : (r.text as string),
  ...(r.turn_id ? { turnId: r.turn_id as string } : {}),
  createdAt: Number(r.created_at),
});

// ---- PIN: never stored ----

const DIGIT_WORDS: Record<string, string> = { zero: '0', oh: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9' };
const UNLOCK = /\b(unlock|pin|pincode|passcode|pass code|code|password)\b/i;

/** The salts and hashes of the owner's robot PINs (the confirmed one and one still on its way). Never the digits. */
function pinChecks(ownerId: string): { salt: Buffer; hash: string }[] {
  const out: { salt: Buffer; hash: string }[] = [];
  try {
    const rows = db.prepare('SELECT pin_check, pin_change FROM robots WHERE owner_id = ?').all(ownerId) as { pin_check: string | null; pin_change: string | null }[];
    for (const r of rows)
      for (const v of [r.pin_check, r.pin_change]) {
        if (!v) continue;
        try {
          const p = JSON.parse(v) as { salt?: unknown; hash?: unknown };
          if (typeof p.salt === 'string' && typeof p.hash === 'string' && /^[0-9a-f]+$/i.test(p.salt)) out.push({ salt: Buffer.from(p.salt, 'hex'), hash: p.hash.toLowerCase() });
        } catch {}
      }
  } catch {}
  return out;
}

/** Runs of digits in a text: "1234", "12 34", "one two three four" (the words joined), with where they are. */
function digitRuns(text: string): { start: number; end: number; digits: string; words: number }[] {
  const runs: { start: number; end: number; digits: string; words: number }[] = [];
  const rx = /[A-Za-z]+|\d+/g;
  let cur: { start: number; end: number; digits: string; words: number } | undefined;
  let m: RegExpExecArray | null;
  while ((m = rx.exec(text))) {
    const tok = m[0];
    const d = /^\d+$/.test(tok) ? tok : DIGIT_WORDS[tok.toLowerCase()];
    if (d === undefined) {
      cur = undefined;
      continue;
    }
    // Only spaces, commas, dashes and dots may sit between the parts of one number.
    if (cur && /^[\s,.-]*$/.test(text.slice(cur.end, m.index))) {
      cur.end = m.index + tok.length;
      cur.digits += d;
      cur.words += 1;
    } else {
      cur = { start: m.index, end: m.index + tok.length, digits: d, words: 1 };
      runs.push(cur);
    }
  }
  return runs;
}

/**
 * Takes a PIN out of a text before it is stored: a digit group (also spoken as words) whose salted hash is one of the
 * owner's robot PINs becomes [PIN]; in a sentence about unlocking (unlock, PIN, code, password) every digit group goes.
 */
export function scrubPin(ownerId: string, text: string): string {
  if (!text || !(/\d/.test(text) || /\b(zero|oh|one|two|three|four|five|six|seven|eight|nine)\b/i.test(text))) return text;
  const checks = pinChecks(ownerId);
  const isPin = (digits: string) =>
    digits.length >= 4 && digits.length <= 8 && checks.some((c) => createHash('sha256').update(c.salt).update(digits).digest('hex') === c.hash);
  const cuts: { start: number; end: number }[] = [];
  // Sentence by sentence, so an unlock sentence loses all its digits.
  const sentence = /[^.!?\n]+[.!?\n]*/g;
  let s: RegExpExecArray | null;
  while ((s = sentence.exec(text))) {
    const unlock = UNLOCK.test(s[0]);
    for (const r of digitRuns(s[0])) {
      // In an unlock sentence: digits, or two or more number words in a row ("one two"); a lone "one" stays.
      const drop = unlock && (/\d/.test(s[0].slice(r.start, r.end)) || r.words >= 2);
      // Anywhere: the run, or a stretch of it, that is the PIN.
      let pin = !drop && isPin(r.digits);
      if (!drop && !pin && checks.length && r.digits.length > 4)
        for (let len = 4; len <= 8 && !pin; len++) for (let i = 0; i + len <= r.digits.length && !pin; i++) pin = isPin(r.digits.slice(i, i + len));
      if (drop || pin) cuts.push({ start: s.index + r.start, end: s.index + r.end });
    }
  }
  if (!cuts.length) return text;
  let out = '';
  let at = 0;
  for (const c of cuts) {
    out += `${text.slice(at, c.start)}[PIN]`;
    at = c.end;
  }
  return out + text.slice(at);
}

// ---- devices: which chat the next turn goes to ----

/** Minutes of quiet after which a device's next talk starts a new chat (listening.md "new chat minutes", default 30). */
export function gapMinutes(ownerId: string): number {
  try {
    const v = rulesFor(ownerId).settings.newChatMinutes;
    if (typeof v === 'number' && v > 0) return Math.min(v, 60 * 24 * 30);
  } catch {}
  return 30;
}

const deviceRow = (ownerId: string, device: string) =>
  db.prepare('SELECT chat_id, opened, updated_at FROM hivebot_chat_devices WHERE owner_id = ? AND device = ?').get(ownerId, device) as
    | { chat_id: string | null; opened: number; updated_at: number }
    | undefined;

export function setDevice(ownerId: string, device: string, chatId: string | null, opened: boolean) {
  db.prepare(
    `INSERT INTO hivebot_chat_devices (owner_id, device, chat_id, opened, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(owner_id, device) DO UPDATE SET chat_id = excluded.chat_id, opened = excluded.opened, updated_at = excluded.updated_at`,
  ).run(ownerId, device, chatId, opened ? 1 : 0, Date.now());
}

const chatRow = (ownerId: string, id: string) => db.prepare('SELECT * FROM hivebot_chats WHERE id = ? AND owner_id = ? AND deleted_at IS NULL').get(id, ownerId) as Row | undefined;
export const cleanDevice = (v: unknown) => (typeof v === 'string' ? v.slice(0, 80).trim() : '');

/** The chat a device's next turn joins (undefined = a new one): its current chat, while recent or opened by hand, of the same guest kind. */
export function currentChat(ownerId: string, device: string, guest: boolean, now = Date.now()): HiveBotChat | undefined {
  const d = deviceRow(ownerId, device);
  if (!d?.chat_id) return undefined;
  const r = chatRow(ownerId, d.chat_id);
  if (!r || !!r.guest !== guest) return undefined;
  if (!d.opened && now - Number(r.updated_at) >= gapMinutes(ownerId) * 60_000) return undefined;
  return toChat(r);
}

/** The conversation the next turn of a device continues, as chat history (the last 60 messages). */
export function historyFor(ownerId: string, device: string, guest: boolean): { role: 'user' | 'assistant'; content: string }[] {
  const c = currentChat(ownerId, device, guest);
  return c ? messagesOf(c.id, HISTORY_MESSAGES).map((m) => ({ role: m.role, content: m.text })) : [];
}

/** "New chat": the next turn of this device starts a new chat. */
export function startNewChat(ownerId: string, device: string) {
  setDevice(ownerId, device, null, false);
}

// ---- turns ----

const titleOf = (q: string) => {
  const t = q.replace(/\s+/g, ' ').trim();
  if (t.length <= 60) return t;
  const cut = t.slice(0, 60);
  const sp = cut.lastIndexOf(' ');
  return `${sp > 30 ? cut.slice(0, sp) : cut}…`;
};
const clip = (v: unknown, n: number) => (typeof v === 'string' ? v.slice(0, n) : '');
const charOf = (v: unknown) => clip(v, 30).trim().toLowerCase() || undefined;

export interface TurnInput {
  device: string;
  kind: ChatKind;
  character?: string;
  question: string;
  answer: string;
  guest: boolean;
  turnId?: string;
  chatId?: string;
}

/**
 * One question and its answer into the device's chat. The same turnId twice is saved once. With chatId: that chat
 * (another owner's = 404). Without: the device's current chat, else a new one. A guest turn never lands in an owner
 * chat (and an owner turn never in a guest chat): then it starts a new chat.
 */
export function recordChatTurn(ownerId: string, t: TurnInput): { chatId: string; title: string; isNew: boolean } {
  const now = Date.now();
  const device = cleanDevice(t.device) || 'unknown';
  const turnId = clip(t.turnId, 100).trim() || undefined;
  if (turnId) {
    const seen = db
      .prepare('SELECT c.id, c.title, c.guest FROM hivebot_chat_messages m JOIN hivebot_chats c ON c.id = m.chat_id WHERE c.owner_id = ? AND c.deleted_at IS NULL AND m.turn_id = ? LIMIT 1')
      .get(ownerId, turnId) as { id: string; title: string; guest: number } | undefined;
    // A guest never gets to see an owner chat's title.
    if (seen) return { chatId: seen.id, title: t.guest && !seen.guest ? '' : seen.title, isNew: false };
  }
  const question = scrubPin(ownerId, clip(t.question, MAX_TEXT).trim());
  const answer = scrubPin(ownerId, stripMarks(clip(t.answer, MAX_TEXT)).trim());
  const character = charOf(t.character);
  let chat: HiveBotChat | undefined;
  if (t.chatId) {
    const r = chatRow(ownerId, t.chatId);
    if (!r) throw err(404, 'No such HiveBot chat');
    chat = !!r.guest === t.guest ? toChat(r) : undefined;
  } else chat = currentChat(ownerId, device, t.guest, now);
  let isNew = false;
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!chat) {
      isNew = true;
      const id = `hb-${randomBytes(9).toString('base64url')}`;
      db.prepare('INSERT INTO hivebot_chats (id, owner_id, title, kind, device, character, lock, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        id,
        ownerId,
        titleOf(question) || 'HiveBot talk',
        t.kind,
        device,
        character ?? null,
        t.guest ? 'locked' : 'unlocked',
        now,
        now,
      );
      chat = toChat(chatRow(ownerId, id)!);
    }
    const add = db.prepare('INSERT INTO hivebot_chat_messages (chat_id, role, character, text, turn_id, created_at) VALUES (?, ?, ?, ?, ?, ?)');
    if (question) add.run(chat.id, 'user', null, question, turnId ?? null, now);
    if (answer) add.run(chat.id, 'assistant', character ?? null, answer, turnId ?? null, now);
    // R191: talking in an archived chat puts it back in the list.
    db.prepare('UPDATE hivebot_chats SET character = COALESCE(?, character), updated_at = ?, archived_at = NULL WHERE id = ?').run(character ?? null, now, chat.id);
    setDevice(ownerId, device, chat.id, false);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return { chatId: chat.id, title: chat.title, isNew };
}

// ---- reading ----

export function messagesOf(chatId: string, last?: number): HiveBotMessage[] {
  const n = Math.max(1, Math.min(Math.floor(Number(last)) || 10_000, 10_000));
  const rows = db.prepare('SELECT * FROM (SELECT * FROM hivebot_chat_messages WHERE chat_id = ? ORDER BY id DESC LIMIT ?) ORDER BY id').all(chatId, n) as Row[];
  return rows.map(toMessage);
}

/** One chat with its messages (the last `last`), or undefined. */
export function getChat(ownerId: string, id: string, o: { last?: number } = {}): { chat: HiveBotChat; messages: HiveBotMessage[] } | undefined {
  const r = chatRow(ownerId, id);
  if (!r) return undefined;
  return { chat: toChat(r), messages: messagesOf(id, o.last) };
}

const likeOf = (s: string) => `%${s.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

export interface ListOptions {
  q?: string;
  character?: string;
  /** true: guest talks only; false: own talks only; undefined: both. */
  guest?: boolean;
  limit?: number;
  /** updatedAt (ms) of the last chat already shown: the next page. */
  before?: number;
  /** R191: the daily list (default), only the archive, or both. */
  archived?: ArchivedFilter;
  /** Only the chats in the bin. */
  bin?: boolean;
}

/** R191: which chats a list shows: the daily list (default), only the archive, or both. */
export type ArchivedFilter = 'no' | 'only' | 'all';
export const archivedFilterOf = (v: unknown): ArchivedFilter => (v === '1' || v === 'true' || v === 'only' ? 'only' : v === 'all' ? 'all' : 'no');

/** R191: a short piece of text around the first place `q` is in `text` (whitespace folded). */
export function snippetOf(text: string, q: string, around = 60): string | undefined {
  const t = text.replace(/\s+/g, ' ').trim();
  const at = t.toLowerCase().indexOf(q.toLowerCase());
  if (at < 0) return undefined;
  const from = Math.max(0, at - around);
  const to = Math.min(t.length, at + q.length + around);
  return `${from > 0 ? '…' : ''}${t.slice(from, to).trim()}${to < t.length ? '…' : ''}`;
}

const parseJson = (v: unknown): unknown => {
  if (typeof v !== 'string' || !v) return undefined;
  try {
    return JSON.parse(v);
  } catch {
    return undefined;
  }
};
const baseName = (p: unknown) => (typeof p === 'string' ? (p.split(/[\\/]/).pop() ?? '') : '');

/**
 * R191: the names of what an answer made (pictures, 3D models and their files, files, workflows, skills), from its
 * stored events and meta. Never tool logs or errors: only these names are searched, not the raw events.
 */
export function madeNames(events: unknown, meta: unknown): string[] {
  const out = new Set<string>();
  const add = (v: unknown) => {
    if (typeof v === 'string' && v.trim()) out.add(v.trim().slice(0, 200));
  };
  const ev = parseJson(events);
  if (Array.isArray(ev))
    for (const e of ev as Record<string, unknown>[]) {
      if (!e || typeof e !== 'object') continue;
      if (e.type === 'image') {
        add(e.name);
        add(baseName(e.path));
      } else if (e.type === 'model3d' && e.model && typeof e.model === 'object') {
        const m = e.model as { name?: unknown; files?: { path?: unknown }[] };
        add(m.name);
        for (const f of Array.isArray(m.files) ? m.files : []) add(baseName(f?.path));
      } else if (e.type === 'artifact' && e.artifact && typeof e.artifact === 'object') {
        const a = e.artifact as { name?: unknown; path?: unknown };
        add(a.name);
        add(baseName(a.path));
      } else if (e.type === 'workflow' || e.type === 'skill') add(e.name);
    }
  const me = parseJson(meta) as { files?: { name?: unknown; path?: unknown }[]; images?: unknown[] } | undefined;
  if (me && typeof me === 'object') {
    for (const f of Array.isArray(me.files) ? me.files : []) {
      add(f?.name);
      add(baseName(f?.path));
    }
    for (const i of Array.isArray(me.images) ? me.images : []) add(baseName(i));
  }
  return [...out];
}

/** R191: where `q` is in a chat (text first, then what was made, then the title) and a short piece around it. */
function hitOf(r: Row, q: string): { snippet: string; found: 'title' | 'text' | 'made' } | undefined {
  const id = r.id as string;
  const msg = db.prepare("SELECT text FROM hivebot_chat_messages WHERE chat_id = ? AND lower(text) LIKE ? ESCAPE '\\' ORDER BY id LIMIT 1").get(id, likeOf(q)) as { text: string } | undefined;
  const fromText = msg && snippetOf(msg.text, q);
  if (fromText) return { snippet: fromText, found: 'text' };
  const rows = db
    .prepare("SELECT events, meta FROM hivebot_chat_messages WHERE chat_id = ? AND (events LIKE ? ESCAPE '\\' OR meta LIKE ? ESCAPE '\\') ORDER BY id LIMIT 50")
    .all(id, likeOf(q), likeOf(q)) as { events: string | null; meta: string | null }[];
  for (const m of rows) {
    const name = madeNames(m.events, m.meta).find((n) => n.toLowerCase().includes(q.toLowerCase()));
    if (name) return { snippet: `Made: ${name}`, found: 'made' };
  }
  const t = snippetOf(String(r.title ?? ''), q);
  return t ? { snippet: t, found: 'title' } : undefined;
}

/**
 * The owner's HiveBot chats, newest first; the first page starts with the pinned ones. R191: the daily list leaves out
 * archived chats unless `archived` says so; `q` searches titles, message texts and the names of what was made, and
 * each hit gets a short piece of text around the match.
 */
export function listHiveBotChats(ownerId: string, o: ListOptions = {}): { chats: HiveBotChat[]; more: boolean } {
  const limit = Math.max(1, Math.min(Math.floor(Number(o.limit)) || 50, 200));
  const where: string[] = ['c.owner_id = ?'];
  const args: (string | number)[] = [ownerId];
  if (o.guest !== undefined) {
    where.push('c.guest = ?');
    args.push(o.guest ? 1 : 0);
  }
  where.push(o.bin ? 'c.deleted_at IS NOT NULL' : 'c.deleted_at IS NULL');
  const archived = o.bin ? 'all' : (o.archived ?? 'no');
  if (archived === 'no') where.push('c.archived_at IS NULL');
  else if (archived === 'only') where.push('c.archived_at IS NOT NULL');
  const ch = charOf(o.character);
  if (ch) {
    where.push('(c.character = ? OR EXISTS (SELECT 1 FROM hivebot_chat_messages m WHERE m.chat_id = c.id AND m.character = ?))');
    args.push(ch, ch);
  }
  const q = clip(o.q, 200).trim();
  if (q) {
    // events/meta only pick candidates: hitOf keeps a chat only for a text, a title or a made name (never a tool log).
    where.push(
      "(lower(c.title) LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM hivebot_chat_messages m WHERE m.chat_id = c.id AND (lower(m.text) LIKE ? ESCAPE '\\' OR m.events LIKE ? ESCAPE '\\' OR m.meta LIKE ? ESCAPE '\\')))",
    );
    args.push(likeOf(q), likeOf(q), likeOf(q), likeOf(q));
  }
  const sel = `SELECT c.*, (SELECT COUNT(*) FROM hivebot_chat_messages m WHERE m.chat_id = c.id) AS messages FROM hivebot_chats c WHERE ${where.join(' AND ')}`;
  const before = Number(o.before) || 0;
  // Pinned chats lead the first page of the list; the archive alone is simply newest first.
  const pinFirst = archived !== 'only';
  const pinned = pinFirst && !before ? (db.prepare(`${sel} AND c.pinned = 1 ORDER BY c.updated_at DESC LIMIT 100`).all(...args) as Row[]) : [];
  const rest = db
    .prepare(`${sel} ${pinFirst ? 'AND c.pinned = 0' : ''} ${before ? 'AND c.updated_at < ?' : ''} ORDER BY c.updated_at DESC LIMIT ?`)
    .all(...args, ...(before ? [before] : []), limit + 1) as Row[];
  let chats = [...pinned, ...rest.slice(0, limit)].map((r) => ({ r, c: toChat(r) }));
  if (q)
    chats = chats.flatMap((x) => {
      const hit = hitOf(x.r, q);
      return hit ? [{ r: x.r, c: { ...x.c, ...hit } }] : [];
    });
  return { chats: chats.map((x) => x.c), more: rest.length > limit };
}

/**
 * Finds a chat for "open the chat about ...": a word in the title counts three times as much as one in the text.
 * One clear best → that chat; several about equal → up to 3 candidates; nothing → neither.
 */
export function findChat(ownerId: string, query: string, o: { guestOnly?: boolean } = {}): { best?: HiveBotChat; candidates?: HiveBotChat[] } {
  const words = [...new Set(clip(query, 300).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 2))].slice(0, 8);
  if (!words.length) return {};
  const rows = db.prepare(`SELECT * FROM hivebot_chats WHERE owner_id = ? AND deleted_at IS NULL ${o.guestOnly ? 'AND guest = 1' : ''} ORDER BY updated_at DESC LIMIT 1000`).all(ownerId) as Row[];
  const inText = db.prepare("SELECT 1 FROM hivebot_chat_messages WHERE chat_id = ? AND lower(text) LIKE ? ESCAPE '\\' LIMIT 1");
  const scored = rows
    .map((r) => ({ r, score: words.reduce((s, w) => s + (String(r.title).toLowerCase().includes(w) ? 3 : 0) + (inText.get(r.id as string, likeOf(w)) ? 1 : 0), 0) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || Number(b.r.updated_at) - Number(a.r.updated_at));
  if (!scored.length) return {};
  const near = scored.filter((x) => x.score >= scored[0].score * 0.8);
  if (near.length === 1) return { best: toChat(scored[0].r) };
  return { candidates: near.slice(0, 3).map((x) => toChat(x.r)) };
}

/** Opens a chat on a device: it becomes the device's current chat, the next turn goes there however old it is. */
export function openOnDevice(ownerId: string, device: string, chatId: string, last?: number) {
  const got = getChat(ownerId, chatId, { last: last ?? 50 });
  if (!got) return undefined;
  setDevice(ownerId, cleanDevice(device) || 'unknown', chatId, true);
  // R191: opening an archived chat puts it back in the list.
  if (got.chat.archived) {
    setArchived(ownerId, chatId, false);
    const { archived: _a, archivedAt: _b, ...chat } = got.chat;
    return { ...got, chat };
  }
  return got;
}

/** R191: into the archive (true) or back into the list (false). Never deletes anything. */
export function setArchived(ownerId: string, id: string, on: boolean, at = Date.now()): boolean {
  const r = on
    ? db.prepare('UPDATE hivebot_chats SET archived_at = ? WHERE id = ? AND owner_id = ?').run(at, id, ownerId)
    : db.prepare('UPDATE hivebot_chats SET archived_at = NULL WHERE id = ? AND owner_id = ?').run(id, ownerId);
  return r.changes > 0;
}

export function updateChat(ownerId: string, id: string, p: { title?: unknown; pinned?: unknown; archived?: unknown }): HiveBotChat | undefined {
  if (!chatRow(ownerId, id)) return undefined;
  if (typeof p.title === 'string') {
    const t = p.title.replace(/\s+/g, ' ').trim().slice(0, 120);
    if (!t) throw err(400, 'A title cannot be empty');
    db.prepare('UPDATE hivebot_chats SET title = ?, title_set = 1 WHERE id = ?').run(t, id);
  }
  if (typeof p.pinned === 'boolean') db.prepare('UPDATE hivebot_chats SET pinned = ? WHERE id = ?').run(p.pinned ? 1 : 0, id);
  // R191: by hand into the archive or back; pinning a chat puts it back in the list.
  if (p.pinned === true) setArchived(ownerId, id, false);
  else if (typeof p.archived === 'boolean') setArchived(ownerId, id, p.archived);
  return toChat(chatRow(ownerId, id)!);
}

export const ownsHiveBotChat = (ownerId: string, id: string) => !!chatRow(ownerId, id);

/** A delete puts the chat in the bin, with its messages and files; only the owner deletes it for good (chatBin.ts). */
export function deleteChat(ownerId: string, id: string, by = 'the page'): boolean {
  if (!chatRow(ownerId, id)) return false;
  db.prepare('DELETE FROM hivebot_chat_queue WHERE chat_id = ? AND owner_id = ?').run(id, ownerId);
  db.prepare('UPDATE hivebot_chat_devices SET chat_id = NULL, opened = 0 WHERE owner_id = ? AND chat_id = ?').run(ownerId, id);
  const ok = db.prepare('UPDATE hivebot_chats SET deleted_at = ? WHERE id = ? AND owner_id = ?').run(Date.now(), id, ownerId).changes > 0;
  if (ok) logBin(ownerId, 'hivebot', id, 'bin', by);
  return ok;
}

// ---- robots ----

/**
 * A robot counts as locked unless its last heartbeat (every minute) is under 2 minutes old and said it is unlocked:
 * then it may not open, list or read owner chats, and its turns are guest talks. No robot = not decided here.
 */
export function robotLocked(robotId: string | undefined): boolean {
  if (!robotId) return false;
  const r = db.prepare("SELECT locked, last_seen >= datetime('now', '-2 minutes') AS fresh FROM robots WHERE id = ?").get(robotId) as { locked: number | null; fresh: number | null } | undefined;
  return !(r?.fresh && r.locked === 0);
}
