// R100: Build an AI — where the training examples come from. The user picks chats, memory keys, HiveBot characters,
// apps that used an API token (DungeonMind…) and existing datasets (uploads, Hugging Face imports, 👍 answers); this
// turns them into question → answer examples, shows a preview, and writes them into a new dataset to train on.
// Unlocked (hidden) chats and locked bot sessions are only offered while the user is unlocked with the PIN, and only
// when ticked one by one.
import { db } from '../db/index.js';
import { isUnlocked, type UnlockUser } from '../services/unlock.js';
import { holdOut } from './compare.js';
import { addItems, createDataset, exportDataset, listDatasets, type NewItem } from './datasets.js';
import { appLabel, sizeAdvice } from './origins.js';

export const GOALS = {
  style: 'Talk the way the user likes: their tone, language and character.',
  knowledge: 'Know the facts about the user, their projects and their servers.',
  hivemind: 'Do HiveMind tasks well: use tools, plan, decide, follow instructions exactly.',
  code: 'Write code the way the user wants it.',
  prompts: 'Write good prompts for other AI models (pictures, video, agents).',
} as const;
export type Goal = keyof typeof GOALS;

export interface SourcePick {
  chats?: string[];
  memoryKeys?: string[];
  bots?: string[];
  apps?: string[];
  datasets?: string[];
}

export interface SourceList {
  unlocked: boolean;
  chats: { id: string; title: string; hidden: boolean; turns: number; updatedAt: string }[];
  memory: { key: string; entries: number }[];
  bots: { character: string; turns: number; hidden: boolean }[];
  apps: { source: string; runs: number; label: string; lastAt: string }[];
  datasets: { id: string; name: string; kind: string; items: number; description?: string }[];
}

type Who = UnlockUser & { id: string };

const MAX_EXAMPLES = 20_000;
/** An answer that is an error or empty is no example. */
const BAD = /^\s*$|^(error|⚠|✕)\b|\bfailed:|stopped early|timed out/i;

/** Everything this user can pick. Hidden chats and locked bot sessions only while unlocked. */
export function listSources(user: Who): SourceList {
  const unlocked = isUnlocked(user);
  const chats = db
    .prepare(
      `SELECT c.id, c.title, c.lock, c.updated_at AS updatedAt, (SELECT COUNT(*) FROM chat_messages m WHERE m.chat_id = c.id AND m.role = 'assistant') AS turns
       FROM chats c WHERE c.owner_id = ? AND c.deleted_at IS NULL ${unlocked ? '' : "AND c.lock != 'unlocked'"} ORDER BY c.updated_at DESC LIMIT 500`,
    )
    .all(user.id) as { id: string; title: string; lock: string; updatedAt: string; turns: number }[];
  const memory = db.prepare('SELECT key, COUNT(*) AS entries FROM memory WHERE owner_id = ? GROUP BY key ORDER BY key').all(user.id) as { key: string; entries: number }[];
  // R173: HiveBot talks come from the HiveBot chats, per character that answered; guest talks only while unlocked.
  const botRows = db
    .prepare(
      `SELECT COALESCE(m.character, c.character, 'auto') AS character, c.guest AS locked, COUNT(*) AS turns
       FROM hivebot_chat_messages m JOIN hivebot_chats c ON c.id = m.chat_id
       WHERE c.owner_id = ? AND c.deleted_at IS NULL AND m.role = 'assistant' GROUP BY 1, 2`,
    )
    .all(user.id) as { character: string; locked: number; turns: number }[];
  const bots = new Map<string, { character: string; turns: number; hidden: boolean }>();
  for (const b of botRows) {
    if (b.locked && !unlocked) continue;
    const k = `${b.character}${b.locked ? ' (locked)' : ''}`;
    const cur = bots.get(k) ?? { character: k, turns: 0, hidden: !!b.locked };
    cur.turns += b.turns;
    bots.set(k, cur);
  }
  const apps = (
    db
      .prepare("SELECT source, COUNT(*) AS runs, MAX(started_at) AS lastAt FROM runs WHERE owner_id = ? AND source LIKE '%: %' AND final IS NOT NULL AND status = 'done' GROUP BY source ORDER BY runs DESC")
      .all(user.id) as { source: string; runs: number; lastAt: string }[]
  ).map((a) => ({ ...a, label: appLabel(a.source) }));
  return {
    unlocked,
    chats: chats.map((c) => ({ id: c.id, title: c.title, hidden: c.lock === 'unlocked', turns: c.turns, updatedAt: c.updatedAt })),
    memory,
    bots: [...bots.values()].filter((b) => b.turns > 0),
    apps,
    datasets: listDatasets(user.id)
      .filter((d) => d.kind === 'text')
      .map((d) => ({ id: d.id, name: d.name, kind: d.kind, items: d.items, ...(d.description && { description: d.description.slice(0, 160) }) })),
  };
}

