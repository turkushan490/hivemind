// R294: what a chat planned for later: reminders, tasks (once or repeating) and "wake me up" of a chat's own work. One
// stored list, so a restart loses nothing. The workflow scheduler's minute ticker (schedules.ts) starts what is due. A
// task runs as an ordinary turn of its own chat, one at a time, and waits while a chat is being answered.
import { SCHEDULE_DAYS, type ScheduleDay } from '@hivemind/shared';
import type { User } from '../api/auth.js';
import { hhmm, minutesOf, now, validTime } from '../clock.js';
import { newId } from '../crypto.js';
import { db } from '../db/index.js';
import { logError } from '../errors.js';
import { personWorking } from './personFirst.js';
import { isUnlocked } from './unlock.js';

export type PlanKind = 'remind' | 'task' | 'wake' | 'wait';
export interface Plan {
  id: string;
  ownerId: string;
  chatId: string;
  /** Made in an unlocked chat: its text only shows while unlock mode is on, and it only runs then. */
  hidden: boolean;
  kind: PlanKind;
  text: string;
  /** When it is due (ms); undefined: done, or off. */
  nextAt?: number;
  /** Repeating: at this time on these days, or every so many minutes. */
  time?: string;
  days: ScheduleDay[];
  everyMin?: number;
  enabled: boolean;
  lastRunAt?: number;
  lastResult?: string;
  data?: Record<string, unknown>;
}
interface Row {
  id: string;
  owner_id: string;
  chat_id: string;
  hidden: number;
  kind: PlanKind;
  text: string;
  next_at: number | null;
  time: string | null;
  days: string;
  every_min: number | null;
  enabled: number;
  last_run_at: number | null;
  last_result: string | null;
  data: string | null;
}
const toPlan = (r: Row): Plan => ({
  id: r.id,
  ownerId: r.owner_id,
  chatId: r.chat_id,
  hidden: !!r.hidden,
  kind: r.kind,
  text: r.text,
  ...(r.next_at !== null && { nextAt: r.next_at }),
  ...(r.time && { time: r.time }),
  days: r.days.split(',').filter(Boolean) as ScheduleDay[],
  ...(r.every_min && { everyMin: r.every_min }),
  enabled: !!r.enabled,
  ...(r.last_run_at && { lastRunAt: r.last_run_at }),
  ...(r.last_result && { lastResult: r.last_result }),
  ...(r.data && { data: JSON.parse(r.data) as Record<string, unknown> }),
});

export const MAX_PLANS = 50;
/** A repeating plan missed by more than this (HiveMind was off) waits for its next time. */
const LATE_MS = 60 * 60_000;
const fail = (message: string, statusCode = 400) => Object.assign(new Error(message), { statusCode });

