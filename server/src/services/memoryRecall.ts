// R69: smart memory recall. Before every turn, code (not the model) searches everything this chat may see and puts
// the best few matches straight into the context: chat-memory facts (the model's own, what the nightly job and Extract
// found, preferences / what worked), archive summaries, the full text of archived chats and of the user's other
// (older) chats. Matching is by words, word forms and typos (potato / potatoes / patatos), Dutch + English, and — when
// an embedding model is set (Settings → Chat → Memory search) — by meaning: a small local embedding model through
// Ollama, always on the CPU (num_gpu 0, so it never blocks the GPU), with the vectors in HiveMind's own database. No
// model set or not reachable: word search alone. Locked spaces stay apart: a locked chat never sees unlocked data
// (unlocked facts, the hidden archive or unlocked chats), the same rule as the memory index.
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import type { RecalledMemory } from '@hivemind/shared';
import { db, getSetting, setSetting } from '../db/index.js';
import { listFacts, readableSpaces, type ChatMemorySpace } from './chatMemory.js';
import { listArchived } from './chatArchive.js';
import { memoryRoot, type Space } from './memoryFiles.js';
import { prefsForMessage } from '../agent/picturePrefs.js';
import { MEMORY_WORDS } from '../agent/promptWords.js';

type Lock = 'locked' | 'unlocked';

/** One searchable piece: a fact (or one line of a long fact file), an archive summary, or a part of a chat's text. */
export interface RecallDoc {
  /** Stable id of the piece (source:ref#part), also the vector's key. */
  key: string;
  source: RecalledMemory['source'];
  space: ChatMemorySpace;
  title: string;
  /** ISO date (or yyyy-mm-dd) of the fact / chat. */
  date: string;
  text: string;
  link?: string;
  /** The chat the piece comes from (chat / archive pieces): at most two pieces per chat are used. */
  group?: string;
}

// ---- Words: forms, typos, Dutch + English ------------------------------------------------------------------------------

/** Lower-case, accents off. */
export const plain = (t: string) => t.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '');

