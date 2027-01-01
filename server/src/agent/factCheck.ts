// R273: does a page really say it, and about the right thing? "Spain 2-1 Belgium" (another match of the same tournament) was
// given as the final, and the check let it pass: lone digits were not looked at, nothing asked WHAT the sentence is about,
// and with five tasks in one message the part of the page on the final was not among the parts it saw.
// Now in two small steps: (1) which things are asked and which facts the answer gives for them; (2) per fact the sentence that
// says it. Code picks the page parts per question, and looks whether that sentence exists and holds the names and numbers.
import { FACT_LIST_SCHEMA, FACTS_SCHEMA } from './schemas.js';
import { contentWords, passagesFor } from './searchRead.js';

/** Tools whose results are the calculator's own: never looked up on the web. */
export const WORKED_OUT = new Set(['calculate', 'table_math']);
/** Tools that make or change something: their text repeats what the AI wrote itself, so it is no source for a fact. */
const MAKES = /^(?:make|write|create|append|replace|copy|change|update|save|try|set|delete|install|control)_|^(?:todo|memory_save|ask_user|file_link|pick_model|read_aloud)$/;
export const isSource = (tool: string) => !WORKED_OUT.has(tool) && (tool === 'make_workflow' || !MAKES.test(tool));

export const FACT_LIST_SYSTEM = `You check an answer against the PAGES it was written from. This is step 1: no pages yet, only make two lists.
"parts": every separate thing the QUESTION asks, at most 8. "ask" = that one thing as a short question that can be understood alone, with its names and years. "english" = the same in English ("" when it is English already). "kind": "look up" = a fact about the real world; "work out" = a sum, a count, days between dates, logic; "make" = something to write or think up (a text, an email, names, ideas, a file).
"facts": the facts in the ANSWER that matter (who, what, when, a version, a price, a score, a number), at most 8, the "look up" parts first. One thing per fact: "1-0 after extra time, goal by X in minute 106" is two facts (the score; the goal). "part" = the number of the part it answers (1 = the first). "fact" = one short sentence that can be understood alone, with its names and numbers exactly as the ANSWER has them, also when you think they are wrong. "english" = the same in English ("" when it is English already). Not where it was found (a source, a link). No facts from texts, names or files the ANSWER made itself, no advice, no opinions. A sentence that says something was NOT found or did NOT happen is not a fact.
Reply with only JSON: {"parts":[{"ask":"","english":"","kind":"look up"}],"facts":[{"part":1,"fact":"","english":""}]}`;

export const FACT_CHECK_SYSTEM = `You check an answer against the PAGES it was written from. This is step 2: find for every numbered FACT the one sentence (or table line) in the PAGES that says it. The FACTS can be wrong: do not trust them.
For each fact:
"n" = its number.
"quote" = that whole sentence, copied exactly from the PAGES, with the names and numbers of the fact in it ("" when no sentence says it).
"about" = in a few words what that sentence is about: which event, part, year, version, place or person. Look at the heading above it and the words around it.
"same" = true only when that is exactly the thing its question asks about. Another event, part, round, year, version, place, or a person with a similar name: false.
"says" = true only when that sentence says the whole fact.
Reply with only JSON: {"facts":[{"n":1,"quote":"","about":"","same":false,"says":false}]}`;

// ---- words, names and numbers ----------------------------------------------------------------------------------------

/** One way of writing: no accents, 1,299 = 1299, a date like 2026-12-27 without its month number. */
const norm = (t: string) =>
  t
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .replace(/(?<![\d.,])\d{1,3}(?:[.,]\d{3})+(?!\d|[.,]\d)/g, (x) => x.replace(/[.,]/g, ''))
    .replace(/\b(\d{4})-\d{2}-(\d{2})\b/g, '$1 , $2');
const flat = (t: string) => norm(t).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const tokens = (t: string): string[] => norm(t).toLowerCase().match(/\p{L}+|\p{N}+/gu) ?? [];

