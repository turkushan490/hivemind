/**
 * R62: every kind of work HiveMind does for someone — a chat turn, a HiveBot question, a /v1 call, a workflow run —
 * counts for /api/health's busy/idle numbers (hm-build waits for a quiet spell before it restarts HiveMind). Before,
 * only chat turns moved the idle timer, so a long /v1 or workflow run looked "idle for 12 hours".
 */
import { personBegins } from './personFirst.js';

export type WorkKind = 'chat' | 'hivebot' | 'v1' | 'workflow';

const running: Record<WorkKind, number> = { chat: 0, hivebot: 0, v1: 0, workflow: 0 };
let lastEnded = Date.now();
/** When this HiveMind process started (so hm-build sees which process answered /api/health). */
export const processStartedAt = Date.now();

/** Work begins; call the returned function (once) when it ends. */
export function beginWork(kind: WorkKind): () => void {
  running[kind]++;
  // R194: a chat, HiveBot or API call is a person: night work stops for it. A workflow may be night work itself.
  const personDone = kind === 'workflow' ? undefined : personBegins();
  let done = false;
  return () => {
    if (done) return;
    done = true;
    running[kind] = Math.max(0, running[kind] - 1);
    lastEnded = Date.now();
    personDone?.();
  };
}

/** Wraps a promise as one piece of work. */
export async function asWork<T>(kind: WorkKind, fn: () => Promise<T>): Promise<T> {
  const end = beginWork(kind);
  try {
    return await fn();
  } finally {
    end();
  }
}

/** Marks that work of some kind just ended (work tracked elsewhere, e.g. a chat turn's save). */
export function workEnded(at = Date.now()) {
  if (at > lastEnded) lastEnded = at;
}

export const workRunning = (): Record<WorkKind, number> => ({ ...running });
export const workRunningTotal = () => running.chat + running.hivebot + running.v1 + running.workflow;
export const lastWorkEndedAt = () => lastEnded;

/** Tests only. */
export function resetWorkTracker(at = Date.now()) {
  for (const k of Object.keys(running) as WorkKind[]) running[k] = 0;
  lastEnded = at;
}
