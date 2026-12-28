// R259: a web search that also READS. The small model got eight links with a line each, then guessed an address of its own
// (404) or asked the user whether it should look further. Now the best pages are read at once, side by side, and the parts
// about the question come with the results.
import { boxFor, pageText } from '../services/pageText.js';
import { publicUrl } from './moreTools.js';

export interface Hit {
  title: string;
  url: string;
  snippet?: string;
}

const STOP = new Set('the and for with what who which when where how many much does did was were are has have that this from about give source sources find look tell een het van voor wat wie welke hoeveel is zijn met door over naar waar wanneer'.split(' '));
const MEASURED = /\b(?:sizes?|dimensions?|measure\w*|thick\w*|width|height|length|weight?|weigh\w*|specs?|specifications?|mm|cm|kg|price|cost|afmeting\w*|maten|dikte|breedte|hoogte|gewicht|prijs)\b/i;
/** The words of a text that say what it is about, without their endings. */
export const contentWords = (t: string) => [...new Set((t.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []).filter((w) => !STOP.has(w)).map((w) => (w.length > 5 ? w.replace(/(?:ings?|ers?|s|en)$/, '') : w)))];

const words = contentWords;

/** The parts of a page that hold most of the question's words (rare words count more), in page order. */
export function passagesFor(text: string, query: string, max = 900, parts = 2): string {
  const flat = text.replace(/\n{2,}/g, '\n').trim();
  if (flat.length <= max * parts) return flat;
  const size = max;
  const step = Math.round(max / 2);
  const low = flat.toLowerCase();
  const windows: { from: number; score: number }[] = [];
  const count = Math.max(1, Math.ceil((flat.length - size) / step) + 1);
  const ws = words(query);
  const measured = MEASURED.test(query);
  const inWindow = Array.from({ length: Math.min(count, 1500) }, (_, i) => low.slice(i * step, i * step + size));
  const weight = new Map(ws.map((w) => [w, Math.log(1 + inWindow.length / (1 + inWindow.filter((t) => t.includes(w)).length))]));
  inWindow.forEach((t, i) => {
    let score = 0;
    for (const w of ws) if (t.includes(w)) score += weight.get(w)!;
    // An answer is mostly a name with a number; a question about sizes, weights or prices wants numbers with a unit.
    score *= 1 + Math.min(0.3, (t.match(/\d+/g) ?? []).length / 40);
    if (measured) score *= 1 + Math.min(1, new Set(t.match(/\d\s*(?:mm|cm|m|kg|g|in|kw|hp|gb|tb|mah)\b|[€$£]\s*\d/g) ?? []).size / 12);
    windows.push({ from: i * step, score });
  });
  const best: { from: number }[] = [];
  for (const w of windows.sort((a, b) => b.score - a.score)) {
    if (best.length >= parts || w.score <= 0) break;
    if (!best.some((b) => Math.abs(b.from - w.from) < size)) best.push(w);
  }
  return best.sort((a, b) => a.from - b.from).map((b) => flat.slice(b.from, b.from + Math.round(size * 1.35)).replace(/^\S*\s/, '').replace(/\s\S*$/, '')).join('\n…\n');
}

const READ_MS = 6000;
interface PageRead {
  url: string;
  title: string;
  text: string;
  /** R276: the info box the text starts with. */
  box?: string;
  links?: { url: string; label: string }[];
}

/** What a page says about the question: the rows of its info box, then the best parts of the running text. */
const partOf = (p: PageRead, query: string, max?: number, box = 900) =>
  p.box ? `${boxFor(p.box, query, box)}\n${passagesFor(p.text.slice(p.box.length).trim(), query, max)}` : passagesFor(p.text, query, max);

/** The links of a page to other pages of the same site, with their words. */
function siteLinks(html: string, at: string): { url: string; label: string }[] {
  const out = new Map<string, string>();
  for (const m of html.matchAll(/<a\b[^>]*?href=["']([^"'#]+)["'][^>]*>([\s\S]{0,400}?)<\/a>/gi)) {
    try {
      const u = new URL(m[1].replace(/&amp;/g, '&'), at);
      u.hash = '';
      const label = m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      if (u.host !== new URL(at).host || !/^https?:$/.test(u.protocol) || /\.(?:zip|jpe?g|png|webp|svg|mp4)$/i.test(u.pathname) || u.toString() === at || out.has(u.toString())) continue;
      out.set(u.toString(), label);
    } catch {
      /* not an address */
    }
    if (out.size >= 400) break;
  }
  return [...out].map(([url, label]) => ({ url, label }));
}

