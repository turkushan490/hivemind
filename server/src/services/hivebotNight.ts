// R191: the conversations are the memory. Once a night (inside the night window, at the night GPU class, on a local
// model) HiveMind reads the HiveBot chats of the day and writes what is worth keeping: facts about the owner,
// decisions, wishes, what was made and where it is. Each line names its chat and day. Then the day's chats go to the
// archive (never deleted: search finds them, opening or talking puts them back). A chat not used for N days (default
// 14) is archived in any case. Setting per owner: only make memory (default since R298: the chats stay in the list) /
// make memory, then archive / off.
//
// - Only the owner's own HiveBot chats feed memory, never a guest (locked) talk. A HiveBot chat is always a locked
//   HiveMind chat (hivebotChatStore.agentChatOf), so facts go to the locked chat memory and the normal memory files,
//   never to anything hidden.
// - Existing memories are never changed or removed: facts go into files of their own (new lines only).
// - Per character: memory file characters/<name>/from-chats.md. Shared by all: chat memory hivebot-chats-YYYY-MM.md
//   (the agent of every HiveBot chat sees the chat memory).
// - Only message texts are read (never workflow logs, tool output or errors), plus the names of what was made.
// - Resumes after a restart: memory_upto per chat says what was read; the run is done once its last chat is.
import { personHere } from './personFirst.js';
import { db, getSetting, setSetting } from '../db/index.js';
import { knownLines, readFact, saveFact } from './chatMemory.js';
import { aboutOneResult, looksSecret, ONE_OFF_RULE, saysNoFact } from './memoryCatch.js';
import { grounded } from './memoryExtract.js';
import * as memFiles from './memoryFiles.js';
import { madeNames, setArchived } from './hivebotChats.js';
import { cleanTitle, dayTitle, setTitle, TITLE_RULE } from './hivebotCheck.js';
import { withGpuClass } from './gpuPriority.js';
import { nightGpuBusy, nightGpuUser } from './nightGpu.js';

export type NightMode = 'archive' | 'memory' | 'off';
export const NIGHT_MODES: NightMode[] = ['archive', 'memory', 'off'];

export interface HiveBotNightLog {
  /** When the run started (ISO). */
  at: string;
  by: 'night' | 'now';
  /** Chats read for memory. */
  chats: number;
  /** Lines written to memory. */
  facts: number;
  /** Chats moved to the archive. */
  archived: number;
  stopped?: string;
  note?: string;
}

export interface HiveBotNightSettings {
  mode: NightMode;
  /** A chat not used for this many days goes to the archive in any case. */
  archiveDays: number;
  /** Messages before this moment (ms, a local midnight) have been read. */
  lastCutoff?: number;
  /** The day (YYYY-MM-DD, local) of the last run that went through: once a day. */
  lastDay?: string;
  log: HiveBotNightLog[];
}

export interface HiveBotNightDeps {
  /** A local model; undefined = no memory is made (the archive part still runs). */
  ask?: (prompt: string, signal: AbortSignal) => Promise<string>;
  /** Something else uses the GPU or a chat is answering now: stop. */
  busy: () => boolean;
  /** Work still runs in (or waits for) this chat: it stays in the list. */
  working: (chatId: string) => boolean;
  /** Why there is no model (shown in the log). */
  noModel?: string;
}

const KEY = 'hivebotNight:';
const DEFAULTS: HiveBotNightSettings = { mode: 'memory', archiveDays: 14, log: [] };
const LOG_KEEP = 20;
const DAY = 86_400_000;
const err = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });

export function hiveBotNightSettings(ownerId: string): HiveBotNightSettings {
  try {
    const raw = JSON.parse(getSetting(KEY + ownerId) ?? '{}') as Partial<HiveBotNightSettings>;
    return {
      ...DEFAULTS,
      ...raw,
      mode: NIGHT_MODES.includes(raw.mode as NightMode) ? (raw.mode as NightMode) : 'memory',
      archiveDays: Number(raw.archiveDays) >= 1 ? Math.min(Math.round(Number(raw.archiveDays)), 3650) : 14,
      log: Array.isArray(raw.log) ? raw.log.slice(0, LOG_KEEP) : [],
    };
  } catch {
    return { ...DEFAULTS, log: [] };
  }
}
const store = (ownerId: string, s: HiveBotNightSettings) => setSetting(KEY + ownerId, JSON.stringify({ ...s, log: s.log.slice(0, LOG_KEEP) }));

