import type { Project, ProjectFolder } from '@hivemind/shared';
import { closeSync, openSync, readSync } from 'node:fs';
import { newId } from '../crypto.js';
import { db } from '../db/index.js';
import type { FileUser } from './files.js';
import { deleteProject, getProject, listProjects, projectPath } from './projects.js';

/**
 * Folders on the Projects page: each user groups the projects they see in their own folders (like the workflow
 * folders). A project sits in at most one folder per user; deleting a folder puts its projects back under "No folder".
 */

const err = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });

interface FolderRow {
  id: string;
  name: string;
  created_at: string;
}
const toFolder = (r: FolderRow): ProjectFolder => ({ id: r.id, name: r.name, createdAt: r.created_at });

const cleanFolderName = (name: unknown) => {
  if (typeof name !== 'string') throw err(400, 'Give the folder a name');
  const n = name.replace(/[\u0000-\u001f]+/g, ' ').trim();
  if (!n) throw err(400, 'Give the folder a name');
  if (n.length > 60) throw err(400, 'The folder name is too long (60 characters at most)');
  return n;
};

const nameTaken = (userId: string, name: string, except = '') =>
  !!db.prepare('SELECT 1 FROM project_folders WHERE owner_id = ? AND name = ? COLLATE NOCASE AND id != ?').get(userId, name, except);

export function listProjectFolders(user: FileUser): ProjectFolder[] {
  return (db.prepare('SELECT id, name, created_at FROM project_folders WHERE owner_id = ? ORDER BY name COLLATE NOCASE').all(user.id) as unknown as FolderRow[]).map(toFolder);
}

function ownFolder(user: FileUser, id: string): FolderRow {
  const row = db.prepare('SELECT id, name, created_at FROM project_folders WHERE id = ? AND owner_id = ?').get(id, user.id) as FolderRow | undefined;
  if (!row) throw err(404, 'Folder not found');
  return row;
}

export function createProjectFolder(user: FileUser, name: unknown): ProjectFolder {
  const n = cleanFolderName(name);
  if (nameTaken(user.id, n)) throw err(409, `You already have a folder called "${n}"`);
  if ((db.prepare('SELECT COUNT(*) AS n FROM project_folders WHERE owner_id = ?').get(user.id) as { n: number }).n >= 200) throw err(400, 'That is a lot of folders: 200 at most');
  const id = newId().replace(/[^a-zA-Z0-9]/g, 'x');
  db.prepare('INSERT INTO project_folders (id, owner_id, name) VALUES (?, ?, ?)').run(id, user.id, n);
  return toFolder(ownFolder(user, id));
}

export function renameProjectFolder(user: FileUser, id: string, name: unknown): ProjectFolder {
  ownFolder(user, id);
  const n = cleanFolderName(name);
  if (nameTaken(user.id, n, id)) throw err(409, `You already have a folder called "${n}"`);
  db.prepare('UPDATE project_folders SET name = ? WHERE id = ?').run(n, id);
  return toFolder(ownFolder(user, id));
}

/** Deletes the folder only: its projects stay, back under "No folder" (the placements go with the folder). */
export function deleteProjectFolder(user: FileUser, id: string) {
  ownFolder(user, id);
  db.prepare('DELETE FROM project_folders WHERE id = ?').run(id);
}

/** Puts a project this user may see into one of their folders, or (folderId null/empty) back under "No folder". */
export function placeProject(user: FileUser, projectId: string, folderId: unknown) {
  getProject(user, projectId);
  if (folderId === null || folderId === undefined || folderId === '') {
    db.prepare('DELETE FROM project_placements WHERE user_id = ? AND project_id = ?').run(user.id, projectId);
    return { folderId: null };
  }
  if (typeof folderId !== 'string') throw err(400, 'folderId must be a folder id or null');
  ownFolder(user, folderId);
  db.prepare(
    'INSERT INTO project_placements (user_id, project_id, folder_id) VALUES (?, ?, ?) ON CONFLICT(user_id, project_id) DO UPDATE SET folder_id = excluded.folder_id',
  ).run(user.id, projectId, folderId);
  return { folderId };
}

