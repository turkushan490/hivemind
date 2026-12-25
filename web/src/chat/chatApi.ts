import type { AnswerRating, RatingWhy } from '@hivemind/shared';
import type { TurnEnd } from './turnLife';
// The web client for the HiveMind Chat API (own chat, not HiveBot): chats + their messages, and the streaming
// turn endpoint whose server-sent events are the shared ChatEvent union.
import type { Chat, ChatArtifact, ChatAttachment, ChatEvent, ChatFile, ChatLock, ChatTurnMessage, Model3dMarks } from '@hivemind/shared';
import { api } from '../api';

/** A stored message carries the turn's event stream too, so chips render after a reload. */
export type StoredMessage = ChatTurnMessage & { events?: ChatEvent[] };

/** The presets a new chat can start from (a parallel lane will replace this with the real registry). */
export interface Preset {
  id: string;
  label: string;
  hint: string;
  /** A one-character glyph for the preset button. */
  glyph: string;
  lock?: ChatLock;
}
export const PRESETS: Preset[] = [
  { id: 'chat', label: 'Chat', hint: 'An open conversation.', glyph: '💬' },
  { id: 'agent', label: 'Agent', hint: 'Plans, uses tools and workflows, checks its work.', glyph: '🤖' },
  { id: 'prompt', label: 'Prompt', hint: 'Turns an idea into a polished prompt.', glyph: '✍️' },
  { id: 'picturePrompt', label: 'Picture prompt', hint: 'Turns a description into an image-generation prompt.', glyph: '🖼️' },
  { id: 'skillMaker', label: 'Skill maker', hint: 'Builds a reusable skill with you.', glyph: '🧩' },
  { id: 'builder', label: 'Builder', hint: 'Talks, then builds a project.', glyph: '🏗️' },
];
export const presetOf = (id: string): Preset => PRESETS.find((p) => p.id === id) ?? { id, label: id, hint: '', glyph: '💬' };

export const listChats = (trash = false) => api<{ chats: Chat[] }>(`/api/chats${trash ? '?trash=1' : ''}`).then((r) => r.chats);
export const createChat = (preset: string, lock: ChatLock) => api<Chat>('/api/chats', { body: { preset, lock } });
export const getChat = (id: string) => api<{ chat: Chat; messages: StoredMessage[] }>(`/api/chats/${id}`);
export const patchChat = (id: string, body: Partial<{ title: string; pinned: boolean; lock: ChatLock; attachments: ChatAttachment[]; unloadWhenDone: boolean }>) =>
  api<Chat>(`/api/chats/${id}`, { method: 'PATCH', body });
export const trashChat = (id: string) => api<Chat>(`/api/chats/${id}/trash`, { method: 'POST' });
export const restoreChat = (id: string) => api<Chat>(`/api/chats/${id}/restore`, { method: 'POST' });
/** Archive chats (MD summary + the whole chat compressed, in Memory → chat-archive): by id, or all but pinned / open / running. */
export const archiveChats = (body: { ids: string[] } | { all: true; open?: string }) =>
  api<{ archived: { id: string; title: string; path: string; hidden: boolean }[]; skipped: { id: string; title: string; why: string }[] }>('/api/chats/archive', { body });
/** Delete for good; `deleteArtifacts` = the artifact ids to delete from disk too (the rest stay). */
export const deleteChat = (id: string, deleteArtifacts: string[] = []) =>
  api<{ ok: true; artifacts: ChatArtifact[] }>(`/api/chats/${id}?only=${encodeURIComponent(deleteArtifacts.join(','))}`, { method: 'DELETE' });

/** What a chat export holds: 'zip' = chat.md plus every picture and file; 'md' = the Markdown only. */
export type ChatExportKind = 'zip' | 'md';

/** The download link of a chat export (the server sends it as an attachment, with the chat title as file name). */
export const chatExportUrl = (chatId: string, kind: ChatExportKind) => `/api/chats/${encodeURIComponent(chatId)}/export.${kind}`;

/**
 * Downloads a chat as a zip (chat.md + all files) or as Markdown only. Fetches first, so a failure (e.g. the chat
 * is gone) throws instead of saving an error page; resolves with the file name once the browser saves it.
 */
export async function exportChat(chatId: string, kind: ChatExportKind): Promise<string> {
  const res = await fetch(chatExportUrl(chatId, kind));
  if (!res.ok) {
    const e = await res.json().catch(() => ({}));
    throw new Error((e as { error?: string }).error ?? `HTTP ${res.status}`);
  }
  const m = (res.headers.get('content-disposition') ?? '').match(/filename\*=UTF-8''([^;]+)/i);
  const name = m ? decodeURIComponent(m[1]) : `chat.${kind}`;
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  return name;
}

/**
 * Runs one agent turn and calls onEvent for each ChatEvent as it streams in. The returned function aborts the turn.
 * Resolves when the stream ends (the final 'done'/'error' event has already been delivered through onEvent).
 */
/** What the turn stream sends besides ChatEvents: the stored user message first. */
export type TurnEvent = ChatEvent | { type: 'user'; message: StoredMessage } | { type: 'queued'; queue: QueuedMessage[] };

/** R68: a message waiting for this chat's answer to end, kept on the server (per chat). */
export interface QueuedMessage {
  id: string;
  text: string;
  images: string[];
  files: ChatFile[];
  /** R159: marks painted on a 3D model, sent with this message. */
  marks?: Model3dMarks;
  at: string;
}
/** R68: this chat's waiting messages (an idle chat sends the first one now). */
export const getQueue = (chatId: string) => api<{ queue: QueuedMessage[]; running: boolean }>(`/api/chats/${chatId}/queue`, { quiet: true });
/** R68: add a message to this chat's line on the server; it goes out when the running answer ends. */
export const queueMessage = (chatId: string, m: { text: string; images: string[]; files: ChatFile[]; marks?: Model3dMarks }) =>
  api<{ queue: QueuedMessage[]; running: boolean }>(`/api/chats/${chatId}/queue`, { body: m });