/**
 * R263: one click further, like a person: the maker's front page was found, the product page with the sizes is behind a
 * link. The link that names the most of the question's words (at least two, more than the page's own title and address).
 */
export function nextClicks(pages: PageRead[], query: string, seen: string[], most = 2): string[] {
  const ws = words(query);
  const hits = (t: string) => ws.filter((w) => t.toLowerCase().includes(w)).length;
  const found: { url: string; n: number; extra: number }[] = [];
  for (const p of pages) {
    let best: (typeof found)[number] | undefined;
    // An encyclopedia page is the page itself; its links go everywhere.
    if (!p.links?.length || /(?:^|\.)wikipedia\.org$/.test(new URL(p.url).host)) continue;
    const own = hits(`${p.title} ${p.url}`);
    for (const l of p.links) {
      if (seen.includes(l.url) || /\.pdf$/i.test(l.url)) continue;
      const last = decodeURIComponent(new URL(l.url).pathname.replace(/%(?![0-9a-f]{2})/gi, '')).split('/').filter(Boolean).at(-1) ?? '';
      const t = `${l.label} ${last}`;
      const n = hits(t);
      if (n < 2 || n <= own) continue;
      const extra = (t.match(/[\p{L}\p{N}]+/gu) ?? []).length;
      if (!best || n > best.n || (n === best.n && extra < best.extra)) best = { url: l.url, n, extra };
    }
    if (best && !found.some((f) => f.url === best!.url)) found.push(best);
  }
  return found.sort((a, b) => b.n - a.n || a.extra - b.extra).slice(0, most).map((f) => f.url);
}

/** R263: a PDF on the web (the maker's data sheet has the real sizes), at most 15 MB. */
export async function readPdf(res: Response, url: string): Promise<PageRead> {
  if (Number(res.headers.get('content-length') ?? 0) > 15_000_000) throw new Error('this PDF is too big to read (over 15 MB)');
  const data = Buffer.from(await res.arrayBuffer());
  if (data.length > 15_000_000) throw new Error('this PDF is too big to read (over 15 MB)');
  const { docText } = await import('../services/docText.js');
  return { url, title: `${decodeURIComponent(new URL(url).pathname.split('/').at(-1) ?? '').replace(/%/g, '')} (PDF)`, text: await docText('page.pdf', data, 60_000) };
}

/** The data sheet a product page links to. */
const SHEET_LINK = /(?:data|product|spec\w*|technical|tech|technisch\w*)[\s_-]*(?:sheet|blatt|datenblatt|blad|drawing|tekening|fiche)|datasheet|datenbla|specification/i;

/** One page as text, or undefined (refused, too slow, no text): a search never fails on a page. */
async function read(raw: string, signal: AbortSignal): Promise<PageRead | undefined> {
  try {
    const sig = AbortSignal.any([signal, AbortSignal.timeout(READ_MS)]);
    let url = await publicUrl(raw);
    for (let hop = 0; hop < 4; hop++) {
      const res = await fetch(url, { signal: sig, redirect: 'manual', headers: { 'user-agent': 'Mozilla/5.0 (HiveMind page reader)', accept: 'text/html,text/plain,*/*' } });
      const to = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && to) {
        // Checked again at every step: a public page may not send us into the home network.
        url = await publicUrl(new URL(to, url).toString());
        continue;
      }
      if (res.ok && (/\/pdf/i.test(res.headers.get('content-type') ?? '') || /\.pdf$/i.test(url.pathname))) return await readPdf(res, url.toString());
      if (!res.ok || !/text|html/i.test(res.headers.get('content-type') ?? 'text')) return undefined;
      const html = (await res.text()).slice(0, 3_000_000);
      const { title, text, box } = pageText(html);
      return text.length > 200 ? { url: url.toString(), title, text, ...(box && { box }), links: siteLinks(html, url.toString()) } : undefined;
    }
  } catch {
    /* the other pages */
  }
  return undefined;
}

