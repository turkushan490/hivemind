// H30 + H32: every place that talks to HiveBot (the robot, a browser tab, a phone) is its own session: who answered
// last, when, the last 12 turns, locked or not. With character "auto" HiveMind decides who answers, from the rules
// (names.md, listening.md) and the session, exactly the same for the robot and the browser.
import type { HiveBotRules } from './hivebotRules.js';
import { db } from '../db/index.js';
import { historyFor, recordChatTurn, robotLocked, scrubPin, startNewChat } from './hivebotChats.js';

export interface Turn {
  role: 'user' | 'assistant';
  content: string;
}

export interface Session {
  id: string;
  ownerId: string;
  /** "robot" or "browser". */
  kind: 'robot' | 'browser';
  who: string;
  character?: string;
  lastAnswerAt: number;
  /** Follow-ups without a name in a row. */
  followUps: number;
  history: Turn[];
  locked: boolean;
  lastUsed: number;
  lastQuestion?: string;
  /** The robot this session is (its token), not stored: a robot that says it is locked talks as a guest. */
  robotId?: string;
}

const sessions = new Map<string, Session>();
// Conversations are kept for a week now (was 24 h), and survive a restart (stored in SQLite). The last 60 turns stay.
const KEEP_MS = 7 * 24 * 3600_000;
const MAX_TURNS = 60;
const key = (ownerId: string, id: string) => `${ownerId}\u0000${id}`;

const rowToSession = (r: Record<string, unknown>): Session => ({
  id: r.id as string,
  ownerId: r.owner_id as string,
  kind: (r.kind as 'robot' | 'browser') ?? 'browser',
  who: (r.who as string) ?? '',
  character: (r.character as string) || undefined,
  lastAnswerAt: Number(r.last_answer_at) || 0,
  followUps: Number(r.follow_ups) || 0,
  history: (() => {
    try {
      return JSON.parse((r.history as string) || '[]') as Turn[];
    } catch {
      return [];
    }
  })(),
  locked: !!r.locked,
  lastUsed: Number(r.last_used) || 0,
  lastQuestion: (r.last_question as string) || undefined,
});

/** Store the session so a restart (or a browser reopening) keeps the conversation. Never throws. */
function save(s: Session): void {
  try {
    db.prepare(
      `INSERT INTO hivebot_sessions (owner_id, id, kind, who, character, last_answer_at, follow_ups, history, locked, last_used, last_question)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(owner_id, id) DO UPDATE SET kind = excluded.kind, who = excluded.who, character = excluded.character,
         last_answer_at = excluded.last_answer_at, follow_ups = excluded.follow_ups, history = excluded.history,
         locked = excluded.locked, last_used = excluded.last_used, last_question = excluded.last_question`,
    ).run(s.ownerId, s.id, s.kind, s.who, s.character ?? null, s.lastAnswerAt, s.followUps, JSON.stringify(s.history.slice(-MAX_TURNS)), s.locked ? 1 : 0, s.lastUsed, s.lastQuestion ?? null);
  } catch {}
}

/** The session (from memory, else the database, else new); quiet ones (a week) are dropped on the way. */
export function sessionFor(ownerId: string, id: string, o: { kind: 'robot' | 'browser'; who: string; locked?: boolean; robotId?: string }): Session {
  const now = Date.now();
  for (const [k, s] of sessions) if (now - s.lastUsed > KEEP_MS) sessions.delete(k);
  let s = sessions.get(key(ownerId, id));
  if (!s) {
    // Bring it back from the database, so a conversation continues after a restart or when the tab is reopened.
    const row = db.prepare('SELECT * FROM hivebot_sessions WHERE owner_id = ? AND id = ?').get(ownerId, id) as Record<string, unknown> | undefined;
    s = row ? rowToSession(row) : { id, ownerId, kind: o.kind, who: o.who, lastAnswerAt: 0, followUps: 0, history: [], locked: !!o.locked, lastUsed: now };
    sessions.set(key(ownerId, id), s);
  }
  if (o.locked !== undefined) s.locked = o.locked;
  if (o.robotId) s.robotId = o.robotId;
  s.lastUsed = now;
  save(s);
  return s;
}

/** A guest talk: the session is locked, or it is a robot whose last heartbeat said it is locked (R173). */
export const sessionGuest = (s: Session) => s.locked || robotLocked(s.robotId);

/**
 * Remembers a question and its answer. R173: the conversation is written into the device's HiveBot chat
 * (services/hivebotChats.ts, a PIN taken out), which also gives it back as history (sessionHistory); the session
 * keeps only who answered and when.
 */
export function recordTurn(s: Session, character: string | undefined, question: string, answer: string) {
  s.character = character ?? s.character;
  s.lastAnswerAt = Date.now();
  s.lastQuestion = scrubPin(s.ownerId, question);
  save(s);
  try {
    if (question.trim() && answer.trim())
      recordChatTurn(s.ownerId, { device: s.id, kind: s.kind, character, question, answer, guest: sessionGuest(s) });
  } catch {
    /* saving the chat never breaks an answer */
  }
}

/** The conversation the session's next turn continues (its HiveBot chat; empty after "new chat" or a long pause). */
export const sessionHistory = (s: Session): Turn[] => historyFor(s.ownerId, s.id, sessionGuest(s));