export function setHiveBotNight(ownerId: string, patch: { mode?: unknown; archiveDays?: unknown }): HiveBotNightSettings {
  const s = hiveBotNightSettings(ownerId);
  if (patch.mode !== undefined) {
    if (!NIGHT_MODES.includes(patch.mode as NightMode)) throw err(400, 'mode is archive, memory or off');
    s.mode = patch.mode as NightMode;
  }
  if (patch.archiveDays !== undefined) {
    const d = Number(patch.archiveDays);
    if (!Number.isFinite(d) || d < 1 || d > 3650) throw err(400, 'archiveDays is a number of days from 1 to 3650');
    s.archiveDays = Math.round(d);
  }
  store(ownerId, s);
  return s;
}

const localDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
const nameOf = (c: string | undefined) => (c ? c.charAt(0).toUpperCase() + c.slice(1) : 'HiveBot');
/** A character name that may be a folder name. */
const CHAR = /^[a-z0-9][a-z0-9-]{0,29}$/;

export const NIGHT_PROMPT = `Below is a talk between the owner and HiveBot characters (each line starts with who spoke). List what is worth keeping for later talks:
facts about the owner, decisions, wishes, plans, and what was made and where it is (file names are given as "made:").
Not: workflow logs, test runs, errors, how a tool worked, passwords, PINs, keys or codes.
${ONE_OFF_RULE}
One per line, in this form, nothing else:
SHARED: … (worth knowing for every character)
OWN <character name>: … (only about the talk with that character)
Short lines in plain words, about the owner in the third person. Only what is really in the talk. If there is nothing, write NONE.`;

type Msg = { id: number; role: string; character: string | null; text: string; status: string | null; events: string | null; meta: string | null; created_at: number };

