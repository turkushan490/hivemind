// H37.9: what a background job tells its owner at once — a "say now" line, a question (a Pause, the agent's pause
// tool), the GPU question (ComfyUI is working: free it or wait?), or "this failed three times". The robot and the
// HiveBot page poll /api/robot/jobs, say the unseen notices at once and mark them seen.
import { newId } from '../crypto.js';
import { db } from '../db/index.js';

export type NoticeKind = 'say' | 'question' | 'gpu' | 'failed3';

export interface Notice {
  id: string;
  jobId?: string;
  character?: string;
  text: string;
  kind: NoticeKind;
  /** Worth interrupting for: said even while something else is being said. */
  urgent: boolean;
  seen: boolean;
  answer?: string;
  createdAt: string;
}

interface Row {
  id: string;
  run_id: string;
  job_id: string | null;
  character: string | null;
  text: string;
  kind: string;
  urgent: number;
  seen: number;
  answer: string | null;
  created_at: string;
}

const view = (r: Row): Notice => ({
  id: r.id,
  ...(r.job_id && { jobId: r.job_id }),
  ...(r.character && { character: r.character }),
  text: r.text,
  kind: r.kind as NoticeKind,
  urgent: !!r.urgent,
  seen: !!r.seen,
  ...(r.answer !== null && { answer: r.answer }),
  createdAt: `${r.created_at.replace(' ', 'T')}Z`,
});

/** Who waits for the answer to a question, by notice id. Returns false when it can't use this answer ("yes or no?"). */
const waiters = new Map<string, (answer: string) => boolean>();

export function addNotice(o: { jobId: string; runId: string; ownerId: string; text: string; kind?: NoticeKind; urgent?: boolean; character?: string }): string | undefined {
  const text = o.text.trim().slice(0, 2000);
  if (!text) return undefined;
  const job = db.prepare('SELECT character FROM robot_jobs WHERE id = ? AND owner_id = ?').get(o.jobId, o.ownerId) as { character: string | null } | undefined;
  if (!job) return undefined;
  const id = `ntc_${newId().replace(/[^a-zA-Z0-9]/g, 'x')}`;
  db.prepare('INSERT INTO job_notices (id, run_id, job_id, owner_id, character, text, kind, urgent) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    id,
    o.runId,
    o.jobId,
    o.ownerId,
    (o.character || job.character || '').slice(0, 40) || null,
    text,
    o.kind ?? 'say',
    o.urgent || (o.kind && o.kind !== 'say') ? 1 : 0,
  );
  return id;
}

/** The owner's notices (one job's, or all), newest last; unseen only when asked. */
export function noticesOf(ownerId: string, o: { jobId?: string; unseen?: boolean; limit?: number } = {}): Notice[] {
  const rows = db
    .prepare(`SELECT * FROM job_notices WHERE owner_id = ?${o.jobId ? ' AND job_id = ?' : ''}${o.unseen ? ' AND seen = 0' : ''} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
    .all(...([ownerId, ...(o.jobId ? [o.jobId] : []), o.limit ?? 20] as (string | number)[])) as unknown as Row[];
  return rows.reverse().map(view);
}

export const markNoticeSeen = (ownerId: string, id: string) => db.prepare('UPDATE job_notices SET seen = 1 WHERE id = ? AND owner_id = ?').run(id, ownerId).changes > 0;

/** Calls back with the owner's answer to this question, once. */
export const onAnswer = (id: string, use: (answer: string) => boolean) => void waiters.set(id, use);

/** The question is over without an answer from here (answered on the screen, out of time, no longer needed). */
export function closeQuestion(id: string, how = '') {
  waiters.delete(id);
  db.prepare('UPDATE job_notices SET answer = ?, seen = 1 WHERE id = ? AND answer IS NULL').run(how, id);
}

/** A run ended: nobody waits for its questions any more. */
export function closeQuestionsOf(runId: string) {
  const rows = db.prepare("SELECT id FROM job_notices WHERE run_id = ? AND kind IN ('question', 'gpu') AND answer IS NULL").all(runId) as { id: string }[];
  for (const r of rows) closeQuestion(r.id);
}

/** At startup: questions of the previous process have nobody waiting for them. A run that goes on asks again. */
export const closeStaleQuestions = () => Number(db.prepare("UPDATE job_notices SET answer = '', seen = 1 WHERE kind IN ('question', 'gpu') AND answer IS NULL").run().changes);

/** The owner answers a question. "none": not theirs, or nobody waits for it; "unclear": it needs a yes or a no. */
export function answerNotice(ownerId: string, id: string, answer: string): 'ok' | 'none' | 'unclear' {
  const row = db.prepare('SELECT 1 FROM job_notices WHERE id = ? AND owner_id = ? AND answer IS NULL').get(id, ownerId);
  const use = waiters.get(id);
  if (!row || !use) return 'none';
  if (!use(answer)) return 'unclear';
  waiters.delete(id);
  db.prepare('UPDATE job_notices SET answer = ?, seen = 1 WHERE id = ?').run(answer.slice(0, 2000), id);
  return 'ok';
}

/** The newest question of a job that still waits for an answer (seen or not). */
export function openQuestionOf(ownerId: string, jobId: string): Notice | undefined {
  const rows = db
    .prepare("SELECT * FROM job_notices WHERE owner_id = ? AND job_id = ? AND kind IN ('question', 'gpu') AND answer IS NULL ORDER BY created_at DESC, rowid DESC")
    .all(ownerId, jobId) as unknown as Row[];
  const r = rows.find((x) => waiters.has(x.id));
  return r && view(r);
}

const NOT = /\b(?:no|not|nope|never|don'?t|do not|wait|later|leave|stop|cancel|nee|niet|geen|wacht|laat|nooit)\b/i;
const YES = /^\W*(?:yes|yeah|yep|ok|okay|sure|go|go ahead|continue|do it|approved?|ja|prima|goed|doe maar)\b/i;
const NO = /^\W*(?:no|nope|never|don'?t|do not|stop|cancel|reject|nee|niet|nooit)\b/i;

/** A clear yes or a clear no; anything else ("the blue one", "yes, but don't push") is neither. */
export const yesOrNo = (text: string): 'yes' | 'no' | undefined => (NO.test(text) ? 'no' : YES.test(text) && !NOT.test(text) ? 'yes' : undefined);

/** The answer to "free ComfyUI or wait?": free only when it clearly says so, else wait (nothing is taken by mistake). */
export const saysFree = (text: string) => yesOrNo(text) === 'yes' || (/\b(?:free|vrij|vrijmaken)\b/i.test(text) && !/\b(?:not|don'?t|do not|niet|wait|wacht)\b/i.test(text));
