// R189 (spec 1): Activity shows the chat answers that are being written (own chats and HiveBot chats) and puts a run
// that a chat started under that chat. Locks stay: a hidden (unlocked) own chat only while unlock mode is on, a run a
// hidden chat started never shows up without it, and a HiveBot chat answer that HiveBot hid (locked halfway) is left out.
import type { ActiveChat, ActiveRun } from '@hivemind/shared';
import { db } from '../db/index.js';
import { isUnlocked } from './unlock.js';

/** The parts of a running answer this reads (own chats and HiveBot chats). */
export interface LiveAnswer {
  kind: 'chat' | 'hivebot';
  chatId: string;
  startedAt?: number;
  events: readonly { type: string; [k: string]: unknown }[];
}

/** What a running answer does now: its running tool step, else the agent's phase, else writing. */
export function stepOf(events: LiveAnswer['events']): string {
  const open = new Map<string, string>();
  let phase: string | undefined;
  for (const e of events) {
    if (e.type === 'tool') {
      const name = String(e.name ?? '');
      if (e.status === 'start') open.set(name, String(e.asked ?? name));
      else open.delete(name);
    }
    if (e.type === 'agent' && typeof e.phase === 'string') phase = e.phase;
    if (e.type === 'workflow' && e.status === 'running') open.set(`wf:${String(e.id)}`, `workflow ${String(e.name ?? '')}`);
  }
  const tool = [...open.values()].at(-1);
  return (tool ?? phase ?? 'writing').slice(0, 120);
}

type User = Parameters<typeof isUnlocked>[0];

/** The caller's own running chat answers (never someone else's, also not for an admin: chats are private). */
export function activeChats(user: User, own: LiveAnswer[], hivebot: (LiveAnswer & { ownerId: string; hidden: boolean })[]): ActiveChat[] {
  const out: ActiveChat[] = [];
  const unlocked = isUnlocked(user);
  for (const a of own) {
    const c = db.prepare('SELECT owner_id, title, lock FROM chats WHERE id = ?').get(a.chatId) as { owner_id: string; title: string; lock: string } | undefined;
    if (!c || c.owner_id !== user.id) continue;
    if (c.lock === 'unlocked' && !unlocked) continue;
    out.push({ kind: 'chat', chatId: a.chatId, title: c.title, step: stepOf(a.events), startedAt: a.startedAt ?? Date.now() });
  }
  for (const a of hivebot) {
    if (a.ownerId !== user.id || a.hidden) continue;
    const c = db.prepare('SELECT title, character FROM hivebot_chats WHERE id = ? AND owner_id = ? AND deleted_at IS NULL').get(a.chatId, user.id) as { title: string; character: string | null } | undefined;
    if (!c) continue;
    const spoke = [...a.events].reverse().find((e) => e.type === 'speak' && typeof e.character === 'string')?.character as string | undefined;
    const first = a.events.find((e) => typeof e.at === 'number')?.at as number | undefined;
    out.push({ kind: 'hivebot', chatId: a.chatId, title: c.title, ...((spoke ?? c.character) && { character: (spoke ?? c.character)! }), step: stepOf(a.events), startedAt: a.startedAt ?? first ?? Date.now() });
  }
  return out.sort((x, y) => y.startedAt - x.startedAt);
}

/**
 * Marks each run with the job it is and the chat that started it. A run a hidden chat started (or of a hidden job link)
 * is dropped unless the caller may see hidden things now; a HiveBot chat link is only given to its owner.
 */
export function withChats(user: User, runs: ActiveRun[]): ActiveRun[] {
  const unlocked = isUnlocked(user);
  const out: ActiveRun[] = [];
  for (const r of runs) {
    const j = db.prepare('SELECT id, owner_id, character, title FROM robot_jobs WHERE run_id = ?').get(r.runId) as { id: string; owner_id: string; character: string | null; title: string | null } | undefined;
    if (!j) {
      out.push(r);
      continue;
    }
    const link = db.prepare('SELECT chat_id, kind, hidden FROM chat_jobs WHERE job_id = ? ORDER BY rowid LIMIT 1').get(j.id) as { chat_id: string; kind: 'chat' | 'hivebot'; hidden: number } | undefined;
    if (link?.hidden && !(j.owner_id === user.id && unlocked)) continue;
    out.push({
      ...r,
      job: { id: j.id, ...(j.character && { character: j.character }), ...(j.title && { title: j.title }) },
      ...(link && j.owner_id === user.id && { chat: { kind: link.kind, id: link.chat_id } }),
    });
  }
  return out;
}
