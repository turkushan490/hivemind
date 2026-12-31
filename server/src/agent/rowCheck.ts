// R278: a table (or list) with one row per item, held against the page each row names. "Spain ~47.7 million, 2026 Q2" came
// from the model's own memory although all 15 pages had been opened: long results had been shortened before it wrote.
// Code alone does this: the whole texts of the pages are kept for the turn, every number of a row must stand on its page,
// and a row that fails goes back with the lines of that page that hold what was asked.
import { allNumbers, numbersOf, sameNumber, type Num } from './factCheck.js';
import { pageDate, undoAgo } from './factWork.js';
import { contentWords, passagesFor } from './searchRead.js';

/** From this many rows with a number on, an answer is "one row per item". */
export const ROWS_MIN = 3;
/** Rounds of sending rows back; after that they get "not confirmed". */
export const ROW_ROUNDS = 2;

const LINK = /https?:\/\/[^\s<>"'`)\]|]+/gi;
const bare = (u: string) => {
  let s = u.replace(/^https?:\/\/(?:www\.|m\.)?/i, '').replace(/[#?].*$/, '').replace(/[.,;:!*_/]+$/, '');
  try {
    s = decodeURIComponent(s);
  } catch {
    /* as it is */
  }
  return s.toLowerCase();
};
const flat = (t: string) => t.normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

// ---- numbers ---------------------------------------------------------------------------------------------------------

/** "17 712 345" (thin or normal spaces, or an apostrophe) written as one number. */
const joined = (t: string) => t.replace(/(?<![\d.,])\d{1,3}(?:[^\S\n]\d{3}|['’]\d{3})+(?!\d|[.,]\d)/g, (x) => x.replace(/\D/g, ''));
/** "17.9M", "1.4B": how tables write it. */
const spelled = (t: string) => t.replace(/(\d)\s?(?:M|mn)(?![\p{L}\p{N}])/gu, '$1 million').replace(/(\d)\s?B(?![\p{L}\p{N}])/gu, '$1 billion');
/** The numbers a cell claims, not digits that are part of a word (Q2, CO2). */
const claimed = (t: string): Num[] => numbersOf(joined(spelled(t)).replace(/\p{L}+\d+/gu, ' ').replace(/\[\^?\d+\]/g, ' '));

/** The same number, rounded or cut off ("17.7 million" for 17,712,345 and for 17,771,000). */
const stands = (said: Num, real: Num) =>
  sameNumber(said, real) || ((said.digits >= 2 || said.scaled) && real.step < said.step && real.v >= said.v && real.v < said.v + said.step);

// ---- the pages -------------------------------------------------------------------------------------------------------

export interface KeptPage {
  url: string;
  title: string;
  text: string;
  /** The page itself was opened (not a part of it from a search or from notes). */
  whole?: boolean;
}
const PAGE_MAX = 200_000;
const PAGES_MAX = 80;

/** The texts of the pages of one turn, whole, whatever is shortened in the conversation. */
export class PageBook {
  private pages = new Map<string, KeptPage & { nums?: Num[] }>();
  add(p: KeptPage): void {
    const key = bare(p.url);
    const old = this.pages.get(key);
    if (old && p.whole) old.whole = true;
    if (!p.text.trim() || (!old && this.pages.size >= PAGES_MAX) || old?.text.includes(p.text)) return;
    const text = !old || p.text.includes(old.text) ? p.text : `${old.text}\n${p.text}`;
    this.pages.set(key, { url: old?.url ?? p.url, title: old?.title || p.title, text: text.slice(0, PAGE_MAX), ...((p.whole || old?.whole) && { whole: true }) });
  }
  /** What a tool gave: its whole pages, or the parts of its text that stand under an address. */
  addResult(r: { text: string; link?: string; pages?: KeptPage[] }): void {
    if (r.pages?.length) {
      for (const p of r.pages) this.add({ ...p, whole: true });
      return;
    }
    const lines = r.text.split('\n');
    // "# title" or "3. title" with the address on the next line: its text runs to the next one.
    const heads = lines.flatMap((l, i) => {
      const title = /^\s*(?:#{1,3}|\d{1,2}\.)\s+(.+)$/.exec(l)?.[1];
      const url = title && /^\s*(https?:\/\/\S+)\s*$/.exec(lines[i + 1] ?? '')?.[1];
      return url ? [{ i, title, url }] : [];
    });
    heads.forEach((h, n) => this.add({ url: h.url, title: h.title, text: lines.slice(h.i + 2, heads[n + 1]?.i).join('\n') }));
    if (heads.length) return;
    if (r.link && /^https?:/.test(r.link)) {
      this.add({ url: r.link, title: /^#+ (.+)$/m.exec(r.text)?.[1] ?? '', text: r.text });
      return;
    }
    // Notes with the address behind each fact (the look-up workflow): the paragraph around the address.
    for (const part of r.text.split(/\n\s*\n/)) for (const url of part.match(LINK) ?? []) this.add({ url, title: '', text: part });
  }
  get size(): number {
    return this.pages.size;
  }
  get(url: string): KeptPage | undefined {
    return this.pages.get(bare(url));
  }
  /** The pages whose title is this item ("Spain - Wikipedia"), the shortest title first. */
  about(label: string): KeptPage[] {
    const l = flat(label);
    if (l.length < 3) return [];
    return [...this.pages.values()].filter((p) => ` ${flat(p.title)} `.includes(` ${l} `)).sort((a, b) => a.title.length - b.title.length);
  }
  has(url: string, said: Num): boolean {
    const p = this.pages.get(bare(url));
    if (!p) return false;
    p.nums ??= [...allNumbers(p.text), ...numbersOf(joined(p.text))];
    return p.nums.some((n) => stands(said, n));
  }
}

// ---- the rows --------------------------------------------------------------------------------------------------------

export interface Row {
  label: string;
  /** The heads of the columns ([] in a list). */
  head: string[];
  /** The cells after the label (the ones before it and the label itself are ''). */
  cells: string[];
  links: string[];
  /** Its lines in the answer. */
  from: number;
  to: number;
  table: boolean;
}
const cellsOf = (line: string) =>
  line
    .trim()
    .replace(/^\|/, '')
    .replace(/(?<!\\)\|$/, '')
    .split(/(?<!\\)\|/)
    .map((c) => c.trim());
const isRow = (l: string) => /^\s*\|.*\|/.test(l) || (l.match(/(?<!\\)\|/g)?.length ?? 0) >= 2;
const isRule = (l: string) => /^[\s|:-]+$/.test(l) && l.includes('-') && l.includes('|');
const ITEM = /^(\s*)(?:[-*+•]|\d{1,3}[.)])\s+(?=\S)/;
const MD_LINK = /\[([^\]]*)\]\([^)]*\)/g;
/** The words of a cell without addresses. A cell that is only a link says something itself when it is a number ("[17.9 million](…)"). */
const words = (c: string) => c.replace(MD_LINK, (_m, label: string) => (/^[\s~≈±]*\d/.test(label) ? label : /^\W*$/.test(c.replace(MD_LINK, '')) ? '' : label)).replace(LINK, ' ');
const plain = (t: string) => t.replace(/[*_`]/g, '').trim();
/** The first cell is mostly the item, also when it is a link ("[Spain](…)"). */
const labelOf = (c: string) => plain(c.replace(MD_LINK, '$1').replace(LINK, ' '));

/** The rows of the tables and lists of an answer. */
export function rowsOf(answer: string): Row[] {
  const lines = answer.split('\n');
  // "[3]" in a row, with the address in a list of sources.
  const refs = new Map<string, string>();
  for (const l of lines) {
    const m = /^\s*(?:[-*]\s+)?(?:\[\^?(\d{1,3})\]:?|(\d{1,3})[.)])\s+(.*)$/.exec(l);
    const url = m?.[3].match(LINK)?.[0];
    if (m && url && !claimed(words(m[3])).length) refs.set(m[1] ?? m[2], url);
  }
  const linksOf = (t: string) => {
    const own = [...new Set((t.match(LINK) ?? []).map((u) => u.replace(/[.,;:!*_]+$/, '')))];
    return own.length ? own : [...t.matchAll(/\[\^?(\d{1,3})\](?!\()/g)].flatMap((m) => refs.get(m[1]) ?? []);
  };
  const out: Row[] = [];
  let fence = false;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(?:```|~~~)/.test(lines[i])) fence = !fence;
    if (fence) continue;
    if (isRow(lines[i])) {
      let end = i;
      while (end + 1 < lines.length && isRow(lines[end + 1])) end++;
      const ruled = i + 1 <= end && isRule(lines[i + 1]);
      const head = ruled ? cellsOf(lines[i]).map(plain) : [];
      for (let n = ruled ? i + 2 : i; n <= end; n++) {
        if (isRule(lines[n])) continue;
        const cells = cellsOf(lines[n]);
        const first = cells.findIndex((c) => /\p{L}/u.test(labelOf(c)));
        if (first >= 0) out.push({ label: labelOf(cells[first]), head, cells: cells.map((c, k) => (k <= first ? '' : c)), links: linksOf(lines[n]), from: n, to: n, table: true });
      }
      i = end;
      continue;
    }
    const m = ITEM.exec(lines[i]);
    if (!m) continue;
    // The lines under an item that stand further in belong to it.
    let end = i;
    while (end + 1 < lines.length && lines[end + 1].trim() && /^\s*/.exec(lines[end + 1])![0].length > m[1].length) end++;
    const text = lines.slice(i, end + 1).map((l) => l.replace(ITEM, '')).join('\n');
    const label = labelOf(/\*\*(.+?)\*\*/.exec(lines[i])?.[1] ?? lines[i].slice(m[0].length)).split(/\s[–—-]\s|[:(,]/)[0].trim();
    // The link's own words ("Wikipedia, 2024") are no fact of a list row.
    const said = plain(text.replace(MD_LINK, ' ').replace(LINK, ' '));
    if (label) out.push({ label, head: [], cells: [said.replace(label, ' ')], links: linksOf(text), from: i, to: end, table: false });
    i = end;
  }
  return out;
}

const UNKNOWN = /\b(?:not (?:found|confirmed|stated|given|available)|unknown|niet (?:gevonden|bevestigd|vermeld|bekend)|onbekend|n\/a)\b/i;

const unknowns = (r: Row) => r.cells.filter((c) => UNKNOWN.test(c)).length;

export interface BadRow {
  row: Row;
  /** The cells with a number its page does not say, with the head of their column. */
  wrong: { cell: number; said: string; head: string }[];
  page?: KeptPage;
}

/** The rows with a number that their page does not say. `free`: texts whose numbers are fine too (the question, the calculator). */
export function badRows(answer: string, book: PageBook, free = ''): BadRow[] {
  if (!book.size) return [];
  const fine = numbersOf(joined(free));
  const all = rowsOf(answer)
    .map((row) => ({ row, cells: row.cells.map((c) => (UNKNOWN.test(c) ? [] : claimed(words(c)))) }))
    .filter((r) => r.cells.some((c) => c.length));
  // R282: with a table in the answer the bullets under it are remarks ("the site blocks robots (HTTP 403)"), no items.
  // R304: also with a short table: a quoted "Final: Spain 1-0 Argentina" under it turned the right score into "not found".
  const inTable = all.filter((r) => r.row.table);
  const rows = inTable.length ? inTable : all;
  if (rows.length < ROWS_MIN) return [];
  // A table without sources is held against the page about each item, when there is one.
  const sourced = rows.filter((r) => r.row.links.length).length * 2 >= rows.length;
  return rows.flatMap(({ row, cells }): BadRow[] => {
    const own = row.links.map((u) => book.get(u)).filter((p): p is KeptPage => !!p);
    const pages = own.length ? own : book.about(row.label);
    if (!pages.length && !sourced) return [];
    const wrong = cells.flatMap((nums, cell) =>
      nums.some((n) => !fine.some((f) => sameNumber(n, f)) && !pages.some((p) => book.has(p.url, n)))
        ? [{ cell, said: plain(words(row.cells[cell])).replace(/\s+/g, ' ').slice(0, 160), head: row.head[cell] ?? '' }]
        : [],
    );
    return wrong.length ? [{ row, wrong, ...(pages[0] && { page: pages[0] }) }] : [];
  });
}

// ---- the lines of a page ---------------------------------------------------------------------------------------------

/** The same fact in Dutch and English: the question is often in the one and the page in the other. */
const SAME = [
  'population inhabitants inwoners inwonertal bevolking', 'capital hoofdstad', 'area surface oppervlakte', 'price cost prijs kosten', 'height hoogte',
  'length lengte', 'weight gewicht', 'founded established opgericht', 'released release uitgebracht verschenen', 'version versie',
  'employees medewerkers werknemers', 'date datum',
].map((l) => l.split(' '));
const withSame = (ws: string[]) => [...new Set(ws.flatMap((w) => [w, ...SAME.filter((g) => w.length > 3 && g.some((x) => x.startsWith(w) || w.startsWith(x))).flat()]))];

/** The lines of a page about these facts, the ones with a number of the same size first. */
export function factLines(text: string, asked: { about: string; said?: string }[], max = 700): string {
  const units = text
    .split('\n')
    .flatMap((l) => (l.length > 300 ? l.split(/(?<=[.!?])\s+(?=\p{Lu})/u) : [l]))
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .slice(0, 8000);
  const low = units.map((u) => u.toLowerCase());
  const nums = units.map((u) => (/\d/.test(u) ? numbersOf(joined(u)) : []));
  const took = new Set<number>();
  const out: string[] = [];
  let size = 0;
  for (const a of asked) {
    const ws = withSame(contentWords(a.about));
    const like = a.said ? claimed(a.said).filter((n) => n.v > 0) : [];
    const hits = units.flatMap((_, i) => {
      const n = ws.filter((w) => low[i].includes(w)).length;
      if (!n) return [];
      // An info box has the name of the fact on one line, its year on the next and its number on the one after that.
      const isAlike = (y: Num) => like.some((x) => y.v / x.v > 0.4 && y.v / x.v < 2.5 && (x.v < 10_000 || y.v > 10_000));
      const lines = Array.from({ length: Math.min(4, units.length - i) }, (_x, k) => i + k);
      const right = lines.find((k) => nums[k].some(isAlike));
      // R288: without a number to compare with, "Population | 2025 estimate" went out without the number on the next line.
      const past = nums[i].length ? undefined : lines.find((k) => nums[k].some((y) => !isYear(y)));
      const to = right ?? past ?? lines.find((k) => nums[k].length) ?? i;
      const near = nums.slice(i, to + 1).flat();
      const alike = right !== undefined;
      return [{ i, to, score: Math.min(n, 3) + (near.length ? 1.5 : 0) + (alike ? 3 : 0) - i / units.length }];
    });
    for (const h of hits.sort((x, y) => y.score - x.score).slice(0, 2)) {
      const at = Array.from({ length: h.to - h.i + 1 }, (_, k) => h.i + k).filter((k) => !took.has(k));
      const part = at.map((k) => units[k].slice(0, 320)).join(' | ');
      if (!part || (size && size + part.length > max)) continue;
      for (const k of at) took.add(k);
      size += part.length;
      out.push(part);
    }
  }
  return out.map((l) => `    ${l}`).join('\n');
}

/** The one message about the rows that failed, each with what its page says. */
export function rowsMessage(answer: string, bad: BadRow[], asked: string, canOpen: boolean): string {
  const lines = answer.split('\n');
  const per = Math.max(250, Math.min(900, Math.floor(12_000 / bad.length)));
  const parts = bad.map((b) => {
    const said = b.page && factLines(b.page.text, b.wrong.map((w) => ({ about: w.head || `${asked.slice(0, 300)} ${w.said}`, said: w.said })), per);
    const page = !b.page
      ? `Its page was not read${b.row.links.length ? '' : ' (the row names no source)'}.${canOpen ? ' Open the page about it with fetch_page first.' : ''}`
      : said
        ? `${b.page.url} says:\n${said}`
        : `${b.page.url} says nothing about it.`;
    return `- ${lines.slice(b.row.from, b.row.to + 1).join('\n  ')}\n  Not on its page: ${b.wrong.map((w) => (w.head ? `${w.head} = ${w.said}` : w.said)).join('; ')}\n  ${page}`;
  });
  const one = bad.length === 1;
  return `${one ? 'One row has' : `${bad.length} rows have`} numbers that the page of that row does not say, so they came from your memory:\n${parts.join('\n')}\n\nWrite ${one ? 'this row' : `these ${bad.length} rows`} again now, only ${one ? 'this row' : 'these rows'}, in the same form with the same columns and links. The other rows stay as they are. Copy the numbers and years from the lines above; they must be about the whole thing itself (not a city, an island, a part or another year). When the lines do not say it: write "not found" there. Nothing else, no explanation.`;
}

/**
 * The answer with the rows that were written again put in their places; undefined when none of them fits. `only`: just the rows
 * with these names may change, and only when they say more than before.
 */
export function putRows(answer: string, reply: string, only?: string[]): string | undefined {
  const old = rowsOf(answer);
  const fresh = rowsOf(reply);
  const replyLines = reply.split('\n');
  const lines = answer.split('\n');
  const put: { row: Row; text: string }[] = [];
  for (const r of fresh) {
    const row = old.find((o) => flat(o.label) === flat(r.label) && o.table === r.table && (!r.table || o.cells.length === r.cells.length));
    if (only && row && (!only.includes(row.label) || unknowns(r) >= unknowns(row))) continue;
    if (row && !put.some((p) => p.row === row)) put.push({ row, text: replyLines.slice(r.from, r.to + 1).join('\n') });
  }
  // The whole answer was written again, in another form: that one stands.
  if (!put.length) return !only && fresh.length >= Math.max(ROWS_MIN, old.length) ? reply : undefined;
  for (const p of put.sort((a, b) => b.row.from - a.row.from)) lines.splice(p.row.from, p.row.to - p.row.from + 1, p.text);
  return lines.join('\n');
}

/** What still fails is said in the row itself, and once under the answer. */
export function markRows(answer: string, bad: BadRow[], dutch: boolean): string {
  const mark = dutch ? '(niet bevestigd)' : '(not confirmed)';
  const lines = answer.split('\n');
  for (const { row, wrong } of bad) {
    if (!row.table) {
      lines[row.to] = `${lines[row.to].trimEnd()} ${mark}`;
      continue;
    }
    const lead = /^\s*\|/.test(lines[row.from]) ? 1 : 0;
    const parts = lines[row.from].split(/(?<!\\)\|/);
    for (const w of wrong) if (parts[w.cell + lead] !== undefined) parts[w.cell + lead] = `${parts[w.cell + lead].trimEnd()} ${mark} `;
    lines[row.from] = parts.join('|').trimEnd();
  }
  const names = [...new Set(bad.map((b) => b.row.label))].join(', ');
  return `${lines.join('\n').trimEnd()}\n\n${dutch ? '**Niet bevestigd door de pagina van die rij:**' : '**Not confirmed by the page of that row:**'} ${names}`;
}

/** R286: how many of the asked things have a row of their own with a number in it ("not found" is no row). */
export function itemsCovered(items: string[], answer: string): number {
  const flat = (t: string) => t.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const rows = rowsOf(answer).map((r) => ({ label: ` ${flat(r.label)} `, said: r.cells.join(' ').replace(LINK, ' ') })).filter((r) => /\d/.test(r.said));
  return items.filter((i) => flat(i) && rows.some((r) => r.label.includes(` ${flat(i)} `))).length;
}

// ---- R288: "not found" is looked for once more, by code ----------------------------------------------------------------

export interface OpenRow {
  row: Row;
  /** What is missing: the heads of its columns ("Population"). */
  want: string[];
  /** In the other rows there is a number for it, so a line without one is no answer. */
  number: boolean;
}
const SOURCE_HEAD = /^\W*(?:sources?|links?|urls?|bron(?:nen)?|website)\b/i;
/** Says nothing without the column before it. */
const WHEN_HEAD = /^\W*(?:years?|dates?|as of|when|jaar|jaartal|datum|peildatum|wanneer)\W*$/i;

/** The rows that say "not found" for something that was asked. */
export function openRows(answer: string): OpenRow[] {
  const all = rowsOf(answer);
  const inTable = all.filter((r) => r.table);
  const rows = inTable.length >= ROWS_MIN ? inTable : all;
  if (rows.length < ROWS_MIN) return [];
  return rows.flatMap((row): OpenRow[] => {
    const at = row.cells.flatMap((c, i) => (UNKNOWN.test(c) && !SOURCE_HEAD.test(row.head[i] ?? '') ? [i] : []));
    if (!at.length) return [];
    if (!row.table) {
      const named = [...row.cells.join(' ').matchAll(/(\p{L}[^,;:|\n]{1,40}):\s*(?=[^,;\n]{0,12}(?:not |unknown|niet |onbekend|n\/a))/giu)].map((m) => m[1].trim());
      return [{ row, want: named, number: false }];
    }
    const head = (i: number) => row.head[i] ?? '';
    const clear = at.map(head).filter((h) => h && !WHEN_HEAD.test(h));
    // Only the year is missing: the year of what stands before it.
    const first = row.cells.findIndex((c) => c);
    const want = clear.length ? clear : at.map((i) => [i > first ? head(i - 1) : '', head(i)].filter(Boolean).join(' ')).filter(Boolean);
    const others = rows.filter((o) => o !== row);
    const number = at.some((i) => others.filter((o) => claimed(words(o.cells[i] ?? '')).length).length * 2 >= others.length);
    return [{ row, want, number }];
  });
}

export interface RowLook {
  /** Opens a page whole; undefined when it can not be read. */
  open?: (url: string, signal: AbortSignal) => Promise<KeptPage | undefined>;
  /** The text of a web search: titles with their address on the next line. */
  search?: (query: string, signal: AbortSignal) => Promise<string>;
}
export interface FoundRow {
  row: Row;
  url: string;
  lines: string;
}

const has = (text: string, label: string) => ` ${flat(text)} `.includes(` ${flat(label)} `);
/** The page is about this thing (its title or address names it), not a list with many things in it. */
const isAbout = (page: KeptPage, label: string) => has(`${page.title} ${bare(page.url)}`, label);

/** The lines of a page with what is missing; '' when it does not say it. */
function wanted(page: KeptPage, o: OpenRow, asked: string): string {
  const about = o.want.length ? o.want : [asked.slice(0, 300)];
  if (!isAbout(page, o.row.label)) {
    // A list of many things: only the lines with this one, and the cells right after its name.
    const all = page.text.split('\n').filter((l) => l.trim());
    const at = all.flatMap((l, i) => (has(l.slice(0, 2000), o.row.label) ? [i] : [])).slice(0, 40);
    const near = at.map((i) => {
      const n = /\d/.test(all[i]) || all[i].length > 80 ? 0 : all.slice(i, i + 4).findIndex((l) => /\d/.test(l));
      return all.slice(i, i + Math.max(0, n) + 1).join(' | ');
    });
    const ws = withSame(contentWords(about.join(' ')));
    // The name of the column stands above a list, so a line with the thing and a number counts as well.
    const best = near.filter((l) => ws.some((w) => l.toLowerCase().includes(w)) || (o.number && has(page.text.slice(0, 3000), about[0]) && /\d/.test(l)));
    return best.slice(0, 3).map((l) => `    ${l.replace(/\s+/g, ' ').trim().slice(0, 320)}`).join('\n');
  }
  const lines = factLines(page.text, about.map((a) => ({ about: a })), 700);
  return !lines || (o.number && !/\d/.test(lines)) ? '' : lines;
}

/**
 * Looks once more for the rows that say "not found", side by side: the page the row names, else one search for the thing and
 * what is missing, and its best page (two at most). What is not there in time is left out.
 */
export async function lookAgain(open: OpenRow[], book: PageBook, look: RowLook, o: { asked: string; signal: AbortSignal; ms?: number; rows?: number; atOnce?: number }): Promise<FoundRow[]> {
  const out: FoundRow[] = [];
  const stop = AbortSignal.any([o.signal, AbortSignal.timeout(o.ms ?? 45_000)]);
  const queue = open.slice(0, o.rows ?? 20);
  const quiet = async <T>(work: Promise<T> | undefined): Promise<T | undefined> => {
    try {
      return await work;
    } catch {
      return undefined;
    }
  };
  const read = async (url: string): Promise<KeptPage | undefined> => {
    const have = book.get(url);
    if (have?.whole) return have;
    const page = await quiet(look.open?.(url, stop));
    // Also when the address led somewhere else: kept under the one the row names.
    if (page) {
      book.add({ ...page, whole: true });
      book.add({ ...page, url, whole: true });
    }
    return book.get(url);
  };
  const one = async (r: OpenRow): Promise<void> => {
    const { label } = r.row;
    const tryPage = async (url: string): Promise<boolean> => {
      const page = await read(url);
      const lines = page ? wanted(page, r, o.asked) : '';
      if (lines && !stop.aborted) out.push({ row: r.row, url, lines });
      return !!lines;
    };
    const own = r.row.links[0] ?? book.about(label)[0]?.url;
    if (own && (await tryPage(own))) return;
    if (stop.aborted || !look.search) return;
    const text = await quiet(look.search(`${label} ${r.want.join(' ') || contentWords(o.asked).slice(0, 6).join(' ')}`.slice(0, 160), stop));
    if (!text || stop.aborted) return;
    book.addResult({ text });
    const hits = [...text.matchAll(/^\s*(?:\d{1,2}\.|#{1,3})\s+(.+)\n\s*(https?:\/\/\S+)/gm)].map((m) => ({ title: m[1], url: m[2] }));
    const other = (h: { title: string; url: string }) => (has(`${h.title} ${bare(h.url)}`, label) ? 0 : 1);
    const urls = [...new Set(hits.sort((a, b) => other(a) - other(b)).map((h) => h.url))].filter((u) => !own || bare(u) !== bare(own)).slice(0, 2);
    for (const u of urls) if (stop.aborted || (await tryPage(u))) return;
    // No line of a page says it by that name: the best part of the first page about it.
    const page = urls.map((u) => book.get(u)).find((p) => p && isAbout(p, label));
    const part = page && passagesFor(page.text, `${label} ${r.want.join(' ')}`, 500, 1);
    if (page && part && !stop.aborted && (!r.number || /\d/.test(part))) out.push({ row: r.row, url: page.url, lines: `    ${part.replace(/\s*\n\s*/g, ' | ')}` });
  };
  const over = new Promise<void>((done) => (stop.aborted ? done() : stop.addEventListener('abort', () => done(), { once: true })));
  const workers = Array.from({ length: o.atOnce ?? 6 }, async () => {
    for (let r = queue.shift(); r && !stop.aborted; r = queue.shift()) await one(r);
  });
  await Promise.race([Promise.all(workers), over]);
  // What still comes in after the time limit does not change the list any more.
  return [...out];
}

/** The one message with what was found for the rows that said "not found". */
export function foundMessage(answer: string, found: FoundRow[]): string {
  const lines = answer.split('\n');
  const one = found.length === 1;
  const these = one ? 'this row' : 'these rows';
  return `${one ? 'One row says' : `${found.length} rows say`} "not found", but these pages were read just now:\n${found.map((f) => `- ${lines.slice(f.row.from, f.row.to + 1).join('\n  ')}\n  ${f.url} says:\n${f.lines}`).join('\n')}\n\nWrite ${these} again now, only ${these}, in the same form with the same columns. Fill in what the lines above say, with the number and year exactly as they stand there, and that page as the link of the row. It must be about the whole thing itself (not a city, a part or another year). What the lines do not say stays "not found". Nothing else, no explanation.`;
}

// ---- R288: the text around a table says the same as the table --------------------------------------------------------------

const isYear = (n: Num) => /^(?:19|20)\d{2}$/.test(n.s) && !n.scaled;
const NOT = /\b(?:not|no|none|never|except|without|unless|niet|geen|nooit|behalve|zonder)\b|n't\b/i;
const EVERY = /\b(?:all|every|each|both|alle|elke?|iedere?|allemaal)\b/i;
const CHECKED = /\b(?:verified|validated|confirmed|(?:double-|cross-)?checked|geverifieerd|gecontroleerd|nagekeken|bevestigd)\b|\b(?:are|were|was|is|been|zijn|werden)\s+(?:all\s+|allemaal\s+)?(?:found|gevonden|complete|compleet)\b/i;

/**
 * The text around a table without what the table itself does not say: "Most recent data (2026): …, Belgium" while the row of
 * Belgium says "not found", and "all links have been verified" with rows that are not. `out` = what was taken out.
 */
export function claimsAsTable(answer: string, book: PageBook, free = ''): { answer: string; out: string[] } {
  const rows = rowsOf(answer).filter((r) => r.table);
  const out: string[] = [];
  if (rows.length < ROWS_MIN) return { answer, out };
  const info = rows.map((r) => ({ r, key: flat(r.label), nums: r.cells.flatMap((c) => (UNKNOWN.test(c) ? [] : claimed(words(c)))) })).filter((x) => x.key.length >= 2);
  type Info = (typeof info)[number];
  const agrees = (x: Info, n: Num) => x.nums.some((y) => stands(n, y) || stands(y, n));
  const inTable = (n: Num) => info.some((x) => agrees(x, n));
  const withYear = info.filter((x) => x.nums.some(isYear)).length * 2 >= info.length;
  const heads = contentWords([...new Set(rows.flatMap((r) => r.head))].join(' ')).filter((h) => h.length > 3);
  let sure: boolean | undefined;
  const allSure = () => (sure ??= !rows.some(unknowns) && !/\((?:not confirmed|niet bevestigd)\)/.test(answer) && !badRows(answer, book, free).length && rows.every((r) => r.links.length > 0 && r.links.every((u) => book.get(u))));

  /** The rows a piece of text names. */
  const named = (t: string): Info[] => {
    const f = ` ${flat(t)} `;
    const hit = info.filter((x) => f.includes(` ${x.key} `));
    return hit.filter((x) => !hit.some((y) => y.key.length > x.key.length && ` ${y.key} `.includes(` ${x.key} `)));
  };
  const numsOf = (t: string, labels: Info[]) => claimed(labels.reduce((s, x) => s.replace(x.r.label, ' '), words(plain(t))));
  /** The text gives this number for this row, and the row says something else. */
  const against = (x: Info, n: Num, whole: string): boolean => {
    if (agrees(x, n)) return false;
    const about = heads.some((h) => whole.toLowerCase().includes(h));
    if (isYear(n)) return withYear && (inTable(n) || about);
    if (!x.nums.length) return inTable(n);
    // A version ("5.3.1") against a version, a number against one of the same size.
    if (Number.isNaN(n.v)) return x.nums.some((y) => Number.isNaN(y.v)) && (inTable(n) || about);
    return about && n.v > 100 && x.nums.some((y) => !isYear(y) && y.v > 0 && n.v / y.v > 0.4 && n.v / y.v < 2.5);
  };
  /** The named rows a sentence is wrong about. */
  const wrongIn = (s: string, lead?: Num): Info[] => {
    const labels = NOT.test(s) ? [] : named(s);
    if (!labels.length) return [];
    const nums = numsOf(s, labels);
    const single = lead && !nums.length ? lead : nums.length && nums.every((n) => sameNumber(n, nums[0])) ? nums[0] : undefined;
    if (single) return labels.filter((x) => (labels.length === 1 || inTable(single)) && against(x, single, s));
    // More numbers: each belongs to the name it stands with.
    return s.split(/;|,(?!\d{3}(?!\d))|\b(?:and|en|while|terwijl)\b/i).flatMap((part) => {
      const l = named(part);
      return l.length === 1 ? l.filter((x) => numsOf(part, l).some((n) => against(x, n, s))) : [];
    });
  };

  const lines = answer.split('\n');
  const gone = new Set<number>();
  let fence = false;
  let lead: Num | undefined;
  lines.forEach((l, i) => {
    if (/^\s*(?:```|~~~)/.test(l)) fence = !fence;
    if (fence || isRow(l) || !l.trim()) return;
    const item = ITEM.test(l);
    if (!item) {
      // "Most recent data (2026):" with the names as a list under it.
      const n = /:\W*$/.test(l) && !named(l).length ? claimed(words(plain(l))) : [];
      lead = n.length === 1 ? n[0] : undefined;
    }
    const parts = l.split(/(?<=[.!?])\s+(?=[\p{Lu}\d*_[("])/u);
    const kept = parts.flatMap((s): string[] => {
      const said = plain(s);
      if (CHECKED.test(s) && !NOT.test(s) && (EVERY.test(s) || /^\P{L}*(?:\p{L}+ ){0,2}(?:verified|validated|geverifieerd)(?!\p{L})/iu.test(said)) && !allSure()) {
        out.push(said);
        return [];
      }
      const wrong = wrongIn(s, item ? lead : undefined);
      if (!wrong.length) return [s];
      // "Data (2026): A, B, C": only the names that are wrong go out.
      const list = /^([^:]*:\W*?\s)([^:]+?)([.\s*_]*)$/.exec(s);
      const names = list?.[2].split(/\s*,\s*(?:(?:and|en)\s+)?|\s+(?:and|en|&)\s+/).map((x) => x.trim()).filter(Boolean) ?? [];
      const right = names.filter((x) => !wrong.some((w) => w.key === flat(x)));
      if (list && right.length && right.length < names.length && !named(list[1]).length && names.every((x) => info.some((y) => y.key === flat(x)))) {
        out.push(`${plain(list[1])} ${wrong.map((w) => w.r.label).join(', ')}`);
        return [`${list[1]}${right.join(', ')}${list[3]}`];
      }
      out.push(said);
      return [];
    });
    if (kept.length === parts.length && kept.every((k, n) => k === parts[n])) return;
    lines[i] = kept.join(' ');
    if (!lines[i].trim()) gone.add(i);
  });
  if (!out.length) return { answer, out };
  // A heading or "Notes:" with nothing left under it goes too.
  const empty = (i: number) => gone.has(i) || !lines[i].trim();
  for (const i of [...gone]) {
    let p = i - 1;
    while (p >= 0 && empty(p)) p--;
    let n = i + 1;
    while (n < lines.length && empty(n)) n++;
    if (p < 0 || isRow(lines[p]) || ITEM.test(lines[p])) continue;
    const next = lines[n];
    const head = (l: string) => /^\s*#{1,6}\s/.test(l);
    if (head(lines[p]) ? next === undefined || head(next) : /:\W*$/.test(lines[p]) && (next === undefined || !(ITEM.test(next) || isRow(next)))) gone.add(p);
  }
  return { answer: lines.filter((_, i) => !gone.has(i)).join('\n').replace(/\n{3,}/g, '\n\n').trim(), out };
}

/** The rows without "~3 months ago": the month and year, counted from the date of the page the row names, else from today. */
export function datesInRows(answer: string, book: PageBook, dutch: boolean, now = new Date()): string {
  const lines = answer.split('\n');
  for (const r of rowsOf(answer)) {
    const page = r.links.map((u) => book.get(u)).find((p) => !!p);
    const from = (page && pageDate(page.text, now)) ?? now;
    for (let i = r.from; i <= r.to; i++) lines[i] = undoAgo(lines[i], from, dutch);
  }
  return lines.join('\n');
}
