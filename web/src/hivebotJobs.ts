/** H37: background jobs on the HiveBot page: what GET /api/robot/jobs says, and which notices to say out loud. */

export interface JobNotice {
  id: string;
  text: string;
  kind: 'say' | 'question' | 'gpu' | 'failed3';
  character?: string;
  urgent: boolean;
  createdAt: string;
}

export interface Job {
  jobId: string;
  title?: string;
  status: string;
  character?: string;
  createdAt?: string;
  finishedAt?: string;
  /** What nobody said out loud yet. */
  notices?: JobNotice[];
  /** A question that waits for an answer now. */
  question?: JobNotice;
  progress?: { done: number; total: number; now?: string; agent?: { step: number; maxSteps: number | null; doing: string }; waiting?: 'gpu' | 'owner' };
}

export const FINISHED = new Set(['done', 'failed', 'cancelled']);

/** Older lines are shown but not spoken any more (the page was closed when they came). */
const SAY_WITHIN_MS = 10 * 60_000;

/** The notices this page didn't handle yet, oldest first; speak: still worth saying out loud. */
export function newNotices(jobs: Job[], handled: Set<string>, now = Date.now()): (JobNotice & { speak: boolean })[] {
  return jobs
    .flatMap((j) => (j.notices ?? []).map((n) => ({ ...n, character: n.character ?? j.character, speak: j.question?.id === n.id || now - Date.parse(n.createdAt) < SAY_WITHIN_MS })))
    .filter((n) => !handled.has(n.id))
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}

/** "2/4 blocks · step 3: testing the site in the browser · waiting for you" */
export function jobLine(j: Job): string {
  const p = j.progress;
  if (!p || FINISHED.has(j.status)) return j.status;
  return [
    j.status,
    p.total ? `${p.done}/${p.total} blocks` : '',
    p.agent ? `step ${p.agent.step}${p.agent.maxSteps ? `/${p.agent.maxSteps}` : ''}: ${p.agent.doing}` : (p.now ?? ''),
    p.waiting === 'gpu' ? 'waiting for the GPU' : p.waiting === 'owner' ? 'waiting for you' : '',
  ]
    .filter(Boolean)
    .join(' · ');
}
