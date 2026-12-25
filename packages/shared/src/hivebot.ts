// R180: HiveBot works in its own chats (the chat agent in a HiveBot chat). The contract between the server, the web
// page (r181) and the robot / Windows app. HiveBot chats live in their own tables, never in the own chats.
import type { ChatEvent, ChatTurnMessage } from './chat.js';

/** talk = a fast spoken answer (no planner); agent = the chat agent; auto = HiveMind chooses. */
export type HiveBotChatMode = 'talk' | 'agent' | 'auto';
export type HiveBotDeviceKind = 'robot' | 'pc' | 'browser';

/** POST /api/hivebot/chats/message: one message into a HiveBot chat; the answer comes as a stream (SSE) of HiveBotEvents. */
export interface HiveBotMessageRequest {
  /** Which robot, app or tab this is (a robot token: its own robot when left out). */
  device?: string;
  kind?: HiveBotDeviceKind;
  /** Optional: this chat (else the device's current chat, else a new one). */
  chatId?: string;
  /** Who answers ("ultron"); the switch to another character stays in the same chat. */
  character?: string;
  text: string;
  mode?: HiveBotChatMode;
  /** Can only make it stricter: a guest or a locked device only ever gets a locked chat. */
  guest?: boolean;
  locked?: boolean;
  /** For retries: the same messageId twice runs once. */
  messageId?: string;
}

/** What a spoken line is about. */
export type SpeakKind = 'ack' | 'progress' | 'ask' | 'answer' | 'error';

/**
 * C2: a whole sentence (or 1-3) to say out loud with the character's voice (/api/voice/speak). Written by the model; no
 * code, tables, links or file paths. The chat keeps the full answer. `live`, `thinking` and tool rows are never spoken.
 */
export interface SpeakEvent {
  type: 'speak';
  seq: number;
  character?: string;
  kind: SpeakKind;
  text: string;
}

/** The first event of a stream: which chat the message went to. */
export interface HiveBotChatEvent {
  type: 'chat';
  chatId: string;
  title: string;
  isNew: boolean;
  lock: 'locked' | 'unlocked';
  /** What runs: talk (fast spoken answer) or agent. */
  mode: 'talk' | 'agent';
  /** The same messageId was sent before: nothing new runs (done = answered then; running = follow it with …/live). */
  repeat?: 'done' | 'running';
  /** R190: who answers. A second `chat` event in the same stream = another character took over (hand_over). */
  character?: string;
}

/** A message waits behind a running answer of the same chat (it runs next). */
export interface HiveBotQueuedEvent {
  type: 'queued';
  position: number;
}

/** Every event of a HiveBot chat stream (POST …/message and GET …/:id/live). */
export type HiveBotEvent = ChatEvent | SpeakEvent | HiveBotChatEvent | HiveBotQueuedEvent | { type: 'user'; message: ChatTurnMessage };

/** One stored message of a HiveBot chat as the page shows it (GET /api/hivebot/chats/:id). */
export interface HiveBotStoredMessage {
  id: number;
  role: 'user' | 'assistant';
  character?: string;
  text: string;
  turnId?: string;
  messageId?: string;
  /** running = the answer is still being written; stopped / error = it broke off. */
  status?: 'done' | 'running' | 'stopped' | 'error';
  /** The agent's steps (tools, files, pictures) as in a normal chat. */
  events?: ChatEvent[];
  /** Files, pictures, model, and what was said out loud. */
  /** R187: a user message's pictures (data-folder paths) are kept in meta.images; files and 3D marks in meta.files / meta.marks. */
  meta?: ChatTurnMessage['meta'] & { spoken?: string; mode?: 'talk' | 'agent'; images?: string[] };
  createdAt: number;
}

/** Settings → HiveBot chats (owner only). */
export interface HiveBotChatSettings {
  /** Off (default): HiveBot chats only ever use local models; when no local model can do it, it says so. */
  cloud: boolean;
}

/** The four "read each other's chats" tools (read only). */
export const HIVEBOT_READ_TOOLS = ['search_hivebot_chats', 'read_hivebot_chat'] as const;
export const MY_CHATS_READ_TOOLS = ['search_my_chats', 'read_my_chat'] as const;
