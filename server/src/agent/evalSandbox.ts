// The agent test's sandbox: a user of its own with its own projects, chat files and memory. It is wiped before every
// group of tasks. If that user owns anything the test did not make itself, nothing is wiped and nothing runs.
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { User } from '../api/auth.js';
import { config } from '../config.js';
import { db, getSetting, setSetting } from '../db/index.js';
import { filesDir } from '../services/files.js';
import { deleteProject } from '../services/projects.js';
import { setChatModelSettings } from './chatModelSettings.js';
import { loraLocked } from './loraCardStore.js';
import { EVAL_CHAT, EVAL_USER } from './evalUser.js';

/** A space is not allowed in a normal username, so no person can have this one. */
const NAME = 'agent test (sandbox)';
/** Since when the sandbox is open: what its user owns from before was not made by the test. */
const OPEN = 'agent.eval.open';
const CHAT_DIR = new RegExp(`^${EVAL_CHAT}[a-z0-9-]+$`);
const quoted = (name: string) => `"${name.replace(/"/g, '""')}"`;

export const evalUser = (): User => ({ id: EVAL_USER, username: NAME, role: 'user' });

/** Tables whose rows come with the test's own work and go when its user goes. Anything else is not the test's. */
const OWN = new Set(['memory_vectors', 'lora_cards', 'skill_drafts', 'project_placements', 'project_archived', 'chat_model_settings', 'error_log']);

/** What the sandbox user owns that the test did not make (undefined: nothing, it is safe to wipe). */
export function outsideSandbox(): string | undefined {
  const byName = db.prepare('SELECT id, role FROM users WHERE id = ? OR username = ?').all(EVAL_USER, NAME) as { id: string; role: string }[];
  if (byName.some((u) => u.id !== EVAL_USER)) return 'another user has the name of the test user';
  if (byName.some((u) => u.role !== 'user')) return 'the test user was given more rights';
  const open = getSetting(OPEN) || '9999';
  if ((db.prepare('SELECT COUNT(*) AS n FROM projects WHERE owner_id = ? AND (created_at < ? OR external IS NOT NULL)').get(EVAL_USER, open) as { n: number }).n) return 'the test user has a project the test did not make';
  if ((db.prepare("SELECT path FROM files WHERE owner_id = ?").all(EVAL_USER) as { path: string }[]).some((f) => !CHAT_DIR.test(f.path.split('/')[1] ?? '') || !f.path.startsWith('chats/'))) return 'the test user has a file outside its own chats';
  if ((db.prepare("SELECT owner_id FROM files WHERE path LIKE ? AND owner_id IS NOT ?").all(`chats/${EVAL_CHAT}%`, EVAL_USER) as unknown[]).length) return "someone else's file is in the test's chat folder";
  // Every other table that says who owns a row, also ones added later.
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]) {
    if (name === 'projects' || name === 'files' || OWN.has(name)) continue;
    for (const c of db.prepare(`PRAGMA table_info(${quoted(name)})`).all() as { name: string }[]) {
      if (c.name !== 'owner_id' && c.name !== 'user_id') continue;
      if ((db.prepare(`SELECT COUNT(*) AS n FROM ${quoted(name)} WHERE ${c.name} = ?`).get(EVAL_USER) as { n: number }).n) return `the test user has rows in "${name}" the test did not make`;
    }
  }
  return undefined;
}

/** Empties the sandbox. Throws (and touches nothing) when its user owns anything else. */
export function wipeSandbox(): void {
  const why = outsideSandbox();
  if (why) throw new Error(`The agent test does not run: ${why}. Nothing was deleted.`);
  for (const p of db.prepare('SELECT id FROM projects WHERE owner_id = ?').all(EVAL_USER) as { id: string }[]) deleteProject(evalUser(), p.id);
  const chats = join(filesDir, 'chats');
  if (existsSync(chats)) for (const d of readdirSync(chats)) if (CHAT_DIR.test(d)) rmSync(join(chats, d), { recursive: true, force: true });
  db.prepare('DELETE FROM files WHERE owner_id = ?').run(EVAL_USER);
  for (const dir of ['chat-memory', 'chat-memory-unlocked', 'memory', 'memory-hidden']) rmSync(join(config.dataDir, dir, EVAL_USER), { recursive: true, force: true });
  // Its memory vectors, cards and drafts go with the user.
  db.prepare('DELETE FROM users WHERE id = ?').run(EVAL_USER);
}

/** A clean sandbox whose chats answer with `model` at every level. */
export function openSandbox(model: string): User {
  wipeSandbox();
  setSetting(OPEN, (db.prepare("SELECT datetime('now') AS t").get() as { t: string }).t);
  // '-' is no password hash: no password fits it. "everything": it may use the server's shared models.
  db.prepare("INSERT INTO users (id, username, pw_hash, role, profile_id) VALUES (?, ?, '-', 'user', 'everything')").run(EVAL_USER, NAME);
  const all = { easy: model, normal: model, hard: model };
  const comfy = db.prepare("SELECT id FROM providers WHERE kind = 'comfyui' AND enabled = 1 AND owner_id IS NULL ORDER BY created_at LIMIT 1").get() as { id: string } | undefined;
  setChatModelSettings(EVAL_USER, { locked: all, unlocked: all, fastStep: { locked: '', unlocked: '' }, ...(comfy && { images: { providerId: comfy.id } }) });
  return evalUser();
}

/**
 * A LoRA any user keeps locked, or that is hidden by its folder, does not exist for the test: it is never offered,
 * used, named or counted.
 */
export function lockedForAnyone(name: string): boolean {
  if (loraLocked(EVAL_USER, name)) return true;
  return (db.prepare('SELECT id FROM users').all() as { id: string }[]).some((u) => loraLocked(u.id, name));
}
