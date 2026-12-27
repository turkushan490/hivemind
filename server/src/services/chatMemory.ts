// Chat memory: what the chat itself remembers about the user (their name, what "make a picture" means to them, their
// likes), like Claude's memory. One Markdown file per fact plus an index (MEMORY.md), apart from the bots' memory.
// Two spaces: "locked" (safe for work) and "unlocked". The unlocked space lives in its own folder, outside every other
// memory root, so nothing else (bots, workflows, the normal memory API) can reach it. A locked chat sees only the
// locked memories; an unlocked chat sees both.
import { LESSONS_FILE } from '../agent/lessons3d.js';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../config.js';
import { CATCH_FILES, datedLine, dedupCaught, type CatchKind, type Caught } from './memoryCatch.js';

export type ChatMemorySpace = 'locked' | 'unlocked';
export interface ChatMemoryFact {
  file: string;
  space: ChatMemorySpace;
  name: string;
  description: string;
  body: string;
  at: string;
}

const INDEX = 'MEMORY.md';
const err = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });

function root(userId: string, space: ChatMemorySpace): string {
  if (!/^[\w-]+$/.test(userId)) throw err(400, 'Bad user');
  const base = space === 'unlocked' ? join(config.dataDir, 'chat-memory-unlocked', userId) : join(config.dataDir, 'chat-memory', userId);
  mkdirSync(base, { recursive: true });
  return base;
}

/** The spaces a chat may read: a locked chat only the locked one, an unlocked chat both. */
export const readableSpaces = (lock: 'locked' | 'unlocked'): ChatMemorySpace[] => (lock === 'unlocked' ? ['unlocked', 'locked'] : ['locked']);

/** A fact's file name from its name: lower-case words joined by "-". */
export const slugOf = (name: string) =>
  name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 60) || 'fact';

const checkFile = (file: string) => {
  if (!/^[a-z0-9][a-z0-9-]{0,80}\.md$/.test(file) || file === INDEX) throw err(400, 'Bad memory file name');
  return file;
};

function parse(file: string, space: ChatMemorySpace, text: string, at: string): ChatMemoryFact {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  const head = fm?.[1] ?? '';
  const get = (k: string) => new RegExp(`^${k}:\\s*(.*)$`, 'm').exec(head)?.[1]?.trim() ?? '';
  return { file, space, name: get('name') || file.replace(/\.md$/, ''), description: get('description'), body: (fm ? text.slice(fm[0].length) : text).trim(), at };
}

const render = (f: { name: string; description: string; body: string }) => `---\nname: ${f.name.replace(/\n/g, ' ')}\ndescription: ${f.description.replace(/\n/g, ' ')}\n---\n\n${f.body.trim()}\n`;

