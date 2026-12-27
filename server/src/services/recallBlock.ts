// R69: the "FROM MEMORY" block a turn's context gets (pure: the chat agent and /v1 both use it, tests need no DB).
import type { RecalledMemory } from '@hivemind/shared';

const SOURCE_NAME: Record<RecalledMemory['source'], string> = { fact: 'saved memory', archive: 'archived chat', chat: 'earlier chat' };

/** The block that goes into the turn's context: each match with where it came from and its date. */
export function recallBlock(items: RecalledMemory[]): string {
  if (!items.length) return '';
  return `FROM MEMORY — HiveMind looked this up in the user's saved memories and earlier chats for this message. It is background about the user, NOT part of what they ask now: use a piece only when this message is about that same thing, and never put a name, look, object or effect from it into something you write or make unless the message asks for it. Never say you looked it up:\n${items
    .map((m, i) => `[${i + 1}] ${m.why === 'pictures' ? 'picture preferences' : SOURCE_NAME[m.source]} "${m.title}" (${m.date}):\n${m.text}`)
    .join('\n\n')}`;
}