export const unqueueMessage = (chatId: string, id: string) => api<{ queue: QueuedMessage[] }>(`/api/chats/${chatId}/queue/${encodeURIComponent(id)}`, { method: 'DELETE' });

/** R77: change a waiting message's text before it goes out. */
export const editQueuedMessage = (chatId: string, id: string, text: string) =>
  api<{ queue: QueuedMessage[] }>(`/api/chats/${chatId}/queue/${encodeURIComponent(id)}`, { method: 'PATCH', body: { text } });

/**
 * R77: edit a message you sent and answer the new text (streamed like a turn). A running answer stops first; the old
 * message and its answers stay as an earlier version. images = kept paths and/or new data URLs; files = chat files.
 */
export const editTurn = (chatId: string, messageId: string, m: { text: string; images: string[]; files: ChatFile[] }, onEvent: (ev: TurnEvent) => void) =>
  readTurn(`/api/chats/${chatId}/messages/${encodeURIComponent(messageId)}/edit`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(m) }, onEvent);

/** R73: 👍/👎 on a chat picture ('none' takes the vote back); why = what was wrong (👎 only). */
export const votePicture = (chatId: string, path: string, vote: 'up' | 'down' | 'none', why?: string) =>
  // R76: quiet: a vote never shows a red error (the page says what happened itself).
  api<{ ok: boolean; saved?: string; note?: string }>(`/api/chats/${chatId}/pictures/vote`, { method: 'POST', body: { path, vote, ...(why && { why }) }, quiet: true });

/** R126: how an answer went ('none' takes it back); it goes into the datasheet of the model that wrote it. */
export const rateAnswer = (chatId: string, messageId: string, vote: AnswerRating | 'none', why?: RatingWhy) =>
  api<{ ok: boolean; model: string }>(`/api/chats/${chatId}/messages/${messageId}/rate`, { method: 'POST', body: { vote, ...(why && { why }) }, quiet: true });

/** R68: when the last bytes (events or keep-alive pings) came in on a turn stream: a quiet tool step is not a dead line. */
let lastAlive = 0;
export const lastStreamAlive = () => lastAlive;

/** Ask the server to stop this chat's running answer; the open stream then still delivers the saved answer. */
/** R71: `word` = the user typed "stop"/"wait" instead of pressing Stop (the saved reason says so). */
export const stopTurn = (chatId: string, word?: string) => api<{ stopped: boolean }>(`/api/chats/${chatId}/stop`, { method: 'POST', quiet: true, ...(word && { body: { word } }) });

/** Summarise older messages into one the model reads instead (they stay visible). */
export const compactChat = (chatId: string) => api<{ message: StoredMessage }>(`/api/chats/${chatId}/compact`, { method: 'POST', body: {} });

/** Answer the last (or the given) user message again. */
export const retryTurn = (chatId: string, onEvent: (ev: TurnEvent) => void, messageId?: string) => runTurn(chatId, { messageId }, onEvent, 'retry');

/** Pick up an answer that stopped (failed, out of steps, cut off by a restart): keeps it, does only what is left. */
export const continueTurn = (chatId: string, onEvent: (ev: TurnEvent) => void, messageId?: string, auto = false) =>
  runTurn(chatId, { messageId, ...(auto && { auto: true }) }, onEvent, 'continue');

export function runTurn(
  chatId: string,
  input: { text?: string; images?: string[]; files?: ChatFile[]; marks?: Model3dMarks; messageId?: string; auto?: boolean; /** R184: said in conversation mode. */ spoken?: boolean },
  onEvent: (ev: TurnEvent) => void,
  path: 'turn' | 'retry' | 'continue' = 'turn',
): { done: Promise<TurnEnd>; abort: () => void } {
  return readTurn(`/api/chats/${chatId}/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) }, onEvent);
}

/**
 * Attach to the answer this chat is still working on (after a reload or coming back to the chat): what it wrote so
 * far comes first, then the rest. Resolves at once when nothing is running.
 */
export const attachTurn = (chatId: string, onEvent: (ev: TurnEvent) => void) => readTurn(`/api/chats/${chatId}/live`, { method: 'GET' }, onEvent);

export function readTurn(url: string, init: RequestInit, onEvent: (ev: TurnEvent) => void): { done: Promise<TurnEnd>; abort: () => void } {
  const ctl = new AbortController();
  const done = (async (): Promise<TurnEnd> => {
    const res = await fetch(url, { ...init, signal: ctl.signal });
    if (res.status === 204) return 'none';
    if (!res.ok || !res.body) {
      const e = await res.json().catch(() => ({}));
      throw new Error((e as { error?: string }).error ?? `HTTP ${res.status}`);
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      // A read that fails (the phone slept, the network dropped) is a dropped line, not an error: the answer goes on.
      const r = await reader.read().catch((e: Error) => {
        if (e.name === 'AbortError') throw e;
        return { done: true as const, value: undefined };
      });
      const { done: finished, value } = r;
      if (finished) return 'dropped';
      lastAlive = Date.now();
      buf += dec.decode(value, { stream: true });
      let i: number;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 2);
        if (!line.startsWith('data:')) continue; // ': working' keep-alive comments
        const data = line.slice(5).trim();
        if (data === '[DONE]') return 'done';
        try {
          onEvent(JSON.parse(data) as TurnEvent);
        } catch {
          // A half-written frame: ignore it.
        }
      }
    }
  })();
  return { done, abort: () => ctl.abort() };
}
