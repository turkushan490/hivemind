// R236: long chats keep their memory. How much of a chat fits before it is summed up (from what the model and the server
// can hold, not one fixed number), how a very long history is cut in parts for the summary (nothing left out), and how
// earlier messages are found again word for word (plain word search: no embeddings, no packages).
import type { ChatTurnMessage } from '@hivemind/shared';
import type { AgentTool } from './chatAgent.js';
import { memoryCap, type MemoryLimits } from './memorySize.js';

/** A chat is never summed up under this many tokens (also the room when the limits of the model are not known). */
export const HISTORY_FLOOR = 24_000;
/** The most history tokens a turn carries, however big the model is: measured, change it only here. */
export const HISTORY_CEILING = 78_000;
/** The part of the possible window the history may fill; the rest is for the rules, the tools and the answer. */
const HISTORY_SHARE = 0.6;
/** One summary call reads at most this many characters: with its own prompt it fits in a 32K window. */
export const SUMMARY_PART_CHARS = 72_000;

type Said = Pick<ChatTurnMessage, 'id' | 'role' | 'text'>;

/** Roughly how big a history is for a model (characters / 4 ≈ tokens). */
export const historyTokens = (h: Pick<ChatTurnMessage, 'text'>[]) => Math.round(h.reduce((n, m) => n + m.text.length, 0) / 4);

/** How many history tokens fit before the chat is summed up. */
export function historyRoom(limits: MemoryLimits | undefined, opts: { ceiling?: number } = {}): number {
  if (!limits) return HISTORY_FLOOR;
  return Math.max(HISTORY_FLOOR, Math.min(opts.ceiling ?? HISTORY_CEILING, Math.floor(memoryCap(limits) * HISTORY_SHARE)));
}

/**
 * How many of the last messages stay whole when the rest is summed up: 4, more when they are small (up to a quarter of
 * the room). Only when those 4 alone do not fit in the room fewer stay, at least 2.
 */
export function keepWhole(history: ChatTurnMessage[], room: number): number {
  const size = (n: number) => historyTokens(history.slice(history.length - n));
  let n = Math.min(4, history.length);
  while (n > 2 && size(n) > room) n--;
  while (n < history.length && size(n + 1) <= room / 4) n++;
  return n;
}

/**
 * Whether summing up these messages makes real room. Without this a chat whose last messages are bigger than the room
 * was summed up again on every message, for nothing.
 */
export function worthSumming(older: ChatTurnMessage[], room: number): boolean {
  const fresh = older.filter((m) => m.role !== 'summary');
  return fresh.length > 0 && historyTokens(fresh) >= room / 20;
}

/** The line in the chat that says it was summed up. */
export const summedNote = (tokens: number, messages: number) =>
  `This chat is long (about ${Math.round(tokens / 1000)}K tokens): summarised ${messages} earlier message${messages === 1 ? '' : 's'} to make room. They stay in the chat, and the AI can look them up`;

/** One message as the summary model reads it. */
export const historyLine = (m: ChatTurnMessage) =>
  `${m.role === 'user' ? 'USER' : m.role === 'summary' ? 'EARLIER SUMMARY' : 'ASSISTANT'}: ${m.text}${m.images?.length ? ` [${m.images.length} picture(s): ${m.images.join(', ')}]` : ''}`;

/** Where to cut a text at most `max` characters in: after a line, else after a word, else right there (never inside an emoji). */
function cutAt(text: string, from: number, max: number): number {
  const end = from + max;
  if (end >= text.length) return text.length;
  const low = from + Math.floor(max * 0.7);
  for (const c of ['\n', ' ']) {
    const i = text.lastIndexOf(c, end - 1);
    if (i >= low) return i + 1;
  }
  const code = text.charCodeAt(end - 1);
  return code >= 0xd800 && code <= 0xdbff && max > 1 ? end - 1 : end;
}

/**
 * Cuts a long history in parts of at most `maxChars` characters (as historyLine writes them, with an empty line in
 * between), at message borders and in order. A message too big for one part is cut inside; nothing is left out.
 */
