// R77: edit a message you sent. Which version of an edited message is shown ("1/2 ‹ ›"), and which message ↑ / Stop
// puts back into the box for editing.
import type { StoredMessage } from './chatApi';

export interface ShownMessage {
  msg: StoredMessage;
  /** Part of an earlier version: read only (no edit, retry, continue or votes). */
  old?: boolean;
  /** An edited message: which version is shown (0-based) of how many. */
  nav?: { at: number; total: number };
}

/**
 * The messages to show, given the version picked per edited message (`view`: message id → version index; missing = the
 * newest). An earlier version shows its own text and the answers it had then, and nothing after it (that whole branch
 * was replaced by the edit).
 */
export function shownMessages(messages: StoredMessage[], view: Record<string, number>): ShownMessage[] {
  const out: ShownMessage[] = [];
  for (const m of messages) {
    const versions = m.role === 'user' ? (m.meta?.versions ?? []) : [];
    if (!versions.length) {
      out.push({ msg: m });
      continue;
    }
    const total = versions.length + 1;
    const at = Math.max(0, Math.min(total - 1, view[m.id] ?? total - 1));
    if (at === total - 1) {
      out.push({ msg: m, nav: { at, total } });
      continue;
    }
    const v = versions[at];
    out.push({
      msg: { id: m.id, role: 'user', text: v.text, ...(v.images?.length && { images: v.images }), ...(v.files?.length && { meta: { files: v.files } }), createdAt: v.at },
      old: true,
      nav: { at, total },
    });
    for (const x of v.messages) out.push({ msg: x, old: true });
    break;
  }
  return out;
}

/** The message ↑ in an empty box (or Stop) brings back for editing: your last real message (not a "▶ Continue"). */
export function lastEditable(messages: StoredMessage[]): StoredMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== 'user') continue;
    if (m.meta?.continueFrom || m.id.startsWith('tmp-')) return undefined;
    return m;
  }
  return undefined;
}

/** Can this shown message get a ✏️ Edit? Your own, sent (not still uploading), not a "▶ Continue", not an old version. */
export const canEdit = (s: ShownMessage): boolean => s.msg.role === 'user' && !s.old && !s.msg.id.startsWith('tmp-') && !s.msg.meta?.continueFrom;
