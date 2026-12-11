// H11 — Memory as Markdown files: the robot's (and owner's) memory is a tree of .md files under <dataDir>/memory/<user>.
// Characters read them before answering and write them after; the owner can view/edit on the Memory page. Every write
// keeps up to 20 versions and records who changed it; delete moves to archive/deleted (never really gone).
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, relative, sep } from 'node:path';
import { config } from '../config.js';
import { logError } from '../errors.js';

const KEEP_VERSIONS = 20;
/** Folders kept out of the tree and searches (version snapshots and the "changed by" sidecars). */
const HIDDEN = new Set(['.versions', '.meta']);

export interface MemFile {
  /** Posix path relative to the memory root, e.g. "topics/food/potatoes.md". */
  path: string;
  size: number;
  /** ISO time of the last change. */
  at?: string;
  /** Who last changed it: "owner", a character name, or a job. */
  by?: string;
  /** The first non-empty, non-heading line, for the tree preview. */
  title?: string;
}

const err = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });

/**
 * Which memory: the owner's (false), the guest sub-tree (true), or the unlock-mode memory ("hidden"), which lives in
 * its own folder outside the normal memory, so nothing that reads the normal memory can ever reach it.
 */
export type Space = boolean | 'hidden';

/** The memory root for a user, the guest sub-tree, or the hidden memory. Created on first use. */
function root(userId: string, guest: Space = false): string {
  const base = guest === 'hidden' ? join(config.dataDir, 'memory-hidden', userId) : join(config.dataDir, 'memory', userId, guest ? 'guest' : '');
  mkdirSync(base, { recursive: true });
  return base;
}
/** The memory folder on disk (the chat archive keeps its compressed chats next to its .md files there). */
export const memoryRoot = root;

/** A safe absolute path for a relative memory path (no escaping the root, .md only for files). */
function at(userId: string, rel: string, guest: Space = false): { full: string; rel: string; base: string } {
  const base = root(userId, guest);
  const clean = posix.normalize(rel.replace(/\\/g, '/')).replace(/^\/+/, '');
  if (!clean || clean === '.' || clean.startsWith('..') || clean.includes('/../') || clean.endsWith('/..')) throw err(400, 'Bad memory path');
  if (/[^a-zA-Z0-9/_.-]/.test(clean)) throw err(400, 'A memory path has only letters, digits, / _ . and -');
  const full = join(base, clean);
  if (full !== base && !full.startsWith(base + sep)) throw err(400, 'That path is outside the memory folder');
  return { full, rel: clean, base };
}

const metaPath = (base: string, rel: string) => join(base, '.meta', `${rel}.json`);
const versionDir = (base: string, rel: string) => join(base, '.versions', rel);

function readMeta(base: string, rel: string): { by?: string; at?: string } {
  try {
    return JSON.parse(readFileSync(metaPath(base, rel), 'utf8')) as { by?: string; at?: string };
  } catch {
    return {};
  }
}

