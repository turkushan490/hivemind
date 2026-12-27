// R49: "Extract to memory" on the Memory page. Reads archived chats (the summary first, the full .jsonl.gz for what the
// user wrote and what worked) and pulls out what is worth keeping: preferences, corrections, recipes that worked,
// decisions. Code catches the plain ones (memoryCatch: works with no model at all); a free model (the desk/planner
// model) may add more from the summary, but a line it writes is only kept when its words are really in that chat (a 4B
// that makes things up cannot put them in memory). Everything is deduplicated against the chat memory, then shown as a
// list with ticks; only the ticked lines are saved. Runs in the background, one run per user and space; it never waits
// for a chat: while a chat is busy the model part is skipped and code alone does it. Locked archives feed the locked
// chat memory, unlocked (hidden) archives only the unlocked one.
import { randomUUID } from 'node:crypto';
import type { ChatEvent } from '@hivemind/shared';
import { archivedParts, listArchived } from './chatArchive.js';
import { addCaught, knownLines, type ChatMemorySpace } from './chatMemory.js';
import { aboutOneResult, catchFromEvents, catchFromUser, dedupCaught, looksSecret, ONE_OFF_RULE, saidToLast, sentences, staysTrue, type CatchKind, type Caught } from './memoryCatch.js';

export interface Candidate extends Caught {
  id: string;
  /** The archived chat it came from. */
  chat: string;
  by: 'code' | 'model';
}

export interface ExtractJob {
  status: 'running' | 'done' | 'error';
  space: ChatMemorySpace;
  done: number;
  total: number;
  candidates: Candidate[];
  /** Why the model part was skipped (no model, a chat was busy), if it was. */
  note?: string;
  error?: string;
  startedAt: string;
}

export interface ExtractDeps {
  /** Ask a free model for text; undefined = no model (code only). */
  ask?: (prompt: string, signal: AbortSignal) => Promise<string>;
  /** True while a chat turn runs: the model part waits for no one and is skipped. */
  busy?: () => boolean;
}

const KINDS: Record<string, CatchKind> = { PREFERENCE: 'preference', LIKE: 'preference', DISLIKE: 'preference', CHOICE: 'preference', DECISION: 'preference', CORRECTION: 'correction', WORKED: 'worked', RECIPE: 'worked', FACT: 'note', NOTE: 'note' };

export const EXTRACT_PROMPT = `Below is an archived chat between a user and an assistant. List the things worth remembering about the USER for later chats:
what they like, dislike or want (styles, models, languages, how to work), choices and decisions they made, corrections they gave, recipes that worked (character + model + LoRA), handy facts (names of projects, characters).
One per line, in this form, nothing else:
PREFERENCE: …
CORRECTION: …
WORKED: …
FACT: …
Short lines. Only what is really in the chat. Never passwords, keys or tokens. If there is nothing, write NONE.`;

/** R223: the night run saves by itself, so it is asked only for what lasts. */
export const NIGHTLY_PROMPT = `Below is a chat between a user and an assistant. List only what stays true about the USER in every later chat:
what they say they always like, dislike or want, facts about themselves, their projects, decisions they made.
${ONE_OFF_RULE}
One per line, in the user's own words, in this form, nothing else:
PREFERENCE: …
FACT: …
Short lines. Only what the user really wrote. Never passwords, keys or tokens. Most chats have nothing: then write NONE.`;

const content = (t: string) =>
  t
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .split(' ')
    .filter((w) => w.length >= 4);

/** A model's line is kept only when most of its longer words are in the chat itself (no made-up facts). */
export function grounded(line: string, source: string): boolean {
  const ws = [...new Set(content(line))];
  if (!ws.length) return false;
  const src = new Set(content(source));
  return ws.filter((w) => src.has(w)).length / ws.length >= 0.6;
}

/** R223: code checks what a model wants to keep: one sentence of the user says it, as something lasting or about themselves. */
export const statedByUser = (line: string, userTexts: string[]): boolean =>
  userTexts.some((t) => sentences(t).some((s) => !/\?\s*$/.test(s) && grounded(line, s) && (staysTrue(s) || (saidToLast(s) && !aboutOneResult(line)))));

/** "PREFERENCE: likes watercolor" lines → caught facts (anything else the model wrote is dropped). */
export function parseModelLines(text: string, source: string): Caught[] {
  const out: Caught[] = [];
  for (const raw of text.replace(/<think>[\s\S]*?<\/think>/g, '').split('\n')) {
    const m = /^\s*(?:[-*•]|\d+[.)])?\s*\**([A-Za-z]+)\**\s*[:\-–]\s*(.+)$/.exec(raw);
    if (!m) continue;
    const kind = KINDS[m[1].toUpperCase()];
    const line = m[2].replace(/\s+/g, ' ').trim().replace(/^["“]|["”]$/g, '');
    if (!kind || line.length < 6 || line.length > 220 || /^none\b/i.test(line) || looksSecret(line) || !grounded(line, source)) continue;
    out.push({ kind, line });
  }
  return out.slice(0, 12);
}