/** Clears a session's conversation (keeps the row) — "new conversation" / "forget this". */
export function clearSession(ownerId: string, id: string): boolean {
  // R173: the next turn starts a new HiveBot chat (the old one is kept until deleted).
  startNewChat(ownerId, id);
  const s = sessions.get(key(ownerId, id));
  if (s) {
    s.history = [];
    s.character = undefined;
    s.followUps = 0;
    save(s);
  } else {
    db.prepare("UPDATE hivebot_sessions SET history = '[]', character = NULL, follow_ups = 0 WHERE owner_id = ? AND id = ?").run(ownerId, id);
  }
  return true;
}

export function listSessions(ownerId: string): Omit<Session, 'history' | 'ownerId'>[] {
  const rows = db.prepare('SELECT * FROM hivebot_sessions WHERE owner_id = ? AND last_used > ? ORDER BY last_used DESC').all(ownerId, Date.now() - KEEP_MS) as Record<string, unknown>[];
  return rows.map((r) => {
    const { history: _h, ownerId: _o, ...rest } = rowToSession(r);
    return rest;
  });
}

export function stopSession(ownerId: string, id: string): boolean {
  sessions.delete(key(ownerId, id));
  return db.prepare('DELETE FROM hivebot_sessions WHERE owner_id = ? AND id = ?').run(ownerId, id).changes > 0;
}

/** Words of a sentence, lower case, without punctuation. */
const words = (t: string) =>
  t
    .toLowerCase()
    .replace(/[^\p{L}\p{N}'\s-]+/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);

export interface Pick {
  skip?: 'noise' | 'tv';
  character?: string;
  /** The question without the name (and "hey", "okay" in front of it). */
  question: string;
  /** A name was said (else a follow-up or the default character). */
  named?: boolean;
  /** "weather" / "web" from the kind-of-question words. */
  need?: string;
  /** An answer without running the workflow ("Friday only works on the robot"). */
  answer?: string;
}

/** The character a word names, from the names list and the word starts. */
function nameOf(word: string, rules: HiveBotRules): string | undefined {
  const w = word.replace(/['’]s$/, '');
  if (rules.names[w]) return rules.names[w];
  for (const p of rules.prefixes) if (w.length >= p.min && w.length <= p.max && p.starts.some((s) => w.startsWith(s))) return p.character;
  return undefined;
}

/**
 * Who answers (H32): noise and TV are skipped, a name in the first 5 words picks that character (the name and the
 * words before it are cut off), no name goes to whoever answered within the follow-up window, else the default.
 */
export function pickCharacter(s: Session, text: string, rules: HiveBotRules, o: { robot: boolean; now?: number }): Pick {
  const now = o.now ?? Date.now();
  const set = rules.settings;
  const num = (k: string, d: number) => (typeof set[k] === 'number' ? (set[k] as number) : d);
  // Sound descriptions ([music], (laughs), *beep*) are not words.
  const clean = text.replace(/\[[^\]]*\]|\([^)]*\)|\*[^*]*\*/g, ' ').replace(/\s+/g, ' ').trim();
  const ws = words(clean);
  const plain = ws.join(' ');
  if (!ws.length || rules.noise.includes(plain) || (ws.length === 1 && !rules.oneWord.includes(ws[0]) && !/^\d+$/.test(ws[0]) && !nameOf(ws[0], rules))) {
    return { skip: 'noise', question: clean };
  }
  let character: string | undefined;
  let question = clean;
  let named = false;
  for (let i = 0; i < Math.min(5, ws.length); i++) {
    const c = nameOf(ws[i], rules);
    if (!c) continue;
    character = c;
    named = true;
    // Cut the name and what came before it ("hey", "okay") from the question, keeping the original wording.
    const rx = new RegExp(`^(?:\\S+\\s+){${i}}\\S*?${ws[i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&').slice(0, 3)}\\S*[\\s,.!?:;]*`, 'iu');
    question = clean.replace(rx, '').trim() || clean;
    break;
  }
  if (!named) {
    const within = s.character && now - s.lastAnswerAt < num('followUpSeconds', 60) * 1000;
    // A long sentence without a name is the TV or a video.
    if (ws.length >= num('tvWords', 60)) return { skip: 'tv', question: clean };
    if (set.nameMode === 'on' || set.nameMode === 'true') {
      if (!within || ws.length > num('followUpWords', 25) || s.followUps >= num('followUpRuns', 2)) return { skip: 'tv', question: clean };
    }
    character = within ? s.character : String(set.defaultCharacter ?? 'vision');
    s.followUps = within ? s.followUps + 1 : 0;
  } else {
    // Switching character keeps the conversation now (owner, 2026-11-30: "it forgets everything we talked about
    // before, and if I change prompt"): a new character sees what was said, so context carries across agents.
    s.followUps = 0;
  }
  if (character === 'friday' && !o.robot) return { character, question, named, answer: 'Friday only works on the robot.' };
  // The kind of question: weather (Jev has a weather branch; the others look it up on the web) or web.
  const lower = ` ${question.toLowerCase()} `;
  let need: string | undefined;
  if ((rules.kinds.weather ?? []).some((k) => lower.includes(` ${k} `) || lower.includes(` ${k}?`))) need = character === 'jev' ? 'weather' : 'web';
  else if ((rules.kinds.web ?? []).some((k) => lower.includes(` ${k}`))) need = 'web';
  return { character, question, named, ...(need && { need }) };
}
