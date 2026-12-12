// R59: files from the PC added to a chat message (dropped, pasted or picked with the + button). They are saved in the
// chat's own files (chats/<id>/files/, hidden for an unlocked chat, like chat pictures) and the model gets the text of
// a text-like file, cut at a sensible size and told so when it was cut.
import { CHAT_FILE_MAX, CHAT_FILE_TEXT_MAX, fileSizeLabel, type Chat, type ChatFile } from '@hivemind/shared';
import { extname } from 'node:path';
import { writeUnique } from './files.js';

const fail = (message: string) => Object.assign(new Error(message), { statusCode: 400 });

/** A file name safe to store: no folders, no odd characters, never empty. */
export function safeFileName(name: string): string {
  const base = String(name ?? '').replace(/\\/g, '/').split('/').pop() ?? '';
  const clean = base
    .replace(/[\u0000-\u001f<>:"|?*]/g, '')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 120);
  return clean || 'file';
}

/** Saves one file in the chat's files and says where. */
export function saveChatFile(ownerId: string, chat: Chat, name: string, data: Buffer): ChatFile {
  if (!data.length) throw fail('That file is empty');
  if (data.length > CHAT_FILE_MAX) throw fail(`"${safeFileName(name)}" is ${fileSizeLabel(data.length)}: a file must be at most ${fileSizeLabel(CHAT_FILE_MAX)}`);
  const clean = safeFileName(name);
  const path = writeUnique(`chats/${chat.id}/files/${clean}`, data, ownerId, { hidden: chat.lock === 'unlocked' });
  return { path, name: clean, size: data.length };
}

const TEXT_EXT = new Set(
  '.txt .md .markdown .csv .tsv .json .jsonl .log .xml .yaml .yml .toml .ini .cfg .conf .env .js .mjs .cjs .ts .tsx .jsx .py .rb .php .go .rs .java .kt .c .h .cpp .hpp .cs .swift .sh .bash .ps1 .bat .sql .css .scss .html .htm .vue .svelte .lua .r .dart .gradle .properties .srt .vtt .tex .rst .org .gitignore .dockerfile'.split(
    ' ',
  ),
);
const BINARY_EXT = new Set('.pdf .zip .gz .tgz .7z .rar .tar .exe .dll .bin .png .jpg .jpeg .gif .webp .bmp .ico .mp3 .mp4 .wav .ogg .flac .mov .mkv .webm .docx .xlsx .pptx .doc .xls .ppt .sqlite .db .safetensors .gguf .ckpt .pt'.split(' '));

/** Text the model can read: a known text extension, or (unknown extension) no NUL bytes and valid UTF-8 at the start. */
export function isTextLike(name: string, data: Buffer): boolean {
  const ext = extname(name).toLowerCase();
  if (BINARY_EXT.has(ext)) return false;
  const head = data.subarray(0, 8192);
  if (head.includes(0)) return false;
  if (TEXT_EXT.has(ext) || /^(readme|license|makefile|dockerfile)$/i.test(name)) return true;
  // Unknown extension: text when it decodes cleanly (a few broken bytes at the cut-off end are fine).
  const bad = (head.toString('utf8').match(/�/g) ?? []).length;
  return bad <= 2;
}

/**
 * What the model reads about one attached file: its text (cut at `max` characters, saying so), or for a binary file
 * a short note that it is saved but not readable as text.
 */
export function fileTextForModel(name: string, path: string, data: Buffer, max = CHAT_FILE_TEXT_MAX): string {
  const where = `Saved in the chat's files at ${path} (${fileSizeLabel(data.length)}).`;
  if (!isTextLike(name, data)) {
    const ext = extname(name).toLowerCase() || 'binary';
    return `${where} It is a ${ext} file, not plain text, so its contents are not shown here; tools can still copy or use the file by its path.`;
  }
  const text = data.toString('utf8').replace(/^﻿/, '');
  if (text.length <= max) return `${where}\n\n${text}`;
  return `${where} It is long: only the first ${max.toLocaleString('en')} of ${text.length.toLocaleString('en')} characters are shown below (cut off there; say so if the answer depends on the rest).\n\n${text.slice(0, max)}\n…(cut off)`;
}
