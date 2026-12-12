// R59: any file from the PC in a chat — dropped, pasted, or picked with the + button / "+ File". Pictures still go
// as pictures (the model sees them); every other file is uploaded into the chat's own files and attached to the
// message as a chip (its text goes to the model).
import { CHAT_FILE_MAX, CHAT_FILES_PER_MESSAGE, fileSizeLabel, type ChatFile } from '@hivemind/shared';
import { api } from '../api';

/** Just what is needed of a File (tests pass plain objects). */
export type FileLike = { name: string; type: string; size: number };

/** A picture the models can look at (sent as a picture, not a file). */
export const isPicture = (f: FileLike) => /^image\/(png|jpe?g|webp|gif)$/i.test(f.type) || (!f.type && /\.(png|jpe?g|webp|gif)$/i.test(f.name));

/**
 * Splits picked/dropped files into pictures and other files, keeping out the ones too big or past the per-message
 * count, and says why in one clear line (never fails silently).
 */
export function sortFiles<T extends FileLike>(files: T[], already = 0): { pictures: T[]; files: T[]; problem?: string } {
  const pictures: T[] = [];
  const others: T[] = [];
  const tooBig: T[] = [];
  let tooMany = 0;
  for (const f of files) {
    if (isPicture(f)) pictures.push(f);
    else if (f.size > CHAT_FILE_MAX) tooBig.push(f);
    else if (!f.size) continue;
    else if (already + others.length >= CHAT_FILES_PER_MESSAGE) tooMany++;
    else others.push(f);
  }
  const problems = [
    ...tooBig.map((f) => `"${f.name}" is ${fileSizeLabel(f.size)}: a file can be at most ${fileSizeLabel(CHAT_FILE_MAX)}.`),
    ...(tooMany ? [`At most ${CHAT_FILES_PER_MESSAGE} files per message: ${tooMany} left out.`] : []),
  ];
  return { pictures, files: others, ...(problems.length && { problem: problems.join(' ') }) };
}

/** The file as base64 (no "data:…," part). */
function base64(file: File): Promise<string> {
  return new Promise((ok, no) => {
    const r = new FileReader();
    r.onload = () => ok(String(r.result).replace(/^data:[^,]*,/, ''));
    r.onerror = () => no(r.error);
    r.readAsDataURL(file);
  });
}

/** Uploads one file into the chat's own files; the reply goes with the message as `files`. */
export async function uploadChatFile(chatId: string, file: File): Promise<ChatFile> {
  return api<ChatFile>(`/api/chats/${chatId}/files`, { body: { name: file.name, data: await base64(file) } });
}

/** 📄 for text, 📦 for archives, 📕 for PDF, 📎 otherwise. */
export function fileGlyph(name: string): string {
  if (/\.pdf$/i.test(name)) return '📕';
  if (/\.(zip|gz|tgz|7z|rar|tar)$/i.test(name)) return '📦';
  if (/\.(md|txt|csv|json|log|xml|ya?ml|toml|ini|[jt]sx?|py|go|rs|java|c|cpp|h|cs|sh|ps1|sql|css|html?)$/i.test(name)) return '📄';
  return '📎';
}
