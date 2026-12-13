import { describe, expect, it } from 'vitest';
import type { StoredMessage } from './chatApi';
import { canEdit, lastEditable, shownMessages } from './editMessage';

const at = '2026-12-13T10:00:00.000Z';
const u = (id: string, text: string, meta?: StoredMessage['meta']): StoredMessage => ({ id, role: 'user', text, createdAt: at, ...(meta && { meta }) });
const a = (id: string, text: string): StoredMessage => ({ id, role: 'assistant', text, createdAt: at });

describe('R77 edited messages', () => {
  const edited = u('u2', 'draw a cat', {
    versions: [{ text: 'draw a cta', at, messages: [a('a2old', 'what is a cta?'), u('u3old', 'sorry'), a('a3old', 'ok')] }],
  });
  const chat = [u('u1', 'hi'), a('a1', 'hello'), edited, a('a2', 'here is a cat')];

  it('shows the newest version with 2/2 by default', () => {
    const s = shownMessages(chat, {});
    expect(s.map((x) => x.msg.id)).toEqual(['u1', 'a1', 'u2', 'a2']);
    expect(s[2].nav).toEqual({ at: 1, total: 2 });
    expect(s.every((x) => !x.old)).toBe(true);
  });

  it('an earlier version shows its own text and the answers it had, read only, and nothing after it', () => {
    const s = shownMessages(chat, { u2: 0 });
    expect(s.map((x) => x.msg.text)).toEqual(['hi', 'hello', 'draw a cta', 'what is a cta?', 'sorry', 'ok']);
    expect(s.slice(2).every((x) => x.old)).toBe(true);
    expect(s[2].nav).toEqual({ at: 0, total: 2 });
    expect(canEdit(s[2])).toBe(false);
    expect(canEdit(shownMessages(chat, {})[2])).toBe(true);
  });

  it('↑ / Stop edit your last real message, never a ▶ Continue or one still sending', () => {
    expect(lastEditable(chat)?.id).toBe('u2');
    expect(lastEditable([...chat, u('c', '▶ Continue', { continueFrom: 'a2' })])).toBeUndefined();
    expect(lastEditable([...chat, u('tmp-1', 'x')])).toBeUndefined();
    expect(lastEditable([a('a', 'x')])).toBeUndefined();
  });
});
