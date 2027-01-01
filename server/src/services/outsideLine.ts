import { hostQueue, withHostLock } from '../engine/run.js';

/**
 * R353: one line for everything outside programs ask of this server's own hardware: text and code (/v1/chat/completions)
 * and pictures, music and 3D (/v1/jobs). One at a time: they ran all at once and spread over both cards and the
 * processor, and everybody was slow. HiveMind's own chats and the robot are not in it, so they never wait for the rest of it.
 */
const KEY = 'outside-programs';
/** Code and questions before pictures, music and 3D: they are short, and the lower number goes first. */
export const TEXT_TURN = 100;
export const JOB_TURN = 150;

interface Turn {
  what: string;
  since?: number;
}
const turns = new Map<string, Turn>();

/** Runs fn when it is this one's turn. `what` is what the others read: "Claude Code (qwen3.6)". */
export async function outsideTurn<T>(id: string, what: string, fn: () => Promise<T>, o: { priority: number; signal?: AbortSignal }): Promise<T> {
  const turn: Turn = { what };
  turns.set(id, turn);
  try {
    return await withHostLock(
      KEY,
      () => {
        turn.since = Date.now();
        return fn();
      },
      { ...o, label: id },
    );
  } finally {
    turns.delete(id);
  }
}

/** Where this one stands, in words for the person and the program that waits; undefined once it is its turn. */
export function outsidePlace(id: string): { place: number; text: string } | undefined {
  const q = hostQueue(KEY);
  const i = q.waiting.findIndex((w) => w.label === id);
  if (i < 0) return undefined;
  const now = turns.get(q.holder?.label ?? '');
  const mins = Math.floor((Date.now() - (now?.since ?? Date.now())) / 60_000);
  return { place: i + 1, text: `in the queue, place ${i + 1}: HiveMind works for ${now?.what ?? 'another program'} now${mins ? ` (${mins} min so far)` : ''}, this starts by itself` };
}