/**
 * The candidates of one archived chat: code first, then (when allowed) the model's grounded lines. R223: lastingOnly =
 * they are saved without the user seeing them first (the night run): only what the user stated as lasting.
 */
export async function chatCandidates(parts: { summary: string; userTexts: string[]; events: ChatEvent[] }, ask: ExtractDeps['ask'] | undefined, signal: AbortSignal, lastingOnly = false): Promise<(Caught & { by: 'code' | 'model' })[]> {
  const code = [...parts.userTexts.flatMap((t) => catchFromUser(t, lastingOnly)), ...catchFromEvents(parts.events, lastingOnly)].map((c) => ({ ...c, by: 'code' as const }));
  if (!ask) return code;
  // The summary first; when it is only the plain extract (no model summary), what the user wrote is the better source.
  const plain = /summary by a plain extract/.test(parts.summary);
  const userPart = parts.userTexts.join('\n\n').slice(0, 8000);
  const source = `${parts.summary}\n\n${parts.userTexts.join('\n')}`;
  const body = plain ? `USER MESSAGES:\n${userPart}` : `SUMMARY:\n${parts.summary.slice(0, 8000)}${userPart ? `\n\nUSER MESSAGES:\n${userPart.slice(0, 4000)}` : ''}`;
  try {
    const out = await ask(`${lastingOnly ? NIGHTLY_PROMPT : EXTRACT_PROMPT}\n\n${body}`, signal);
    const lines = parseModelLines(out, source).filter((c) => !lastingOnly || statedByUser(c.line, parts.userTexts));
    return [...code, ...lines.map((c) => ({ ...c, by: 'model' as const }))];
  } catch {
    return code;
  }
}

const jobs = new Map<string, ExtractJob>();
const key = (userId: string, space: ChatMemorySpace) => `${userId}:${space}`;

export const extractJob = (userId: string, space: ChatMemorySpace): ExtractJob | undefined => jobs.get(key(userId, space));

/**
 * Start (or return the running) extraction for this user and space. ids = only these archived chats (the per-chat
 * "extract"); none = all of them.
 */
export function startExtract(userId: string, space: ChatMemorySpace, ids: string[] | undefined, deps: ExtractDeps): ExtractJob {
  const k = key(userId, space);
  const running = jobs.get(k);
  if (running?.status === 'running') return running;
  const archSpace = space === 'unlocked' ? 'hidden' : false;
  const list = listArchived(userId, archSpace).filter((a) => !ids?.length || ids.includes(a.id) || ids.includes(a.path));
  const job: ExtractJob = { status: 'running', space, done: 0, total: list.length, candidates: [], startedAt: new Date().toISOString() };
  jobs.set(k, job);
  void (async () => {
    try {
      const seen = knownLines(userId, space);
      for (const a of list) {
        const parts = archivedParts(userId, archSpace, a.path);
        if (parts) {
          let ask = deps.ask;
          if (ask && deps.busy?.()) {
            ask = undefined;
            job.note = 'A chat was busy, so code alone read some chats (no model).';
          }
          const found = await chatCandidates(parts, ask, AbortSignal.timeout(180_000));
          const fresh = dedupCaught(found, [...seen, ...job.candidates.map((c) => c.line)]);
          job.candidates.push(...fresh.map((c) => ({ ...c, id: randomUUID().slice(0, 8), chat: a.title })));
        }
        job.done++;
      }
      if (!deps.ask) job.note = 'No free model: code alone read the chats.';
      job.status = 'done';
    } catch (e) {
      job.status = 'error';
      job.error = (e as Error).message;
    }
  })();
  return job;
}

/** Save the ticked candidates (or lines the user edited) into the chat memory of this space. */
export function saveExtracted(userId: string, space: ChatMemorySpace, items: { kind: string; line: string }[]): number {
  const ok = items
    .map((i) => ({ kind: (['preference', 'correction', 'worked', 'note'].includes(i.kind) ? i.kind : 'note') as CatchKind, line: String(i.line ?? '').replace(/\s+/g, ' ').trim().slice(0, 220) }))
    .filter((i) => i.line);
  const added = addCaught(userId, space, ok);
  const job = jobs.get(key(userId, space));
  if (job && job.status !== 'running') jobs.delete(key(userId, space));
  return added.length;
}