/** A word's stem for English and Dutch (potatoes → potato, aardappelen → aardappel, pictures → picture, katten → kat). */
export function stem(w: string): string {
  let s = plain(w);
  if (s.length <= 3) return s;
  if (/ies$/.test(s) && s.length > 4) return `${s.slice(0, -3)}y`;
  if (/oes$/.test(s)) return s.slice(0, -2);
  if (/(ss|us|is)$/.test(s)) return s;
  if (/(ches|shes|xes|zes)$/.test(s)) return s.slice(0, -2);
  if (/'s$/.test(s)) s = s.slice(0, -2);
  if (/ing$/.test(s) && s.length > 5) return s.slice(0, -3);
  if (/ed$/.test(s) && s.length > 4) return s.slice(0, -2);
  // Dutch plurals: -en (katten → kat, aardappelen → aardappel), -s (fotos → foto).
  if (/en$/.test(s) && s.length > 4) {
    let t = s.slice(0, -2);
    if (/(.)\1$/.test(t)) t = t.slice(0, -1);
    return t;
  }
  if (/s$/.test(s) && s.length > 3) return s.slice(0, -1);
  return s;
}

/** Small words that match everything, English and Dutch. */
const STOP = new Set(
  (
    'a an and are as at be been but by can could did do does for from had has have he her here his how i if in into is it its just like me more my no not of on or our please she so some than that the their them then there these they this to too us was we were what when where which who why will with would you your yes ok okay about talk talking tell know think want make chat new again ' +
    'aan al als ben bij dan dat de deze die dit doe doen dus een en er ga gaan had heb hebben het hier hij hoe ik in is ja je jij jou jouw kan kun kunnen maak maar me met mijn mij moet na naar nee niet nog nu of om ook op over te tot u uit van veel voor wat we wel wie wij wil zal ze zij zijn zo zou praten vertel weet denk nieuw weer nogmaals'
  ).split(' '),
);

/** Dutch ↔ English pairs for everyday subjects (meaning beyond these comes from the embedding model). */
const PAIRS: [string, string][] = [
  ['aardappel', 'potato'], ['patat', 'fries'], ['friet', 'fries'], ['hond', 'dog'], ['kat', 'cat'], ['poes', 'cat'], ['paard', 'horse'], ['vogel', 'bird'],
  ['vis', 'fish'], ['auto', 'car'], ['fiets', 'bike'], ['huis', 'house'], ['tuin', 'garden'], ['eten', 'food'], ['brood', 'bread'], ['kaas', 'cheese'],
  ['appel', 'apple'], ['groente', 'vegetable'], ['soep', 'soup'], ['recept', 'recipe'], ['koken', 'cook'], ['kleur', 'colour'],
  ['kleur', 'color'], ['rood', 'red'], ['blauw', 'blue'], ['groen', 'green'], ['geel', 'yellow'], ['zwart', 'black'], ['wit', 'white'], ['paars', 'purple'],
  ['plaatje', 'picture'], ['afbeelding', 'picture'], ['afbeelding', 'image'], ['foto', 'photo'], ['foto', 'picture'], ['tekening', 'drawing'],
  ['stijl', 'style'], ['naam', 'name'], ['werk', 'work'], ['baan', 'job'], ['stage', 'internship'], ['vriend', 'friend'],
  ['vriendin', 'girlfriend'], ['vrouw', 'wife'], ['zoon', 'son'], ['dochter', 'daughter'], ['kind', 'child'], ['kinderen', 'children'],
  ['broer', 'brother'], ['zus', 'sister'], ['moeder', 'mother'], ['vader', 'father'], ['verjaardag', 'birthday'], ['vakantie', 'holiday'],
  ['vakantie', 'vacation'], ['reis', 'trip'], ['muziek', 'music'], ['lied', 'song'], ['spel', 'game'], ['spelletje', 'game'], ['boek', 'book'],
  ['taal', 'language'], ['nederlands', 'dutch'], ['engels', 'english'], ['geld', 'money'], ['prijs', 'price'],
  ['winkel', 'shop'], ['website', 'site'], ['pagina', 'page'], ['bestand', 'file'], ['map', 'folder'], ['fout', 'error'],
  ['fout', 'mistake'], ['probleem', 'problem'], ['oplossing', 'solution'], ['besluit', 'decision'], ['besloten', 'decided'], ['afspraak', 'appointment'],
  ['voorkeur', 'preference'], ['favoriet', 'favourite'], ['favoriet', 'favorite'], ['mooi', 'beautiful'],
  ['lelijk', 'ugly'], ['groot', 'big'], ['klein', 'small'], ['snel', 'fast'], ['langzaam', 'slow'], ['oud', 'old'], ['gezondheid', 'health'],
  ['dokter', 'doctor'], ['ziek', 'sick'], ['voetbal', 'football'], ['zwemmen', 'swim'], ['wandelen', 'walk'], ['slapen', 'sleep'],
  ['koffie', 'coffee'], ['thee', 'tea'], ['bier', 'beer'], ['wijn', 'wine'], ['zee', 'sea'], ['strand', 'beach'], ['berg', 'mountain'],
  ['bos', 'forest'], ['stad', 'city'], ['dorp', 'village'], ['land', 'country'], ['kerst', 'christmas'], ['zomer', 'summer'],
  ['draak', 'dragon'], ['ridder', 'knight'], ['kasteel', 'castle'], ['beer', 'bear'], ['konijn', 'rabbit'], ['muis', 'mouse'],
];
const SYN = new Map<string, Set<string>>();
for (const [nl, en] of PAIRS)
  for (const [a, b] of [
    [nl, en],
    [en, nl],
  ] as const) {
    const k = stem(a);
    if (!SYN.has(k)) SYN.set(k, new Set());
    SYN.get(k)!.add(stem(b));
  }

/** The searchable words of a text: no stop words, stemmed. */
export function terms(text: string): string[] {
  return (plain(text).match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => w.length > 1 && !STOP.has(w)).map(stem);
}

/** Edit distance with swaps (Damerau), stopped early once it is over max. */
export function editDistance(a: string, b: string, max = 2): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
  for (let j = 0; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    let rowMin = Infinity;
    for (let j = 1; j <= b.length; j++) {
      const c = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + c);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      rowMin = Math.min(rowMin, d[i][j]);
    }
    if (rowMin > max) return max + 1;
  }
  return d[a.length][b.length];
}