/** The first pages that can be read (of the best six), with what they say about the query. */
export async function readBest(query: string, hits: Hit[], signal: AbortSignal, want = 3, reader: (url: string, signal: AbortSignal) => Promise<PageRead | undefined> = read): Promise<string> {
  const got: (PageRead | undefined)[] = await Promise.all(hits.slice(0, 6).map((h) => reader(h.url, signal)));
  const clicks = nextClicks(got.filter((p): p is PageRead => !!p), query, hits.map((h) => h.url));
  const deeper = await Promise.all(clicks.map((u) => reader(u, signal)));
  const said = (p: { part: string }) => words(query).filter((w) => p.part.toLowerCase().includes(w)).length;
  const parts = (ps: (PageRead | undefined)[], max?: number) => ps.filter((p): p is PageRead => !!p).map((p) => ({ ...p, part: partOf(p, query, max) }));
  // A question about sizes: the data sheet behind the product page has the drawing.
  const pdfs = MEASURED.test(query) ? [...deeper, ...got].flatMap((p) => (p?.links ?? []).filter((l) => /\.pdf$/i.test(l.url) && SHEET_LINK.test(`${l.label} ${l.url}`))) : [];
  const pdf = pdfs.length ? await reader(pdfs[0].url, signal) : undefined;
  // The pages behind a link first (they are about exactly this), then the ones that hold most of the words.
  return [...parts([pdf], 2200), ...parts(deeper, 1500), ...parts(got).sort((a, b) => said(b) - said(a)).slice(0, want)]
    .slice(0, want + (pdf ? 1 : 0) + (deeper.length ? 1 : 0))
    .map((p) => `## ${p.title || p.url}\n${p.url}\n${p.part}`)
    .join('\n\n');
}

/**
 * R284: the Wikipedia articles in what was read, the one with the most sizes in it first; one without any is left out. "EPAL"
 * is a pallet and a privacy language: the Dutch, German and French articles were then about the language.
 */
export function wikiWithSizes(said: string): string[] {
  const at = [...said.matchAll(/https:\/\/[a-z]{2,3}\.wikipedia\.org\/wiki\/[^\s)>\]"]+/g)];
  const score = new Map<string, number>();
  for (const [n, m] of at.entries()) {
    const part = said.slice(m.index + m[0].length, Math.min(at[n + 1]?.index ?? said.length, m.index + 8000));
    score.set(m[0], (score.get(m[0]) ?? 0) + (part.match(/\d\s?(?:mm|cm|m|in|inch(?:es)?)\b|\d\s?[x×]\s?\d/g)?.length ?? 0));
  }
  return [...score].filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]).map(([u]) => u);
}

/**
 * R264: the same Wikipedia article in other languages. How a thing is put together often stands in only one of them (the
 * Dutch page on the Euro pallet: "five top boards, three bottom boards, three cross boards").
 */
export async function otherLanguages(urls: string[], query: string, signal: AbortSignal, langs = ['nl', 'de', 'fr']): Promise<string> {
  const m = urls.map((u) => /^https:\/\/([a-z]{2,3})\.wikipedia\.org\/wiki\/([^?#]+)$/.exec(u)).find((x) => !!x);
  if (!m) return '';
  try {
    const api = `https://${m[1]}.wikipedia.org/w/api.php?action=query&prop=langlinks&lllimit=500&llprop=url&redirects=1&format=json&titles=${m[2]}`;
    const ask = () => fetch(api, { signal: AbortSignal.any([signal, AbortSignal.timeout(READ_MS)]), headers: { 'user-agent': 'HiveMind (self-hosted page reader)' } });
    let res = await ask();
    if (res.status === 429 || res.status >= 500) {
      // Wikipedia asks for a pause after a few quick calls: one pause, one more try.
      await new Promise((r) => setTimeout(r, Math.min(8, Number(res.headers.get('retry-after')) || 2) * 1000));
      res = await ask();
    }
    if (!res.ok) return '';
    const j = (await res.json()) as { query?: { pages?: Record<string, { langlinks?: { lang: string; url: string }[] }> } };
    const links = Object.values(j.query?.pages ?? {})[0]?.langlinks ?? [];
    const pages = await Promise.all(links.filter((l) => langs.includes(l.lang)).map((l) => read(l.url, signal)));
    return pages.filter((p): p is PageRead => !!p).map((p) => `## ${p.title}\n${p.url}\n${partOf(p, query, 1300, 500)}`).join('\n\n');
  } catch {
    return '';
  }
}

// The addresses the last search of a chat found: named when a guessed address does not exist.
const lastHits = new Map<string, string[]>();
export function rememberHits(chatId: string, urls: string[]): void {
  lastHits.delete(chatId);
  lastHits.set(chatId, urls.slice(0, 6));
  if (lastHits.size > 200) lastHits.delete(lastHits.keys().next().value!);
}
export const foundPages = (chatId?: string): string => {
  const u = (chatId && lastHits.get(chatId)) || [];
  return u.length ? ` Your last search found these real pages: ${u.join(' , ')}` : '';
};