export function listFacts(userId: string, space: ChatMemorySpace): ChatMemoryFact[] {
  const base = root(userId, space);
  return readdirSync(base)
    .filter((f) => f.endsWith('.md') && f !== INDEX)
    .map((f) => {
      const full = join(base, f);
      return parse(f, space, readFileSync(full, 'utf8'), statSync(full).mtime.toISOString());
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function readFact(userId: string, space: ChatMemorySpace, file: string): ChatMemoryFact | undefined {
  const full = join(root(userId, space), checkFile(file));
  if (!existsSync(full)) return undefined;
  return parse(file, space, readFileSync(full, 'utf8'), statSync(full).mtime.toISOString());
}

/** The index: one line per fact. Rebuilt after every change. */
function rebuildIndex(userId: string, space: ChatMemorySpace) {
  const lines = listFacts(userId, space).map((f) => `- [${f.name}](${f.file})${f.description ? ` — ${f.description}` : ''}`);
  writeFileSync(join(root(userId, space), INDEX), lines.length ? `${lines.join('\n')}\n` : '');
}

/** Save a fact (same name = update it). */
export function saveFact(userId: string, space: ChatMemorySpace, f: { name: string; description?: string; body: string; file?: string }): ChatMemoryFact {
  const name = f.name.replace(/\s+/g, ' ').trim().slice(0, 100);
  // The 3D lessons are a list of up to 60 lines, not one fact: cut at 4000 it would forget the newest.
  const body = f.body.trim().slice(0, f.file === LESSONS_FILE ? 40_000 : 4000);
  if (!name || !body) throw err(400, 'A memory needs a name and the fact itself');
  const file = f.file ? checkFile(f.file) : `${slugOf(name)}.md`;
  writeFileSync(join(root(userId, space), file), render({ name, description: (f.description ?? '').replace(/\s+/g, ' ').trim().slice(0, 200), body }));
  rebuildIndex(userId, space);
  return readFact(userId, space, file)!;
}

export function forgetFact(userId: string, space: ChatMemorySpace, file: string): boolean {
  const full = join(root(userId, space), checkFile(file));
  if (!existsSync(full)) return false;
  rmSync(full, { force: true });
  rebuildIndex(userId, space);
  return true;
}

/** The index lines a chat sees at the start of every turn (only its readable spaces). */
export function memoryIndex(userId: string, lock: 'locked' | 'unlocked'): string {
  return readableSpaces(lock)
    .flatMap((s) => listFacts(userId, s).map((f) => `- ${f.file}${lock === 'unlocked' ? ` (${s})` : ''}: ${f.name}${f.description ? ` — ${f.description}` : ''}`))
    .slice(0, 200)
    .join('\n');
}

/** Every saved line a chat of this lock can see (to dedup new facts against). */
export function knownLines(userId: string, lock: 'locked' | 'unlocked'): string[] {
  return readableSpaces(lock).flatMap((s) => listFacts(userId, s).flatMap((f) => [f.name, ...f.body.split('\n')].map((l) => l.trim()).filter(Boolean)));
}

/**
 * R77: takes back facts the code caught from a message version that was edited away (the "Saved to memory: …" lines of
 * its answers), so an edited message never leaves its old facts next to the new ones. `line` may end in "…" (the chat
 * line was shortened): then it matches the start. Removes the newest matching dated line once per item. Returns how many.
 */
export function forgetCaughtLines(userId: string, space: ChatMemorySpace, items: { file: string; line: string }[]): number {
  let n = 0;
  const byFile = new Map<string, string[]>();
  for (const it of items) byFile.set(it.file, [...(byFile.get(it.file) ?? []), it.line]);
  for (const [file, wanted] of byFile) {
    let fact: ChatMemoryFact | undefined;
    try {
      fact = readFact(userId, space, file);
    } catch {
      continue;
    }
    if (!fact) continue;
    const lines = fact.body.split('\n');
    let changed = false;
    for (const w of wanted) {
      const cut = w.endsWith('…');
      const want = (cut ? w.slice(0, -1) : w).replace(/\s+/g, ' ').trim();
      if (!want) continue;
      for (let i = lines.length - 1; i >= 0; i--) {
        const text = lines[i].replace(/^- \d{4}-\d{2}-\d{2}: /, '').trim();
        if (cut ? text.startsWith(want) : text === want) {
          lines.splice(i, 1);
          changed = true;
          n++;
          break;
        }
      }
    }
    if (!changed) continue;
    const body = lines.filter((l) => l.trim()).join('\n');
    if (body) saveFact(userId, space, { name: fact.name, description: fact.description, body, file });
    else forgetFact(userId, space, file);
  }
  return n;
}

/** At most this many dated lines per kind file: the oldest go first. */
const MAX_LINES = 80;

/**
 * R48: add caught facts as dated lines to their kind's file in this space (preferences.md, corrections.md, …), after
 * dropping repeats and secrets. Returns what was really added.
 */
export function addCaught(userId: string, space: ChatMemorySpace, caught: Caught[], seen: string[] = knownLines(userId, space), at = new Date()): (Caught & { file: string })[] {
  const fresh = dedupCaught(caught, seen);
  const added: (Caught & { file: string })[] = [];
  for (const kind of Object.keys(CATCH_FILES) as CatchKind[]) {
    const mine = fresh.filter((c) => c.kind === kind);
    if (!mine.length) continue;
    const meta = CATCH_FILES[kind];
    const old = readFact(userId, space, meta.file);
    const lines = [...(old?.body.split('\n').filter((l) => l.trim()) ?? []), ...mine.map((c) => datedLine(c.line, at))].slice(-MAX_LINES);
    saveFact(userId, space, { name: meta.name, description: meta.description, body: lines.join('\n'), file: meta.file });
    added.push(...mine.map((c) => ({ ...c, file: meta.file })));
  }
  return added;
}

const norm = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/**
 * The nightly merge/clean (like the bots' memory): facts with the same name or the same text are merged into the
 * newest one (keeping any line only the older one had), empty ones go, and the index is rebuilt. Returns how many
 * files were removed.
 */
export function tidySpace(userId: string, space: ChatMemorySpace): number {
  const facts = listFacts(userId, space).sort((a, b) => b.at.localeCompare(a.at) || b.file.localeCompare(a.file));
  const keep = new Map<string, ChatMemoryFact>();
  let removed = 0;
  for (const f of facts) {
    const byName = `n:${norm(f.name)}`;
    const byBody = `b:${norm(f.body)}`;
    const newer = keep.get(byName) ?? keep.get(byBody);
    if (!f.body.trim() || newer) {
      if (newer && f.body.trim()) {
        const extra = f.body.split('\n').filter((l) => norm(l) && !norm(newer.body).includes(norm(l)));
        if (extra.length) {
          newer.body = `${newer.body}\n${extra.join('\n')}`;
          writeFileSync(join(root(userId, space), newer.file), render(newer));
        }
      }
      rmSync(join(root(userId, space), f.file), { force: true });
      removed++;
      continue;
    }
    keep.set(byName, f);
    keep.set(byBody, f);
  }
  rebuildIndex(userId, space);
  return removed;
}

/** Every user that has a chat memory (for the nightly tidy). */
export function chatMemoryUsers(): { userId: string; space: ChatMemorySpace }[] {
  const out: { userId: string; space: ChatMemorySpace }[] = [];
  for (const [dir, space] of [['chat-memory', 'locked'], ['chat-memory-unlocked', 'unlocked']] as const) {
    const base = join(config.dataDir, dir);
    if (!existsSync(base)) continue;
    for (const u of readdirSync(base)) if (/^[\w-]+$/.test(u)) out.push({ userId: u, space });
  }
  return out;
}

let timer: NodeJS.Timeout | undefined;
/** Runs the tidy once a night (around 04:00 server time). */
export function startChatMemoryTidy() {
  if (timer) return;
  const wait = () => {
    const now = new Date();
    const at = new Date(now);
    at.setHours(4, 0, 0, 0);
    if (at <= now) at.setDate(at.getDate() + 1);
    return at.getTime() - now.getTime();
  };
  const run = () => {
    for (const { userId, space } of chatMemoryUsers()) {
      try {
        tidySpace(userId, space);
      } catch {
        /* one user's broken file never stops the rest */
      }
    }
    timer = setTimeout(run, wait());
    timer.unref?.();
  };
  timer = setTimeout(run, wait());
  timer.unref?.();
}