/** How many typos a word of this length may have. */
const typosFor = (n: number) => (n >= 7 ? 2 : n >= 5 ? 1 : 0);

/** How well one query word matches one text word: 1 same stem, 0.8 a translation, 0.6 a typo / longer form, else 0. */
export function wordMatch(q: string, w: string): number {
  if (q === w) return 1;
  if (SYN.get(q)?.has(w)) return 0.8;
  if (q.length >= 5 && w.length >= 5 && (w.startsWith(q) || q.startsWith(w))) return 0.6;
  const max = Math.min(typosFor(q.length), typosFor(w.length));
  if (max && editDistance(q, w, max) <= max) return 0.6;
  return 0;
}

/** The best match of one query word among a text's words. */
function best(qt: string, ws: Set<string>): number {
  if (ws.has(qt)) return 1;
  let b = 0;
  for (const w of ws) {
    const m = wordMatch(qt, w);
    if (m > b) b = m;
    if (b >= 0.8) break;
  }
  return b;
}

/**
 * Word score of each text for a query, 0…1: per query word its best match in the text, weighted by how rare the word
 * is in all pieces (idf), divided by the weight of the query words that occur anywhere at all (a long message is
 * mostly words no memory holds: "the potatoes again" must still find the potato fact).
 */
export function wordScores(docs: { text: string; title?: string }[], query: string): number[] {
  const q = [...new Set(terms(query))].slice(0, 40);
  if (!q.length) return docs.map(() => 0);
  const hits = docs.map((d) => {
    const ws = new Set(terms(`${d.title ?? ''} ${d.text}`));
    return q.map((qt) => best(qt, ws));
  });
  const n = docs.length;
  const idf = q.map((_, j) => {
    const df = hits.filter((h) => h[j] > 0).length;
    return Math.log(1 + (n - df + 0.5) / (df + 0.5));
  });
  const seen = q.map((_, j) => hits.some((h) => h[j] > 0));
  const total = idf.reduce((s, x, j) => s + (seen[j] ? x : 0), 0) || 1;
  return hits.map((h) => h.reduce((s, x, j) => s + x * idf[j], 0) / total);
}

/** R223: words that say nothing about the subject (and who spoke: those words stand in every chat). */
const NO_SUBJECT = new Set(
  (
    'user assistant say said use show give get go need way thing something anything best good better nice many much doing done help find look see try work time last first really very also still only one two three ' +
    'zeg gezegd gebruik laat geef krijg nodig manier ding iets beste goed beter leuk help vind zoek kijk zie probeer werkt tijd keer laatste eerste echt heel alleen twee drie'
  )
    .split(' ')
    .map(stem),
);

/**
 * R223: which pieces of earlier chats are about the subject of this message. One word in common is not enough ("bench"
 * in a question about a garden bench brought up a monster on a bench): two of its words must be in the piece, three for
 * a long message. One is enough when it is all the message is about, when the user points back ("last time", "remember"),
 * or when it is a name the piece itself is about. A word that stands in many of the chats does not count.
 */
