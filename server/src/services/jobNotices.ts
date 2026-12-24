// H37.9: what a background job tells the owner at once — a "say now" line, a question (the agent's pause), the GPU
// question (ComfyUI holds it: free it or wait?) or "it failed three times". The robot and the HiveBot page poll
// /api/robot/jobs, say unseen notices at once (urgent ones even over what they are saying) and mark them seen.
import { newId } from '../crypto.js';
import { db } from '../db/index.js';

export type NoticeKind = 'say' | 'question' | 'gpu' | 'failed3';

export interface Notice {
  id: string;
  jobId?: string;
  character?: string;
  text: string;
  kind: NoticeKind;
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

/** Waiting answers (a GPU question, an agent's question), by notice id. */
const waiters = new Map<string, (answer: string) => void>();

/**
 * Adds a notice for the job this run belongs to. Runs that aren't a job (a spoken chat) get none: their "say now"
 * lines already go to whoever follows the run. Returns the notice id, or undefined.
 */
export function addNotice(o: { runId: string; ownerId: string; text: string; kind?: NoticeKind; urgent?: boolean; character?: string }): string | undefined {
  const text = o.text.trim().slice(0, 2000);
  if (!text) return undefined;
  const job = db.prepare('SELECT id, character FROM robot_jobs WHERE run_id = ?').get(o.runId) as { id: string; character: string | null } | undefined;
  if (!job) return undefined;
  const id = `ntc_${newId().replace(/[^a-zA-Z0-9]/g, 'x')}`;
  db.prepare('INSERT INTO job_notices (id, run_id, job_id, owner_id, character, text, kind, urgent) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    id,
    o.runId,
    job.id,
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
    .prepare(
      `SELECT * FROM job_notices WHERE owner_id = ?${o.jobId ? ' AND job_id = ?' : ''}${o.unseen ? ' AND seen = 0' : ''} ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    )
    .all(...([ownerId, ...(o.jobId ? [o.jobId] : []), o.limit ?? 20] as (string | number)[])) as unknown as Row[];
  return rows.reverse().map(view);
}

export const markNoticeSeen = (ownerId: string, id: string) => db.prepare('UPDATE job_notices SET seen = 1 WHERE id = ? AND owner_id = ?').run(id, ownerId).changes > 0;

/** Waits for the owner's answer to a notice (or the signal). The answer also marks it seen. */
export function waitForAnswer(id: string, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('Cancelled'));
    const onAbort = () => {
      waiters.delete(id);
      reject(new Error('Cancelled'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    waiters.set(id, (a) => {
      signal?.removeEventListener('abort', onAbort);
      resolve(a);
    });
  });
}

/** The owner answers a notice ("free" / "wait" for the GPU, or text). False when it isn't theirs. */
export function answerNotice(ownerId: string, id: string, answer: string): boolean {
  const r = db.prepare('UPDATE job_notices SET answer = ?, seen = 1 WHERE id = ? AND owner_id = ?').run(answer.slice(0, 2000), id, ownerId);
  if (!r.changes) return false;
  const w = waiters.get(id);
  waiters.delete(id);
  w?.(answer);
  return true;
}

/** The newest unanswered question of a job (POST /api/robot/jobs/:id/answer without a notice id). */
export const openQuestionOf = (ownerId: string, jobId: string) =>
  (
    db
      .prepare("SELECT id FROM job_notices WHERE owner_id = ? AND job_id = ? AND kind IN ('question', 'gpu') AND answer IS NULL ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get(ownerId, jobId) as { id: string } | undefined
  )?.id;

/** Is anyone waiting on this notice's answer (a live question)? */
export const isWaiting = (id: string) => waiters.has(id);
