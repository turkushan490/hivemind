// The chat agent: one turn of a HiveMind chat (see `@hivemind/shared` chat.ts). Stub until the agent track lands;
// the Chat page and chat API call only this.
import type { Chat, ChatAttachment, ChatEvent, ChatTurnMessage } from '@hivemind/shared';

export interface ChatTurnInput {
  ownerId: string;
  chat: Chat;
  /** Earlier messages (a 'summary' message stands for compacted older turns). */
  history: ChatTurnMessage[];
  message: ChatTurnMessage;
  attachments: ChatAttachment[];
  signal: AbortSignal;
}

export async function* chatAgentTurn(_input: ChatTurnInput): AsyncGenerator<ChatEvent> {
  yield { type: 'error', message: 'The chat agent is not built yet.' };
}
