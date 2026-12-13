// R77: edit a message you sent (like Claude/ChatGPT). The edited message and every message after it (the answers it
// got, later turns) become an earlier version kept on the new message (meta.versions, "1/2 ‹ ›"), so nothing is lost;
// the chat goes on from the new text. Old versions are never in the model's history or read by the chat memory.
import type { ChatEvent, ChatFile, ChatTurnMessage, MessageVersion } from '@hivemind/shared';

type Stored = ChatTurnMessage & { events?: ChatEvent[] };

/** The "Saved to memory: …" lines of these answers: facts the code caught that came from this version. */
export function caughtLinesOf(messages: Stored[]): { file: string; line: string }[] {
  const out: { file: string; line: string }[] = [];
  for (const m of messages) {
    if (m.role !== 'assistant') continue;
    for (const e of m.events ?? []) {
      if (e.type !== 'tool' || e.status !== 'done' || !e.detail) continue;
      const hit = e.name.match(/^Saved to memory: ([\s\S]+)$/);
      if (hit) out.push({ file: e.detail, line: hit[1] });
    }
  }
  return out;
}

export interface EditPlan {
  /** Where the edited message sits: everything before it stays. */
  index: number;
  /** The messages that move into the new version (the edited message and all after it). */
  replaced: Stored[];
  /** The new message's versions: the old ones plus the one being replaced (oldest first). */
  versions: MessageVersion[];
  /** Facts caught from the replaced answers, to take back out of the chat memory. */
  forget: { file: string; line: string }[];
}

/**
 * Plans an edit of user message `messageId` in `all` (the chat's messages in order). Throws {statusCode} for a message
 * that is not there, not the user's, or a "▶ Continue" (it has no text of its own).
 */
export function planEdit(all: Stored[], messageId: string): EditPlan {
  const index = all.findIndex((m) => m.id === messageId);
  const old = all[index];
  if (!old) throw Object.assign(new Error('That message is not in this chat any more'), { statusCode: 404 });
  if (old.role !== 'user') throw Object.assign(new Error('Only your own messages can be edited'), { statusCode: 400 });
  if (old.meta?.continueFrom) throw Object.assign(new Error('A "▶ Continue" cannot be edited — edit the message it continues'), { statusCode: 400 });
  const replaced = all.slice(index);
  const after = replaced.slice(1);
  const files: ChatFile[] | undefined = old.meta?.files?.length ? old.meta.files : undefined;
  const version: MessageVersion = {
    text: old.text,
    ...(old.images?.length && { images: old.images }),
    ...(files && { files }),
    at: old.createdAt,
    messages: after,
  };
  return { index, replaced, versions: [...(old.meta?.versions ?? []), version], forget: caughtLinesOf(after) };
}