/** The first paragraph of README.md (without its title), for search and the cards. */
function readmeSummary(p: { id: string }): string | undefined {
  let fd: number | undefined;
  try {
    const buf = Buffer.alloc(4096);
    fd = openSync(projectPath(p, 'README.md'), 'r');
    const text = buf.subarray(0, readSync(fd, buf, 0, buf.length, 0)).toString('utf8');
    const body = text
      .split(/\r?\n/)
      .filter((l) => !/^\s*#/.test(l))
      .join('\n')
      .trim()
      .split(/\n\s*\n/)[0]
      ?.replace(/\s+/g, ' ')
      .trim();
    return body ? body.slice(0, 300) : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** GET /api/projects: the list, with this user's folder and a description for each project. */
export function listProjectsForPage(user: FileUser): Project[] {
  const placed = new Map(
    (db.prepare('SELECT project_id, folder_id FROM project_placements WHERE user_id = ?').all(user.id) as { project_id: string; folder_id: string }[]).map((r) => [r.project_id, r.folder_id]),
  );
  const archived = new Set((db.prepare('SELECT project_id FROM project_archived WHERE user_id = ?').all(user.id) as { project_id: string }[]).map((r) => r.project_id));
  return listProjects(user).map((p) => {
    const description = readmeSummary(p);
    const folderId = placed.get(p.id);
    return { ...p, ...(folderId && { folderId }), ...(description && { description }), ...(archived.has(p.id) && { archived: true }) };
  });
}

/** R57: archive (hide under "Archived", for this user only) or restore one project this user may see. */
export function archiveProject(user: FileUser, projectId: string, archived: boolean) {
  getProject(user, projectId);
  if (archived) db.prepare('INSERT INTO project_archived (user_id, project_id) VALUES (?, ?) ON CONFLICT(user_id, project_id) DO NOTHING').run(user.id, projectId);
  else db.prepare('DELETE FROM project_archived WHERE user_id = ? AND project_id = ?').run(user.id, projectId);
}

export type BulkAction = 'archive' | 'restore' | 'delete' | 'move' | 'keep';

/** R81: "Move to My projects": a chat-made project becomes the user's own (it leaves the Chat-made group). */
export function keepProject(user: FileUser, projectId: string) {
  getProject(user, projectId);
  db.prepare("UPDATE projects SET origin = 'user', origin_chat = NULL WHERE id = ?").run(projectId);
}

const isChatMade = (id: string) => (db.prepare('SELECT origin FROM projects WHERE id = ?').get(id) as { origin?: string } | undefined)?.origin === 'chat';

/**
 * R57: one action for many ticked projects. Each project is checked on its own (a project you may not touch fails
 * alone, the rest still go). Returns how many went and which failed, with why.
 */
export function bulkProjects(
  user: FileUser,
  ids: unknown,
  action: unknown,
  folderId?: unknown,
  opts: { onlyChatMade?: boolean } = {},
): { done: number; failed: { id: string; error: string }[] } {
  if (!Array.isArray(ids) || !ids.length) throw err(400, 'Tick at least one project');
  if (ids.length > 500) throw err(400, 'That is a lot of projects: 500 at most at once');
  if (!['archive', 'restore', 'delete', 'move', 'keep'].includes(String(action))) throw err(400, 'action must be archive, restore, delete, move or keep');
  if (action === 'move' && folderId) ownFolder(user, String(folderId));
  const out = { done: 0, failed: [] as { id: string; error: string }[] };
  for (const id of [...new Set(ids.map(String))]) {
    try {
      // R81: "Delete all / Archive all chat-made projects" never touches one of My projects, whatever ids came along.
      if (opts.onlyChatMade && !isChatMade(id)) throw err(409, 'Not a chat-made project: left alone');
      if (action === 'keep') keepProject(user, id);
      else if (action === 'archive' || action === 'restore') archiveProject(user, id, action === 'archive');
      else if (action === 'delete') deleteProject(user, id);
      else placeProject(user, id, folderId ?? null);
      out.done++;
    } catch (e) {
      out.failed.push({ id, error: (e as Error).message });
    }
  }
  return out;
}
