import { db } from './db/index.js';
import { redactSecrets } from './services/vault.js';
import { appendLog } from './logfile.js';

/** Where a problem came from, shown in the Problems tab. */
export type ErrorSource = 'server' | 'crash' | 'run' | 'provider' | 'web' | 'voice';

/**
 * R219: 'problem' = something failed, crashed or was lost (red, counts for the badge); 'notice' = HiveMind's own normal
 * work worth a line (moved, tested, finished, waited): orange on the Problems page, never in the badge or a toast.
 */
export type ErrorLevel = 'problem' | 'notice';

export interface LoggedError {
  source: ErrorSource;
  /** Default 'problem'. When in doubt: problem. */
  level?: ErrorLevel;
  message: string;
  detail?: string;
  userId?: string;
  runId?: string;
  /** R355: what it belongs to, so solveErrors can find it. */
  ref?: string;
}

const KEEP = 1000;

/** Stores a problem so it survives restarts and shows up in the UI. Never throws. */
export function logError(e0: LoggedError): number | undefined {
  // R179: no vault value (and no private key) in the log file or the Problems list.
  let e = e0;
  try {
    e = { ...e0, message: redactSecrets(e0.message, e0.userId), ...(e0.detail && { detail: redactSecrets(e0.detail, e0.userId) }) };
  } catch {
    /* the vault table may not exist yet at the very start */
  }
  // Also to the log file (the exe has no `docker logs`); never let logging break anything.
  appendLog(e.source, e.message, e.detail);
  try {
    const r = db
      .prepare('INSERT INTO error_log (source, level, message, detail, user_id, run_id, ref) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(e.source, e.level === 'notice' ? 'notice' : 'problem', e.message.slice(0, 2000), e.detail?.slice(0, 20000) ?? null, e.userId ?? null, e.runId ?? null, e.ref ?? null);
    db.prepare('DELETE FROM error_log WHERE id <= (SELECT MAX(id) FROM error_log) - ?').run(KEEP);
    return Number(r.lastInsertRowid);
  } catch (err) {
    console.error('could not log error', err, e);
  }
}

/** R355: the newest entry now; a call remembers it at its start, so it only solves what failed before that. */
export const lastErrorId = () => (db.prepare('SELECT MAX(id) AS id FROM error_log').get() as { id: number | null }).id ?? 0;

/** R355: what these refs belong to went well after all: their open problems (up to this id) are solved. Never throws. */
export function solveErrors(refs: string[], upTo = Number.MAX_SAFE_INTEGER): void {
  try {
    db.prepare("UPDATE error_log SET solved_at = datetime('now') WHERE level = 'problem' AND solved_at IS NULL AND id <= ? AND ref IN (SELECT value FROM json_each(?))").run(upTo, JSON.stringify(refs));
  } catch (err) {
    console.error('could not mark problems as solved', err);
  }
}

export function describe(err: unknown): { message: string; detail?: string } {
  if (err instanceof Error) return { message: err.message || err.name, detail: err.stack };
  return { message: String(err) };
}
