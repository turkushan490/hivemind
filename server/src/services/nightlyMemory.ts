// R58: "Learn about me every night" (Settings → Chat). Once a night (default 02:00, server time) HiveMind reads the
// archived chats and the chats changed since the last run with the R49 Extract-to-memory logic (code first, a free model
// adds only lines that are really in the chat) and saves the facts to the chat memory, without repeats. It runs only
// while no chat is busy, stops as soon as one starts, and asks one model at a time (one run server-wide, one chat at a
// time). Only normal (locked) chats and the normal memory: hidden (unlocked) chats, their archive under the hidden
// memory and the unlocked chat memory are never read or written. A short run log is kept for the settings page.
import { personHere } from './personFirst.js';
import type { Chat } from '@hivemind/shared';
import { getSetting, setSetting, db } from '../db/index.js';
import { archivedParts, listArchived, plainSummary } from './chatArchive.js';
import { addCaught } from './chatMemory.js';
import { externArchives } from './externMemory.js';
import { listChats, listMessages } from './chatStore.js';
import { chatCandidates, type ExtractDeps } from './memoryExtract.js';
import { nightGpuBusy, nightGpuUser } from './nightGpu.js';

export interface NightlyLogEntry {
  /** When the run started (ISO). */
  at: string;
  by: 'night' | 'now';
  /** Chats read. */
  chats: number;
  /** Facts added to the chat memory. */
  facts: number;
  /** Why it stopped early (a chat started), if it did. */
  stopped?: string;
  note?: string;
}

export interface NightlySettings {
  enabled: boolean;
  /** "HH:MM", server time. */
  time: string;
  /** The start of the last run that went through (chats changed after it are read next time). */
  lastRun?: string;
  /** The day (YYYY-MM-DD, server time) the nightly run last went through, so it runs once a day. */
  lastDay?: string;
  log: NightlyLogEntry[];
}

export interface NightlyDeps extends ExtractDeps {
  busy: () => boolean;
  /** R69: after the run, new pieces of memory get their memory-search vectors (when an embedding model is set). */
  index?: () => Promise<unknown>;
}

const KEY = 'chat.nightlyMemory.';
const DEFAULTS: NightlySettings = { enabled: false, time: '02:00', log: [] };
const LOG_KEEP = 20;
const err = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });

export function nightlySettings(userId: string): NightlySettings {
  try {
    const raw = JSON.parse(getSetting(KEY + userId) ?? '{}') as Partial<NightlySettings>;
    return { ...DEFAULTS, ...raw, log: Array.isArray(raw.log) ? raw.log.slice(0, LOG_KEEP) : [] };
  } catch {
    return { ...DEFAULTS, log: [] };
  }
}

const store = (userId: string, s: NightlySettings) => setSetting(KEY + userId, JSON.stringify({ ...s, log: s.log.slice(0, LOG_KEEP) }));

const localDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const localTime = (d: Date) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;

/** Turn it on or off and set the time. Turning it on after today's time waits for tomorrow (no surprise run now). */
export function setNightly(userId: string, patch: { enabled?: unknown; time?: unknown }, now = new Date()): NightlySettings {
  const s = nightlySettings(userId);
  if (patch.time !== undefined) {
    const t = String(patch.time);
    const m = /^(\d{1,2}):(\d{2})$/.exec(t);
    if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw err(400, 'The time must look like 02:00');
    s.time = `${m[1].padStart(2, '0')}:${m[2]}`;
  }
  if (typeof patch.enabled === 'boolean') {
    if (patch.enabled && !s.enabled && localTime(now) >= s.time) s.lastDay = localDay(now);
    s.enabled = patch.enabled;
  }
  store(userId, s);
  return s;
}

/** SQLite ("2026-12-12 08:00:00", UTC) or ISO time → ms. */
const ms = (t: string) => Date.parse(t.includes('T') ? t : `${t.replace(' ', 'T')}Z`) || 0;

let running: string | undefined;
/** The user whose run is going (one run server-wide: one model at a time). */
export const nightlyRunning = () => running;
const MEMORY_RUN = 'the nightly memory run';
nightGpuUser(MEMORY_RUN, () => running !== undefined);

/**
 * One run for one user. The sources: archived normal chats archived after the last run, and normal chats changed after
 * it (all of them the first time). Each chat: busy? stop. Else its candidates (code + model, see chatCandidates), saved
 * (R223: only what the user stated as lasting) through addCaught (dedup against the memory and each other). While the model reads, a chat that starts aborts it.
 */
