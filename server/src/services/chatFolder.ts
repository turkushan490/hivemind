// R60: every chat has its own file folder (files/chats/<chatId>/): the pictures it made stay at the top, files dropped,
// pasted or picked in the chat go in files/. The folder lives exactly as long as the chat: trash and archive keep it,
// deleting the chat for good removes the whole folder. Files copied or moved into a project live in the project
// folder and never go with the chat.
import type { Chat, ChatFolderEntry, FileChange } from '@hivemind/shared';
import { readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { extname, join, relative, sep } from 'node:path';
import { db } from '../db/index.js';
import { filesDir, safePath, writeUnique } from './files.js';
import { isOffice, officeText } from './officeFile.js';
import { isProjectHidden, writeProjectFile } from './projects.js';

const fail = (status: number, message: string) => Object.assign(new Error(message), { statusCode: status });
const PICTURE = /\.(png|jpe?g|webp|gif|avif|bmp)$/i;

/** The chat's folder inside the files folder ("chats/<id>"); a chat id is never a path. */
export function chatDir(chatId: string): string {
  if (!/^[\w-]{1,64}$/.test(chatId)) throw fail(400, 'Not a valid chat');
  return `chats/${chatId}`;
}

/** A file name safe to store: no folders, no odd characters, never empty. */
export function chatFileName(name: string): string {
  const base = String(name ?? '').replace(/\\/g, '/').split('/').pop() ?? '';
  const clean = base
    .replace(/[\u0000-\u001f<>:"|?*]/g, '')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 120);
  return clean || 'file';
}

/**
 * The one way a file gets into a chat's folder (uploads from the PC, files the chat makes): chats/<id>/<sub>/<name>,
 * never overwriting ("x.md" → "x (2).md"), hidden for an unlocked chat like its pictures. Returns the data path.
 */
export function saveInChatFolder(ownerId: string, chat: Pick<Chat, 'id' | 'lock'>, name: string, data: Buffer | string, opts: { sub?: string } = {}): string {
  const sub = (opts.sub ?? 'files').replace(/^\/+|\/+$/g, '');
  return writeUnique(`${chatDir(chat.id)}/${sub ? `${sub}/` : ''}${chatFileName(name)}`, data, ownerId, { hidden: chat.lock === 'unlocked' });
}

/** Every file in the chat's folder (pictures and files), newest first. */
export function listChatFolder(chatId: string): ChatFolderEntry[] {
  const root = safePath(chatDir(chatId));
  const out: ChatFolderEntry[] = [];
  const walk = (dir: string) => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return; // no folder yet: no files
    }
    for (const name of names) {
      const full = join(dir, name);
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      // R292: the steps of a 3D model belong to its card, they are no file to open.
      else if (name.endsWith('.build.gz')) continue;
      else out.push({ path: relative(filesDir, full).split(sep).join('/'), name, size: st.size, modified: st.mtime.toISOString(), picture: PICTURE.test(name) });
    }
  };
  walk(root);
  return out.sort((a, b) => b.modified.localeCompare(a.modified) || a.name.localeCompare(b.name));
}

/** How many files the chat's folder holds and their size (for the delete-for-good confirm). */
export function chatFolderSummary(chatId: string): { count: number; bytes: number } {
  const files = listChatFolder(chatId);
  return { count: files.length, bytes: files.reduce((n, f) => n + f.size, 0) };
}

/** Is this data path inside this chat's folder? */
export const inChatFolder = (chatId: string, path: string) => String(path ?? '').replace(/\\/g, '/').replace(/^\/+/, '').startsWith(`${chatDir(chatId)}/`);

/**
 * A chat file from what a person or model wrote: its data path, its name ("notes.md"), or a name without case. An
 * unknown name lists what there is.
 */
export function findChatFile(chatId: string, ref: string): ChatFolderEntry {
  const want = String(ref ?? '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!want) throw fail(400, 'Give the chat file (its name or path)');
  const files = listChatFolder(chatId);
  const hit =
    files.find((f) => f.path === want) ??
    files.find((f) => f.path.endsWith(`/${want}`)) ??
    files.find((f) => f.name === want) ??
    files.find((f) => f.name.toLowerCase() === want.toLowerCase());
  if (hit) return hit;
  throw fail(404, files.length ? `This chat has no file "${want}". Its files: ${files.slice(0, 40).map((f) => f.name).join(', ')}` : 'This chat has no files yet');
}

const dropRow = (path: string) => db.prepare('DELETE FROM files WHERE path = ?').run(path);

/** Deletes one file of the chat's folder (nothing outside it). */
export function deleteChatFolderFile(chatId: string, path: string) {
  if (!inChatFolder(chatId, path)) throw fail(400, 'Not a file of this chat');
  const f = findChatFile(chatId, path);
  rmSync(safePath(f.path), { force: true });
  dropRow(f.path);
}

/** Deleting a chat for good: its whole folder goes (project files never live here, so they stay). */
export function removeChatFolder(chatId: string): { count: number; bytes: number } {
  const gone = chatFolderSummary(chatId);
  rmSync(safePath(chatDir(chatId)), { recursive: true, force: true });
  const prefix = `${chatDir(chatId)}/`;
  db.prepare('DELETE FROM files WHERE substr(path, 1, ?) = ?').run(prefix.length, prefix);
  return gone;
}

/** Is this file shown in the chat (a picture in a message)? Then "move" keeps it in the chat too. */
function shownInChat(chatId: string, path: string): boolean {
  const like = `%${JSON.stringify(path).slice(1, -1).replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
  return !!db.prepare("SELECT 1 FROM chat_messages WHERE chat_id = ? AND (images LIKE ? ESCAPE '\\' OR events LIKE ? ESCAPE '\\') LIMIT 1").get(chatId, like, like);
}

export interface ToProjectResult {
  /** The chat file that was copied. */
  from: string;
  /** The change in the project (its path there). */
  change: FileChange;
  /** True when the chat's copy was removed (a move). */
  moved: boolean;
  /** Why a move kept the chat's copy. */
  kept?: string;
}

/**
 * Copies (or moves) one chat file into a project. `to` is a project path ("docs/notes.md") or a folder ("docs/");
 * empty: pictures go to images/, other files to the top. A move removes the chat's copy, except a picture the chat
 * still shows (that one is copied and stays, so the chat does not lose it).
 */
export function chatFileToProject(chatId: string, ref: string, project: { id: string }, opts: { to?: string; move?: boolean } = {}): ToProjectResult {
  const f = findChatFile(chatId, ref);
  // R65: a hidden file (an unlocked chat's) goes only into a hidden project, never into a normal one.
  const hidden = !!(db.prepare('SELECT hidden FROM files WHERE path = ?').get(f.path) as { hidden?: number } | undefined)?.hidden;
  if (hidden && !isProjectHidden(project.id))
    throw Object.assign(new Error(`${f.name} belongs to an unlocked chat: it stays private, so it can only go into a project made in an unlocked chat`), { statusCode: 403 });
  const to = String(opts.to ?? '').trim().replace(/\\/g, '/').replace(/^\.?\/+/, '');
  const target = !to ? (f.picture ? `images/${f.name}` : f.name) : to.endsWith('/') || !extname(to) ? `${to.replace(/\/+$/, '')}/${f.name}` : to;
  const change = writeProjectFile(project, target, readFileSync(safePath(f.path)));
  if (!opts.move) return { from: f.path, change, moved: false };
  if (shownInChat(chatId, f.path)) return { from: f.path, change, moved: false, kept: 'the chat shows it, so it stays in the chat too' };
  rmSync(safePath(f.path), { force: true });
  dropRow(f.path);
  return { from: f.path, change, moved: true };
}

/** "512 B", "14.2 KB", "3.1 MB". */
export const sizeLabel = (n: number): string => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

/**
 * What the agent reads about the chat's folder each turn (only when it holds files): every added file by name, the
 * pictures only by count past the first few (copy_chat_picture still takes them by number).
 */
export function chatFolderNote(chatId: string, max = 60): string | undefined {
  const files = listChatFolder(chatId);
  if (!files.length) return undefined;
  const pics = files.filter((f) => f.picture);
  const others = files.filter((f) => !f.picture);
  const line = (f: ChatFolderEntry) => `- ${f.name} (${sizeLabel(f.size)}${f.picture ? ', picture' : ''}) — ${f.path}`;
  const shownPics = pics.slice(0, 8);
  // R290: "add water 30 and update the total": the model sees what is in the file it made, with the cell names.
  let now = '';
  const made = others.find((f) => f.path.includes('/made/') && isOffice(f.name));
  try {
    const text = made && officeText(made.name, readFileSync(safePath(made.path)), 2500);
    if (text) now = `What is in ${made.name} now (to change it: change_chat_file, only what changes):\n${text}`;
  } catch {
    /* not a real file: nothing to show */
  }
  return [
    `This chat's own folder (${chatDir(chatId)}/) holds ${files.length} file${files.length > 1 ? 's' : ''}${pics.length ? ` (${pics.length} picture${pics.length > 1 ? 's' : ''})` : ''}. They are deleted when the chat is deleted for good, unless they were copied or moved into a project.`,
    ...others.slice(0, max).map(line),
    ...(others.length > max ? [`…and ${others.length - max} more files`] : []),
    ...shownPics.map(line),
    ...(pics.length > shownPics.length ? [`…and ${pics.length - shownPics.length} more pictures (list_pictures lists them)`] : []),
    ...(now ? [now] : []),
    'To change or fix code files from here: create_project, then ONE copy_chat_file call with all of them in "files" (they stay the same), then change and test them there. Fix what the user named and what a test shows is broken, check every point of the user one by one, and add nothing they did not ask for. To read an Excel, Word or PDF file again: read_chat_file.',
    "To keep or use one in a project, call copy_chat_file (move: true to move it). When the user asks to make a project from this chat's work, copy or move the files it needs into that project and say which.",
  ].join('\n');
}
