// R127: a skill made or changed in a chat is first a DRAFT, shown as a card in the answer (what is new, what changes) with
// a Save button. Nothing in the Skills tab changes before Save. A draft keeps only the files it changes, with the text
// they had: the skill's other files are never touched, and a skill changed meanwhile is not overwritten silently.
import type { ChatEvent, Skill, SkillDraftView } from '@hivemind/shared';
import { newId } from '../crypto.js';
import { db } from '../db/index.js';
import { lineDiff } from './diff.js';
import { readSkillText } from './skillFormats.js';
import { saveSkill, skillFileData } from './skills.js';

const err = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });

interface DraftUser {
  id: string;
  role: string;
  scope?: unknown;
}
type SkillEvent = Extract<ChatEvent, { type: 'skill' }>;
/** Path → text. */
export type Files = Record<string, string>;

export interface Draft {
  id: string;
  ownerId: string;
  chatId: string | null;
  /** The skill it changes; null = a new one. */
  replaceId: string | null;
  hidden: boolean;
  name: string;
  description: string;
  files: Files;
  before: Files;
  status: 'open' | 'saved' | 'replaced';
  skillId: string | null;
}

const toDraft = (r: Record<string, unknown>): Draft => ({
  id: r.id as string,
  ownerId: r.owner_id as string,
  chatId: r.chat_id as string | null,
  replaceId: r.replace_id as string | null,
  hidden: !!r.hidden,
  name: r.name as string,
  description: r.description as string,
  files: JSON.parse(r.files as string) as Files,
  before: JSON.parse(r.before as string) as Files,
  status: r.status as Draft['status'],
  skillId: r.skill_id as string | null,
});

export function getDraft(ownerId: string, id: string): Draft {
  const r = db.prepare('SELECT * FROM skill_drafts WHERE id = ? AND owner_id = ?').get(id, ownerId) as Record<string, unknown> | undefined;
  if (!r) throw err(404, 'This draft no longer exists');
  return toDraft(r);
}

/** The drafts of a chat that are not saved yet, newest first. */
export const openDrafts = (ownerId: string, chatId: string | undefined): Draft[] =>
  chatId ? (db.prepare("SELECT * FROM skill_drafts WHERE owner_id = ? AND chat_id = ? AND status = 'open' ORDER BY rowid DESC").all(ownerId, chatId) as Record<string, unknown>[]).map(toDraft) : [];

/** Keeps a draft (an older open one of the same skill in this chat gives way) and returns the card for the answer. */
export function makeDraft(o: { ownerId: string; chatId?: string; hidden: boolean; replaceId?: string | null; files: Files; before: Files }): SkillEvent {
  const md = o.files['SKILL.md'] ?? (o.replaceId ? skillFileData(o.replaceId).get('SKILL.md')?.toString('utf8') : undefined) ?? '';
  const meta = readSkillText(md, 'SKILL.md');
  const id = newId();
  if (o.chatId) db.prepare("UPDATE skill_drafts SET status = 'replaced' WHERE owner_id = ? AND chat_id = ? AND status = 'open' AND name = ? COLLATE NOCASE").run(o.ownerId, o.chatId, meta.name);
  db.prepare('INSERT INTO skill_drafts (id, owner_id, chat_id, replace_id, hidden, name, description, files, before) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    id, o.ownerId, o.chatId ?? null, o.replaceId ?? null, o.hidden ? 1 : 0, meta.name, meta.description, JSON.stringify(o.files), JSON.stringify(o.before),
  );
  return { type: 'skill', id, name: meta.name, isNew: !o.replaceId };
}

/** The card's content: every changed file with its text and the lines that change. */
export function draftView(d: Draft): SkillDraftView {
  return {
    id: d.id,
    name: d.name,
    description: d.description,
    isNew: !d.replaceId,
    locked: d.hidden,
    status: d.status,
    files: Object.entries(d.files).map(([path, text]) => ({ path, text, isNew: d.before[path] === undefined, ...lineDiff(d.before[path], text) })),
  };
}

/** Save: the draft becomes the skill. 409 when the skill was changed after the draft was made (force = overwrite). */
export function saveDraft(user: DraftUser, id: string, o: { force?: boolean } = {}): { skill: Skill; created: boolean; draft: Draft } {
  const d = getDraft(user.id, id);
  if (d.status === 'saved') throw err(400, 'This draft is already saved');
  const target = d.replaceId ? (db.prepare('SELECT id FROM skills WHERE id = ? AND owner_id = ?').get(d.replaceId, user.id) as { id: string } | undefined) : undefined;
  if (d.replaceId && !target) throw err(404, `The skill "${d.name}" no longer exists`);
  const all = target ? skillFileData(target.id) : new Map<string, Buffer>();
  if (target && !o.force)
    for (const path of Object.keys(d.files))
      if (all.get(path)?.toString('utf8') !== d.before[path]) throw err(409, `"${d.name}" was changed after this draft was made (${path}). Saving now overwrites that change.`);
  if (!target && db.prepare('SELECT 1 FROM skills WHERE owner_id = ? AND name = ? COLLATE NOCASE').get(user.id, d.name)) throw err(400, `You already have a skill named "${d.name}". Ask for another name.`);
  for (const [path, text] of Object.entries(d.files)) all.set(path, Buffer.from(text));
  const r = saveSkill(user, [...all].map(([path, data]) => ({ path, data })), { fallbackName: d.name, run: true, ...(target && { replaceId: target.id }) });
  if (!target && d.hidden) db.prepare('UPDATE skills SET hidden = 1, shared = 0 WHERE id = ?').run(r.skill.id);
  db.prepare("UPDATE skill_drafts SET status = 'saved', skill_id = ? WHERE id = ?").run(r.skill.id, id);
  return { skill: r.skill, created: !target, draft: { ...d, status: 'saved', skillId: r.skill.id } };
}

/**
 * A whole SKILL.md the model only typed in its answer (a code block that starts with name/description front matter)
 * instead of using the tool. Up to the LAST closing fence of that length: a skill often has code blocks of its own.
 */
export function skillInAnswer(text: string): string | undefined {
  const m = /(?:^|\n)(`{3,}|~{3,})[^\n]*\n(---\r?\n[\s\S]*)/.exec(text);
  if (!m) return;
  const end = m[2].lastIndexOf(`\n${m[1]}`);
  const md = (end > 0 ? m[2].slice(0, end) : m[2]).trim();
  const fm = /^---\r?\n([\s\S]*?)\r?\n---\r?\n\s*\S/.exec(md)?.[1];
  return fm && /^name:\s*\S/m.test(fm) && /^description:\s*\S/m.test(fm) ? `${md}\n` : undefined;
}
