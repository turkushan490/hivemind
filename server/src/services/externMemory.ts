// R335: what outside programs (Claude Code, games) asked is archived after a day and becomes memory: a copy of the chat in
// the chat archive (Memory page) with a short summary. HiveMind's own chats find it like any archived chat, and a program
// that asks for it (X-HiveMind-Memory: 1) gets the pieces about its question along.
import { asChatMessages } from '../api/extern.js';
import { now } from '../clock.js';
import { db } from '../db/index.js';
import { logError } from '../errors.js';
import { archiveChat, replaceSummary } from './chatArchive.js';
import { appendMessage, createChat } from './chatStore.js';
import { getExtern } from './externChats.js';
import type { ExtractDeps } from './memoryExtract.js';
import { recallDocs, recallMemories } from './memoryRecall.js';
import { nightGpuBusy } from './nightGpu.js';
import { personHere } from './personFirst.js';

const DAY = 24 * 3600_000;
/** At night, so it has the quiet to sum up; a chat that waited this long goes without a summary of a model. */
const NIGHT = [2, 8];
const LATEST = 3 * DAY;
const SUMMARY_PROMPT = `Below is what a program asked an AI model, and what it answered. Write a short note so this can be found and used again later:
- what was asked and for which project or game,
- what was made: the language, the names of files, functions and settings, and how it works in one or two lines,
- choices and rules that were given, and mistakes that were corrected.
Only what is in the text. At most 200 words, in plain lines.`;

/** Archives every external chat that was quiet for a day. Returns how many. */
export async function externMemoryRun(depsFor: (userId: string) => Promise<ExtractDeps>): Promise<number> {
  const t = now();
  const night = t.getHours() >= NIGHT[0] && t.getHours() < NIGHT[1] && !personHere() && !nightGpuBusy('memory');
  const rows = db
    .prepare('SELECT id, owner_id AS ownerId, archive_path AS old FROM extern_chats WHERE deleted_at IS NULL AND archived_at IS NULL AND updated_at < ? ORDER BY updated_at')
    .all(t.getTime() - (night ? DAY : LATEST)) as { id: string; ownerId: string; old: string | null }[];
  let n = 0;
  for (const r of rows) {
    if (night && personHere()) break;
    try {
      const whole = getExtern(r.ownerId, r.id);
      const messages = whole ? asChatMessages(whole.messages) : [];
      let path: string | null = r.old;
      if (whole && messages.length) {
        const chat = createChat(r.ownerId, { title: `${whole.chat.client}: ${whole.chat.title}` });
        for (const m of messages) appendMessage(r.ownerId, chat.id, m);
        const a = archiveChat(r.ownerId, chat.id);
        path = a.path;
        const ask = night ? (await depsFor(r.ownerId)).ask : undefined;
        const text = messages.map((m) => `${m.role === 'user' ? 'Asked' : 'Answered'}: ${m.text}`).join('\n\n');
        const summary = await ask?.(`${SUMMARY_PROMPT}\n\n${text.length > 12_000 ? `${text.slice(0, 8000)}\n…\n${text.slice(-4000)}` : text}`, AbortSignal.timeout(180_000)).catch(() => '');
        if (summary?.trim()) replaceSummary(r.ownerId, a.space, a.path, summary, 'a model');
      }
      // Asked again while it was summed up: it stays in the list, and is archived anew a day later.
      db.prepare('UPDATE extern_chats SET archived_at = ?, archive_path = ? WHERE id = ? AND updated_at = ?').run(t.getTime(), path, r.id, whole?.chat.updatedAt ?? 0);
      n++;
    } catch (e) {
      logError({ source: 'server', message: `An external chat could not go into the memory: ${(e as Error).message}`, userId: r.ownerId });
    }
  }
  return n;
}

/** The archive files that came from outside programs: they say nothing about the user himself. */
export const externArchives = (ownerId: string): Set<string> =>
  new Set((db.prepare('SELECT archive_path AS p FROM extern_chats WHERE owner_id = ? AND archive_path IS NOT NULL').all(ownerId) as { p: string }[]).map((r) => r.p));

/** Earlier work of outside programs about this question, as one text; never anything of the user's own chats. */
export async function externRecall(ownerId: string, question: string): Promise<string | undefined> {
  const mine = externArchives(ownerId);
  if (!mine.size) return undefined;
  const docs = recallDocs(ownerId, 'locked').filter((d) => d.source === 'archive' && mine.has(d.key.replace(/^archive:[^:]*:/, '').replace(/#[^#]*$/, '')));
  const found = await recallMemories(ownerId, 'locked', question, { docs, limit: 3, budget: 3000 });
  if (!found.length) return undefined;
  return `Earlier work that may help (use it only where it fits this question; the question itself goes first):\n${found.map((m) => `[${m.date} ${m.title}]\n${m.text}`).join('\n\n')}`;
}

export function startExternMemory(): void {
  let busy = false;
  const go = async () => {
    if (busy) return;
    busy = true;
    try {
      const { extractDeps } = await import('../api/chatMemory.js');
      await externMemoryRun((id) => extractDeps(id, 'locked'));
    } finally {
      busy = false;
    }
  };
  setInterval(() => void go().catch(() => {}), 10 * 60_000).unref();
}