export function aboutSubject(docs: { text: string; title?: string; group?: string }[], message: string): boolean[] {
  const back = MEMORY_WORDS.test(message);
  const text = back ? message.replace(new RegExp(MEMORY_WORDS.source, 'gi'), ' ') : message;
  const q = [...new Set(terms(text))].filter((t) => !NO_SUBJECT.has(t)).slice(0, 40);
  if (!q.length) return docs.map(() => false);
  // A capital inside a sentence: a name.
  const names = new Set([...text.matchAll(/(?<=[\p{L}\p{N},]\s)\p{Lu}[\p{L}\p{N}]{2,}/gu)].flatMap((m) => terms(m[0])));
  const words = docs.map((d) => terms(d.text));
  const titles = docs.map((d) => new Set(terms(d.title ?? '')));
  const hits = words.map((w) => {
    const ws = new Set(w);
    return q.map((t) => best(t, ws) > 0);
  });
  const chatOf = docs.map((d, i) => d.group ?? String(i));
  const chats = new Set(chatOf).size;
  const common = q.map((_, j) => q.length > 1 && chats >= 10 && new Set(chatOf.filter((_c, i) => hits[i][j])).size > chats * 0.3);
  const need = back || q.length === 1 ? 1 : q.length >= 8 ? 3 : 2;
  return docs.map((_, i) => {
    const mine = q.filter((_t, j) => hits[i][j] && !common[j]);
    if (!mine.length) return false;
    // The title of the earlier chat counts along, but never alone.
    const more = q.filter((t, j) => !hits[i][j] && !common[j] && best(t, titles[i]) > 0).length;
    return mine.length + more >= need || mine.some((t) => names.has(t) && (titles[i].has(t) || words[i].filter((w) => w === t).length >= 2));
  });
}

// ---- What a chat may see ---------------------------------------------------------------------------------------------

const archiveSpaces = (lock: Lock): Space[] => (lock === 'unlocked' ? ['hidden', false] : [false]);
const spaceName = (s: Space): ChatMemorySpace => (s === 'hidden' ? 'unlocked' : 'locked');
const oneLine = (t: string) => t.replace(/\s+/g, ' ').trim();
/** Long text in parts of about this many characters (one part = one vector). */
const PART = 700;

function parts(text: string): string[] {
  const t = text.trim();
  if (t.length <= PART) return t ? [t] : [];
  const out: string[] = [];
  for (let i = 0; i < t.length; i += PART - 100) out.push(t.slice(i, i + PART));
  return out;
}

/** A fact file with many dated lines (preferences.md, what-worked.md, …) is searched line by line. */
function factDocs(userId: string, space: ChatMemorySpace): RecallDoc[] {
  const out: RecallDoc[] = [];
  for (const f of listFacts(userId, space)) {
    const link = `/?tab=memory&chatmem=${space}&fact=${encodeURIComponent(f.file)}`;
    const lines = f.body
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length > 6)
      lines.forEach((l, i) => {
        const date = /^[-*\s]*\[?(\d{4}-\d{2}-\d{2})/.exec(l)?.[1] ?? f.at;
        out.push({ key: `fact:${space}:${f.file}#${i}`, source: 'fact', space, title: f.name, date, text: l, link });
      });
    else out.push({ key: `fact:${space}:${f.file}`, source: 'fact', space, title: f.name, date: f.at, text: `${f.description ? `${f.description}\n` : ''}${f.body}`, link });
  }
  return out;
}