const MONTHS = ['jan(?:uary|uari)?', 'feb(?:ruary|ruari)?', 'mar(?:ch)?|maart|mrt', 'apr(?:il)?', 'may|mei', 'june?|juni', 'july?|juli', 'aug(?:ust|ustus)?', 'sep(?:t|tember)?', 'o[ck]t(?:ober)?', 'nov(?:ember)?', 'dec(?:ember)?'].map((m) => new RegExp(`^(?:${m})$`, 'i'));
/** "Jan" alone is mostly a person, so a month needs three letters more or a day next to it: see namesOf. */
const monthOf = (w: string) => MONTHS.findIndex((m) => m.test(w)) + 1;
const WEEKDAY = /^(?:mon|tues|wednes|thurs|fri|satur|sun)day$|^(?:maan|dins|woens|donder|vrij|zater|zon)dag$/i;
const COUNT_WORDS: Record<string, string> = { zero: '0', nil: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9', ten: '10', eleven: '11', twelve: '12', nul: '0', een: '1', twee: '2', drie: '3', vier: '4', vijf: '5', zes: '6', zeven: '7', acht: '8', negen: '9', tien: '10', elf: '11', twaalf: '12' };
/** Words with a capital only because the sentence starts there, and units. */
const NO_NAME = new Set('a an the this that these those there it its he she they we you i his her their our in on at by for from of to with and or but as if when after before between during since until about over under here no not yes is are was were has have had do does did will would can could how what who which where why all both each every most many some one two three four five six seven eight nine ten total answer score result according today now currently de het een er dit dat deze die hij zij ze wij je jij ik zijn haar hun ons op aan bij voor van naar met en of maar als toen na tussen tijdens sinds tot hier geen niet ja nee waren heeft hebben hoe wat wie welke waar waarom alle beide elke volgens vandaag nu totaal eur usd gbp cm mm km kg gb tb mb'.split(' '));

export interface Num {
  s: string;
  v: number;
  /** How exact it is written: 1.2 million = 100,000. */
  step: number;
  scaled: boolean;
  digits: number;
}
const SCALE: Record<string, number> = { thousand: 1e3, duizend: 1e3, million: 1e6, miljoen: 1e6, mln: 1e6, billion: 1e9, miljard: 1e9, bn: 1e9 };
export function numbersOf(text: string): Num[] {
  return [...norm(text).matchAll(/(\d+(?:[.,]\d+)*)(?:\s?(thousand|duizend|million|miljoen|mln|billion|miljard|bn)\b)?/gi)].map((m) => {
    const raw = m[1].replace(/,/g, '.');
    const scale = m[2] ? SCALE[m[2].toLowerCase()] : 1;
    const version = raw.split('.').length > 2;
    const s = version ? raw : raw.includes('.') ? raw.replace(/0+$/, '').replace(/\.$/, '') : raw.replace(/^0+(?=\d)/, '');
    const decimals = version ? 0 : (raw.split('.')[1]?.length ?? 0);
    const zeros = decimals ? 0 : (/0{3,}$/.exec(raw)?.[0].length ?? 0);
    return { s, v: version ? NaN : Number(raw) * scale, step: scale * 10 ** (zeros - decimals), scaled: !!m[2], digits: raw.replace(/\D/g, '').replace(/^0+|0+$/g, '').length };
  });
}
/** The same number, or the exact one behind a rounded one ("1.2 million" for 1,234,567). */
export const sameNumber = (said: Num, real: Num) =>
  (said.s === real.s && (said.scaled !== real.scaled || said.v === real.v || Number.isNaN(said.v))) || ((said.digits >= 2 || said.scaled) && real.step < said.step && Math.abs(said.v - real.v) <= said.step / 2);
/** Numbers, also the ones in words ("three") and months ("July" = 7). */
export const allNumbers = (text: string) => [...numbersOf(text), ...tokens(text).flatMap((w) => (Object.hasOwn(COUNT_WORDS, w) ? numbersOf(COUNT_WORDS[w]) : monthOf(w) ? numbersOf(String(monthOf(w))) : []))];
/** Scores and ranges ("2-1"): both numbers in one, also the other way round. */
const pairsOf = (text: string) => [...norm(text).matchAll(/(?<![\d.,–—-])(\d{1,3})\s?[-–—:]\s?(\d{1,3})(?!\d|[-–—]\d)/g)].map((m) => [Number(m[1]), Number(m[2])].sort((a, b) => a - b).join('-'));

/** Names: words with a capital that stand together ("Bjarne Riis"), without dates and first words that are no name. */
function namesOf(text: string, isWord: (w: string) => boolean): string[][] {
  const t = norm(text);
  const out: string[][] = [];
  for (const m of t.matchAll(/\p{Lu}[\p{L}\p{N}]+(?:[ \t'’-]+(?:(?:de|van|der|den|het|of|the|la|di|da|von|el|al)[ \t]+)*\p{Lu}[\p{L}\p{N}]+)*/gu)) {
    const before = t.slice(0, m.index);
    const starts = !before.trim() || /[.!?:]\s*["'(]?$/.test(before);
    const day = /\d\s*$/.test(before) || /^\S+\s+\d/.test(t.slice(m.index));
    const run = (m[0].match(/\p{Lu}[\p{L}\p{N}]+/gu) ?? []).filter((w, i) => !(monthOf(w) && (w.length > 3 || day)) && !WEEKDAY.test(w) && !NO_NAME.has(w.toLowerCase()) && !(starts && i === 0 && isWord(w.toLowerCase())));
    if (run.length) out.push(run);
  }
  return out;
}
/** A name stands in these words (also Argentina / Argentine). */
const hasName = (name: string, words: Set<string>) =>
  tokens(name).every(
    (n) =>
      words.has(n) ||
      (n.length >= 5 &&
        [...words].some((w) => {
          if (w.length < 5) return false;
          let same = 0;
          while (same < n.length && n[same] === w[same]) same++;
          return same >= 4 && same >= 0.75 * Math.min(n.length, w.length);
        })),
  );

// ---- the pages -------------------------------------------------------------------------------------------------------

class Pages {
  readonly text: string;
  private readonly toks: { t: string; at: number; end: number }[];
  private readonly where = new Map<string, number[]>();
  private lower?: Set<string>;
  constructor(raw: string) {
    this.text = norm(raw);
    this.toks = [...this.text.matchAll(/\p{L}+|\p{N}+/gu)].map((m) => ({ t: m[0].toLowerCase(), at: m.index, end: m.index + m[0].length }));
    this.toks.forEach((x, i) => {
      const l = this.where.get(x.t);
      if (l) l.push(i);
      else this.where.set(x.t, [i]);
    });
  }
  /** Written without a capital somewhere (an address does not count): a normal word, not a name. */
  isWord = (w: string) => (this.lower ??= new Set(this.text.replace(/https?:\S+/g, ' ').match(/\p{L}+/gu) ?? [])).has(w);
  /** Where a quote stands (models drop or join a few words, never a number): its places in the text, the best first. */
  find(quote: string): { at: number; end: number }[] {
    const q = tokens(quote);
    if (q.length < 2 || q.length > 120) return [];
    const starts = new Set<number>();
    const rare = q.map((t, i) => ({ i, at: this.where.get(t) ?? [] })).filter((x) => x.at.length).sort((a, b) => a.at.length - b.at.length);
    for (const r of rare.slice(0, 3)) for (const p of r.at.slice(0, 400)) starts.add(Math.max(0, p - r.i));
    const found: { at: number; end: number; score: number }[] = [];
    for (const s of starts) {
      const exact = q.every((t, i) => this.toks[s + i]?.t === t);
      const part = exact ? this.toks.slice(s, s + q.length) : this.toks.slice(Math.max(0, s - 2), s + q.length + 3);
      const left = part.map((x) => x.t);
      let hit = 0;
      let numbers = true;
      for (const t of q) {
        const i = left.indexOf(t);
        if (i >= 0) {
          hit++;
          left.splice(i, 1);
        } else if (/^\p{N}/u.test(t)) numbers = false;
      }
      if (numbers && part.length && hit / q.length >= 0.8) found.push({ at: part[0].at, end: part.at(-1)!.end, score: hit / q.length + (exact ? 1 : 0) });
    }
    return found.sort((a, b) => b.score - a.score || a.at - b.at).slice(0, 12);
  }
  /** The whole sentence or line around a place. */
  sentence(p: { at: number; end: number }): { at: number; text: string } {
    const before = this.text.slice(Math.max(0, p.at - 250), p.at);
    const cut = Math.max(before.lastIndexOf('\n'), ...[...before.matchAll(/[.!?]\s/g)].map((m) => m.index + 1), -1);
    const at = p.at - (before.length - cut - 1);
    const after = /[.!?](?=\s|$)|\n/.exec(this.text.slice(p.end, p.end + 250));
    return { at, text: this.text.slice(at, p.end + (after ? after.index : 0)) };
  }
  /** The sentence before it: "He won with 442 points" has its name there. */
  before(at: number): string {
    return /[^.!?\n]*[.!?]?$/.exec(this.text.slice(Math.max(0, at - 400), at).trimEnd())?.[0] ?? '';
  }
  /** What stands around it, with the title of its page. */
  around(at: number, end: number): string {
    const title = this.text.slice(0, at).match(/^(?:#{1,2} |\d{1,2}\. ).*$/gm)?.at(-1) ?? '';
    return `${title}\n${this.text.slice(Math.max(0, at - 1200), end + 600)}`;
  }
}

/** The words of a search are the AI's own ("Web results for "…""): they back nothing. */
const ownWordsOut = (pages: string) => pages.replace(/^(?:No web|Web) results for ".*$/gm, '').replace(/^The parts about ".*$/gm, '');

/**
 * The parts of the pages to check with: for every question its own best parts, and for every fact the place that looks most
 * like it. One search over the whole message lost the page on part 1 between the words of the email and the shop names.
 */
export function partsForFacts(pages: string, asks: string[], facts: string[], max = 14_000): string {
  if (pages.length <= max) return pages;
  const all = pages.replace(/\n{2,}/g, '\n');
  const per = Math.max(1, Math.min(3, Math.floor((max - facts.length * 850) / (Math.max(1, asks.length) * 1250))));
  const got: { at: number; end: number }[] = [];
  const take = (from: string, find: string, size: number, n: number) => {
    for (const p of passagesFor(from, find, size, n).split('\n…\n')) {
      const at = all.indexOf(p);
      if (p.trim() && at >= 0) got.push({ at, end: at + p.length });
    }
  };
  // The words that are in the title stand nowhere else on a page about exactly that: its own text is searched by itself.
  for (const a of asks) {
    take(aboutPage(all, a), a, 900, 1);
    take(all, a, 900, per);
  }
  // A fact is found by what it adds to the question (its new names and numbers), not by the question's words again.
  const asked = new Set(asks.flatMap((a) => a.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []));
  for (const f of facts) take(all, (f.match(/\p{Lu}[\p{L}\p{N}]+|\d{2,}/gu) ?? []).filter((w) => !asked.has(w.toLowerCase())).join(' ') || f, 600, 1);
  const parts: typeof got = [];
  for (const g of got.sort((a, b) => a.at - b.at)) {
    const last = parts.at(-1);
    if (last && g.at <= last.end) last.end = Math.max(last.end, g.end);
    else parts.push({ ...g });
  }
  const title = (at: number) => all.slice(0, at).match(/^#{1,2} .*$/gm)?.at(-1)?.replace(/^#+ /, '');
  return parts.map(({ at, end }) => `[…] ${title(at) ? `(from the page: ${title(at)}) ` : ''}${all.slice(at, end).trim()}`).join('\n');
}

/** Of these titles the one that is most about this: at least half of the words asked for. */
function bestTitle<T extends { title: string }>(list: T[], ask: string): T | undefined {
  const ws = contentWords(ask);
  return list
    .map((x) => ({ x, t: contentWords(x.title) }))
    .map(({ x, t }) => ({ x, n: ws.filter((w) => t.includes(w)).length, extra: t.length }))
    .filter((h) => h.n >= 2 && h.n * 2 >= ws.length)
    .sort((a, b) => b.n - a.n || a.extra - b.extra)[0]?.x;
}
/** The page the searches showed whose title is most about this, to open it. */
export const pageAbout = (pages: string, ask: string): string | undefined =>
  bestTitle([...pages.matchAll(/^(?:#{1,2}|\d{1,2}\.) (.+)\n\s*(https?:\/\/\S+)/gm)].map((m) => ({ title: m[1], url: m[2] })), ask)?.url;
/** The text (without title and address) of the page that was read about this, or '' when no title is about it. */
export const aboutPage = (pages: string, ask: string): string =>
  bestTitle([...pages.matchAll(/^#{1,2} (.+)\n(?:https?:\/\/\S+\n)?([\s\S]*?)(?=^#{1,2} |(?![\s\S]))/gm)].map((m) => ({ title: m[1], text: m[2].trim() })), ask)?.text ?? '';

// ---- the verdict -----------------------------------------------------------------------------------------------------

export interface AskedFact {
  fact: string;
  english?: string;
  /** The one thing of the question it answers (with its English). */
  ask?: string;
  kind?: 'look up' | 'work out' | 'make';
}
export interface BadFact extends AskedFact {
  /** page: no page says it. sum: it is not what the calculator gave. */
  why: 'page' | 'sum';
}
interface JudgeOpts {
  facts?: AskedFact[];
  sums?: boolean;
  chat?: string[];
}

/** The JSON of a model, or the whole objects in it when the end is cut off. */
function objects(raw: string): { list: Record<string, unknown>[]; whole: boolean } {
  try {
    const j = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1)) as Record<string, unknown>;
    return { list: [j.parts, j.facts].flatMap((x) => (Array.isArray(x) ? (x as unknown[]) : [])).filter((x): x is Record<string, unknown> => !!x && typeof x === 'object'), whole: true };
  } catch {
    const list = (raw.match(/\{[^{}]*\}/g) ?? []).flatMap((x) => {
      try {
        return [JSON.parse(x) as Record<string, unknown>];
      } catch {
        return [];
      }
    });
    return { list, whole: false };
  }
}
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
// R259: "the points were not found" is honest, not a claim to prove.
const NOT_FOUND = /\b(?:not|n't|niet|geen|no page|nothing)\b[^.]{0,40}\b(?:found|shown?|stated?|listed?|confirm\w*|given|gevonden|vermeld|bevestigd)\b/i;

/** Step 1 read: the facts, each with the thing that was asked. */
export function readFactList(raw: string, question: string): AskedFact[] {
  const { list } = objects(raw);
  const parts = list.filter((x) => str(x.ask)).map((x) => ({ ask: [str(x.ask), str(x.english)].filter(Boolean).join(' '), kind: str(x.kind) as AskedFact['kind'] }));
  const allMade = parts.every((p) => p.kind === 'make');
  return list.filter((x) => str(x.fact)).slice(0, 8).map((x) => {
    const fact = str(x.fact);
    const english = str(x.english);
    const words = contentWords(`${fact} ${english}`);
    const shared = (ask: string) => contentWords(ask).filter((w) => words.includes(w)).length;
    let part = parts.at(Number(x.part) - 1);
    if (!(Number(x.part) >= 1)) part = undefined;
    // Put under "make" by mistake: it speaks about a thing that had to be looked up.
    if (part?.kind === 'make') {
      const own = shared(part.ask);
      part = parts.find((p) => p.kind === 'look up' && shared(p.ask) > Math.max(1, own)) ?? part;
    }
    // This only runs on a turn that searched: every part read as "make" is a reading not to be trusted.
    const kind = part?.kind === 'make' && allMade ? undefined : part?.kind;
    return { fact, ...(english && { english }), ask: part?.ask ?? question, ...(kind && { kind }) };
  });
}

/** R304: the answer holds a result of the calculator, and no number or name that is not in the question or its results: nothing in it is from memory. */
export function allWorkedOut(answer: string, question: string, sums: string): boolean {
  if (!sums.trim()) return false;
  const given = allNumbers(`${question}\n${sums}`);
  const results = sums.split('\n').flatMap((l) => numbersOf(l.split(/ = |: | is /).at(-1) ?? l));
  const said = allNumbers(answer);
  const known = new Set(tokens(`${question} ${sums}`));
  return said.some((n) => results.some((r) => sameNumber(n, r))) && said.every((n) => given.some((g) => sameNumber(n, g))) && namesOf(answer, () => true).flat().every((w) => hasName(w, known));
}

/** R328: the calculator said 4701 and the answer said 411: none of its results is in the answer, and a number nobody gave is. */
export function sumIgnored(answer: string, question: string, sums: string): string[] {
  const results = sums.split('\n').filter((l) => l.includes(' = ')).flatMap((l) => numbersOf(l.split(' = ').at(-1)!));
  const said = allNumbers(answer);
  if (!results.length || said.some((n) => results.some((r) => sameNumber(n, r)))) return [];
  return ownNumbers(answer, `${question}\n${sums}`);
}

/** R330: "17 dozen met 23 pennen" worked out as 17*12+9: a number of the question is in no sum, and one nobody gave took its place. */
export function sumLeftOut(question: string, sums: string, foreign = false): { left: string[]; own: string[] } | undefined {
  const lines = sums.split('\n').filter((l) => l.includes(' = '));
  const used = lines.flatMap((l) => numbersOf(l.slice(0, l.lastIndexOf(' = '))));
  const known = [...allNumbers(question), ...lines.flatMap((l) => numbersOf(l.split(' = ').at(-1)!))];
  const left = numbersOf(question).filter((n) => !used.some((u) => sameNumber(u, n))).map((n) => n.s);
  const own = used.filter((n) => !known.some((k) => sameNumber(k, n))).map((n) => n.s);
  // R332: every number used, and one from nowhere (17*12 + 17*23 + 9): a word of another language read as English. Numbers of
  // the clock, the calendar and percentages are nobody's invention.
  const strange = foreign ? own.filter((s) => !['1', '2', '7', '10', '24', '30', '31', '52', '60', '100', '365', '1000', '3600'].includes(s)) : [];
  return own.length && (left.length || strange.length) ? { left: [...new Set(left)], own: [...new Set(left.length ? own : strange)] } : undefined;
}

/** R304: numbers in a spoken answer that nobody gave: worked out in its head, or from memory ("one" is mostly just a word). */
export const ownNumbers = (answer: string, given: string): string[] => {
  const known = allNumbers(given);
  return allNumbers(answer).filter((n) => n.s !== '1' && !known.some((g) => sameNumber(n, g))).map((n) => n.s);
};

/** R304: tools (fetch_page: names no normal text holds) that the answer names and that were not used. */
export const unusedTools = (answer: string, tools: Iterable<string>, used: (name: string) => boolean): string[] =>
  [...tools].filter((n) => n.includes('_') && new RegExp(`(?<![\\w/.-])${n}(?![\\w/-])`).test(answer) && !used(n));

/** What the calculator says about a fact: true = it gave this, false = it gave something else, undefined = not its work. */
export function sumSays(f: AskedFact, sums: string, pages = ''): boolean | undefined {
  const said = numbersOf(f.fact);
  if (!sums.trim() || !said.length) return undefined;
  const lines = sums.split('\n');
  const given = [...numbersOf(sums), ...numbersOf(f.ask ?? '')];
  const results = lines.flatMap((l) => numbersOf(l.split(/ = |: | is /).at(-1) ?? l));
  const known = new Set(tokens(`${f.ask ?? ''} ${sums}`));
  const text = `${f.ask ?? ''} ${f.fact} ${pages}`;
  const fresh = namesOf(f.fact, (w) => new RegExp(`(?<!\\p{L})${w}(?!\\p{L})`, 'u').test(text)).filter((run) => !run.some((w) => hasName(w, known)));
  const result = said.filter((n) => results.some((r) => sameNumber(n, r)));
  if (result.length && said.every((n) => given.some((g) => sameNumber(n, g)))) {
    // Names from a page with a result of its own ("101 points more than Verstappen"): a lone digit proves nothing there.
    const seen = new Set(tokens(pages));
    if (!fresh.length || (result.some((n) => n.digits >= 2) && fresh.flat().every((w) => hasName(w, seen)))) return true;
  }
  if (fresh.length) return undefined;
  const shared = Math.max(...lines.map((l) => said.filter((n) => numbersOf(l).some((x) => sameNumber(n, x))).length));
  return shared >= (f.kind === 'work out' ? 1 : 3) ? false : undefined;
}

/** The sentence the model gave really stands on a page and holds this fact. */
function backed(f: AskedFact, quote: string, pages: Pages): boolean {
  const places = pages.find(quote);
  const askWords = new Set(tokens(f.ask ?? ''));
  const askNumbers = numbersOf(f.ask ?? '');
  const has = (run: string[], words: Set<string>) => run.every((w) => hasName(w, words));
  const holds = (fact: string, p: { at: number; end: number }): boolean => {
    const s = pages.sentence(p);
    const near = pages.around(s.at, s.at + s.text.length);
    const nearWords = new Set(tokens(near));
    // Numbers: every one in the sentence itself; one the question already gave may stand around it.
    const here = allNumbers(s.text);
    const by = allNumbers(near);
    if (!numbersOf(fact).every((n) => here.some((x) => sameNumber(n, x)) || (askNumbers.some((x) => sameNumber(n, x)) && by.some((x) => sameNumber(n, x))))) return false;
    const scores = pairsOf(s.text);
    if (scores.length && pairsOf(fact).some((x) => !scores.includes(x))) return false;
    // Names: the new ones in the sentence; the ones of the question around it.
    const runs = namesOf(fact, pages.isWord);
    const old = runs.filter((run) => run.some((w) => hasName(w, askWords)));
    const fresh = runs.filter((run) => !old.includes(run));
    if (old.flat().filter((w) => hasName(w, nearWords)).length * 2 < old.flat().length) return false;
    // The title of the page says who a table line is about ("Wikipedia" stands there too).
    let words = new Set(tokens(`${near.slice(0, near.indexOf('\n'))} ${s.text}`));
    if (fresh.length && !fresh.flat().some((w) => hasName(w, words))) words = new Set([...words, ...tokens(pages.before(s.at))]);
    // Only a last name in the sentence is fine when the page has the full one; of three names one may stand near it.
    const lost = fresh.filter((run) => !has(run, words) && !(run.length > 1 && hasName(run.at(-1)!, words) && has(run, nearWords)));
    if (lost.length > Math.floor(fresh.length / 3) || lost.some((run) => !has(run, nearWords))) return false;
    // "semi-final" is not the final, a "co-founder" not the founder: the word asked for must stand there by itself.
    const one = (w: string) => w.replace(/s$/, '');
    const place = ((pages.text.slice(Math.max(0, s.at - 150), s.at) + s.text).toLowerCase().match(/[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*/gu) ?? []).map(one);
    return !tokens(fact).some((w) => w.length >= 5 && askWords.has(w) && !place.includes(one(w)) && place.some((x) => x.endsWith(one(w))));
  };
  return [f.fact, f.english].some((fact) => !!fact && places.some((p) => holds(fact, p)));
}

/** Step 2 read: the facts no page backs. The model copies the sentence that says it; code looks whether it is really there. */
export function judgeFacts(raw: string, pageText: string, opts: JudgeOpts = {}): AskedFact[] {
  const { list, whole } = objects(raw);
  if (!list.length) return []; // no reading is no verdict
  const pages = new Pages(ownWordsOut(pageText));
  const chat = (opts.chat ?? []).map((t) => ` ${flat(t)} `);
  const numbered = list.some((x) => Number.isInteger(x.n));
  const facts: AskedFact[] = opts.facts ?? list.slice(0, 10).map((x) => ({ fact: str(x.fact) }));
  return facts.filter((f, i) => {
    if (!f.fact || NOT_FOUND.test(f.fact)) return false;
    // A sum or a count needs no page: with sums in the question only facts about a name are held against the pages.
    if (opts.sums && f.kind !== 'look up' && !namesOf(f.fact.replace(/^\S+/, 'x'), pages.isWord).length) return false;
    // R242: what the user said earlier in this chat is a source too: one message (or line) holds all its names and numbers.
    const keys = [...namesOf(f.fact, pages.isWord).flat(), ...(norm(f.fact).match(/\d[\d.,]*/g) ?? [])].map(flat).filter(Boolean);
    if (keys.length && chat.some((c) => keys.every((k) => c.includes(` ${k} `)))) return false;
    const v = numbered ? list.find((x) => x.n === i + 1) : list[i];
    if (!v) return whole; // cut off before this one: no verdict
    return v.says !== true || v.same === false || !backed(f, str(v.quote), pages);
  });
}
export const unbackedFacts = (raw: string, pages: string, opts: JudgeOpts = {}): string[] => judgeFacts(raw, pages, opts).map((f) => f.fact);

/** The whole check: two small model calls at most, the rest is code. */
export async function checkFacts(
  /** R331 `good`: filled with the facts that stood the check, so a rewrite does not lose them. */
  o: { question: string; answer: string; pages: string; sums: string; exact?: boolean; chat?: string[]; good?: string[] },
  ask: (system: string, user: string, schema: Record<string, unknown>, maxTokens: number) => Promise<string>,
): Promise<BadFact[]> {
  const question = o.question.slice(0, 2000);
  const listed = readFactList(await ask(FACT_LIST_SYSTEM, `QUESTION: ${question}\n\nANSWER:\n${o.answer.slice(0, 5000)}`, FACT_LIST_SCHEMA, 1200), question);
  const pages = ownWordsOut(o.pages);
  const bad: BadFact[] = [];
  const look: AskedFact[] = [];
  for (const f of listed) {
    if (f.kind === 'make' || NOT_FOUND.test(f.fact)) continue; // it wrote that itself
    const sum = sumSays(f, o.sums, pages);
    if (sum === false) bad.push({ ...f, why: 'sum' });
    else if (sum === undefined) look.push(f);
  }
  const stood = (out: AskedFact[]) => o.good?.push(...listed.filter((f) => f.kind !== 'make' && !NOT_FOUND.test(f.fact) && !out.some((b) => b.fact === f.fact)).map((f) => f.fact));
  if (!look.length || !pages.trim()) return bad;
  const parts = partsForFacts(pages, [...new Set(look.map((f) => f.ask ?? ''))].filter(Boolean), look.map((f) => f.english ?? f.fact));
  const facts = look.map((f, i) => `${i + 1}. ${f.fact}${f.english ? ` (${f.english})` : ''}\n   Its question: ${(f.ask ?? '').slice(0, 300)}`).join('\n');
  const raw = await ask(FACT_CHECK_SYSTEM, `FACTS:\n${facts}\n\nPAGES:\n${parts}`, FACTS_SCHEMA, 1600);
  const unsaid = judgeFacts(raw, pages, { facts: look, ...(o.exact && { sums: true }), ...(o.chat && { chat: o.chat }) });
  stood([...bad, ...unsaid]);
  return [...bad, ...unsaid.map((f) => ({ ...f, why: 'page' as const }))];
}

/** What the AI hears about facts no page says: which, what was asked, and the page to open for it. */
export const openPageFor = (bad: AskedFact[], pages: string): string =>
  bad
    .map((f) => {
      const url = pageAbout(pages, f.ask ?? '');
      return `- ${f.fact}${f.ask && f.ask.length < 300 ? `\n  It must answer exactly this: ${f.ask}` : ''}${url ? `\n  This page looks to be about it: ${url}` : ''}`;
    })
    .join('\n');

/** What the AI hears about a number that is not the calculator's. */
export const sumFault = (bad: AskedFact[], sums: string) =>
  `This is not what the calculator gave:\n${bad.map((f) => `- ${f.fact}`).join('\n')}\nThe calculator gave:\n${sums.trim().slice(-1500)}\nUse its results exactly as they are, and never search the web for them.`;
