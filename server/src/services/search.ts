import { boxFor, pageText, partsWith } from './pageText.js';
import type { SearchSettings, SearchSource } from '@hivemind/shared';
import { decrypt, encrypt } from '../crypto.js';
import { getSetting, setSetting } from '../db/index.js';
import { checkUrl, readCapped } from './net.js';

export interface SearchResult {
  title: string;
  url: string;
  text: string;
}

interface StoredSearch {
  source: SearchSource;
  wikiLang: string;
  searxngUrl?: string;
  braveKey?: string;
  tavilyKey?: string;
}

const KEY = 'search';

function load(): StoredSearch {
  try {
    return { source: 'wikipedia', wikiLang: 'en', ...JSON.parse(getSetting(KEY) ?? '{}') };
  } catch {
    return { source: 'wikipedia', wikiLang: 'en' };
  }
}

export function searchSettings(): SearchSettings {
  const s = load();
  return { source: s.source, wikiLang: s.wikiLang, searxngUrl: s.searxngUrl, hasBraveKey: !!s.braveKey, hasTavilyKey: !!s.tavilyKey };
}

/** Keys arrive in plain text and are stored encrypted; an empty string removes a key, undefined keeps it. */
export function saveSearchSettings(patch: Partial<SearchSettings> & { braveKey?: string; tavilyKey?: string }) {
  const s = load();
  const next: StoredSearch = {
    source: patch.source ?? s.source,
    wikiLang: (patch.wikiLang ?? s.wikiLang).trim() || 'en',
    searxngUrl: patch.searxngUrl !== undefined ? patch.searxngUrl.trim() || undefined : s.searxngUrl,
    braveKey: patch.braveKey !== undefined ? (patch.braveKey ? encrypt(patch.braveKey.trim()) : undefined) : s.braveKey,
    tavilyKey: patch.tavilyKey !== undefined ? (patch.tavilyKey ? encrypt(patch.tavilyKey.trim()) : undefined) : s.tavilyKey,
  };
  setSetting(KEY, JSON.stringify(next));
}

/** Numeric entities (&#39; &#x27;) and the common named ones. */
const entities = (s: string) =>
  s
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n: string) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');

const strip = (html: string) => entities(html.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();

async function json(url: string, init?: RequestInit, ms = 20_000) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(ms), headers: { accept: 'application/json', 'user-agent': 'HiveMind (+https://github.com/turkushan490/hivemind)', ...init?.headers } });
  if (!res.ok) throw new Error(`Search answered HTTP ${res.status}`);
  return res.json() as Promise<any>;
}

interface WikiPage {
  title: string;
  extract?: string;
  description?: string;
  fullurl: string;
  index?: number;
  missing?: unknown;
  pageprops?: { disambiguation?: unknown };
}
const WIKI_MS = 4000;

const wikiApi = (lang: string, params: Record<string, string>, ms?: number) =>
  json(`https://${encodeURIComponent(lang)}.wikipedia.org/w/api.php?${new URLSearchParams({ format: 'json', ...params })}`, undefined, ms);
const PAGE_PROPS = { action: 'query', redirects: '1', prop: 'extracts|info|pageprops|description', ppprop: 'disambiguation', exintro: '1', explaintext: '1', exchars: '900', exlimit: 'max', inprop: 'url' };

const hasCapital = (w: string) => /\p{Lu}/u.test(w);
/** A title without the part in brackets: "Blender (software)" is about "blender". */
const bareTitle = (t: string) => t.replace(/\s*\([^)]*\)\s*$/, '').toLowerCase();

/**
 * R276: what the subject of a query may be called, longest first: the words it begins with (dropped one by one from the
 * end), and the names further on ("newest version of OBS Studio").
 */
