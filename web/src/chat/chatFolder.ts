// R60: the chat's own files (files/chats/<id>/) on the web: the right panel's "Chat files" list and the
// delete-for-good confirm. Deleting a chat for good removes its folder; files in projects always stay.
import type { ChatFolderEntry } from '@hivemind/shared';
import { api } from '../api';

export interface ChatFolder {
  files: ChatFolderEntry[];
  count: number;
  bytes: number;
}

export interface ToProjectResult {
  project: { id: string; name: string };
  done: { from: string; to: string; moved: boolean; kept?: string }[];
  failed: { from: string; error: string }[];
  count: number;
  bytes: number;
}

export const loadChatFolder = (chatId: string) => api<ChatFolder>(`/api/chats/${chatId}/files`, { quiet: true });
export const deleteChatFolderFile = (chatId: string, path: string) => api<{ ok: true; count: number; bytes: number }>(`/api/chats/${chatId}/files?path=${encodeURIComponent(path)}`, { method: 'DELETE' });
export const chatFilesToProject = (chatId: string, body: { paths: string[]; project: string; move: boolean; to?: string }) =>
  api<ToProjectResult>(`/api/chats/${chatId}/files/to-project`, { body });

/** "512 B", "14.2 KB", "3.1 MB". */
export const sizeLabel = (n: number): string => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

/** Is this data path in the chat's own folder (it goes when the chat is deleted for good)? */
export const inChatFolder = (chatId: string, path: string) => path.replace(/\\/g, '/').replace(/^\/+/, '').startsWith(`chats/${chatId}/`);
/** A project file: never deleted with a chat. */
export const inProject = (path: string) => /^[/\\]*projects[/\\]/.test(path);

/** The delete-for-good confirm line: how many chat files go, and that project files stay. */
export function deleteFolderLine(f: { count: number; bytes: number } | null, chats = 1): string {
  if (!f) return 'Counting the chat files…';
  if (!f.count) return `${chats > 1 ? 'They have' : 'It has'} no chat files. Files in projects stay.`;
  return `${f.count} chat file${f.count === 1 ? '' : 's'} (${sizeLabel(f.bytes)}) in ${chats > 1 ? 'their chat folders' : 'its chat folder'} will be deleted too. Files copied or moved into a project stay.`;
}

/** The toast after copying or moving: how many went where, which stayed in the chat, which failed. */
export function toProjectToast(r: ToProjectResult, move: boolean): string {
  const n = r.done.length;
  const kept = r.done.filter((d) => d.kept).length;
  return [
    n ? `${move ? 'Moved' : 'Copied'} ${n} file${n === 1 ? '' : 's'} into ${r.project.name}` : `Nothing went into ${r.project.name}`,
    ...(move && kept ? [`${kept} picture${kept === 1 ? '' : 's'} also stay${kept === 1 ? 's' : ''} in the chat (shown in a message)`] : []),
    ...(r.failed.length ? [`${r.failed.length} failed: ${r.failed[0].error}`] : []),
  ].join(' · ');
}
