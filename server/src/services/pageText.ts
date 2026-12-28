// R239: a web page as plain text: the page itself without its menus, and the parts of a long page that matter.
// It never runs past the next "<": a page of broken tags would keep the server busy for minutes.
const TAG_REST = `(?:[^<>"']|"[^"]{0,60000}"|'[^']{0,60000}')*`;
const ANY_TAG = new RegExp(`</?[a-z]${TAG_REST}>`, 'gi');

/**
 * Where the element that opened just before `from` ends: its closing tag, counted with the same tags inside it, at most
 * `within` characters further.
 */
function closing(html: string, tag: string, from: number, within: number): { inner: number; outer: number } | undefined {
  const re = new RegExp(`<(/?)${tag}\\b${TAG_REST}>`, 'gi');
  const part = html.slice(from, from + within);
  let depth = 1;
  for (let m = re.exec(part); m; m = re.exec(part)) {
    depth += m[1] ? -1 : 1;
    if (!depth) return { inner: from + m.index, outer: from + re.lastIndex };
  }
  return undefined;
}
/** So many elements without an end: the page is broken, stop looking. */
const BROKEN = 20;

/** Short pieces a browser does not show are left out (a machine-readable date behind the real one). */
function withoutHidden(html: string, tags = 'span'): string {
  const re = new RegExp(`<(${tags})\\b[^<>]*\\bstyle=(?:"[^"<>]*display:\\s*none[^"<>]*"|'[^'<>]*display:\\s*none[^'<>]*')[^<>]*>`, 'gi');
  let out = '';
  let at = 0;
  let broken = 0;
  for (let m = re.exec(html); m && broken < BROKEN; m = re.exec(html)) {
    const end = closing(html, m[1], re.lastIndex, 3000);
    if (!end) {
      broken++;
      continue;
    }
    out += html.slice(at, m.index);
    at = re.lastIndex = end.outer;
  }
  return out + html.slice(at);
}

