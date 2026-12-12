// Chat export: one chat as a Markdown document (chat.md) plus every file it holds — pictures sent with a message,
// generated pictures, artifact files and attached files — in folders next to it, so the zip opens without HiveMind.
import type { Chat, ChatStats } from '@hivemind/shared';
import { basename } from 'node:path';
import { readOwnFile, type FileUser } from './files.js';
import { isUnlocked } from './unlock.js';
import { getChat, listMessages, type StoredMessage } from './chatStore.js';
import type { ZipEntry } from './zip.js';

export interface ChatExport {
  chat: Chat;
  /** The whole conversation; pictures and files are linked by their path inside the zip. */
  markdown: string;
  /** The files, by their path inside the zip (missing / not-yours files are left out). */
  files: ZipEntry[];
}

/** A file name that is safe in a zip / on any disk. */
export const safeName = (s: string) => s.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-').replace(/\s+/g, ' ').trim().slice(0, 60) || 'untitled';

/** "model · 512 tokens · 8.1 s · 63 tok/s" for an answer. */
export function statsLine(stats?: ChatStats, model?: string): string {
  const parts: string[] = [];
  const m = stats?.model || model;
  if (m) parts.push(m);
  if (stats) {
    if (stats.inputTokens) parts.push(`${stats.inputTokens} in`);
    parts.push(`${stats.outputTokens} tokens`);
    parts.push(`${stats.seconds.toFixed(1)} s`);
    if (stats.tokensPerSecond) parts.push(`${stats.tokensPerSecond.toFixed(1)} tok/s`);
    if (stats.firstTokenSeconds) parts.push(`first token ${stats.firstTokenSeconds.toFixed(1)} s`);
  }
  return parts.join(' · ');
}

/** Markdown link targets: spaces and brackets would break `![x](path)`. */
const linkPath = (p: string) => p.split('/').map(encodeURIComponent).join('/');

export function buildChatExport(user: FileUser & { id: string }, chatId: string): ChatExport {
  const chat = getChat(user.id, chatId);
  const messages = listMessages(user.id, chat.id);

  // Every file once: data path → path in the zip.
  const placed = new Map<string, string>();
  const used = new Set<string>();
  const files: ZipEntry[] = [];
  const place = (path: string | undefined, folder: string): string | undefined => {
    if (!path) return undefined;
    const have = placed.get(path);
    if (have) return have;
    let data: Buffer;
    try {
      // R65: the hidden files of an unlocked chat only while unlock mode is on (the route checks the chat too).
      data = readOwnFile(user, path, { run: chat.lock === 'unlocked' ? isUnlocked(user as Parameters<typeof isUnlocked>[0]) : true });
    } catch {
      return undefined; // deleted since, or not this user's file
    }
    const base = safeName(basename(path.replace(/\\/g, '/')));
    let name = `${folder}/${base}`;
    for (let i = 2; used.has(name.toLowerCase()); i++) name = `${folder}/${i}-${base}`;
    used.add(name.toLowerCase());
    placed.set(path, name);
    files.push({ name, data });
    return name;
  };

  const out: string[] = [`# ${chat.title}`, ''];
  out.push(`- Started: ${chat.createdAt} UTC`, `- Preset: ${chat.preset}`, `- Exported: ${new Date().toISOString()}`, '');

  for (const m of messages) out.push(...messageMarkdown(m, place), '');

  const artifacts = chat.artifacts.filter((a) => (a.kind === 'file' || a.kind === 'image') && a.path);
  const attached = chat.attachments.filter((a) => a.kind === 'file');
  if (artifacts.length || attached.length) {
    out.push('---', '', '## Files', '');
    for (const a of artifacts) {
      const at = place(a.path, a.kind === 'image' ? 'pictures' : 'artifacts');
      out.push(at ? `- ${a.kind}: [${a.name}](${linkPath(at)})` : `- ${a.kind}: ${a.name} _(file no longer there)_`);
    }
    for (const a of attached) {
      const at = place(a.id, 'attachments');
      out.push(at ? `- attached: [${a.name}](${linkPath(at)})` : `- attached: ${a.name} _(file no longer there)_`);
    }
    out.push('');
  }
  const other = chat.artifacts.filter((a) => a.kind === 'workflow' || a.kind === 'skill');
  if (other.length) out.push('## Made in HiveMind', '', ...other.map((a) => `- ${a.kind}: ${a.name}`), '');

  return { chat, markdown: `${out.join('\n').replace(/\n{3,}/g, '\n\n').trim()}\n`, files };
}

function messageMarkdown(m: StoredMessage, place: (path: string | undefined, folder: string) => string | undefined): string[] {
  const out: string[] = [];
  const time = m.createdAt ? ` · ${m.createdAt.replace('T', ' ').slice(0, 16)}` : '';
  if (m.role === 'user') out.push(`## You${time}`, '');
  else if (m.role === 'summary') out.push(`## Summary of earlier messages${time}`, '');
  else {
    out.push(`## Assistant${time}`, '');
    const stats = m.meta?.stats ?? [...(m.events ?? [])].reverse().flatMap((e) => (e.type === 'stats' ? [e.stats] : []))[0];
    const line = statsLine(stats, m.meta?.model);
    if (line) out.push(`_${line}_`, '');
  }
  if (m.text.trim()) out.push(m.text.trim(), '');

  const folder = m.role === 'user' ? 'attachments' : 'pictures';
  const pictures = [...(m.images ?? []), ...(m.events ?? []).flatMap((e) => (e.type === 'image' ? [e.path] : []))];
  for (const p of [...new Set(pictures)]) {
    const at = place(p, folder);
    out.push(at ? `![${basename(at)}](${linkPath(at)})` : `_(picture ${basename(p)} no longer there)_`);
  }
  if (pictures.length) out.push('');

  const asks = (m.events ?? []).flatMap((e) => (e.type === 'ask' ? [e] : []));
  for (const a of asks) out.push(`> ${a.question}`, '', ...a.buttons.map((b, i) => `${i + 1}. ${b}`), '');
  if (!asks.length && m.meta?.buttons?.length) out.push(...m.meta.buttons.map((b, i) => `${i + 1}. ${b}`), '');
  if (m.meta?.error) out.push(`> ⚠️ ${m.meta.error}`, '');
  return out;
}
