import { pageText, partsWith } from './pageText.js';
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

async function json(url: string, init?: RequestInit) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000), headers: { accept: 'application/json', 'user-agent': 'HiveMind (+https://github.com/turkushan490/hivemind)', ...init?.headers } });
  if (!res.ok) throw new Error(`Search answered HTTP ${res.status}`);
  return res.json() as Promise<any>;
}

/** Free and keyless: Wikipedia's own API, with the intro of each article. */
async function wikipedia(q: string, count: number, lang: string): Promise<SearchResult[]> {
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
  const data = await json(url.toString());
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
  const text = (/html/.test(type) ? entities(pageText(body).text) : body)
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
  // A long page: its start and the parts with the words looked for, not only the first screen.
  const parts = find && text.length > maxChars ? partsWith(text, find, Math.max(1, Math.floor((maxChars * 0.6) / 1050))) : undefined;
  return (parts ? `${text.slice(0, Math.floor(maxChars * 0.4))}\n${parts}` : text).slice(0, maxChars);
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
