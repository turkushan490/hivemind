// The HiveMind Chat contract (own front end, not HiveBot): chats, what is attached to them, and the events one agent
// turn streams. The web Chat page, the chat storage API and the chat agent all speak this.

/** Locked = only safe models and normal data. Unlocked = uncensored models plus the hidden workflows/files/skills/memory. */
export type ChatLock = 'locked' | 'unlocked';

/** How hard a question is; the agent picks a model per level (Settings → Chat). */
export type ChatLevel = 'easy' | 'normal' | 'hard';

/** Something attached to a chat with "/". It stays on the chat (every later turn gets it) until removed. */
export interface ChatAttachment {
  kind: 'skill' | 'project' | 'memory' | 'model' | 'workflow' | 'file';
  id: string;
  name: string;
}

/** Something a chat made (a workflow, a file, a picture, a skill): offered for deletion with the chat. */
export interface ChatArtifact {
  kind: 'workflow' | 'file' | 'image' | 'skill';
  id: string;
  name: string;
  /** Path under the data folder for files/images. */
  path?: string;
}

export interface ChatTurnMessage {
  id: string;
  role: 'user' | 'assistant' | 'summary';
  text: string;
  /** Pictures sent with the message: data-folder paths. */
  images?: string[];
  createdAt: string;
  meta?: {
    model?: string;
    level?: ChatLevel;
    /** Quick-answer buttons the assistant offered with a question. */
    buttons?: string[];
    workflows?: { id: string; name: string }[];
    verified?: boolean;
  };
}

export interface Chat {
  id: string;
  title: string;
  lock: ChatLock;
  /** Preset that started it: 'agent' | 'prompt' | 'picturePrompt' | 'chat' | 'skillMaker' | 'builder' … */
  preset: string;
  attachments: ChatAttachment[];
  artifacts: ChatArtifact[];
  pinned?: boolean;
  /** Set when it is in the trash. */
  deletedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

/** What one agent turn streams to the Chat page (server-sent events, one JSON per event). */
export type ChatEvent =
  | { type: 'token'; text: string }
  | { type: 'thinking'; text: string }
  | { type: 'model'; model: string; level: ChatLevel; reason: string }
  | { type: 'tool'; name: string; status: 'start' | 'done' | 'error'; detail?: string }
  | { type: 'workflow'; id: string; name: string; status: 'made' | 'running' | 'done' | 'error'; runId?: string }
  | { type: 'artifact'; artifact: ChatArtifact }
  | { type: 'ask'; question: string; buttons: string[] }
  | { type: 'loop'; note: string }
  | { type: 'verify'; ok: boolean; note: string }
  | { type: 'done'; message: ChatTurnMessage }
  | { type: 'error'; message: string };

/** Settings → Chat: which model per level, for locked and unlocked chats ("providerId/model"). */
export interface ChatModelSettings {
  locked: Record<ChatLevel, string>;
  unlocked: Record<ChatLevel, string>;
  /** Reads pictures for a model that can't see them. */
  pictureReader: { locked: string; unlocked: string };
}
