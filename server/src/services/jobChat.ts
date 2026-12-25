// R189 (spec 3): a robot job belongs to a HiveBot chat. The chat shows it (the same chat_jobs rows the agent's own jobs
// use, GET /api/chat-jobs/hivebot/:chatId) and its result, question or failure is saved there as a message from its
// character. A guest (locked) caller only ever reaches a guest chat; HiveMind saving the result says so with
// savedInChat, so HiveBot does not save it a second time.
import type { ChatEvent } from '@hivemind/shared';
import { db } from '../db/index.js';
import { linkChatJob } from '../agent/workflowTools.js';
import { currentChat, getChat, scrubPin, type HiveBotChat } from './hivebotChats.js';
import { getJob, jobView } from './robotJobs.js';

const err = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });

/**
 * The HiveBot chat a robot job goes to: the given chatId (it must be the owner's, and a guest chat for a guest caller),
 * else the device's current chat (the same rule as chats/turn). None: the job has no chat (as before).
 */
export function chatForJob(ownerId: string, o: { chatId?: string; device?: string; guest: boolean }): HiveBotChat | undefined {
  if (o.chatId) {
    const got = getChat(ownerId, o.chatId.slice(0, 100), { last: 1 });
    if (!got) throw err(404, 'No such HiveBot chat');
    if (got.chat.guest !== o.guest) throw err(403, 'Locked: only guest chats can be used');
    return got.chat;
  }
  return o.device ? currentChat(ownerId, o.device, o.guest) : undefined;
}

/** Links a robot job to its chat; its result is saved there when it ends. */
export function attachJobToChat(ownerId: string, jobId: string, chat: HiveBotChat) {
  linkChatJob({ chatId: chat.id, jobId, ownerId, kind: 'hivebot', hidden: false });
  db.prepare("UPDATE chat_jobs SET save = 1 WHERE chat_id = ? AND job_id = ? AND kind = 'hivebot'").run(chat.id, jobId);
}

/** The HiveBot chat of a job, for GET /api/robot/jobs (never a Chat page chat: those may be hidden). */
export function jobChat(jobId: string): { chatId: string; savedInChat: boolean } | undefined {
  const r = db.prepare("SELECT chat_id, save FROM chat_jobs WHERE job_id = ? AND kind = 'hivebot' ORDER BY rowid LIMIT 1").get(jobId) as { chat_id: string; save: number } | undefined;
  return r ? { chatId: r.chat_id, savedInChat: r.save > 0 } : undefined;
}

/** A job view with its chat (and savedInChat when HiveMind saves its result itself). */
export function withChat<T extends { jobId: string }>(v: T): T & { chatId?: string; savedInChat?: boolean } {
  const c = jobChat(v.jobId);
  return c ? { ...v, chatId: c.chatId, ...(c.savedInChat && { savedInChat: true }) } : v;
}

type View = ReturnType<typeof jobView>;

/** What the message says: the job's own result, question or error (facts from the run, no words made up here). */
export function jobMessage(v: View): string | undefined {
  const name = v.title ? `"${v.title}"` : 'The job';
  if (v.status === 'done') {
    const answer = v.answer === undefined ? '' : typeof v.answer === 'string' ? v.answer : JSON.stringify(v.answer);
    const files = v.files.length ? `\n\nFiles: ${v.files.map((f) => f.name).join(', ')}` : '';
    return `${answer.trim() || `${name} is finished.`}${files}`;
  }
  if (v.status === 'failed') return `${name} failed${'failedLabel' in v && v.failedLabel ? ` in ${v.failedLabel}` : ''}: ${'error' in v && v.error ? v.error : 'no reason was given'}`;
  if (v.status === 'cancelled') return `${name} was stopped.`;
  return undefined;
}

function saveMessage(ownerId: string, chatId: string, character: string | undefined, text: string, events: ChatEvent[]) {
  const now = Date.now();
  db.prepare('INSERT INTO hivebot_chat_messages (chat_id, role, character, text, events, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
    chatId,
    'assistant',
    character ?? null,
    scrubPin(ownerId, text).slice(0, 20_000),
    JSON.stringify(events),
    now,
  );
  db.prepare('UPDATE hivebot_chats SET updated_at = ?, archived_at = NULL WHERE id = ? AND owner_id = ?').run(now, chatId, ownerId);
}

/**
 * Saves what the chat's robot jobs said since the last look: a new question once, and the result, failure or stop
 * once at the end. Runs every few seconds and after a restart (save = 1 rows stay until they are saved).
 */
export function saveJobResults(): number {
  const rows = db.prepare("SELECT chat_id, job_id, owner_id, asked FROM chat_jobs WHERE kind = 'hivebot' AND save = 1 LIMIT 200").all() as {
    chat_id: string;
    job_id: string;
    owner_id: string;
    asked: string | null;
  }[];
  let saved = 0;
  for (const r of rows) {
    const j = getJob(r.owner_id, r.job_id);
    const chat = getChat(r.owner_id, r.chat_id, { last: 1 });
    if (!j || !chat) {
      db.prepare('UPDATE chat_jobs SET save = 2 WHERE chat_id = ? AND job_id = ?').run(r.chat_id, r.job_id);
      continue;
    }
    const v = jobView(j);
    const character = j.character ?? undefined;
    const card: ChatEvent = { type: 'workflow', id: j.id, name: j.title ?? 'Job', status: v.status === 'done' ? 'done' : v.status === 'failed' || v.status === 'cancelled' ? 'error' : 'running', runId: j.run_id };
    if (v.question && v.question.id !== r.asked) {
      saveMessage(r.owner_id, r.chat_id, character, v.question.text, [card, { type: 'ask', question: v.question.text, buttons: [] }]);
      db.prepare('UPDATE chat_jobs SET asked = ? WHERE chat_id = ? AND job_id = ?').run(v.question.id, r.chat_id, r.job_id);
      saved++;
    }
    const text = jobMessage(v);
    if (text) {
      saveMessage(r.owner_id, r.chat_id, character, text, [card]);
      db.prepare('UPDATE chat_jobs SET save = 2 WHERE chat_id = ? AND job_id = ?').run(r.chat_id, r.job_id);
      saved++;
    }
  }
  return saved;
}

let timer: ReturnType<typeof setInterval> | undefined;
/** Looks every 5 s (not in tests: they call saveJobResults themselves). */
export function startJobChatSaver() {
  if (timer || process.env.VITEST) return;
  timer = setInterval(() => {
    try {
      saveJobResults();
    } catch {
      /* the next look tries again */
    }
  }, 5000);
  timer.unref();
}