/** Question → answer pairs from a conversation: each assistant turn answers the user turn before it (up to 4 turns before as context). */
export function pairsOf(turns: { role: string; text: string }[]): { input: string; output: string }[] {
  const out: { input: string; output: string }[] = [];
  for (let i = 1; i < turns.length; i++) {
    const a = turns[i];
    const q = turns[i - 1];
    if (a.role !== 'assistant' || q.role !== 'user') continue;
    if (BAD.test(a.text) || !q.text.trim()) continue;
    const ctx = turns.slice(Math.max(0, i - 5), i - 1).filter((t) => t.role === 'user' || t.role === 'assistant');
    const before = ctx.length ? `${ctx.map((t) => `${t.role === 'user' ? 'User' : 'Assistant'}: ${t.text.slice(0, 1500)}`).join('\n')}\n\nUser: ` : '';
    out.push({ input: `${before}${q.text}`.trim(), output: a.text.trim() });
  }
  return out;
}

/** The system prompt the examples are trained with, from the goals picked. */
export const systemFor = (goals: Goal[]) => (goals.length ? `You are the user's own assistant. ${goals.map((g) => GOALS[g]).join(' ')}` : undefined);

/** The examples for a pick (hidden things only while unlocked), with what was left out. */
export function examplesFor(user: Who, pick: SourcePick, goals: Goal[]): { items: NewItem[]; skipped: Record<string, number> } {
  const unlocked = isUnlocked(user);
  const system = systemFor(goals);
  const items: NewItem[] = [];
  const skipped: Record<string, number> = { empty_or_error: 0, hidden_locked: 0, duplicate: 0 };
  const seen = new Set<string>();
  const add = (it: NewItem, ref: string) => {
    const key = `${it.input}\u0000${it.output}`;
    if (seen.has(key)) return void skipped.duplicate++;
    seen.add(key);
    if (items.length < MAX_EXAMPLES) items.push({ ...it, ...(system && !it.system && { system }), ref });
  };

  for (const id of pick.chats ?? []) {
    const c = db.prepare('SELECT id, lock FROM chats WHERE id = ? AND owner_id = ? AND deleted_at IS NULL').get(id, user.id) as { id: string; lock: string } | undefined;
    if (!c) continue;
    if (c.lock === 'unlocked' && !unlocked) {
      skipped.hidden_locked++;
      continue;
    }
    const turns = db.prepare("SELECT role, text FROM chat_messages WHERE chat_id = ? AND role IN ('user', 'assistant') ORDER BY seq").all(id) as { role: string; text: string }[];
    const pairs = pairsOf(turns);
    skipped.empty_or_error += Math.max(0, turns.filter((t) => t.role === 'assistant').length - pairs.length);
    pairs.forEach((p, i) => add(p, `chat:${id}:${i}`));
  }

  for (const key of pick.memoryKeys ?? []) {
    const rows = db.prepare('SELECT id, text FROM memory WHERE owner_id = ? AND key = ? ORDER BY id').all(user.id, key) as { id: number; text: string }[];
    const facts = rows.map((r) => r.text.trim()).filter(Boolean);
    if (!facts.length) continue;
    // One example with everything under the key, and one per fact: the model learns to recall it either way.
    add({ input: `What do you know about "${key}"?`, output: facts.join('\n') }, `memory:${key}`);
    for (const r of rows) if (r.text.trim()) add({ input: `Tell me what you remember about ${key}.`, output: r.text.trim() }, `memory:${key}:${r.id}`);
  }

  for (const name of pick.bots ?? []) {
    const lockedPick = name.endsWith(' (locked)');
    if (lockedPick && !unlocked) {
      skipped.hidden_locked++;
      continue;
    }
    const character = name.replace(/ \(locked\)$/, '');
    // R173: every HiveBot chat (of that guest kind) where this character answered; only its own answers become examples.
    const chats = db
      .prepare(
        `SELECT c.id, c.character FROM hivebot_chats c WHERE c.owner_id = ? AND c.deleted_at IS NULL AND c.guest = ? AND EXISTS (SELECT 1 FROM hivebot_chat_messages m
           WHERE m.chat_id = c.id AND m.role = 'assistant' AND COALESCE(m.character, c.character, 'auto') = ?)`,
      )
      .all(user.id, lockedPick ? 1 : 0, character) as { id: string; character: string | null }[];
    for (const c of chats) {
      const turns = (db.prepare('SELECT role, character, text FROM hivebot_chat_messages WHERE chat_id = ? ORDER BY id').all(c.id) as { role: string; character: string | null; text: string }[]).map(
        (t) => ({ role: t.role, text: t.text, who: t.character || c.character || 'auto' }),
      );
      turns.forEach((t, i) => {
        if (t.role !== 'assistant' || t.who !== character) return;
        const p = pairsOf(turns.slice(Math.max(0, i - 5), i + 1)).at(-1);
        if (p && p.output === t.text.trim()) add({ ...p, system: `You are ${character}.${system ? ` ${system}` : ''}` }, `bot:${c.id}:${i}`);
      });
    }
  }

  for (const source of pick.apps ?? []) {
    const rows = db
      .prepare("SELECT id, question, final FROM runs WHERE owner_id = ? AND source = ? AND status = 'done' AND final IS NOT NULL ORDER BY started_at DESC LIMIT 5000")
      .all(user.id, source) as { id: string; question: string; final: string }[];
    for (const r of rows) {
      if (BAD.test(r.final) || !r.question.trim()) {
        skipped.empty_or_error++;
        continue;
      }
      add({ input: r.question.trim(), output: r.final.trim() }, `app:${r.id}`);
    }
  }

  const mine = new Set(listDatasets(user.id).filter((d) => d.kind === 'text').map((d) => d.id));
  for (const id of pick.datasets ?? []) {
    if (!mine.has(id)) continue;
    exportDataset(id)
      .split('\n')
      .filter(Boolean)
      .forEach((line, n) => {
        try {
          const m = ((JSON.parse(line) as { messages?: { role: string; content: string }[] }).messages ?? []) as { role: string; content: string }[];
          const sys = m.find((x) => x.role === 'system')?.content;
          pairsOf(m.filter((x) => x.role !== 'system').map((x) => ({ role: x.role, text: x.content }))).forEach((p, i) =>
            add({ ...p, ...(sys && { system: sys }) }, `ds:${id}:${n}:${i}`),
          );
        } catch {
          skipped.empty_or_error++;
        }
      });
  }
  return { items, skipped };
}

