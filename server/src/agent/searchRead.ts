// R259: a web search that also READS. The small model got eight links with a line each, then guessed an address of its own
// (404) or asked the user whether it should look further. Now the best pages are read at once, side by side, and the parts
// about the question come with the results.
import { pageText } from '../services/pageText.js';
import { publicUrl } from './moreTools.js';

export interface Hit {
  title: string;
  url: string;
  snippet?: string;
}

const STOP = new Set('the and for with what who which when where how many much does did was were are has have that this from about give source sources find look tell een het van voor wat wie welke hoeveel is zijn met door over naar waar wanneer'.split(' '));
const words = (t: string) => [...new Set((t.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []).filter((w) => !STOP.has(w)).map((w) => (w.length > 5 ? w.replace(/(?:ings?|ers?|s|en)$/, '') : w)))];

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
  const measured = /\b(?:sizes?|dimensions?|measure\w*|thick\w*|width|height|length|weight?|weigh\w*|specs?|specifications?|mm|cm|kg|price|cost|afmeting\w*|maten|dikte|breedte|hoogte|gewicht|prijs)\b/i.test(query);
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

/** One page as text, or undefined (refused, too slow, no text): a search never fails on a page. */
async function read(raw: string, signal: AbortSignal): Promise<{ url: string; title: string; text: string } | undefined> {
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
      if (!res.ok || !/text|html/i.test(res.headers.get('content-type') ?? 'text')) return undefined;
      const { title, text } = pageText((await res.text()).slice(0, 3_000_000));
      return text.length > 200 ? { url: url.toString(), title, text } : undefined;
    }
  } catch {
    /* the other pages */
  }
  return undefined;
}

/** The first pages that can be read (of the best six), with what they say about the query. */
export async function readBest(query: string, hits: Hit[], signal: AbortSignal, want = 3, reader = read): Promise<string> {
  const got = await Promise.all(hits.slice(0, 6).map((h) => reader(h.url, signal)));
  return got
    .filter((p): p is NonNullable<typeof p> => !!p)
    .map((p) => ({ ...p, part: passagesFor(p.text, query) }))
    // The pages that hold most of the words first.
    .sort((a, b) => words(query).filter((w) => b.part.toLowerCase().includes(w)).length - words(query).filter((w) => a.part.toLowerCase().includes(w)).length)
    .slice(0, want)
    .map((p) => `## ${p.title || p.url}\n${p.url}\n${p.part}`)
    .join('\n\n');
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