export async function runNightly(userId: string, deps: NightlyDeps, by: 'night' | 'now' = 'now'): Promise<NightlyLogEntry> {
  if (running) throw err(409, 'A memory run is going already');
  if (deps.busy()) throw err(409, 'A chat is busy: it runs when no chat is');
  running = userId;
  const startedAt = new Date().toISOString();
  const entry: NightlyLogEntry = { at: startedAt, by, chats: 0, facts: 0 };
  try {
    const since = ms(nightlySettings(userId).lastRun ?? '');
    // R335: what programs asked says nothing about the user.
    const fromPrograms = externArchives(userId);
    const archived = listArchived(userId, false).filter((a) => a.lock === 'locked' && !fromPrograms.has(a.path) && ms(a.archivedAt) > since);
    // Chat times are stored to the second: a chat changed in the second the last run started is read again (dedup
    // keeps that harmless) rather than missed.
    const live = listChats(userId).filter((c: Chat) => c.lock === 'locked' && ms(c.updatedAt) >= since - 1000);
    const sources: (() => Parameters<typeof chatCandidates>[0] | undefined)[] = [
      ...archived.map((a) => () => archivedParts(userId, false, a.path)),
      ...live.map((c) => () => {
        const messages = listMessages(userId, c.id);
        if (!messages.some((m) => m.role === 'user')) return undefined;
        return {
          summary: `(summary by a plain extract)\n${plainSummary(c, messages)}`,
          userTexts: messages.filter((m) => m.role === 'user').map((m) => m.text),
          events: messages.filter((m) => m.role === 'assistant').flatMap((m) => m.events ?? []),
        };
      }),
    ];
    for (const read of sources) {
      if (deps.busy()) {
        entry.stopped = 'A chat started, so the run stopped';
        break;
      }
      const parts = read();
      if (!parts) continue;
      // The model part is aborted as soon as a chat starts (checked every second).
      const ctl = new AbortController();
      const watch = setInterval(() => deps.busy() && ctl.abort(), 1000);
      let found: Awaited<ReturnType<typeof chatCandidates>>;
      try {
        found = await chatCandidates(parts, deps.ask, AbortSignal.any([ctl.signal, AbortSignal.timeout(180_000)]), true);
      } finally {
        clearInterval(watch);
      }
      entry.facts += addCaught(userId, 'locked', found).length;
      entry.chats++;
      if (ctl.signal.aborted) {
        entry.stopped = 'A chat started, so the run stopped';
        break;
      }
    }
    if (!deps.ask) entry.note = 'No free model: code alone read the chats.';
    if (!entry.stopped && deps.index)
      try {
        await deps.index();
      } catch {
        /* the search index never fails the run */
      }
    const s = nightlySettings(userId);
    if (!entry.stopped) {
      s.lastRun = startedAt;
      if (by === 'night') s.lastDay = localDay(new Date(ms(startedAt)));
    }
    s.log = [entry, ...s.log];
    store(userId, s);
    return entry;
  } finally {
    running = undefined;
  }
}

/** Every user that turned it on. */
const enabledUsers = () =>
  (db.prepare('SELECT key FROM settings WHERE key LIKE ?').all(`${KEY}%`) as { key: string }[]).map((r) => r.key.slice(KEY.length)).filter((u) => nightlySettings(u).enabled);

/** After a run that a chat stopped, wait this long before trying again that night (R194: five quiet minutes, see personFirst). */
const RETRY_MS = 5 * 60_000;
const stoppedAt = new Map<string, number>();

/** R333: the times ("HH:MM") of everyone who has it on. */
export const nightlyTimes = () => enabledUsers().map((u) => nightlySettings(u).time);

/** One check (every minute): a user whose time has come today and who has not run today goes, if no chat is busy. */
export async function nightlyTick(depsFor: (userId: string) => Promise<NightlyDeps>, now = new Date()): Promise<NightlyLogEntry[]> {
  const out: NightlyLogEntry[] = [];
  for (const userId of enabledUsers()) {
    const s = nightlySettings(userId);
    if (s.lastDay === localDay(now) || localTime(now) < s.time || running) continue;
    if (now.getTime() - (stoppedAt.get(userId) ?? 0) < RETRY_MS) continue;
    const real = await depsFor(userId);
    // R194: at night it also stops for HiveBot and the API, and goes on after five quiet minutes.
    const deps: NightlyDeps = { ...real, busy: () => real.busy() || personHere() };
    if (deps.busy()) continue;
    try {
      const e = await runNightly(userId, deps, 'night');
      if (e.stopped) stoppedAt.set(userId, now.getTime());
      out.push(e);
    } catch {
      /* a chat started or another run is going: next minute */
    }
  }
  return out;
}

let timer: NodeJS.Timeout | undefined;
export function startNightlyMemory() {
  if (timer) return;
  const depsFor = async (userId: string): Promise<NightlyDeps> => {
    const { extractDeps } = await import('../api/chatMemory.js');
    const d = await extractDeps(userId, 'locked');
    const { runningTurns } = await import('../api/chats.js');
    const { memoryEmbedder } = await import('../agent/chatAgentDeps.js');
    const { indexMemory, memorySearchSettings } = await import('./memoryRecall.js');
    // R176: also not while the Model test, the agent test or a training job uses the GPU (nightGpu.ts).
    return { ...d, busy: () => runningTurns() > 0 || !!nightGpuBusy(MEMORY_RUN), ...(memorySearchSettings(userId).model && { index: () => indexMemory(userId, memoryEmbedder(userId)) }) };
  };
  timer = setInterval(() => void nightlyTick(depsFor).catch(() => {}), 60_000);
  timer.unref();
}