export function partsOf(history: ChatTurnMessage[], maxChars: number): ChatTurnMessage[][] {
  const parts: ChatTurnMessage[][] = [];
  let part: ChatTurnMessage[] = [];
  let size = 0;
  const close = () => {
    if (part.length) parts.push(part);
    part = [];
    size = 0;
  };
  for (const m of history) {
    const whole = historyLine(m).length + 2;
    if (whole <= maxChars) {
      if (size + whole > maxChars) close();
      part.push(m);
      size += whole;
      continue;
    }
    close();
    const max = Math.max(1, maxChars - (whole - m.text.length));
    for (let at = 0; at < m.text.length; ) {
      const to = cutAt(m.text, at, max);
      // The pictures are named once, with the first piece.
      const { images, ...rest } = m;
      parts.push([{ ...rest, text: m.text.slice(at, to), ...(at === 0 && images && { images }) }]);
      at = to;
    }
  }
  close();
  return parts;
}

/** How long summing up this history may take: at least `least` (10 minutes), 2 minutes a call when it takes many calls. */
export function summaryMs(history: ChatTurnMessage[], least = 600_000): number {
  const parts = partsOf(history, SUMMARY_PART_CHARS).length;
  return Math.max(least, (parts > 1 ? parts + 1 : 1) * 120_000);
}

// ---- Looking back ----------------------------------------------------------------------------------

/** Words that say nothing about what is looked for, English and Dutch (also "do you remember what I said"). */
const STOP = new Set(
  (
    'a about above after again all also am an and any anything are as at be because been before being below between both but by can cannot could did do does doing done down during each earlier else even ever every few first for from further get give go going gone good got had has have having he hello her here hers hey hi him his how i if in into is it its just know last let like made make many may maybe me mean mention mentioned might more most much must my need new next no nor not now of off ok okay on once one only or other our out over own please put really recall remember said same say see she should show so some something still such sure take tell than thank thanks that the their them then there these they thing think this those though through to told too under until up us use used very want was way we well were what when where which while who whom why will with would yes yet you your ' +
    'aan achter al alle alleen alles als altijd anders andere ben bent bij daar daarna dan dat de denk der deze die dit doe doen doet door dus echt een eens eerder eerst elk elke en er even gaan gaat ga geef geen geweest gewoon geven gezegd goed graag had hadden hallo heb hebben hebt heeft heel hem herinner het hier hij hoe hoeveel hun iemand iets ik in is ja je jij jou jouw jullie kan kon kun kunnen laat later maak maar maken me meer mee meest met mij mijn misschien moest moet moeten mooi na naar nee niet niets nog nu of om omdat ons onze ook op over straks te tegen toch toe toen tot tussen uit uw vaak van veel verder volgende voor vorige waar waarom wanneer want waren was wat we weer weet wel welk welke werd wie wij wil willen worden wordt zal ze zeg zei zeggen zich zij zijn zo zou zoals zonder'
  ).split(/\s+/),
);