/** Archived chats: the summary, and the full text in parts. Read once per file version (cached by size + time). */
const archiveCache = new Map<string, { sig: string; docs: RecallDoc[] }>();
function archiveDocs(userId: string, space: Space): RecallDoc[] {
  const base = memoryRoot(userId, space);
  const out: RecallDoc[] = [];
  for (const a of listArchived(userId, space)) {
    const gz = join(base, a.gz);
    let sig = '';
    try {
      const st = statSync(gz);
      sig = `${st.size}:${st.mtimeMs}`;
    } catch {
      continue;
    }
    const ck = `${userId}:${String(space)}:${a.gz}`;
    const hit = archiveCache.get(ck);
    if (hit && hit.sig === sig) {
      out.push(...hit.docs);
      continue;
    }
    const docs: RecallDoc[] = [];
    const date = (a.createdAt || a.archivedAt).slice(0, 10);
    const link = `/?tab=memory&archive=${encodeURIComponent(a.path)}&space=${spaceName(space)}`;
    try {
      const summary = readFileSync(join(base, a.path), 'utf8');
      parts(summary).forEach((p, i) => docs.push({ key: `archive:${spaceName(space)}:${a.path}#s${i}`, source: 'archive', space: spaceName(space), title: a.title, date, text: p, link, group: a.id }));
    } catch {}
    try {
      const lines = gunzipSync(readFileSync(gz))
        .toString('utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { kind?: string; role?: string; text?: string })
        .filter((r) => r.kind === 'message' && (r.role === 'user' || r.role === 'assistant') && r.text)
        .map((r) => `${r.role === 'user' ? 'User' : 'Assistant'}: ${oneLine(String(r.text))}`);
      parts(lines.join('\n')).forEach((p, i) => docs.push({ key: `archive:${spaceName(space)}:${a.path}#t${i}`, source: 'archive', space: spaceName(space), title: a.title, date, text: p, link, group: a.id }));
    } catch {}
    archiveCache.set(ck, { sig, docs });
    out.push(...docs);
  }
  return out;
}

/** The user's other chats in the chat list (not this one, not deleted), newest first, as parts of their text. */
function chatDocs(userId: string, lock: Lock, notChat?: string, maxChats = 300): RecallDoc[] {
  const locks = lock === 'unlocked' ? ['locked', 'unlocked'] : ['locked'];
  const chats = db
    .prepare(`SELECT id, title, lock, created_at FROM chats WHERE owner_id = ? AND deleted_at IS NULL AND lock IN (${locks.map(() => '?').join(',')}) AND id != ? ORDER BY updated_at DESC LIMIT ?`)
    .all(userId, ...locks, notChat ?? '', maxChats) as { id: string; title: string; lock: string; created_at: string }[];
  const msgs = db.prepare(`SELECT role, text FROM chat_messages WHERE chat_id = ? AND role IN ('user','assistant') ORDER BY seq LIMIT 400`);
  const out: RecallDoc[] = [];
  for (const c of chats) {
    const rows = msgs.all(c.id) as { role: string; text: string }[];
    const text = rows.map((r) => `${r.role === 'user' ? 'User' : 'Assistant'}: ${oneLine(r.text)}`).join('\n');
    parts(text).forEach((p, i) =>
      out.push({ key: `chat:${c.id}#${i}`, source: 'chat', space: c.lock === 'unlocked' ? 'unlocked' : 'locked', title: c.title, date: c.created_at.slice(0, 10), text: p, link: `/?tab=chat&chat=${encodeURIComponent(c.id)}`, group: c.id }),
    );
  }
  return out;
}

/** Everything a chat of this lock may search. A locked chat: locked facts, the normal archive and locked chats only. */
export function recallDocs(userId: string, lock: Lock, o: { notChat?: string } = {}): RecallDoc[] {
  const docs: RecallDoc[] = [];
  for (const s of readableSpaces(lock)) {
    try {
      docs.push(...factDocs(userId, s));
    } catch {}
  }
  for (const s of archiveSpaces(lock)) {
    try {
      docs.push(...archiveDocs(userId, s));
    } catch {}
  }
  try {
    docs.push(...chatDocs(userId, lock, o.notChat));
  } catch {}
  // Belt and braces: whatever a source returned, a locked chat never gets an unlocked piece.
  return lock === 'locked' ? docs.filter((d) => d.space === 'locked') : docs;
}

// ---- Meaning: vectors -------------------------------------------------------------------------------------------------

export interface MemorySearchSettings {
  /** "providerId/model" of an Ollama embedding model; empty = word search only. */
  model: string;
}
const settingsKey = (userId: string) => `chat.memorySearch.${userId}`;
export function memorySearchSettings(userId: string): MemorySearchSettings {
  try {
    const v = JSON.parse(getSetting(settingsKey(userId)) ?? '{}') as Partial<MemorySearchSettings>;
    return { model: typeof v.model === 'string' ? v.model : '' };
  } catch {
    return { model: '' };
  }
}
export function setMemorySearchSettings(userId: string, patch: { model?: unknown }): MemorySearchSettings {
  const cur = memorySearchSettings(userId);
  const model = typeof patch.model === 'string' ? patch.model.trim().slice(0, 200) : cur.model;
  if (model && !/^[^/\s]+\/\S+$/.test(model)) throw Object.assign(new Error('Pick a model as provider/model'), { statusCode: 400 });
  const next = { model };
  setSetting(settingsKey(userId), JSON.stringify(next));
  return next;
}

/** Embeds texts with the chosen model ("providerId/model"), on the CPU. Injected so tests need no Ollama. */
export type Embedder = (model: string, texts: string[], signal?: AbortSignal) => Promise<number[][]>;

const hashOf = (t: string) => createHash('sha1').update(t).digest('hex').slice(0, 16);
const toBlob = (v: number[]) => Buffer.from(new Float32Array(v).buffer);
const fromBlob = (b: Uint8Array) => new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));

