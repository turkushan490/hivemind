// R278: a table (or list) with one row per item, held against the page each row names. "Spain ~47.7 million, 2026 Q2" came
// from the model's own memory although all 15 pages had been opened: long results had been shortened before it wrote.
// Code alone does this: the whole texts of the pages are kept for the turn, every number of a row must stand on its page,
// and a row that fails goes back with the lines of that page that hold what was asked.
import { allNumbers, numbersOf, sameNumber, type Num } from './factCheck.js';
import { contentWords } from './searchRead.js';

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
}
const PAGE_MAX = 200_000;
const PAGES_MAX = 80;

/** The texts of the pages of one turn, whole, whatever is shortened in the conversation. */
export class PageBook {
  private pages = new Map<string, KeptPage & { nums?: Num[] }>();
  add(p: KeptPage): void {
    const key = bare(p.url);
    const old = this.pages.get(key);
    if (!p.text.trim() || (!old && this.pages.size >= PAGES_MAX) || old?.text.includes(p.text)) return;
    const text = !old || p.text.includes(old.text) ? p.text : `${old.text}\n${p.text}`;
    this.pages.set(key, { url: old?.url ?? p.url, title: old?.title || p.title, text: text.slice(0, PAGE_MAX) });
  }
  /** What a tool gave: its whole pages, or the parts of its text that stand under an address. */
  addResult(r: { text: string; link?: string; pages?: KeptPage[] }): void {
    if (r.pages?.length) {
      for (const p of r.pages) this.add(p);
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
  /** The page whose title is this item ("Spain - Wikipedia"). */
  about(label: string): KeptPage | undefined {
    const l = flat(label);
    if (l.length < 3) return undefined;
    return [...this.pages.values()].filter((p) => ` ${flat(p.title)} `.includes(` ${l} `)).sort((a, b) => a.title.length - b.title.length)[0];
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
  const inTable = all.filter((r) => r.row.table);
  const rows = inTable.length >= ROWS_MIN ? inTable : all;
  if (rows.length < ROWS_MIN) return [];
  // A table without sources is held against the page about each item, when there is one.
  const sourced = rows.filter((r) => r.row.links.length).length * 2 >= rows.length;
  return rows.flatMap(({ row, cells }): BadRow[] => {
    const own = row.links.map((u) => book.get(u)).filter((p): p is KeptPage => !!p);
    const pages = own.length ? own : [book.about(row.label)].filter((p): p is KeptPage => !!p);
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
      const to = right ?? lines.find((k) => nums[k].length) ?? i;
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

/** The answer with the rows that were written again put in their places; undefined when none of them fits. */
export function putRows(answer: string, reply: string): string | undefined {
  const old = rowsOf(answer);
  const fresh = rowsOf(reply);
  const replyLines = reply.split('\n');
  const lines = answer.split('\n');
  const put: { row: Row; text: string }[] = [];
  for (const r of fresh) {
    const row = old.find((o) => flat(o.label) === flat(r.label) && o.table === r.table && (!r.table || o.cells.length === r.cells.length));
    if (row && !put.some((p) => p.row === row)) put.push({ row, text: replyLines.slice(r.from, r.to + 1).join('\n') });
  }
  // The whole answer was written again, in another form: that one stands.
  if (!put.length) return fresh.length >= Math.max(ROWS_MIN, old.length) ? reply : undefined;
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