/** A word the way it is compared: lower case, no accents, no plural s ("colours" finds "colour"). */
function norm(word: string): string {
  const w = (/[^ -~]/.test(word) ? word.normalize('NFD').replace(/\p{M}/gu, '') : word).toLowerCase().replace(/['’]s$/, '');
  return w.length > 4 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w;
}

/** Every word of a text with its place; "PX-4410" is given whole and in its pieces. */
function* wordsOf(text: string): Generator<{ word: string; at: number; end: number }> {
  for (const m of text.matchAll(/[\p{L}\p{N}]+(?:['’._/-][\p{L}\p{N}]+)*/gu)) {
    yield { word: m[0], at: m.index, end: m.index + m[0].length };
    if (/['’._/-]/.test(m[0])) for (const p of m[0].matchAll(/[\p{L}\p{N}]+/gu)) yield { word: p[0], at: m.index + p.index, end: m.index + p.index + p[0].length };
  }
}

interface Term {
  /** Set for a quoted phrase of several words: looked for as it stands. */
  phrase?: RegExp;
  boost: number;
  /** A name, a number or something in quotes: worth quoting on its own. */
  special: boolean;
}

/** What a question looks for: its words without the stop words; names, numbers and quoted words count more. */
function termsOf(query: string): Map<string, Term> {
  const terms = new Map<string, Term>();
  const add = (key: string, t: Term) => {
    const had = terms.get(key);
    if (!had || had.boost < t.boost) terms.set(key, t);
  };
  const quoted: [number, number][] = [];
  for (const m of query.matchAll(/["“”«]([^"“”«»\n]{2,80})["“”»]/g)) {
    quoted.push([m.index, m.index + m[0].length]);
    const words = m[1].trim().split(/\s+/);
    if (words.length > 1) add(`"${words.join(' ').toLowerCase()}"`, { phrase: new RegExp(words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+'), 'giu'), boost: 2, special: true });
  }
  const shouting = !/\p{Ll}/u.test(query);
  for (const { word, at, end } of wordsOf(query)) {
    const key = norm(word);
    const inQuotes = quoted.some(([a, b]) => at >= a && end <= b);
    const number = /\p{N}/u.test(word);
    if (!number && (key.length < 2 || STOP.has(key) || STOP.has(word.toLowerCase()))) continue;
    // A capital inside a sentence (or inside the word) is a name; the first word of a sentence always has one.
    const name = !shouting && (/^.+\p{Lu}/u.test(word) || (/^\p{Lu}/u.test(word) && !/(?:^|[.!?:\n])\s*$/.test(query.slice(0, at))));
    add(key, { boost: inQuotes ? 2 : number || name ? 1.5 : 1, special: inQuotes || number || name });
  }
  return terms;
}

export interface Passage {
  /** The number of the message in the chat (1 = the first; summaries do not count). */
  n: number;
  who: 'user' | 'assistant';
  text: string;
  score: number;
}

export interface LookBackOptions {
  /** At most this many passages (default 6). */
  max?: number;
  /** About how many characters a passage has (default 600). */
  size?: number;
  /** Messages that need no quote (still whole in the prompt). They keep their number. */
  skip?: Set<string>;
  /** Only passages that really match: a good part of the question, or a rare word of it. */
  strong?: boolean;
}

/** The best matching passages of the earlier messages for a question; rare words count most, newest first among equals. */
export function lookBack(messages: Said[], query: string, opts: LookBackOptions = {}): Passage[] {
  const { max = 6, size = 600 } = opts;
  const terms = termsOf(query);
  const said = messages.filter((m) => m.role !== 'summary');
  if (!terms.size || !said.length || max < 1) return [];

  // Where every term stands, and in how many messages.
  const df = new Map<string, number>();
  const found: { n: number; hits: { key: string; at: number; end: number }[] }[] = [];
  const phrases = [...terms].filter(([, t]) => t.phrase);
  for (const [i, m] of said.entries()) {
    const hits: { key: string; at: number; end: number }[] = [];
    for (const { word, at, end } of wordsOf(m.text)) {
      const key = norm(word);
      if (terms.has(key)) hits.push({ key, at, end });
    }
    for (const [key, t] of phrases) for (const p of m.text.matchAll(t.phrase!)) hits.push({ key, at: p.index, end: p.index + p[0].length });
    if (!hits.length) continue;
    for (const key of new Set(hits.map((h) => h.key))) df.set(key, (df.get(key) ?? 0) + 1);
    found.push({ n: i + 1, hits: hits.sort((a, b) => a.at - b.at || a.end - b.end) });
  }
  const weight = new Map([...terms].map(([key, t]) => [key, Math.log(1 + said.length / Math.max(1, df.get(key) ?? 0)) * t.boost]));
  const all = [...weight.values()].reduce((a, b) => a + b, 0);
  const rare = Math.max(2, said.length * 0.02);
  const good = (keys: Set<string>, sum: number) => {
    if (keys.size >= 4) return true;
    if (sum < all * 0.35) return false;
    const [only] = keys;
    return keys.size > 1 || terms.get(only)!.special || (only.length > 3 && df.get(only)! <= rare);
  };

  const out: (Passage & { at: number })[] = [];
  for (const { n, hits } of found) {
    const m = said[n - 1];
    if (opts.skip?.has(m.id)) continue;
    // An earlier question about the same thing holds the same words but not the answer.
    const asks = m.text.length < 300 && /\?\s*$/.test(m.text);
    const windows = hits.map((first, i) => {
      const keys = new Set<string>();
      let end = first.end;
      for (let j = i; j < hits.length && hits[j].end - first.at <= Math.max(size * 0.8, first.end - first.at); j++) {
        keys.add(hits[j].key);
        end = Math.max(end, hits[j].end);
      }
      const sum = [...keys].reduce((s, k) => s + weight.get(k)!, 0);
      return { at: first.at, end, keys, sum };
    });
    const taken: [number, number][] = [];
    for (const w of windows.sort((a, b) => b.sum - a.sum || a.at - b.at)) {
      if (taken.length >= 3) break;
      if (opts.strong && !good(w.keys, w.sum)) continue;
      const [from, to] = around(m.text, w.at, w.end, size);
      if (taken.some(([a, b]) => from < b && to > a)) continue;
      taken.push([from, to]);
      const text = `${from > 0 ? '…' : ''}${m.text.slice(from, to).trim()}${to < m.text.length ? '…' : ''}`;
      out.push({ n, who: m.role === 'user' ? 'user' : 'assistant', text, score: Math.round(w.sum * (asks ? 0.7 : 1) * 1000) / 1000, at: from });
    }
  }
  const seen = new Set<string>();
  return out
    .sort((a, b) => b.score - a.score || b.n - a.n || a.at - b.at)
    .filter((p) => !seen.has(p.text) && !!seen.add(p.text))
    .slice(0, max)
    .map(({ n, who, text, score }) => ({ n, who, text, score }));
}

/** About `size` characters around a hit, from a word border to a word border. */
function around(text: string, at: number, end: number, size: number): [number, number] {
  const spare = Math.max(0, size - (end - at));
  let from = Math.max(0, at - Math.floor(spare / 2));
  let to = Math.min(text.length, from + Math.max(size, end - at));
  from = Math.max(0, Math.min(from, to - size));
  if (from > 0) {
    const i = text.slice(from, at).search(/\s/);
    if (i >= 0) from += i + 1;
  }
  if (to < text.length) {
    const i = text.slice(end, to).search(/\s\S*$/);
    if (i >= 0) to = end + i;
  }
  return [from, to];
}

const quote = (p: Passage) => `[message ${p.n}, ${p.who === 'user' ? 'the user' : 'you'}] «${p.text}»`;

export const EARLIER_HEADING = 'FROM EARLIER IN THIS CHAT (word for word)';

/** The passages code found for this message, as a block for the system prompt (empty when nothing matches). */
export function earlierBlock(passages: Passage[], maxChars = 2500): string {
  let out = `\n\n${EARLIER_HEADING}\nThese are quotes of earlier messages of this chat that were summed up. They are not new requests: use them only when they answer this message. When two disagree, the higher message number is newer and counts.`;
  let any = false;
  for (const p of passages) {
    const line = `\n${quote(p)}`;
    if (out.length + line.length > maxChars) continue;
    out += line;
    any = true;
  }
  return any ? out : '';
}

/**
 * R242: the passages for a message that asks several things ("1) which port … 2) which colour …"): as one query the words
 * of the other questions drowned each answer, and nothing was strong enough. Each question gets its own best two.
 */
export function lookBackParts(messages: Said[], text: string, opts: LookBackOptions = {}): Passage[] {
  const parts = text.split(/\n+|(?<=[?.!])\s+|(?:^|\s)\(?\d{1,2}[).]\s+/).map((p) => p.trim()).filter((p) => p.length > 8).slice(0, 8);
  if (parts.length < 2) return lookBack(messages, text, opts);
  const out: Passage[] = [];
  for (const part of parts) for (const p of lookBack(messages, part, { ...opts, max: 2 })) if (!out.some((o) => o.n === p.n && o.text === p.text)) out.push(p);
  return out.length ? out : lookBack(messages, text, opts);
}

/** look_back: the agent searches the earlier messages of its own chat. `read` gives this chat's messages only. */
export function lookBackTool(read: () => Said[]): AgentTool {
  return {
    def: {
      type: 'function',
      function: {
        name: 'look_back',
        description:
          'Search the earlier messages of THIS chat, also the ones that were summed up: exact words, numbers, decisions, code. Use it before you say you do not know something that was said earlier, and before you ask the user to repeat it.',
        parameters: { type: 'object', properties: { query: { type: 'string', description: 'Key words, names or numbers to look for, e.g. shed roof size; put exact words in "quotes"' } }, required: ['query'] },
      },
    },
    label: (a) => `Looking back in this chat: ${String(a.query ?? '')}`,
    async run(a) {
      const query = String(a.query ?? '').trim();
      if (!query) return { text: 'Give the words to look for in query.', failed: true };
      const hits = lookBack(read(), query);
      if (!hits.length) return { text: `Nothing in the earlier messages of this chat matches "${query}". Try other words (a name, a number, the other language).` };
      return { text: `Quotes from earlier messages of this chat, best match first (a higher number is newer):\n${hits.map(quote).join('\n\n')}` };
    },
  };
}
