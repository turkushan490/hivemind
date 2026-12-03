// Track C: the typed chat on top of the memory backbone (server/src/services/hivebotSessions.ts +
// the /v1 chat endpoint). A chat message becomes a POST /v1/chat/completions call; one stable
// `vars.session` id keeps the conversation going across messages AND across agent/model switches.

export type ChatMode = 'unlocked' | 'picture' | 'locked' | 'talkbuild';

export interface ChatModeInfo {
  id: ChatMode;
  label: string;
  /** One line under the picker. */
  hint: string;
  /** Instruction sent (as a system message) to a raw model; canvases read it from `{{vars.mode}}`. */
  system: string;
}

/** The four modes the owner asked for (unlocked / picture / locked / talk-&-build). */
export const CHAT_MODES: ChatModeInfo[] = [
  { id: 'unlocked', label: 'Unlocked', hint: 'Open conversation — no limits.', system: '' },
  {
    id: 'picture',
    label: 'Picture prompt',
    hint: 'Turns what you describe into a vivid image-generation prompt.',
    system:
      'Picture-prompt mode: turn what the user describes into one vivid, detailed image-generation prompt (subject, style, lighting, composition, mood). Reply with just the prompt unless they ask for more.',
  },
  {
    id: 'locked',
    label: 'Locked',
    hint: 'Guest/locked — no home control, settings or rule changes.',
    system:
      'Locked mode (guest): you are locked. Do not control the home, change settings or rules, or run build/agent actions. Just talk and answer questions.',
  },
  {
    id: 'talkbuild',
    label: 'Talk & build',
    hint: 'Asks you questions first, then builds once it has enough.',
    system:
      'Talk-and-build mode: before building anything, ask the user the questions you need to get it right. Once you have enough detail, build it. Keep questions short and only ask what matters.',
  },
];

export interface ChatTurn {
  role: 'user' | 'assistant';
  content: string;
}

/** What the conversation talks to: a canvas (agent/workflow) or a single raw model. */
export interface ChatTarget {
  /** The /v1 model id: a canvas id, or `<provider>/<model>` for a raw model. */
  id: string;
  /** A saved canvas/workflow (keeps its conversation server-side via the session). */
  isAgent: boolean;
  /** A HiveBot "brain" canvas: who answers is chosen with `vars.character`. */
  isHiveBot?: boolean;
}

/** The hivemind_vars every call carries: the stable session id, the mode, and the lock flag. */
export function modeVars(mode: ChatMode, session: string): Record<string, string> {
  return { session, mode, locked: mode === 'locked' ? 'true' : 'false' };
}

export interface BuildOpts {
  target: ChatTarget;
  /** HiveBot character: a name, or 'auto' to let HiveMind pick. Only used for HiveBot brains. */
  character?: string;
  mode: ChatMode;
  session: string;
  /** The conversation so far (not including the new question). */
  transcript: ChatTurn[];
  question: string;
}

export interface ChatBody {
  model: string;
  stream: true;
  messages: { role: string; content: string }[];
  hivemind_vars: Record<string, string>;
}

/**
 * The POST /v1/chat/completions body for one message.
 * - Agents (canvases) keep the conversation server-side under the stable `vars.session` id, so only the new
 *   message is sent and context carries across agent switches (hivebotSessions injects the history).
 * - Raw models have no server session, so the whole transcript is sent and the mode goes in a system message.
 */
export function buildChatBody(o: BuildOpts): ChatBody {
  const vars = modeVars(o.mode, o.session);
  if (o.target.isAgent) {
    // HiveBot brains route by vars.character ('auto' = HiveMind picks). Plain canvases get no character.
    if (o.target.isHiveBot) vars.character = o.character || 'auto';
    return { model: o.target.id, stream: true, messages: [{ role: 'user', content: o.question }], hivemind_vars: vars };
  }
  const sys = CHAT_MODES.find((m) => m.id === o.mode)?.system ?? '';
  const messages = [
    ...(sys ? [{ role: 'system', content: sys }] : []),
    ...o.transcript.map((t) => ({ role: t.role, content: t.content })),
    { role: 'user', content: o.question },
  ];
  return { model: o.target.id, stream: true, messages, hivemind_vars: vars };
}