export function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length !== b.length || !a.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/** The stored vectors of these pieces for this model (only those whose text did not change). */
function storedVectors(userId: string, model: string, docs: RecallDoc[]): Map<string, Float32Array> {
  const out = new Map<string, Float32Array>();
  const rows = db.prepare('SELECT key, hash, vec FROM memory_vectors WHERE owner_id = ? AND model = ?').all(userId, model) as { key: string; hash: string; vec: Uint8Array }[];
  const byKey = new Map(rows.map((r) => [r.key, r]));
  for (const d of docs) {
    const r = byKey.get(d.key);
    if (r && r.hash === hashOf(d.text)) out.set(d.key, fromBlob(r.vec));
  }
  return out;
}

export interface IndexResult {
  indexed: number;
  total: number;
  model: string;
  error?: string;
}

const indexing = new Map<string, Promise<IndexResult>>();
const status = new Map<string, { at: string; result: IndexResult }>();
export const indexStatus = (userId: string) => ({ running: indexing.has(userId), last: status.get(userId) });

/**
 * Embeds every piece the user has (both spaces: each vector keeps its space, and recall only ever compares the pieces
 * a chat may see) that has no vector for the chosen model yet, in batches. One run per user at a time.
 */
export function indexMemory(userId: string, embed: Embedder, o: { rebuild?: boolean; signal?: AbortSignal; batch?: number } = {}): Promise<IndexResult> {
  const running = indexing.get(userId);
  if (running) return running;
  const run = (async (): Promise<IndexResult> => {
    const { model } = memorySearchSettings(userId);
    if (!model) return { indexed: 0, total: 0, model, error: 'No embedding model set' };
    if (o.rebuild) db.prepare('DELETE FROM memory_vectors WHERE owner_id = ?').run(userId);
    const docs = recallDocs(userId, 'unlocked');
    const have = storedVectors(userId, model, docs);
    const todo = docs.filter((d) => !have.has(d.key));
    const put = db.prepare(
      `INSERT INTO memory_vectors (owner_id, key, model, space, hash, dim, vec) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(owner_id, key, model) DO UPDATE SET space = excluded.space, hash = excluded.hash, dim = excluded.dim, vec = excluded.vec`,
    );
    let indexed = 0;
    const size = o.batch ?? 16;
    try {
      for (let i = 0; i < todo.length; i += size) {
        if (o.signal?.aborted) break;
        const chunk = todo.slice(i, i + size);
        const vecs = await embed(model, chunk.map((d) => `${d.title}\n${d.text}`), o.signal);
        chunk.forEach((d, j) => {
          const v = vecs[j];
          if (Array.isArray(v) && v.length) put.run(userId, d.key, model, d.space, hashOf(d.text), v.length, toBlob(v));
        });
        indexed += chunk.length;
      }
      // Pieces that no longer exist (a forgotten fact, a deleted chat) lose their vector.
      const keys = new Set(docs.map((d) => d.key));
      const del = db.prepare('DELETE FROM memory_vectors WHERE owner_id = ? AND key = ?');
      for (const r of db.prepare('SELECT DISTINCT key FROM memory_vectors WHERE owner_id = ?').all(userId) as { key: string }[]) if (!keys.has(r.key)) del.run(userId, r.key);
      return { indexed, total: docs.length, model };
    } catch (e) {
      return { indexed, total: docs.length, model, error: (e as Error).message };
    }
  })().then(
    (result) => {
      status.set(userId, { at: new Date().toISOString(), result });
      indexing.delete(userId);
      return result;
    },
    (e: unknown) => {
      indexing.delete(userId);
      throw e;
    },
  );
  indexing.set(userId, run);
  return run;
}