/** The talk as plain lines with who spoke, plus the names of what was made. Never events, logs or failed answers. */
export function transcriptOf(msgs: Msg[]): string {
  const out: string[] = [];
  for (const m of msgs) {
    if (m.role === 'assistant' && m.status === 'error') continue;
    const text = (m.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 1500);
    const made = m.role === 'assistant' ? madeNames(m.events, m.meta).slice(0, 10) : [];
    if (!text && !made.length) continue;
    const who = m.role === 'user' ? 'Owner' : nameOf(m.character ?? undefined);
    out.push(`${who}: ${text}${made.length ? ` (made: ${made.join(', ')}; in this chat's files)` : ''}`);
  }
  return out.join('\n');
}

export interface NightFacts {
  shared: string[];
  own: Map<string, string[]>;
}

/** The model's lines → facts. Kept only when short, not secret, grounded in the talk and (R223) not about one picture or test; OWN only for a character in it. */
export function parseNightLines(text: string, source: string, characters: Set<string>): NightFacts {
  const out: NightFacts = { shared: [], own: new Map() };
  for (const raw of text.replace(/<think>[\s\S]*?<\/think>/g, '').split('\n')) {
    const m = /^\s*(?:[-*•]|\d+[.)])?\s*\**(SHARED|OWN\s+([A-Za-z][A-Za-z0-9-]{0,29}))\**\s*[:\-–]\s*(.+)$/i.exec(raw);
    if (!m) continue;
    const line = m[3].replace(/\s+/g, ' ').trim().replace(/^["“]|["”]$/g, '');
    if (line.length < 6 || line.length > 240 || /^none\b/i.test(line) || looksSecret(line) || saysNoFact(line) || line.includes('[PIN]') || !grounded(line, source) || aboutOneResult(line)) continue;
    if (!m[2]) {
      out.shared.push(line);
      continue;
    }
    const who = m[2].toLowerCase();
    if (!characters.has(who) || !CHAR.test(who)) continue;
    out.own.set(who, [...(out.own.get(who) ?? []), line]);
  }
  return out;
}

const norm = (t: string) =>
  t
    .replace(/^- \d{4}-\d{2}-\d{2}: /, '')
    .replace(/ \(chat [\w-]+\)$/, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
const lineOf = (fact: string, day: string, chatId: string) => `- ${day}: ${fact} (chat ${chatId})`;

/** Shared facts → the locked chat memory, in files of their own (hivebot-chats-YYYY-MM.md, -2, -3 … when full). */
function saveShared(ownerId: string, facts: string[], day: string, chatId: string): number {
  const seen = new Set(knownLines(ownerId, 'locked').map(norm));
  const fresh = [...new Set(facts)].filter((f) => !seen.has(norm(f)));
  if (!fresh.length) return 0;
  const month = day.slice(0, 7);
  const left = fresh.map((f) => lineOf(f, day, chatId));
  for (let n = 1; n <= 99 && left.length; n++) {
    const file = `hivebot-chats-${month}${n > 1 ? `-${n}` : ''}.md`;
    const old = readFact(ownerId, 'locked', file);
    let body = old?.body ?? '';
    let took = 0;
    // saveFact keeps 4000 characters: never let a file grow past that (the old lines must never be cut).
    while (left.length && body.length + left[0].length + 1 < 3900) {
      body = body ? `${body}\n${left[0]}` : left[0];
      left.shift();
      took++;
    }
    if (!took) continue;
    saveFact(ownerId, 'locked', { name: `HiveBot chats ${month}${n > 1 ? ` (${n})` : ''}`, description: 'What was said in HiveBot chats, each line with its day and chat', body, file });
  }
  return fresh.length - left.length;
}

/** A character's own facts → memory file characters/<name>/from-chats.md (new lines appended, nothing else touched). */
function saveOwn(ownerId: string, character: string, facts: string[], day: string, chatId: string): number {
  if (!CHAR.test(character)) return 0;
  const path = `characters/${character}/from-chats.md`;
  const old = memFiles.read(ownerId, [path])[0]?.content ?? '';
  const seen = new Set(old.split('\n').map(norm).filter(Boolean));
  const fresh = [...new Set(facts)].filter((f) => !seen.has(norm(f)));
  if (!fresh.length) return 0;
  const head = old.trim() ? '' : `# What was said with ${nameOf(character)}\n\nWritten at night from the HiveBot chats. Each line names its day and chat.\n\n`;
  memFiles.write(ownerId, path, `${head}${fresh.map((f) => lineOf(f, day, chatId)).join('\n')}\n`, { mode: 'append', by: 'night' });
  return fresh.length;
}

async function nightTitle(ownerId: string, chatId: string, talk: string, ask: NonNullable<HiveBotNightDeps['ask']>, busy: () => boolean) {
  const r = db.prepare('SELECT title_set, title_from, character, created_at FROM hivebot_chats WHERE id = ?').get(chatId) as { title_set: number; title_from: string | null; character: string | null; created_at: number } | undefined;
  // A title made from a real request says it better than the day.
  if (!r || r.title_set || r.title_from === 'work' || busy()) return;
  const said = await ask(`Below is a talk. Reply with one line only: its subject, ${TITLE_RULE().replace('at most 6 words', 'at most 4 words')}.\n\nThe talk:\n${talk.slice(0, 4000)}`, AbortSignal.timeout(60_000)).catch(() => '');
  const subject = cleanTitle(ownerId, said.replace(/<think>[\s\S]*?<\/think>/g, '').trim());
  if (subject) setTitle(ownerId, chatId, `${dayTitle(r.character, Number(r.created_at))}: ${subject}`, 'night');
}

/** How much of a talk one model call reads. */
const CHUNK = 12_000;
const STOPPED = 'Something else needed the GPU or a chat was answering, so the run stopped';

let running: string | undefined;
export const hiveBotNightRunning = () => running;
const NIGHT_JOB = 'the HiveBot chat memory run';
nightGpuUser(NIGHT_JOB, () => running !== undefined);

/**
 * One run for one owner. Memory (modes archive and memory): the owner's own chats with messages before the last local
 * midnight that were not read yet. Archive (mode archive): those chats once read, and every chat not used for
 * archiveDays; never a pinned chat, a chat with work running, or a chat used after midnight.
 */
export async function runHiveBotNight(ownerId: string, deps: HiveBotNightDeps, by: 'night' | 'now' = 'now', now = new Date()): Promise<HiveBotNightLog> {
  if (running) throw err(409, 'A HiveBot chat memory run is going already');
  const s = hiveBotNightSettings(ownerId);
  const entry: HiveBotNightLog = { at: now.toISOString(), by, chats: 0, facts: 0, archived: 0 };
  if (s.mode === 'off') return { ...entry, note: 'Off in the settings' };
  running = ownerId;
  try {
    const cutoff = startOfDay(now);
    // The first run reads the last day only (not every old chat); later runs go on from where the last one ended.
    const from = Math.min(s.lastCutoff ?? cutoff - DAY, cutoff - DAY);
    const chats = db
      .prepare(
        `SELECT c.id, c.memory_upto FROM hivebot_chats c WHERE c.owner_id = ? AND c.deleted_at IS NULL AND c.guest = 0
         AND EXISTS (SELECT 1 FROM hivebot_chat_messages m WHERE m.chat_id = c.id AND m.id > c.memory_upto AND m.created_at >= ? AND m.created_at < ?)
         ORDER BY c.updated_at`,
      )
      .all(ownerId, from, cutoff) as { id: string; memory_upto: number }[];
    const read = db.prepare(
      "SELECT id, role, character, text, status, events, meta, created_at FROM hivebot_chat_messages WHERE chat_id = ? AND id > ? AND created_at >= ? AND created_at < ? AND (status IS NULL OR status <> 'running') ORDER BY id",
    );
    const done = db.prepare('UPDATE hivebot_chats SET memory_upto = ? WHERE id = ? AND memory_upto < ?');
    const dayChats = new Set<string>();
    for (const c of chats) {
      if (deps.busy()) {
        entry.stopped = STOPPED;
        break;
      }
      const msgs = read.all(c.id, c.memory_upto, from, cutoff) as Msg[];
      const upTo = Math.max(Number(c.memory_upto), ...msgs.map((m) => Number(m.id)));
      if (deps.ask && msgs.length) {
        const characters = new Set(msgs.map((m) => m.character).filter((x): x is string => !!x));
        const transcript = transcriptOf(msgs);
        const day = localDay(new Date(Number(msgs[msgs.length - 1].created_at)));
        let stopped = false;
        for (let at = 0; at < transcript.length && at < CHUNK * 3; at += CHUNK) {
          const part = transcript.slice(at, at + CHUNK);
          const ctl = new AbortController();
          const watch = setInterval(() => deps.busy() && ctl.abort(), 1000);
          let text = '';
          try {
            text = await deps.ask(`${NIGHT_PROMPT}\n\nThe talk (${day}):\n${part}`, AbortSignal.any([ctl.signal, AbortSignal.timeout(180_000)]));
          } catch {
            /* a model that fails or is stopped writes nothing */
          } finally {
            clearInterval(watch);
          }
          if (ctl.signal.aborted) {
            stopped = true;
            break;
          }
          const facts = parseNightLines(text, part, characters);
          entry.facts += saveShared(ownerId, facts.shared, day, c.id);
          for (const [who, lines] of facts.own) entry.facts += saveOwn(ownerId, who, lines, day, c.id);
        }
        if (stopped) {
          // This chat is read again next time (lines saved so far are not written twice: they are deduplicated).
          entry.stopped = STOPPED;
          break;
        }
        entry.chats++;
      }
      done.run(upTo, c.id, upTo);
      // R302: with the memory of the day the title is made again ("Vision, 28 December: rain and football"), never the owner's own.
      if (deps.ask && msgs.length) await nightTitle(ownerId, c.id, transcriptOf(msgs), deps.ask, deps.busy);
      dayChats.add(c.id);
    }
    if (!deps.ask && chats.length) entry.note = deps.noModel ?? 'No local model: no memory was made.';
    if (s.mode === 'archive') {
      const old = now.getTime() - s.archiveDays * DAY;
      const candidates = db
        .prepare('SELECT id, guest, updated_at FROM hivebot_chats WHERE owner_id = ? AND deleted_at IS NULL AND archived_at IS NULL AND pinned = 0 AND updated_at < ?')
        .all(ownerId, cutoff) as { id: string; guest: number; updated_at: number }[];
      const unread = db.prepare('SELECT 1 FROM hivebot_chat_messages m JOIN hivebot_chats c ON c.id = m.chat_id WHERE c.id = ? AND m.id > c.memory_upto AND m.created_at < ? LIMIT 1');
      for (const c of candidates) {
        // A chat of the day goes once its memory is made (a guest talk makes none); any chat goes after archiveDays.
        const ofTheDay = Number(c.updated_at) >= from && (c.guest ? true : dayChats.has(c.id) || (!entry.stopped && !unread.get(c.id, cutoff)));
        if (!ofTheDay && Number(c.updated_at) >= old) continue;
        if (deps.working(c.id)) continue;
        if (setArchived(ownerId, c.id, true, now.getTime())) entry.archived++;
      }
    }
    const next = hiveBotNightSettings(ownerId);
    if (!entry.stopped) {
      next.lastCutoff = Math.max(next.lastCutoff ?? 0, cutoff);
      next.lastDay = localDay(now);
    }
    next.log = [entry, ...next.log];
    store(ownerId, next);
    return entry;
  } finally {
    running = undefined;
  }
}

/** One check: inside the night window, once a day per owner, when nothing else is busy. Each run is night GPU work. */
export async function hiveBotNightTick(depsFor: (ownerId: string) => Promise<HiveBotNightDeps>, inWindow: boolean, now = new Date()): Promise<HiveBotNightLog[]> {
  if (!inWindow || running) return [];
  const out: HiveBotNightLog[] = [];
  const owners = (db.prepare('SELECT DISTINCT owner_id FROM hivebot_chats').all() as { owner_id: string }[]).map((r) => r.owner_id);
  for (const ownerId of owners) {
    const s = hiveBotNightSettings(ownerId);
    if (s.mode === 'off' || s.lastDay === localDay(now)) continue;
    const real = await depsFor(ownerId);
    // R194: stops for any chat, and goes on after five quiet minutes.
    const deps: HiveBotNightDeps = { ...real, busy: () => real.busy() || personHere() };
    if (deps.busy()) continue;
    try {
      out.push(await withGpuClass('night', () => runHiveBotNight(ownerId, deps, 'night', now), NIGHT_JOB));
    } catch {
      /* another run is going: next tick */
    }
  }
  return out;
}

/** The real deps: the owner's planner model when it is local, the busy checks of chats, HiveBot turns and night jobs. */
export async function hiveBotNightDeps(ownerId: string): Promise<HiveBotNightDeps> {
  const { runningTurns } = await import('../api/chats.js');
  const { workRunning } = await import('./workTracker.js');
  const { hivebotTurnRunning } = await import('./hivebotTurn.js');
  const queued = db.prepare('SELECT 1 FROM hivebot_chat_queue WHERE chat_id = ? LIMIT 1');
  const base: HiveBotNightDeps = {
    busy: () => runningTurns() > 0 || workRunning().hivebot > 0 || !!nightGpuBusy(NIGHT_JOB),
    working: (chatId) => hivebotTurnRunning(chatId) || !!queued.get(chatId),
  };
  try {
    const { defaultChatDeps } = await import('../agent/chatAgentDeps.js');
    const { modelIsLocal } = await import('../agent/crossChatTools.js');
    const deps = defaultChatDeps();
    const model = (await deps.settings(ownerId)).planner?.locked;
    if (!model) return { ...base, noModel: 'No planner model is set (Settings → Chat): no memory was made.' };
    if (!(await modelIsLocal(ownerId, model))) return { ...base, noModel: `${model} is not a local model: no memory was made (HiveBot chats stay in the house).` };
    return {
      ...base,
      ask: async (prompt, signal) => {
        let out = '';
        for await (const c of deps.stream(ownerId, model, { model, think: false, temperature: 0.1, maxTokens: 1200, messages: [{ role: 'user', content: prompt }] }, signal)) if (c.type === 'token') out += c.text;
        return out;
      },
    };
  } catch {
    return { ...base, noModel: 'The model settings could not be read: no memory was made.' };
  }
}

let timer: NodeJS.Timeout | undefined;
export function startHiveBotNight() {
  if (timer) return;
  timer = setInterval(() => {
    void (async () => {
      const { inNightWindow } = await import('./nightWork.js');
      await hiveBotNightTick(hiveBotNightDeps, inNightWindow());
    })().catch(() => {});
  }, 5 * 60_000);
  timer.unref();
}