/** The preview: how many examples, a few of them, and what was left out. */
export function previewSources(user: Who, pick: SourcePick, goals: Goal[]) {
  const { items, skipped } = examplesFor(user, pick, goals);
  const step = Math.max(1, Math.floor(items.length / 3));
  const at = [...new Set([0, step, step * 2])].filter((i) => i < items.length);
  return {
    examples: items.length,
    samples: at.map((i) => ({ input: String(items[i].input).slice(-600), output: String(items[i].output).slice(0, 600) })),
    skipped,
    system: systemFor(goals),
    advice: sizeAdvice(items.length),
  };
}

const describePick = (p: SourcePick) =>
  [
    p.chats?.length && `${p.chats.length} chat(s)`,
    p.memoryKeys?.length && `memory ${p.memoryKeys.join(', ')}`,
    p.bots?.length && `bots ${p.bots.join(', ')}`,
    p.apps?.length && `apps ${p.apps.join(', ')}`,
    p.datasets?.length && `${p.datasets.length} dataset(s)`,
  ]
    .filter(Boolean)
    .join('; ')
    .slice(0, 400);

/** Writes the examples into a new text dataset (named after the model) and returns it. */
export function buildDataset(user: Who, pick: SourcePick, goals: Goal[], name: string, opts: { testRun?: boolean } = {}) {
  const { items } = examplesFor(user, pick, goals);
  if (!items.length) throw Object.assign(new Error('Nothing to train on: pick chats, memory, bots, apps or datasets that have answers'), { statusCode: 400 });
  // R185: under 20 examples only a test run starts; three examples are kept aside for the before/after test.
  const advice = sizeAdvice(items.length, opts.testRun);
  if (advice.level === 'refuse') throw Object.assign(new Error(advice.text), { statusCode: 400 });
  const { train, test, heldOut } = holdOut(items);
  const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const ds = createDataset(user.id, {
    name: `Build an AI: ${name} (${stamp})`.slice(0, 100),
    kind: 'text',
    description: `Made from: ${describePick(pick)}. Goals: ${goals.join(', ') || 'none'}.`,
  });
  return { datasetId: ds.id, examples: addItems(ds.id, 'lab', train), test, heldOut, advice };
}

export const parseGoals = (g: unknown): Goal[] => (Array.isArray(g) ? g.filter((x): x is Goal => typeof x === 'string' && x in GOALS) : []);
export const parsePick = (p: unknown): SourcePick => {
  const o = (p ?? {}) as Record<string, unknown>;
  const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, 1000) : undefined);
  return { chats: list(o.chats), memoryKeys: list(o.memoryKeys), bots: list(o.bots), apps: list(o.apps), datasets: list(o.datasets) };
};
