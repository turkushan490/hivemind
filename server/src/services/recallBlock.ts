// R69: the "FROM MEMORY" block a turn's context gets (pure: the chat agent and /v1 both use it, tests need no DB).
import type { RecalledMemory } from '@hivemind/shared';

const SOURCE_NAME: Record<RecalledMemory['source'], string> = { fact: 'saved memory', archive: 'archived chat', chat: 'earlier chat' };

/** The block that goes into the turn's context: each match with where it came from and its date. */
export function recallBlock(items: RecalledMemory[]): string {
  if (!items.length) return '';
  return `FROM MEMORY — HiveMind looked this up in the user's saved memories and earlier chats for this message (use it when it helps; never say you looked it up):\n${items
    .map((m, i) => `[${i + 1}] ${m.why === 'pictures' ? 'picture preferences' : SOURCE_NAME[m.source]} "${m.title}" (${m.date}):\n${m.text}`)
    .join('\n\n')}`;
}