/** How many vectors the user has per model (for Settings). */
export function vectorCounts(userId: string): { model: string; count: number }[] {
  return db.prepare('SELECT model, COUNT(*) AS count FROM memory_vectors WHERE owner_id = ? GROUP BY model').all(userId) as { model: string; count: number }[];
}

// ---- Recall -----------------------------------------------------------------------------------------------------------

export interface RecallOptions {
  /** The chat this turn is in (its own messages are already in the context). */
  chatId?: string;
  /** The chat's topic (its title): searched along with the message. */
  topic?: string;
  /** A picture turn: the picture preferences (preferences / what worked) always come along. */
  pictures?: boolean;
  /** How many matches at most (default 5) and how many characters in all (default 2400). */
  limit?: number;
  budget?: number;
  embed?: Embedder;
  /** The embedding model ("providerId/model"); default: the one set in Settings. */
  model?: string;
  /** How long the query's embedding may take before word search alone is used. */
  embedMs?: number;
  /** Tests: the pieces to search instead of the real ones (their vectors are embedded on the spot). */
  docs?: RecallDoc[];
}

/** Fact files that hold the picture preferences (R48 catch files; picture likes go in the same files). */
const PICTURE_FILES = /^(preferences|what-worked|picture[\w-]*)\.md$/;
const factFile = (key: string) => key.split(':')[2]?.split('#')[0] ?? '';

const clip = (t: string, n: number) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);

/**
 * The best few pieces for this message, ranked by words (+ meaning when a model is set), with where they came from and
 * the date. At most two pieces per chat; a picture turn always gets the picture preferences first.
 */