/** The first line worth showing in the tree (a heading's text, else the first non-empty line). */
function titleOf(full: string): string | undefined {
  try {
    for (const line of readFileSync(full, 'utf8').split('\n').slice(0, 20)) {
      const t = line.replace(/^#+\s*/, '').trim();
      if (t) return t.slice(0, 120);
    }
  } catch {}
  return undefined;
}

/** Every .md file in the tree (not the hidden folders), with its size, last change and preview. */
export function tree(userId: string, guest: Space = false): MemFile[] {
  const base = root(userId, guest);
  const out: MemFile[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (HIDDEN.has(name)) continue;
      const full = join(dir, name);
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      else if (name.endsWith('.md')) {
        const rel = relative(base, full).split(sep).join('/');
        const meta = readMeta(base, rel);
        out.push({ path: rel, size: st.size, at: meta.at ?? st.mtime.toISOString(), by: meta.by, title: titleOf(full) });
      }
    }
  };
  walk(base);
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

/** Read one or several files; missing ones come back with content undefined. */
export function read(userId: string, paths: string[], guest: Space = false): { path: string; content?: string }[] {
  return paths.map((p) => {
    const { full, rel } = at(userId, p, guest);
    try {
      return { path: rel, content: readFileSync(full, 'utf8') };
    } catch {
      return { path: rel, content: undefined };
    }
  });
}

/** A writer's name as part of a file name: no path or reserved characters, at most 80 long. */
export const safeName = (by: string) => by.replace(/[/\\:*?"<>|\x00-\x1f]+/g, '-').replace(/__+/g, '_').trim().slice(0, 80) || 'unknown';

/** Snapshots the current content as a version (keeping the newest 20), before it is overwritten. */
function snapshot(base: string, rel: string) {
  const full = join(base, rel);
  if (!existsSync(full)) return;
  const vdir = versionDir(base, rel);
  mkdirSync(vdir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const meta = readMeta(base, rel);
  // H17: "by" may hold a path ("ghost (from topics/a.md)"): a / or \ would turn the name into folders.
  writeFileSync(join(vdir, `${stamp}__${safeName(meta.by ?? 'unknown')}.md`), readFileSync(full));
  const versions = readdirSync(vdir).filter((f) => f.endsWith('.md')).sort();
  for (const old of versions.slice(0, Math.max(0, versions.length - KEEP_VERSIONS))) {
    try {
      rmSync(join(vdir, old), { force: true });
    } catch {}
  }
}

/** Write (replace) or append to a file, keeping a version and recording who changed it. */
export function write(userId: string, path: string, text: string, opts: { mode?: 'replace' | 'append'; by?: string; guest?: Space } = {}): MemFile {
  const { full, rel, base } = at(userId, path, opts.guest);
  if (!rel.endsWith('.md')) throw err(400, 'Memory files end in .md');
  mkdirSync(dirname(full), { recursive: true });
  // A version that can't be saved must never block the write itself (H17).
  try {
    snapshot(base, rel);
  } catch (e) {
    logError({ source: 'server', message: `Memory: could not keep a version of ${rel}`, detail: (e as Error).message });
  }
  if (opts.mode === 'append' && existsSync(full)) {
    const prev = readFileSync(full, 'utf8');
    // An entry that starts with a "---" rule needs a blank line before it, or Markdown reads the line above as a heading.
    const gap = /^---[ \t]*(\n|$)/.test(text) && prev.trim() ? (prev.endsWith('\n\n') ? '' : prev.endsWith('\n') ? '\n' : '\n\n') : prev.endsWith('\n') ? '' : '\n';
    writeFileSync(full, `${prev}${gap}${text}`);
  } else {
    writeFileSync(full, text);
  }
  const meta = { by: opts.by || 'owner', at: new Date().toISOString() };
  mkdirSync(dirname(metaPath(base, rel)), { recursive: true });
  writeFileSync(metaPath(base, rel), JSON.stringify(meta));
  const st = statSync(full);
  return { path: rel, size: st.size, at: meta.at, by: meta.by, title: titleOf(full) };
}

/** Move/rename a file (and its versions + meta), recording who did it. */
export function move(userId: string, from: string, to: string, by?: string, guest: Space = false): void {
  const a = at(userId, from, guest);
  const b = at(userId, to, guest);
  if (!existsSync(a.full)) throw err(404, `No memory file "${a.rel}"`);
  if (!b.rel.endsWith('.md')) throw err(400, 'Memory files end in .md');
  mkdirSync(dirname(b.full), { recursive: true });
  renameSync(a.full, b.full);
  for (const side of [metaPath, (base: string, rel: string) => versionDir(base, rel)]) {
    try {
      const src = side(a.base, a.rel);
      if (existsSync(src)) {
        mkdirSync(dirname(side(b.base, b.rel)), { recursive: true });
        renameSync(src, side(b.base, b.rel));
      }
    } catch {}
  }
  write(userId, to, readFileSync(b.full, 'utf8'), { by: by || 'owner', guest }); // record the move as a change (keeps a version)
}

/** Delete a file by moving it under archive/deleted; a file already in archive/deleted is deleted for real (H14.2). */
export function remove(userId: string, path: string, guest: Space = false): void {
  const { full, rel, base } = at(userId, path, guest);
  if (!existsSync(full)) return;
  if (rel.startsWith('archive/deleted/')) {
    rmSync(full, { force: true });
    for (const side of [metaPath(base, rel), versionDir(base, rel)]) {
      try {
        rmSync(side, { recursive: true, force: true });
      } catch {}
    }
    return;
  }
  const dest = join(base, 'archive', 'deleted', `${new Date().toISOString().replace(/[:.]/g, '-')}__${rel.split('/').join('__')}`);
  mkdirSync(dirname(dest), { recursive: true });
  renameSync(full, dest);
  try {
    rmSync(metaPath(base, rel), { force: true });
  } catch {}
}

export interface DeletedFile {
  /** The file inside archive/deleted; pass it to restoreDeleted. */
  archivePath: string;
  /** The path the note had before it was deleted, e.g. "topics/food.md". */
  originalPath: string;
  /** When it was deleted (ISO), from the archived name. */
  deletedAt?: string;
  size: number;
}

/** "2026-12-03T21-30-00-000Z__topics__food.md" → "topics/food.md" (delete turns every "/" into "__"). */
function decodeDeleted(name: string): string {
  const i = name.indexOf('__');
  return (i >= 0 ? name.slice(i + 2) : name).split('__').join('/');
}

/** The ISO time out of an archived name, or undefined when it doesn't carry one. */
function deletedStamp(name: string): string | undefined {
  const i = name.indexOf('__');
  if (i < 0) return undefined;
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/.exec(name.slice(0, i));
  return m ? `${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z` : undefined;
}

/** The deleted notes still sitting in archive/deleted, newest first — what a "restore" view shows. */
export function listArchive(userId: string, guest: Space = false): DeletedFile[] {
  const dir = join(root(userId, guest), 'archive', 'deleted');
  if (!existsSync(dir)) return [];
  const out: DeletedFile[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.md')) continue;
    let st;
    try {
      st = statSync(join(dir, name));
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    out.push({ archivePath: `archive/deleted/${name}`, originalPath: decodeDeleted(name), deletedAt: deletedStamp(name) ?? st.mtime.toISOString(), size: st.size });
  }
  return out.sort((a, b) => (b.deletedAt ?? '').localeCompare(a.deletedAt ?? ''));
}

/**
 * Bring a deleted file back out of archive/deleted. It goes to the path it had (or `to`), becomes a normal note (with
 * a first version), and leaves the archive. An existing note at the target is never overwritten — pass a different `to`.
 */
export function restoreDeleted(userId: string, archivePath: string, to?: string, by?: string, guest: Space = false): MemFile {
  const src = at(userId, archivePath, guest);
  if (!src.rel.startsWith('archive/deleted/')) throw err(400, 'That is not an archived file');
  if (!existsSync(src.full)) throw err(404, 'No such archived file');
  const target = (typeof to === 'string' && to.trim()) || decodeDeleted(src.rel.slice('archive/deleted/'.length));
  const dest = at(userId, target, guest);
  if (!dest.rel.endsWith('.md')) throw err(400, 'Memory files end in .md');
  if (dest.rel.startsWith('archive/')) throw err(400, 'Restore it to a path outside the archive');
  if (existsSync(dest.full)) throw err(409, `A note already exists at ${dest.rel}; restore it to a different path`);
  const file = write(userId, dest.rel, readFileSync(src.full, 'utf8'), { by: by || 'owner', guest });
  rmSync(src.full, { force: true });
  return file;
}

/** Search file names and contents; returns each match with a short snippet. */
export function search(userId: string, query: string, guest: Space = false, limit = 20): { path: string; title?: string; snippet: string }[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const base = root(userId, guest);
  const out: { path: string; title?: string; snippet: string }[] = [];
  // The archive holds old and deleted notes: never offered as an answer (H14.1).
  for (const f of tree(userId, guest).filter((x) => !x.path.startsWith('archive/'))) {
    if (out.length >= limit) break;
    let content = '';
    try {
      content = readFileSync(join(base, f.path), 'utf8');
    } catch {}
    const lower = content.toLowerCase();
    const inName = f.path.toLowerCase().includes(q);
    const i = lower.indexOf(q);
    if (!inName && i < 0) continue;
    const snippet = i >= 0 ? content.slice(Math.max(0, i - 40), i + q.length + 60).replace(/\s+/g, ' ').trim() : f.title ?? '';
    out.push({ path: f.path, title: f.title, snippet });
  }
  return out;
}

/** The saved versions of a file, newest first (name = timestamp + who). */
export function versions(userId: string, path: string, guest: Space = false): { id: string; at: string; by?: string }[] {
  const { rel, base } = at(userId, path, guest);
  const vdir = versionDir(base, rel);
  if (!existsSync(vdir)) return [];
  return readdirSync(vdir)
    .filter((f) => f.endsWith('.md'))
    .sort()
    .reverse()
    .map((f) => {
      const [stamp, who] = f.replace(/\.md$/, '').split('__');
      return { id: f, at: stamp, by: who };
    });
}

/** Restore a version back into the file (the current content is snapshotted first). */
export function restore(userId: string, path: string, versionId: string, by?: string, guest: Space = false): MemFile {
  const { rel, base } = at(userId, path, guest);
  if (/[\\/]/.test(versionId)) throw err(400, 'Bad version id');
  const vfile = join(versionDir(base, rel), versionId);
  if (!existsSync(vfile)) throw err(404, 'No such version');
  return write(userId, rel, readFileSync(vfile, 'utf8'), { by: by || 'owner', guest });
}
