// R181: the HiveBot chats inside the Chat page ("My chats" | "HiveBot" at the bottom of the chat list). The two lists
// are never mixed: this file talks only to /api/hivebot/chats/*. Sending, following live and stopping use r180's
// routes (POST /api/hivebot/chats/message, GET .../:id/live, POST .../:id/stop); an older server answers 404 and the
// view says it can only show the chat.
import type { ChatEvent, ChatFile, ChatFolderEntry, Model3dMarks, PictureVote } from '@hivemind/shared';
import { api } from '../api';
import type { HiveBotChat, HiveBotMessage } from '../pages/HiveBotChatList';
import { readTurn } from './chatApi';
import type { TurnEnd } from './turnLife';

export type ListMode = 'mine' | 'hivebot' | 'extern';
const KEY = 'hm.chatList';

/** Which list the chat page shows, remembered per browser (private windows and blocked storage: "My chats"). */
export function loadListMode(): ListMode {
  try {
    const m = localStorage.getItem(KEY);
    return m === 'hivebot' || m === 'extern' ? m : 'mine';
  } catch {
    return 'mine';
  }
}
export function saveListMode(m: ListMode) {
  try {
    localStorage.setItem(KEY, m);
  } catch {
    /* a convenience only */
  }
}

const OPEN_KEY = 'hm.hbChat';
/** R298: the HiveBot chat that was open in this browser; undefined = an empty new chat. */
export function loadHiveBotChat(): string | undefined {
  try {
    return localStorage.getItem(OPEN_KEY) || undefined;
  } catch {
    return undefined;
  }
}
export function saveHiveBotChat(id?: string) {
  try {
    if (id) localStorage.setItem(OPEN_KEY, id);
    else localStorage.removeItem(OPEN_KEY);
  } catch {
    /* a convenience only */
  }
}

/** The device name this page uses for its HiveBot turns. */
export const CHAT_PAGE_DEVICE = 'chat-page';

export const getHiveBotChat = (id: string) => api<{ chat: HiveBotChat; messages: HiveBotMessage[] }>(`/api/hivebot/chats/${encodeURIComponent(id)}?last=200`, { quiet: true });

/** R298: may the remembered chat open again? Not when it is deleted, archived or locked now; without a connection: yes. */
export const stillOpen = (id: string): Promise<boolean> =>
  api<{ chat: HiveBotChat }>(`/api/hivebot/chats/${encodeURIComponent(id)}?last=1`, { quiet: true }).then(
    ({ chat }) => !chat.archived,
    (e) => !((e as { status?: number }).status! >= 400 && (e as { status?: number }).status! < 500),
  );

/** One message to a HiveBot chat; the answer comes as the normal chat events (plus `speak`, not read aloud here). */
export function sendHiveBotMessage(
  chatId: string,
  text: string,
  onEvent: (ev: ChatEvent) => void,
  /** R187: pictures (data URLs), files of this chat (from uploadHiveBotFile) and marks painted on a 3D model. */
  along?: { images?: string[]; files?: ChatFile[]; marks?: Model3dMarks },
  /** R184: said in conversation mode (the server may give it the graphics card first). */
  spoken = false,
): { done: Promise<TurnEnd>; abort: () => void } {
  const body = {
    device: CHAT_PAGE_DEVICE,
    kind: 'browser',
    // The screen shows an empty new chat: never quietly go on in the last one.
    ...(chatId ? { chatId } : { newChat: true }),
    text,
    mode: 'auto',
    ...(spoken && { spoken: true }),
    messageId: `web-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    ...(along?.images?.length && { images: along.images }),
    ...(along?.files?.length && { files: along.files }),
    ...(along?.marks && { marks: along.marks }),
  };
  return readTurn('/api/hivebot/chats/message', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, (ev) => onEvent(ev as ChatEvent));
}

/** Join the answer this HiveBot chat is still working on (started on the robot, the app or another tab). */
export const attachHiveBot = (chatId: string, onEvent: (ev: ChatEvent) => void) => readTurn(`/api/hivebot/chats/${encodeURIComponent(chatId)}/live`, { method: 'GET' }, (ev) => onEvent(ev as ChatEvent));

export const stopHiveBot = (chatId: string) => api<{ stopped: boolean }>(`/api/hivebot/chats/${encodeURIComponent(chatId)}/stop`, { method: 'POST', quiet: true });

/** R187: 👍/👎 on a picture of a HiveBot chat (kept on its answer and in the picture preferences). */
export const voteHiveBotPicture = (chatId: string, path: string, vote: PictureVote | 'none', why?: string) =>
  api<{ ok: boolean; saved?: string }>(`/api/hivebot/chats/${encodeURIComponent(chatId)}/pictures/vote`, { method: 'POST', body: { path, vote, ...(why && { why }) }, quiet: true });

// R187: a HiveBot chat's own files (owner only).
const filesUrl = (chatId: string) => `/api/hivebot/chats/${encodeURIComponent(chatId)}/files`;
export const listHiveBotFiles = (chatId: string) => api<{ files: ChatFolderEntry[]; count: number; bytes: number }>(filesUrl(chatId), { quiet: true });
export const deleteHiveBotFile = (chatId: string, path: string) => api<{ ok: boolean }>(`${filesUrl(chatId)}?path=${encodeURIComponent(path)}`, { method: 'DELETE' });
/** One file from the PC for the next message; the reply goes along with it as `files`. */
export async function uploadHiveBotFile(chatId: string, file: File): Promise<ChatFile> {
  const data = await new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(new Error(`Could not read ${file.name}`));
    r.readAsDataURL(file);
  });
  return api<ChatFile>(filesUrl(chatId), { method: 'POST', body: { name: file.name, data } });
}

/** The answer text of a turn so far, from its events (a redo throws the text away). */
export function answerSoFar(events: ChatEvent[]): string {
  let t = '';
  for (const e of events) {
    if (e.type === 'token') t += e.text;
    else if (e.type === 'redo') t = '';
  }
  return t;
}
