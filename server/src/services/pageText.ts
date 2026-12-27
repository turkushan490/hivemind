// R239: a web page as plain text: the page itself without its menus, and the parts of a long page that matter.
export function pageText(html: string): { title: string; text: string } {
  const title = (/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '').replace(/\s+/g, ' ').trim();
  // R239: the page itself, not its menus: 100 lines of "Main menu, Donate, Log in" came before the first word of a page.
  const plain = html.replace(/<(script|style|noscript|svg|head|template)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<!--[\s\S]*?-->/g, ' ');
  const main = /<main\b[^>]*>([\s\S]*)<\/main>/i.exec(plain)?.[1] ?? /<article\b[^>]*>([\s\S]*)<\/article>/i.exec(plain)?.[1];
  const body = (main && main.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').length > 400 ? main : plain).replace(/<(nav|footer|aside|button|select)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<sup\b[^>]*class="[^"]*reference[\s\S]*?<\/sup>|<span\b[^>]*mw-editsection[\s\S]*?<\/span><\/span>|<li\b[^>]*interlanguage-link[\s\S]*?<\/li>/gi, '');
  const text = body
    .replace(/<\/(p|div|li|h[1-6]|tr|section|article|header|footer|br)\s*>|<br\s*\/?>/gi, '\n')
    // A ">" inside quotes does not end a tag (Wikipedia keeps half its page in such attributes).
    .replace(/<\/?[a-z](?:[^>"']|"[^"]{0,60000}"|'[^']{0,60000}')*>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
  return { title, text };
}

/** R239: the parts of a long page that hold the words looked for, the best ones first in page order (at most ~8,000 characters). */
export function partsWith(text: string, find: string, most = 8): string | undefined {
  const words = [...new Set(find.toLowerCase().match(/[\p{L}\p{N}.]{2,}/gu) ?? [])];
  if (!words.length) return undefined;
  const size = 900;
  const chunks: { at: number; text: string; score: number }[] = [];
  for (let at = 0; at < text.length; at += size) {
    const t = text.slice(at, at + size + 150);
    const low = t.toLowerCase();
    const score = words.filter((w) => low.includes(w)).length + (low.includes(find.toLowerCase()) ? words.length : 0);
    if (score) chunks.push({ at, text: t, score });
  }
  const best = chunks.sort((a, b) => b.score - a.score || a.at - b.at).slice(0, most).sort((a, b) => a.at - b.at);
  return best.length ? best.map((c) => `[…] ${c.text.trim()}`).join('\n') : undefined;
}

const PRICE = /(?:[€£$¥]|EUR|USD|GBP)\s?\d[\d.,]*(?:,-|,–)?|\d[\d.,]*\s?(?:€|EUR|USD|GBP)/;
const amount = (t: string): number | undefined => {
  let x = /\d[\d.,]*/.exec(t)?.[0].replace(/[.,]$/, '') ?? '';
  const last = Math.max(x.lastIndexOf('.'), x.lastIndexOf(','));
  // 1.299 / 1,299 is a thousand; 12,50 / 12.5 has cents.
  x = last >= 0 && x.length - last - 1 !== 3 ? `${x.slice(0, last).replace(/[.,]/g, '')}.${x.slice(last + 1)}` : x.replace(/[.,]/g, '');
  const n = Number(x);
  return x && Number.isFinite(n) ? n : undefined;
};
/** R250: the priced things of a shop page, lowest first, sorted by code (a small model overlooked the third cheapest). Empty under 5. */
export function pricesOn(text: string, most = 40): string {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  const found: { n: number; price: string; name: string }[] = [];
  let label = '';
  let name = '';
  for (const l of lines) {
    const p = PRICE.exec(l)?.[0];
    if (!p) {
      const b = /^\[(.+)\]$/.exec(l)?.[1];
      if (b && !/star|rating/i.test(b)) label = b;
      else if (!b && /\p{L}{2}/u.test(l) && l.length < 200) name = l;
      continue;
    }
    const rest = l.replace(p, '').replace(/^[\s:–-]+|[\s:–-]+$/g, '');
    // A cut-off name ("The Road to Little ...") is given whole when the picture's label has it.
    const cut = name.replace(/\s*(?:\.{3}|…)$/, '');
    const own = rest.length > 3 && /\p{L}{3}/u.test(rest) ? rest : cut !== name && label.startsWith(cut) ? label : name;
    const n = amount(p);
    if (n !== undefined && own && !found.some((f) => f.name === own && f.n === n)) found.push({ n, price: p.trim(), name: own.slice(0, 120) });
  }
  if (found.length < 5) return '';
  return found.sort((a, b) => a.n - b.n).slice(0, most).map((f, i) => `${i + 1}. ${f.price} — ${f.name}`).join('\n');
}