export function titleGuesses(q: string): { begins: string[]; names: string[] } {
  const ws = q.replace(/\b(?:site|intitle|OR|AND):\S*/g, ' ').replace(/["“”„?!,;:|#<>[\]{}_]+/g, ' ').split(/\s+/).filter(Boolean).slice(0, 16);
  const small = (w: string) => SMALL.has(w.toLowerCase());
  const from = ws.findIndex((w) => !small(w));
  if (from < 0) return { begins: [], names: [] };
  const begins: string[] = [];
  // With the small words in front too: "The Hague".
  for (const at of from && from <= 2 ? [0, from] : [from])
    for (let n = Math.min(6, ws.length - at); n > 0; n--) {
      const part = ws.slice(at, at + n);
      if (!small(part[n - 1]) && !part.every((w) => /^\d+$/.test(w))) begins.push(part.join(' '));
    }
  const names: string[] = [];
  for (let i = from + 1; i < ws.length; i++) {
    if (!hasCapital(ws[i]) || small(ws[i])) continue;
    let to = i + 1;
    while (to < ws.length && (hasCapital(ws[to]) || /^\d/.test(ws[to]))) to++;
    const start = i > 0 && ws[i - 1] === 'The' ? i - 1 : i;
    names.push(ws.slice(start, to).join(' '));
    // "iPhone 16" is a name, "Utrecht 2026" is a name and a year.
    if (to - i > 1 && /^\d/.test(ws[to - 1])) names.push(ws.slice(start, to - 1).join(' '));
    i = to;
  }
  return { begins: [...new Set(begins)].sort((a, b) => b.split(' ').length - a.split(' ').length), names: [...new Set(names)].filter((n) => !begins.includes(n)).slice(0, 4) };
}

const stem = (w: string) => w.toLowerCase().slice(0, 6);
const longWords = (t: string) => [...new Set((t.match(/[\p{L}\p{N}]{4,}/gu) ?? []).map(stem))];

/** How well a page with the right name fits the rest of the query and what the ordinary search found. */
function fits(p: WikiPage, phrase: string, q: string, around: string): number {
  const about = `${p.title} ${p.description ?? ''} ${p.extract ?? ''}`.toLowerCase();
  const name = longWords(phrase);
  const asked = longWords(q).filter((w) => !name.includes(w) && about.includes(w)).length;
  const own = longWords(`${/\(([^)]*)\)\s*$/.exec(p.title)?.[1] ?? ''} ${p.description ?? ''}`).filter((w) => !name.includes(w));
  return asked + (own.length ? (2 * own.filter((w) => around.includes(w)).length) / own.length : 0);
}

/** The pages whose titles begin with these words. */
async function wikiPrefix(text: string, lang: string): Promise<WikiPage[]> {
  const data = await wikiApi(lang, { ...PAGE_PROPS, generator: 'prefixsearch', gpssearch: text, gpslimit: '10' }, WIKI_MS);
  return (Object.values(data.query?.pages ?? {}) as WikiPage[]).sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
}

/**
 * R276: the page ABOUT the subject. Wikipedia's search looks for all the words anywhere, so "OBS Studio latest version
 * release date" gave a singer and a song. At most three requests: the titles, other pages of the same name, the info box.
 */
async function wikiSubject(q: string, lang: string, ordinary: Promise<SearchResult[]>): Promise<SearchResult[]> {
  const { begins, names } = titleGuesses(q);
  // Titles are exact about capitals after the first letter.
  const spelled = (t: string) => [...new Set([t, t.replace(/(^|\s)\p{Ll}/gu, (x) => x.toUpperCase()), ...(!t.includes(' ') && t.length <= 5 ? [t.toUpperCase()] : [])])];
  const ask = [...new Set([...begins, ...names].flatMap(spelled))].slice(0, 40);
  if (!ask.length) return [];
  const data = await wikiApi(lang, { ...PAGE_PROPS, titles: ask.join('|') }, WIKI_MS);
  const moved = new Map<string, string>([...(data.query?.normalized ?? []), ...(data.query?.redirects ?? [])].map((r: { from: string; to: string }) => [r.from, r.to]));
  const pages = (Object.values(data.query?.pages ?? {}) as WikiPage[]).filter((p) => p.missing === undefined && p.fullurl);
  const pageOf = (phrase: string): WikiPage | undefined => {
    for (let t of spelled(phrase)) {
      for (let hop = 0; hop < 3 && moved.has(t); hop++) t = moved.get(t)!;
      const p = pages.find((x) => x.title === t);
      if (p) return p;
    }
    return undefined;
  };
  const first = (list: string[]) => {
    for (const phrase of list) {
      const page = pageOf(phrase);
      if (page) return { phrase, page };
    }
    return undefined;
  };
  const begin = first(begins);
  const name = first(names);
  // "tall is the Eiffel Tower": a name says more than an ordinary word in front.
  const order = [begin, name].filter((x) => !!x);
  if (begin && name && !hasCapital(begin.phrase)) order.reverse();
  let top = order[0];
  if (!top) {
    // Other capitals ("vlc media player", "obs studio"): the titles that begin with the first two words.
    const start = begins.find((b) => b.split(' ').length === 2) ?? begins[0];
    if (!start) return [];
    const near = await wikiPrefix(start, lang);
    const phrase = begins.find((b) => near.some((p) => bareTitle(p.title) === b.toLowerCase()));
    const page = phrase && near.find((p) => bareTitle(p.title) === phrase.toLowerCase() && p.pageprops?.disambiguation === undefined);
    if (!page) return [];
    top = { phrase, page };
  } else {
    const list = top.page.pageprops?.disambiguation !== undefined;
    if (list || !top.phrase.includes(' ')) {
      // One word is often the name of several things: the one that fits the rest of the question.
      const phrase = top.phrase;
      const own = top.page;
      const [near, found] = await Promise.all([wikiPrefix(`${phrase} (`, lang).catch(() => []), ordinary.catch(() => [])]);
      const around = found.map((r) => `${r.title} ${r.text}`).join(' ').toLowerCase();
      const others = near.filter((p) => bareTitle(p.title) === phrase.toLowerCase() && p.title !== own.title && p.pageprops?.disambiguation === undefined);
      let page = list ? undefined : own;
      // The page that has the plain name is what most people mean: another one must fit clearly better.
      let best = page ? fits(own, phrase, q, around) + 1 : -1;
      for (const p of others) {
        const s = fits(p, phrase, q, around);
        if (s > best) {
          page = p;
          best = s;
        }
      }
      if (page) top = { phrase, page };
      else {
        const hit = found.find((r) => covers({ ...r, text: '', url: '' }, [phrase]) === 1);
        return hit ? [hit] : [];
      }
    }
  }
  const chosen = top.page;
  const box = await wikiApi(lang, { action: 'parse', page: chosen.title, prop: 'text', section: '0', disablelimitreport: '1' }, WIKI_MS).then(
    (d) => pageText(String(d.parse?.text?.['*'] ?? d.parse?.text ?? '')).box,
    () => '',
  );
  const out = [chosen, ...order.map((o) => o.page).filter((p) => p !== top.page && p.pageprops?.disambiguation === undefined && order[0].page !== p)];
  return out.map((p) => ({ title: p.title, url: p.fullurl, text: `${p === chosen && box ? `${boxFor(box, q, 700)}\n` : ''}${(p.extract ?? '').trim()}` }));
}

/**
 * Free and keyless: Wikipedia's own API, with the intro of each article. The page whose title is the subject of the query
 * comes first (R276), then what its search finds.
 */
async function wikipedia(q: string, count: number, lang: string): Promise<SearchResult[]> {
  const ordinary = wikiSearch(q, count, lang);
  ordinary.catch(() => undefined); // it is awaited below, after the subject
  const subject = await wikiSubject(q, lang, ordinary).catch(() => []);
  const found = await ordinary.catch((e: unknown) => {
    if (!subject.length) throw e;
    return [];
  });
  const rest = found.filter((r) => !subject.some((s) => s.url === r.url));
  return [...subject, ...aboutSubject(rest, q, Math.max(0, 2 - subject.length))].slice(0, count);
}

async function wikiSearch(q: string, count: number, lang: string): Promise<SearchResult[]> {
  const found = await wikipediaNow(q, count, lang);
  // R262: Wikipedia wants every word on the page, so a full question often finds nothing: then any of the words, best first.
  const ws = topicWords(q);
  if (found.length >= count || ws.length < 2) return found;
  const loose = await wikipediaNow(ws.slice(0, 12).join(' OR '), count, lang).catch(() => []);
  return [...found, ...loose.filter((x) => !found.some((f) => f.url === x.url))].slice(0, count);
}

async function wikipediaNow(q: string, count: number, lang: string): Promise<SearchResult[]> {
  const url = new URL(`https://${encodeURIComponent(lang)}.wikipedia.org/w/api.php`);
  for (const [k, v] of Object.entries({
    action: 'query',
    format: 'json',
    generator: 'search',
    gsrsearch: q,
    gsrlimit: String(count),
    prop: 'extracts|info',
    exintro: '1',
    explaintext: '1',
    exchars: '900',
    inprop: 'url',
  }))
    url.searchParams.set(k, v);
  const data = await json(url.toString()).catch(async (e: Error) => {
    // Several items at once: Wikipedia asks for a pause now and then. One pause, one more try.
    if (!/HTTP 429/.test(e.message)) throw e;
    await new Promise((r) => setTimeout(r, 2000));
    return json(url.toString());
  });
  const pages = Object.values(data.query?.pages ?? {}) as { title: string; extract?: string; fullurl: string; index: number }[];
  return pages.sort((a, b) => a.index - b.index).map((p) => ({ title: p.title, url: p.fullurl, text: (p.extract ?? '').trim() }));
}

const BROWSER_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

/**
 * Free and keyless: DuckDuckGo's HTML results (titles, links and snippets of the whole web). More than one page
 * (about 10 results each) is fetched through the page's own "Next" form, at most 4 pages.
 */
export async function duckduckgo(q: string, count: number, signal?: AbortSignal): Promise<SearchResult[]> {
  const key = `${count}|${q.trim().toLowerCase()}`;
  const had = recent.get(key);
  if (had && Date.now() - had.at < 15 * 60_000) return had.found;
  // R237: one search after another with a pause: 15 at once were refused, and the refused ones looked like "nothing found".
  const mine = line.then(async () => {
    signal?.throwIfAborted();
    let found: SearchResult[] | undefined;
    if (Date.now() > refusedUntil) {
      const pause = lastAsked + SPACING_MS - Date.now();
      if (pause > 0) await new Promise((r) => setTimeout(r, pause));
      lastAsked = Date.now();
      try {
        found = await duckduckgoNow(q, count);
      } catch {
        signal?.throwIfAborted(); // refused or not reachable: go on with the other search
        refusedUntil = Date.now() + 10 * 60_000; // it wants us to slow down: leave it alone for a while
      }
    }
    if (!found) {
      found = await bingBest(q, count, signal);
      if (!found.length) throw new SearchRefused();
    }
    found = aboutSubject(found, q);
    recent.set(key, { at: Date.now(), found });
    if (recent.size > 300) recent.delete(recent.keys().next().value!);
    return found;
  });
  line = mine.catch(() => undefined);
  return mine;
}

const SMALL = new Set('the of in to an on and for with what who which when where how many much does did was were are has have that this from about give source sources find look tell now right current exact exactly standard newest latest official specification specifications dimensions een het van voor wat wie welke hoeveel is zijn met door aan bij nu precies nieuwste'.split(' '));
/** The words of a query that say what it is about. */
export const topicWords = (q: string) => [...new Set((q.replace(/\b(?:site|OR|AND):?\S*/g, ' ').match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => w.length > 1 && !SMALL.has(w.toLowerCase())))];
/** How many of those words a result names (0..1). */
export function covers(r: SearchResult, ws: string[]): number {
  const t = `${r.title} ${decodeURIComponent(r.url.replace(/%(?![0-9a-f]{2})/gi, ''))} ${r.text}`.toLowerCase();
  return ws.length ? ws.filter((w) => t.includes(w.toLowerCase())).length / ws.length : 1;
}

/**
 * R276: results that have nothing to do with the subject (the Microsoft update catalog for a question on Krita). One that
 * names no word of the query is dropped, one that only names words around the subject ("version", "release") goes last.
 * Never fewer than `least` results are left.
 */
export function aboutSubject(results: SearchResult[], q: string, least = 2): SearchResult[] {
  const ws = topicWords(q);
  if (!ws.length || results.length <= least) return results;
  const names = ws.filter((w, i) => i > 0 && hasCapital(w));
  // No name further on: the first word, when at least half of the results are about it.
  const some = (r: SearchResult, list: string[]) => covers(r, list.map((w) => (w.length > 5 ? w.slice(0, Math.max(5, w.length - 2)) : w))) > 0;
  const subject = [ws[0], ...names];
  const known = names.length > 0 || results.filter((r) => some(r, subject)).length >= Math.max(2, results.length / 2);
  const good: SearchResult[] = [];
  const weak: SearchResult[] = [];
  const off: SearchResult[] = [];
  for (const r of results) (!some(r, ws) ? off : !known || some(r, subject) || covers(r, ws) >= 0.6 ? good : weak).push(r);
  const kept = [...good, ...weak];
  return kept.length >= least ? kept : [...kept, ...off.slice(0, least - kept.length)];
}

/**
 * R262: this feed mostly looks at the first word ("Euro pallet dimensions" gave the currency). When the results name less
 * than half of the words, it is asked again with other words first, and the results that name the most of them win.
 */
async function bingBest(q: string, count: number, signal?: AbortSignal): Promise<SearchResult[]> {
  const first = await bing(q, count, signal);
  const ws = topicWords(q);
  const good = (rs: SearchResult[]) => rs.slice(0, 5).filter((r) => covers(r, ws) >= 0.5).length;
  if (ws.length < 2 || good(first) >= 2) return first;
  const turned = [...new Set([[...ws.slice(1), ws[0]].slice(0, 6).join(' '), ws.slice(0, 3).join(' '), [...ws].sort((a, b) => b.length - a.length).slice(0, 3).join(' ')])].filter((x) => x !== q);
  const more = await Promise.all(turned.map((x) => bing(x, count, signal)));
  const all: SearchResult[] = [];
  for (const r of [first, ...more].flat()) if (!all.some((o) => o.url === r.url)) all.push(r);
  return all
    .map((r, i) => ({ r, i, c: covers(r, ws) }))
    .sort((a, b) => b.c - a.c || a.i - b.i)
    .map((x) => x.r)
    .slice(0, count);
}

/** Bing's own search feed (RSS): no key, made for programs. */
async function bing(q: string, count: number, signal?: AbortSignal): Promise<SearchResult[]> {
  try {
    const stop = AbortSignal.timeout(12_000);
    const res = await fetch(`https://www.bing.com/search?q=${encodeURIComponent(q)}&format=rss&count=${Math.min(count, 30)}`, { headers: { 'user-agent': 'Mozilla/5.0 (HiveMind)' }, signal: signal ? AbortSignal.any([signal, stop]) : stop });
    return res.ok ? parseFeed(await res.text()).slice(0, count) : [];
  } catch {
    signal?.throwIfAborted();
    return [];
  }
}

export function parseFeed(xml: string): SearchResult[] {
  const part = (x: string, t: string) => strip((new RegExp(`<${t}>([\\s\\S]*?)</${t}>`).exec(x)?.[1] ?? '').replace(/<!\[CDATA\[|\]\]>/g, ''));
  return (xml.match(/<item>[\s\S]*?<\/item>/g) ?? []).map((x) => ({ title: part(x, 'title'), url: part(x, 'link'), text: part(x, 'description') })).filter((r) => /^https?:/.test(r.url));
}

/** The search site wants us to slow down (not the same as "nothing found"). */
export class SearchRefused extends Error {
  constructor() {
    super('The search sites refused because of too many searches; wait a moment and try again');
  }
}
const SPACING_MS = process.env.VITEST ? 0 : 1300;
const recent = new Map<string, { at: number; found: SearchResult[] }>();
let line: Promise<unknown> = Promise.resolve();
let lastAsked = 0;
let refusedUntil = 0;

async function duckduckgoNow(q: string, count: number): Promise<SearchResult[]> {
  const out: SearchResult[] = [];
  let form: URLSearchParams | undefined = new URLSearchParams({ q, kl: 'wt-wt' });
  for (let page = 0; form && page < 4 && out.length < count; page++) {
    const res = await fetch('https://html.duckduckgo.com/html/', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': BROWSER_UA, accept: 'text/html' },
      body: form.toString(),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) {
      if (out.length) break;
      throw new SearchRefused(); // 403/429/5xx: the other search takes over
    }
    const html = await res.text();
    if (!out.length && (res.status === 202 || /anomaly-modal|anomaly\.js/i.test(html))) throw new SearchRefused();
    for (const r of parseDuckDuckGo(html)) if (!out.some((o) => o.url === r.url)) out.push(r);
    form = nextPageForm(html);
  }
  return out.slice(0, count);
}

/** The fields of DuckDuckGo's "Next" form (the next page needs its offset and token), or undefined on the last page. */
export function nextPageForm(html: string): URLSearchParams | undefined {
  for (const m of html.matchAll(/<form[^>]*>([\s\S]*?)<\/form>/g)) {
    if (!/value="Next"/i.test(m[1])) continue;
    const params = new URLSearchParams();
    for (const i of m[1].matchAll(/<input[^>]*name="([^"]+)"[^>]*value="([^"]*)"/g)) params.set(i[1], entities(i[2]));
    if (params.get('q') && params.get('s')) return params;
  }
}

/** The results in DuckDuckGo's HTML page; its links go through /l/?uddg=<the real link>. */
export function parseDuckDuckGo(html: string): SearchResult[] {
  const out: SearchResult[] = [];
  for (const block of html.split(/<div[^>]+class="[^"]*\bresult\b[^"]*"/).slice(1)) {
    const a = block.match(/<a[^>]+class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
    if (!a) continue;
    let url = a[1].replace(/&amp;/g, '&');
    const real = url.match(/[?&]uddg=([^&]+)/)?.[1];
    if (real) url = decodeURIComponent(real);
    if (url.startsWith('//')) url = `https:${url}`;
    if (!/^https?:\/\//.test(url) || /duckduckgo\.com\/y\.js/.test(url)) continue;
    const snippet = block.match(/class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|td)>/)?.[1] ?? '';
    out.push({ title: strip(a[2]), url, text: strip(snippet) });
  }
  return out;
}

/**
 * The readable text of a web page (scripts, styles and tags taken out), at most maxChars. Only public addresses:
 * a search result can't make HiveMind read something in the local network.
 */
export async function readPage(url: string, maxChars = 6000, find?: string): Promise<string> {
  // Redirects are followed by hand, so each hop is checked too (a public page can't redirect into the LAN).
  let next = url;
  let res: Response | undefined;
  for (let hop = 0; hop < 5; hop++) {
    const u = await checkUrl(next, 'That page', { noPrivate: true });
    res = await fetch(u, { headers: { 'user-agent': BROWSER_UA, accept: 'text/html,text/plain;q=0.9' }, redirect: 'manual', signal: AbortSignal.timeout(10_000) });
    const to = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
    if (!to) break;
    next = new URL(to, u).toString();
    res = undefined;
  }
  if (!res) throw new Error('too many redirects');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const type = res.headers.get('content-type') ?? '';
  if (!/text\/|json|xml/.test(type)) throw new Error(`not a text page (${type.split(';')[0]})`);
  const body = (await readCapped(res, 3_000_000, 'That page')).toString('utf8');
  const page = /html/.test(type) ? pageText(body) : { text: body, box: '' };
  const tidy = (t: string) => t.split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n');
  const text = tidy(page.text);
  // A long page: its start and the parts with the words looked for, not only the first screen.
  const parts = find && text.length > maxChars ? partsWith(text, find, Math.max(1, Math.floor((maxChars * 0.6) / 1050))) : undefined;
  if (!parts) return text.slice(0, maxChars);
  // R276: with an info box: its rows about the question, a bit of the introduction, then the parts.
  const box = tidy(page.box);
  const start = box ? `${boxFor(box, find!, Math.floor(maxChars * 0.25))}\n${text.slice(box.length, box.length + Math.floor(maxChars * 0.15)).trim()}` : text.slice(0, Math.floor(maxChars * 0.4));
  return `${start}\n${parts}`.slice(0, maxChars);
}

async function brave(q: string, count: number, key: string): Promise<SearchResult[]> {
  const data = await json(`https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(q)}&count=${count}`, { headers: { 'X-Subscription-Token': key } });
  return (data.web?.results ?? []).map((r: any) => ({ title: r.title, url: r.url, text: strip(r.description ?? '') }));
}

async function tavily(q: string, count: number, key: string): Promise<SearchResult[]> {
  const data = await json('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ api_key: key, query: q, max_results: count }),
  });
  return (data.results ?? []).map((r: any) => ({ title: r.title, url: r.url, text: (r.content ?? '').slice(0, 900) }));
}

async function searxng(q: string, count: number, base: string): Promise<SearchResult[]> {
  const data = await json(`${base.replace(/\/+$/, '')}/search?q=${encodeURIComponent(q)}&format=json`);
  return (data.results ?? []).slice(0, count).map((r: any) => ({ title: r.title, url: r.url, text: strip(r.content ?? '') }));
}

/** Runs a search with the block's source, or the default from Settings. */
export async function webSearch(q: string, opts: { source?: SearchSource; count?: number }): Promise<SearchResult[]> {
  const s = load();
  const source = opts.source ?? s.source;
  // DuckDuckGo can go several pages deep (Deep search); the others give one page.
  const count = Math.max(1, Math.min(source === 'duckduckgo' ? 40 : 10, opts.count ?? 5));
  switch (source) {
    case 'wikipedia':
      return wikipedia(q, count, s.wikiLang);
    case 'duckduckgo':
      return duckduckgo(q, count);
    case 'brave':
      if (!s.braveKey) throw new Error('Brave search needs an API key (Settings → Web search)');
      return brave(q, count, decrypt(s.braveKey));
    case 'tavily':
      if (!s.tavilyKey) throw new Error('Tavily search needs an API key (Settings → Web search)');
      return tavily(q, count, decrypt(s.tavilyKey));
    case 'searxng':
      if (!s.searxngUrl) throw new Error('SearXNG needs its address (Settings → Web search)');
      return searxng(q, count, s.searxngUrl);
  }
}