export async function recallMemories(userId: string, lock: Lock, message: string, o: RecallOptions = {}): Promise<RecalledMemory[]> {
  const docs = o.docs ?? recallDocs(userId, lock, { notChat: o.chatId });
  // A locked chat never sees an unlocked piece, whoever gathered them.
  const visible = lock === 'locked' ? docs.filter((d) => d.space === 'locked') : docs;
  if (!visible.length) return [];
  const limit = o.limit ?? 5;
  let budget = o.budget ?? 2400;
  const out: RecalledMemory[] = [];
  const used = new Set<string>();
  const add = (d: RecallDoc, why: RecalledMemory['why'], score: number) => {
    if (used.has(d.key) || budget <= 0) return;
    const text = clip(d.text, Math.min(900, budget));
    budget -= text.length + d.title.length + 30;
    used.add(d.key);
    out.push({ source: d.source, title: d.title, date: d.date.slice(0, 10), text, space: d.space, why, score: Math.round(score * 100) / 100, ...(d.link && { link: d.link }) });
  };
  // Picture turns: the picture preferences, newest lines last (they are dated lines in one file each).
  if (o.pictures) {
    const byFile = new Map<string, RecallDoc[]>();
    for (const d of visible) {
      if (d.source !== 'fact' || !PICTURE_FILES.test(factFile(d.key))) continue;
      const f = d.key.split('#')[0];
      byFile.set(f, [...(byFile.get(f) ?? []), d]);
    }
    for (const [f, list] of byFile) {
      // R75: another subject's name, prompt and LoRA stay out of this picture turn (the model and settings carry over).
      const text = prefsForMessage(
        list
          .map((d) => d.text)
          .slice(-12)
          .join('\n'),
        message,
      );
      if (!text) continue;
      add({ ...list[0], key: `${f}#prefs`, text, date: list.at(-1)!.date }, 'pictures', 1);
      for (const d of list) used.add(d.key);
    }
  }
  const query = `${message}\n${o.topic ?? ''}`.slice(0, 4000);
  if (!terms(query).length) return out;
  // The message counts most; the chat's topic (its title) helps, at a discount, without diluting the message.
  const byMessage = wordScores(visible, message.slice(0, 4000));
  const byTopic = o.topic && terms(o.topic).length ? wordScores(visible, o.topic) : undefined;
  // R223: a piece of an earlier chat must match the message itself; the title of this chat does not bring it up.
  const old = visible.map((d) => d.source !== 'fact');
  const words = byMessage.map((w, i) => (old[i] ? w : Math.max(w, 0.7 * (byTopic?.[i] ?? 0))));
  const oldDocs = visible.filter((_, i) => old[i]);
  const subject = new Map(aboutSubject(oldDocs, message.slice(0, 4000)).map((ok, i) => [oldDocs[i].key, ok]));
  // Meaning: only when a model is set and answers in time.
  let meaning: number[] | undefined;
  const model = o.model ?? (o.docs ? '' : memorySearchSettings(userId).model);
  if (model && o.embed) {
    try {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), o.embedMs ?? 8000);
      // R223: earlier chats are compared with the message alone (no subject words in it: not at all).
      const own = terms(message).length ? message.slice(0, 4000) : '';
      const [qv, mv] = await o.embed(model, own ? [query, own] : [query], ctl.signal).finally(() => clearTimeout(timer));
      if (qv?.length) {
        let vecs: Map<string, ArrayLike<number>>;
        if (o.docs) {
          const all = await o.embed(model, visible.map((d) => `${d.title}\n${d.text}`));
          vecs = new Map(visible.map((d, i) => [d.key, all[i]]));
        } else vecs = storedVectors(userId, model, visible);
        meaning = visible.map((d, i) => {
          const v = vecs.get(d.key);
          const by = old[i] ? mv : qv;
          return v && by?.length ? cosine(by, v) : 0;
        });
      }
    } catch {
      meaning = undefined;
    }
  }
  const ranked = visible
    .map((d, i) => {
      const w = old[i] && !subject.get(d.key) ? 0 : words[i];
      const m = meaning?.[i] ?? 0;
      // Meaning counts when it is clearly above what unrelated text scores (embedding models give 0.3-0.5 to anything).
      const ms = meaning ? Math.max(0, (m - 0.5) / 0.4) : 0;
      return { d, w, m, score: meaning ? Math.max(w, 0.5 * w + 0.6 * ms) : w, why: (w >= 0.35 ? 'words' : 'meaning') as RecalledMemory['why'] };
    })
    // R223: an earlier chat needs a closer meaning than a saved fact.
    .filter((r) => r.w >= 0.35 || (meaning && r.m >= (r.d.source === 'fact' ? 0.62 : 0.7)))
    .sort((a, b) => b.score - a.score || b.d.date.localeCompare(a.d.date));
  const perGroup = new Map<string, number>();
  for (const r of ranked) {
    if (out.length >= limit) break;
    if (used.has(r.d.key)) continue;
    const g = r.d.group ?? r.d.key.split('#')[0];
    const n = perGroup.get(g) ?? 0;
    if (n >= 2) continue;
    perGroup.set(g, n + 1);
    add(r.d, r.why, r.score);
  }
  return out;
}
