// R184: "read that to me", typed or said. The model decides to call read_aloud (no word matching in code); the tool
// only hands the page a `read_aloud` event, and the page reads the text with the chat's voice, once.
import type { ChatEvent } from '@hivemind/shared';
import type { AgentTool } from './chatAgent.js';

/** The most a read_aloud text may be (the page reads it in sentence pieces). */
export const READ_ALOUD_MAX = 20_000;

export function readAloudTools(o: {
  /** The text of the last answer before this turn, when the server can find it (else the page uses its own). */
  lastAnswer?: () => string | undefined;
}): AgentTool[] {
  return [
    {
      def: {
        type: 'function',
        function: {
          name: 'read_aloud',
          description:
            'Read text aloud to the user on their screen, with their chosen voice. Use it when the user asks you to read something to them or say it out loud. what: "last_answer" reads your previous answer; "text" reads the text you give (write it as plain spoken sentences, no code or tables). After calling it, answer with one short line at most.',
          parameters: {
            type: 'object',
            properties: {
              what: { type: 'string', enum: ['last_answer', 'text'], description: 'last_answer = your previous answer; text = the text you give' },
              text: { type: 'string', description: 'What to read aloud (only with what = "text")' },
            },
            required: ['what'],
          },
        },
      },
      label: (a) => (a.what === 'text' ? 'Reading it aloud' : 'Reading the last answer aloud'),
      run: async (a) => {
        const what = a.what === 'text' ? 'text' : 'last_answer';
        if (what === 'text') {
          const text = typeof a.text === 'string' ? a.text.trim().slice(0, READ_ALOUD_MAX) : '';
          if (!text) throw new Error('Give the text to read aloud (or what: "last_answer")');
          const event: ChatEvent = { type: 'read_aloud', what, text };
          return { text: 'The page is reading it aloud now. Do not repeat the text; one short line at most.', event };
        }
        let last: string | undefined;
        try {
          last = o.lastAnswer?.()?.trim().slice(0, READ_ALOUD_MAX) || undefined;
        } catch {
          last = undefined;
        }
        const event: ChatEvent = { type: 'read_aloud', what, ...(last && { text: last }) };
        return { text: 'The page is reading your previous answer aloud now. Do not repeat it; one short line at most.', event };
      },
    },
  ];
}
