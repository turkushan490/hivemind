// R219: the Problems page groups notices that come in a row (same source, same text) into one card with "8×" and the
// first and last time; the single ones open under it. Problems are never grouped. Nothing is deleted.
import type { Problem } from '@hivemind/shared';

export type LevelFilter = 'all' | 'problem' | 'solved' | 'notice';

/** Missing level (an older server) = a problem. */
export const isNotice = (p: Problem) => p.level === 'notice';

export type ProblemRow = { kind: 'one'; p: Problem } | { kind: 'group'; key: string; items: Problem[]; first: string; last: string };

/** Groups runs of the same notice in a list (newest first, as the server sends it). A run of one stays a single card. */
export function groupRows(list: Problem[]): ProblemRow[] {
  const rows: ProblemRow[] = [];
  let run: Problem[] = [];
  const flush = () => {
    if (run.length === 1) rows.push({ kind: 'one', p: run[0] });
    else if (run.length > 1) rows.push({ kind: 'group', key: `g${run[0].id}`, items: run, first: run[run.length - 1].at, last: run[0].at });
    run = [];
  };
  for (const p of list) {
    const prev = run[0];
    if (prev && !(isNotice(p) && p.source === prev.source && p.message === prev.message)) flush();
    if (isNotice(p)) run.push(p);
    else rows.push({ kind: 'one', p });
  }
  flush();
  return rows;
}

/** The ids a row stands for (a group: all of its single ones). */
export const rowIds = (r: ProblemRow) => (r.kind === 'one' ? [r.p.id] : r.items.map((p) => p.id));