// ---- when ------------------------------------------------------------------------------------------------------------
const stamp = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${hhmm(d)}`;
const DAY_NAMES: Record<ScheduleDay, string> = { mon: 'Monday', tue: 'Tuesday', wed: 'Wednesday', thu: 'Thursday', fri: 'Friday', sat: 'Saturday', sun: 'Sunday' };
const dayOf = (d: Date) => SCHEDULE_DAYS[(d.getDay() + 6) % 7];
export const sayMoment = (ms: number) => `${DAY_NAMES[dayOf(new Date(ms))]} ${stamp(new Date(ms))}`;

/** "2027-01-04 09:00", "04-01-2027 9:00", "09:00" (its next one), "tomorrow 09:00", or minutes from now. Local time. */
export function momentOf(a: { at?: unknown; in_minutes?: unknown }, from = now()): Date {
  const mins = a.in_minutes === undefined || a.in_minutes === null || a.in_minutes === '' ? undefined : Number(a.in_minutes);
  if (mins !== undefined) {
    if (!Number.isFinite(mins) || mins < 1 || mins > 366 * 1440) throw fail('in_minutes goes from 1 to 527040 (a year)');
    return new Date(from.getTime() + Math.round(mins) * 60_000);
  }
  const s = String(a.at ?? '').trim().toLowerCase().replace(/(\d)t(\d)/, '$1 $2');
  const how = `Write at as "YYYY-MM-DD HH:MM" (local time; it is now ${stamp(from)}), or give in_minutes`;
  if (!s) throw fail(`When? ${how}`);
  const m = /^(?:(\d{4})-(\d{1,2})-(\d{1,2})|(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})|(today|tomorrow))?\s*(?:(\d{1,2}):(\d{2})(?::\d{2})?)?$/.exec(s);
  if (!m) throw fail(`"${s}" is no moment I can read. ${how}`);
  const [h, min] = m[8] === undefined ? [9, 0] : [Number(m[8]), Number(m[9])];
  if (h > 23 || min > 59) throw fail(`"${s}" is no real time. ${how}`);
  const [y, mo, d] = m[1] ? [+m[1], +m[2], +m[3]] : m[4] ? [+m[6], +m[5], +m[4]] : [from.getFullYear(), from.getMonth() + 1, from.getDate() + (m[7] === 'tomorrow' ? 1 : 0)];
  const at = new Date(y, mo - 1, d, h, min);
  if ((m[1] || m[4]) && (at.getMonth() !== mo - 1 || at.getDate() !== d)) throw fail(`"${s}" is no real date. ${how}`);
  // Only a time that is over today means tomorrow.
  if (!m[1] && !m[4] && !m[7] && at <= from) at.setDate(at.getDate() + 1);
  if (at <= from) throw fail(`${stamp(at)} is over. ${how}`);
  if (at.getTime() - from.getTime() > 5 * 366 * 86_400_000) throw fail('That is more than 5 years away');
  return at;
}

export function daysOf(v: unknown): ScheduleDay[] {
  const list = (Array.isArray(v) ? v : String(v ?? '').split(/[,\s]+/)).map((x) => String(x).trim().toLowerCase()).filter(Boolean);
  if (list.some((d) => d === 'every' || d === 'daily' || d === 'all')) return [...SCHEDULE_DAYS];
  const bad = list.find((d) => !SCHEDULE_DAYS.includes(d.slice(0, 3) as ScheduleDay));
  if (bad) throw fail(`"${bad}" is no day: use ${SCHEDULE_DAYS.join(', ')}`);
  return SCHEDULE_DAYS.filter((d) => list.some((x) => x.startsWith(d)));
}

/** The next time after `from`; undefined for a plan that is done once. */
export function nextAfter(p: Pick<Plan, 'time' | 'days' | 'everyMin' | 'nextAt'>, from: Date): number | undefined {
  if (p.everyMin) {
    const step = p.everyMin * 60_000;
    const first = p.nextAt ?? from.getTime();
    return first > from.getTime() ? first : first + (Math.floor((from.getTime() - first) / step) + 1) * step;
  }
  if (!p.time || !p.days.length) return undefined;
  const min = minutesOf(p.time);
  for (let i = 0; i <= 7; i++) {
    const d = new Date(from.getFullYear(), from.getMonth(), from.getDate() + i, Math.floor(min / 60), min % 60);
    if (d > from && p.days.includes(dayOf(d))) return d.getTime();
  }
  return undefined;
}

/** "every day at 09:00", "Monday, Thursday at 09:00", "every 30 minutes", "once". */
export const sayRepeat = (p: Pick<Plan, 'time' | 'days' | 'everyMin'>) =>
  p.everyMin ? `every ${p.everyMin} minutes` : p.time && p.days.length ? `${p.days.length === 7 ? 'every day' : p.days.map((d) => DAY_NAMES[d]).join(', ')} at ${p.time}` : 'once';

// ---- the list --------------------------------------------------------------------------------------------------------
export interface When {
  at?: unknown;
  in_minutes?: unknown;
  days?: unknown;
  every_minutes?: unknown;
}
const has = (v: unknown) => v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && !v.length);

/** The moment and the repeat a tool or page asked for. */
export function whenOf(a: When, from = now()): { nextAt: number; time?: string; days: ScheduleDay[]; everyMin?: number } {
  if (has(a.days) && has(a.every_minutes)) throw fail('Give days or every_minutes, not both');
  if (has(a.every_minutes)) {
    const everyMin = Math.round(Number(a.every_minutes));
    if (!Number.isFinite(everyMin) || everyMin < 15 || everyMin > 10_080) throw fail('every_minutes goes from 15 to 10080 (a week)');
    return { nextAt: has(a.at) || has(a.in_minutes) ? momentOf(a, from).getTime() : from.getTime() + everyMin * 60_000, days: [], everyMin };
  }
  const days = has(a.days) ? daysOf(a.days) : [];
  if (!days.length) return { nextAt: momentOf(a, from).getTime(), days: [] };
  const only = /^\s*(\d{1,2}):(\d{2})\s*$/.exec(String(a.at ?? ''));
  const time = only ? `${only[1].padStart(2, '0')}:${only[2]}` : hhmm(momentOf(a, from));
  if (!validTime(time)) throw fail(`"${time}" is no real time: write HH:MM`);
  // A first date that is given counts: "every Monday from 1 March".
  const start = only ? from : new Date(momentOf(a, from).getTime() - 60_000);
  return { nextAt: nextAfter({ time, days }, start)!, time, days };
}

export function addPlan(o: { ownerId: string; chatId: string; hidden: boolean; kind: PlanKind; text: string; when: ReturnType<typeof whenOf>; data?: Record<string, unknown> }): Plan {
  const text = o.text.trim().slice(0, 4000);
  if (!text) throw fail('Say what it is about');
  const open = (db.prepare('SELECT COUNT(*) AS n FROM chat_plans WHERE owner_id = ? AND enabled = 1').get(o.ownerId) as { n: number }).n;
  if (open >= MAX_PLANS) throw fail(`There are ${MAX_PLANS} planned things already: take one away first`);
  const id = newId();
  db.prepare('INSERT INTO chat_plans (id, owner_id, chat_id, hidden, kind, text, next_at, time, days, every_min, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(id, o.ownerId, o.chatId, o.hidden ? 1 : 0, o.kind, text, o.when.nextAt, o.when.time ?? null, o.when.days.join(','), o.when.everyMin ?? null, o.data ? JSON.stringify(o.data) : null);
  return getPlan(o.ownerId, id)!;
}
export function getPlan(ownerId: string, id: string): Plan | undefined {
  const r = db.prepare('SELECT * FROM chat_plans WHERE owner_id = ? AND id = ?').get(ownerId, id) as Row | undefined;
  return r && toPlan(r);
}
/** What still comes (also what is switched off and repeats), and what was done in the last week. */
export function listPlans(ownerId: string, hidden: boolean, t = now()): Plan[] {
  return (db.prepare('SELECT * FROM chat_plans WHERE owner_id = ? AND hidden = ? AND (next_at IS NOT NULL OR last_run_at > ?) ORDER BY next_at IS NULL, next_at').all(ownerId, hidden ? 1 : 0, t.getTime() - 7 * 86_400_000) as unknown as Row[]).map(toPlan);
}
export function changePlan(ownerId: string, id: string, c: { text?: string; when?: ReturnType<typeof whenOf>; enabled?: boolean; runNow?: boolean }, t = now()): Plan {
  const p = getPlan(ownerId, id);
  if (!p) throw fail('There is no such plan', 404);
  if (c.text !== undefined) db.prepare('UPDATE chat_plans SET text = ? WHERE id = ?').run(c.text.trim().slice(0, 4000) || p.text, id);
  if (c.when) db.prepare('UPDATE chat_plans SET next_at = ?, time = ?, days = ?, every_min = ?, enabled = 1 WHERE id = ?').run(c.when.nextAt, c.when.time ?? null, c.when.days.join(','), c.when.everyMin ?? null, id);
  if (c.enabled !== undefined) {
    const next = p.nextAt !== undefined && p.nextAt > t.getTime() ? p.nextAt : nextAfter(p, t);
    if (c.enabled && !c.when && next === undefined) throw fail('It was planned once and that moment is over: give a new time');
    db.prepare('UPDATE chat_plans SET enabled = ?, next_at = ? WHERE id = ?').run(c.enabled ? 1 : 0, c.when?.nextAt ?? next ?? p.nextAt ?? null, id);
  }
  if (c.runNow) db.prepare('UPDATE chat_plans SET next_at = ?, enabled = 1 WHERE id = ?').run(t.getTime(), id);
  return getPlan(ownerId, id)!;
}
export const deletePlan = (ownerId: string, id: string) => db.prepare('DELETE FROM chat_plans WHERE owner_id = ? AND id = ?').run(ownerId, id).changes > 0;

// ---- notices: what the owner's page shows ------------------------------------------------------------------------------
export interface ChatNotice {
  id: string;
  chatId?: string;
  text: string;
  at: number;
}
export function addNotice(o: { ownerId: string; chatId: string; hidden: boolean; text: string }): void {
  db.prepare('INSERT INTO chat_notices (id, owner_id, chat_id, hidden, text, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(newId(), o.ownerId, o.chatId, o.hidden ? 1 : 0, o.text.trim().slice(0, 600), now().getTime());
  // Read ones go after a month; the page never shows them again.
  db.prepare('DELETE FROM chat_notices WHERE owner_id = ? AND seen = 1 AND created_at < ?').run(o.ownerId, now().getTime() - 30 * 86_400_000);
}
/** The unread ones. One from an unlocked chat says only that it is there, until unlock mode is on. */
export function openNotices(user: Pick<User, 'id' | 'role'>): ChatNotice[] {
  const open = isUnlocked(user as User);
  return (db.prepare('SELECT * FROM chat_notices WHERE owner_id = ? AND seen = 0 ORDER BY created_at LIMIT 50').all(user.id) as unknown as { id: string; chat_id: string; hidden: number; text: string; created_at: number }[]).map((r) =>
    r.hidden && !open ? { id: r.id, text: 'A message from a hidden chat. Unlock to read it.', at: r.created_at } : { id: r.id, chatId: r.chat_id, text: r.text, at: r.created_at },
  );
}
export const markNoticeSeen = (ownerId: string, id: string) => db.prepare('UPDATE chat_notices SET seen = 1 WHERE owner_id = ? AND id = ?').run(ownerId, id).changes > 0;

// ---- who started the turn that runs in a chat ----------------------------------------------------------------------------
/** owner: a message (or auto-continue) of the owner. planned: a task from this list. guest: a shared link, a limited token. */
export type TurnBy = 'owner' | 'planned' | 'guest';
const turnsBy = new Map<string, TurnBy>();
export const setTurnBy = (chatId: string, by: TurnBy | undefined) => void (by ? turnsBy.set(chatId, by) : turnsBy.delete(chatId));
export const turnBy = (chatId: string): TurnBy => turnsBy.get(chatId) ?? 'guest';

// ---- the ticker ------------------------------------------------------------------------------------------------------
/** What the message of a planned turn says (the chat shows it as sent by the plan, and the model knows nobody is there). */
export const planMessage = (p: Plan) =>
  p.data?.from
    ? `From your chat “${String(p.data.from)}”: ${p.text}`
    : p.kind === 'wait'
      ? `⏰ ${p.data?.happened === 'late' ? 'What you waited for did not happen in time' : 'What you waited for happened'}: ${String(p.data?.seen ?? '')}\nYour note: ${p.text}`
      : `⏰ ${p.kind === 'task' ? `Planned task (${sayRepeat(p)})` : 'You wanted to go on now'}: ${p.text}`;

export interface PlanRunner {
  /** Runs the plan as a turn of its chat; the answer's last words, or an error. */
  run(user: User, p: Plan): Promise<string>;
  /** Is a turn running in this chat? */
  busy(chatId: string): boolean;
  /** 'wait' plans: has it happened? The words for the chat, or undefined for "not yet". */
  check?(user: User, p: Plan): Promise<string | undefined>;
}
const short = (s: string, n = 140) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
let working: Promise<void> | undefined;
/** Tests: the plan that runs right now. */
export const planRunning = () => working;

const looking = new Map<string, Promise<void>>();
/** Tests: the looks (wait_for) that are going on. */
export const plansLooking = () => Promise.all(looking.values());
/** A 'wait' plan that is due: look once. It happened, or its time is over: the chat may go on; otherwise look again later. */
function lookAgain(r: PlanRunner, user: User, p: Plan, t: Date): void {
  if (looking.has(p.id) || !r.check) return;
  const until = Number(p.data?.until) || 0;
  const every = Math.max(1, Number(p.data?.every) || 10);
  const go = r
    .check(user, p)
    .then(
      (seen) => ({ seen, result: 'not yet' }),
      (e: Error) => ({ seen: undefined, result: `could not look: ${short(e.message, 200)}` }),
    )
    .then(({ seen, result }) => {
      const late = !seen && t.getTime() >= until;
      const data = seen || late ? { ...p.data, happened: seen ? 'yes' : 'late', seen: seen ?? `nothing until ${sayMoment(until)} (last look: ${result})` } : p.data;
      db.prepare('UPDATE chat_plans SET next_at = ?, last_result = ?, data = ? WHERE id = ? AND enabled = 1').run(seen || late ? t.getTime() : Math.min(t.getTime() + every * 60_000, Math.max(until, t.getTime() + 60_000)), seen ? 'it happened' : result, JSON.stringify(data), p.id);
    })
    .catch((e: Error) => void logError({ source: 'server', message: `Waiting: ${e.message}`, userId: user.id }))
    .finally(() => looking.delete(p.id));
  looking.set(p.id, go);
}

/** Starts what is due: every reminder, and at most one task. Returns the ids it handled. */
export function tickPlans(r: PlanRunner, t: Date = now()): string[] {
  const did: string[] = [];
  const due = (db.prepare("SELECT * FROM chat_plans WHERE enabled = 1 AND next_at IS NOT NULL AND next_at <= ? ORDER BY next_at").all(t.getTime()) as unknown as Row[]).map(toPlan);
  for (const p of due) {
    const user = db.prepare('SELECT id, username, role FROM users WHERE id = ?').get(p.ownerId) as User | undefined;
    if (!user) continue;
    if (p.kind === 'wait' && !p.data?.happened) {
      if (!p.hidden || isUnlocked(user)) lookAgain(r, user, p, t);
      continue;
    }
    const next = nextAfter(p, t);
    // Marked first: something that goes wrong is said once, not every minute.
    const mark = (result: string) => db.prepare('UPDATE chat_plans SET last_run_at = ?, last_result = ?, next_at = ?, enabled = ? WHERE id = ?').run(t.getTime(), result, next ?? null, next ? 1 : 0, p.id);
    const tell = (text: string) => addNotice({ ownerId: p.ownerId, chatId: p.chatId, hidden: p.hidden, text });
    if (p.kind === 'remind') {
      mark('told');
      tell(`⏰ ${p.text}${t.getTime() - p.nextAt! > LATE_MS ? ` (planned for ${sayMoment(p.nextAt!)})` : ''}`);
      did.push(p.id);
      continue;
    }
    // One at a time, never next to an answer for a person, and a hidden chat only while it is unlocked.
    if (working || personWorking() || r.busy(p.chatId) || (p.hidden && !isUnlocked(user))) continue;
    if (next && t.getTime() - p.nextAt! > LATE_MS) {
      mark('missed');
      tell(`The planned task “${short(p.text, 80)}” of ${sayMoment(p.nextAt!)} was missed. Next time: ${sayMoment(next)}.`);
      continue;
    }
    mark('running');
    did.push(p.id);
    startOne(r, user, p, tell);
  }
  return did;
}

function startOne(r: PlanRunner, user: User, p: Plan, tell: (text: string) => void): void {
  const done = (result: string) => db.prepare('UPDATE chat_plans SET last_result = ? WHERE id = ?').run(short(result, 300), p.id);
  working = r
    .run(user, p)
    .then(
      (said) => {
        done('done');
        // The chat itself went on: one line on the page says so.
        tell(`${p.kind === 'task' ? `Planned task done: ${short(p.text, 80)}` : `The chat went on: ${short(p.text, 80)}`}${said ? `\n${short(said.replace(/\s+/g, ' '), 200)}` : ''}`);
      },
      (e: Error) => {
        done(`failed: ${e.message}`);
        tell(`The planned task “${short(p.text, 80)}” did not work: ${short(e.message, 200)}`);
      },
    )
    .catch((e: Error) => void logError({ source: 'server', message: `Planned task: ${e.message}`, userId: user.id }))
    .finally(() => (working = undefined));
}
