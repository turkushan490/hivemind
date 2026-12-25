// R184: a turn said in the chat's conversation mode. The page sends `spoken: true` (stored as meta.saidAloud);
// the model is told its answer is heard, not read. Guidance only: the words are always the model's own.
import type { ChatTurnMessage } from '@hivemind/shared';

export const SPOKEN_NOTE =
  '\n\nSPOKEN CONVERSATION: the user said this message out loud and hears your answer read aloud as you write it. Answer in short, plain spoken sentences, most important first. No tables, code blocks, links or long lists unless asked for (they are skipped when read aloud; say where to find them instead). Tools and work go on as usual; say briefly what you are doing.';

/** True for a body field `spoken: true` (anything else: not spoken). */
export const isSpoken = (v: unknown): boolean => v === true;

/** The system-prompt note for a spoken turn ('' otherwise). */
export const spokenNote = (message: Pick<ChatTurnMessage, 'meta'> | undefined): string => (message?.meta?.saidAloud ? SPOKEN_NOTE : '');