const codePoint = (n: number) => (n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : ' ');
const decode = (t: string) =>
  t
    .replace(/&nbsp;|&#160;|&#xa0;/gi, ' ')
    .replace(/&#(\d{1,7});/g, (_, n: string) => codePoint(Number(n)))
    .replace(/&#x([0-9a-f]{1,6});/gi, (_, n: string) => codePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");

/** One cell of an info box as one line: no reference marks, a comma between the items of a list. */
const cellText = (html: string) =>
  decode(
    html
      .replace(/<sup\b[^>]*(?:reference|noprint)[\s\S]*?<\/sup>/gi, '')
      .replace(/<br\b[^>]*>|<\/li\s*>/gi, ', ')
      .replace(ANY_TAG, ' ')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/\[(?:\d{1,3}|[a-z]|(?:note|nb|noot) \d+)\]/gi, '')
    .replace(/[\s​]+/g, ' ')
    .replace(/ (?=[,;:)])/g, '')
    .replace(/\( /g, '(')
    .replace(/(?:, ?)+(?=\/)/g, ' ')
    .replace(/(?:, ?){2,}/g, ', ')
    .replace(/^[, ]+|[, ]+$/g, '');

/**
 * R276: the info box of an encyclopedia page ("Stable release: 5.3.1 / 12 November 2026", height, mayor) as lines, and the
 * page without it. Its rows were loose words in the text, and picking the best parts of a long page left them out.
 */
export function infobox(html: string): { box: string; rest: string } {
  const open = /<(table|aside|div)\b[^<>]*\bclass=["'][^"'<>]*\binfobox[^"'<>]*["'][^<>]*>/gi;
  const lines: string[] = [];
  let rest = '';
  let at = 0;
  let broken = 0;
  for (let m = open.exec(html); m && lines.length < 200 && broken < BROKEN; m = open.exec(html)) {
    const end = closing(html, m[1], open.lastIndex, 400_000);
    if (!end) {
      broken++;
      continue;
    }
    const inner = withoutHidden(html.slice(open.lastIndex, end.inner), '[a-z][a-z0-9]*');
    const rows: string[] = [];
    let cells: string[] = [];
    const flush = () => {
      const c = cells.map(cellText).filter(Boolean);
      cells = [];
      if (c.length) rows.push((c.length > 1 ? `${c[0].replace(/\s*:$/, '')}: ${c.slice(1).join(' ')}` : c[0]).slice(0, 400));
    };
    // Row by row; a table inside a cell gives rows of its own.
    const tag = new RegExp(`<(/?)(tr|th|td|caption)\\b${TAG_REST}>`, 'gi');
    let from = 0;
    let inCell = false;
    for (let t = tag.exec(inner); t; t = tag.exec(inner)) {
      if (inCell) cells[cells.length - 1] += inner.slice(from, t.index);
      from = tag.lastIndex;
      if (t[2].toLowerCase() === 'tr') {
        flush();
        inCell = false;
      } else if (t[1]) inCell = false;
      else {
        cells.push('');
        inCell = true;
      }
    }
    flush();
    // Wikis of the Fandom kind have no table: a label and a value next to each other.
    if (!rows.length)
      for (const p of inner.matchAll(/<(\w+)[^>]*pi-data-label[^>]*>([\s\S]*?)<\/\1>\s*<(\w+)[^>]*pi-data-value[^>]*>([\s\S]*?)<\/\3>/gi)) {
        cells = [p[2], p[4]];
        flush();
      }
    if (rows.filter((r) => r.includes(': ')).length < 2) {
      broken++;
      continue;
    }
    lines.push(...rows);
    rest += `${html.slice(at, m.index)} `;
    at = open.lastIndex = end.outer;
  }
  return { box: lines.join('\n').slice(0, 6000).trim(), rest: rest + html.slice(at) };
}

/** The rows of an info box that fit in `max` characters: the ones about the question first, then from the top; in page order. */
export function boxFor(box: string, find: string, max = 900): string {
  if (box.length <= max) return box;
  const lines = box.split('\n');
  const stems = [...new Set((find.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []).map((w) => w.slice(0, 6)))];
  const keep = new Set<number>();
  let used = 0;
  const add = (i: number) => {
    if (i >= lines.length || keep.has(i) || used + lines[i].length + 1 > max) return;
    keep.add(i);
    used += lines[i].length + 1;
  };
  lines.forEach((l, i) => {
    if (!stems.some((s) => l.toLowerCase().includes(s))) return;
    add(i);
    // A heading ("Population") stands above its own rows ("• Total: 821,752").
    if (!l.includes(': ')) for (let k = i + 1; k <= i + 3; k++) add(k);
  });
  lines.forEach((_, i) => add(i));
  return [...keep].sort((a, b) => a - b).map((i) => lines[i]).join('\n');
}

/** `text` starts with the info box (R276) when the page has one; `box` is that part. */
export function pageText(html: string): { title: string; text: string; box: string } {
  const title = (/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '').replace(/\s+/g, ' ').trim();
  // R239: the page itself, not its menus: 100 lines of "Main menu, Donate, Log in" came before the first word of a page.
  const plain = html.replace(/<(script|style|noscript|svg|head|template)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<!--[\s\S]*?-->/g, ' ');
  const main = /<main\b[^>]*>([\s\S]*)<\/main>/i.exec(plain)?.[1] ?? /<article\b[^>]*>([\s\S]*)<\/article>/i.exec(plain)?.[1];
  const { box, rest } = infobox(main && main.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').length > 400 ? main : plain);
  const body = withoutHidden(rest).replace(/<(nav|footer|aside|button|select)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<sup\b[^>]*class="[^"]*reference[\s\S]*?<\/sup>|<span\b[^>]*mw-editsection[\s\S]*?<\/span><\/span>|<li\b[^>]*interlanguage-link[\s\S]*?<\/li>/gi, '');
  const spaced = body
    .replace(/<\/(p|div|li|h[1-6]|tr|section|article|header|footer|br)\s*>|<br\s*\/?>/gi, '\n')
    // A ">" inside quotes does not end a tag (Wikipedia keeps half its page in such attributes).
    .replace(ANY_TAG, ' ')
    .replace(/<[^>]+>/g, ' ');
  const running = decode(spaced)
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
  return { title, text: box ? `${box}\n${running}` : running, box };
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
