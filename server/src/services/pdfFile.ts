// R290: a real PDF from Markdown, written by hand: A4, the fonts every PDF reader has (Helvetica, Courier), so no font
// files and no dependency. Those fonts hold the Latin letters (Dutch, Turkish, Polish, … too), not Greek, Cyrillic,
// Arabic or Chinese: for those the caller offers a Word file. The Markdown itself travels inside the file, so a later
// message can change it.
import { deflateSync, inflateSync } from 'node:zlib';
import { cellNumber } from './docText.js';
import { plain, type Block, type Run } from './docxFile.js';

// Widths of the standard fonts (per 1000), characters 32-126.
const REGULAR = '278 278 355 556 556 889 667 191 333 333 389 584 278 333 278 278 556 556 556 556 556 556 556 556 556 556 278 278 584 584 584 556 1015 667 667 722 722 667 611 778 722 278 500 667 556 833 722 778 667 778 722 667 611 722 667 944 667 667 611 278 278 278 469 556 333 556 556 500 556 556 278 556 556 222 222 500 222 833 556 556 556 556 333 500 278 556 500 722 500 500 500 334 260 334 584'.split(' ').map(Number);
const BOLD = '278 333 474 556 556 889 722 238 333 333 389 584 278 333 278 278 556 556 556 556 556 556 556 556 556 556 333 333 584 584 584 611 975 722 722 722 722 667 611 778 722 278 556 722 611 833 722 778 667 778 722 667 611 722 667 944 667 667 611 333 278 333 584 556 333 556 611 556 611 556 333 611 611 278 278 556 278 889 611 611 611 611 389 556 333 611 556 778 556 556 500 389 280 389 584'.split(' ').map(Number);
/** Signs: their name in the font, regular width, bold width. */
const SIGNS: Record<string, [string, number, number]> = {
  '€': ['Euro', 556, 556], '£': ['sterling', 556, 556], '¥': ['yen', 556, 556], '¢': ['cent', 556, 556], '§': ['section', 556, 556], '•': ['bullet', 350, 350], '·': ['periodcentered', 278, 278], '–': ['endash', 556, 556], '—': ['emdash', 1000, 1000], '…': ['ellipsis', 1000, 1000],
  '‘': ['quoteleft', 222, 278], '’': ['quoteright', 222, 278], '‚': ['quotesinglbase', 222, 278], '“': ['quotedblleft', 333, 500], '”': ['quotedblright', 333, 500], '„': ['quotedblbase', 333, 500], '«': ['guillemotleft', 556, 556], '»': ['guillemotright', 556, 556], '‹': ['guilsinglleft', 333, 333], '›': ['guilsinglright', 333, 333],
  '°': ['degree', 400, 400], '©': ['copyright', 737, 737], '®': ['registered', 737, 737], '™': ['trademark', 1000, 1000], '±': ['plusminus', 584, 584], '×': ['multiply', 584, 584], '÷': ['divide', 584, 584], '−': ['minus', 584, 584], '¬': ['logicalnot', 584, 584], 'µ': ['mu', 556, 611], '¶': ['paragraph', 537, 556], '†': ['dagger', 556, 556], '‰': ['perthousand', 1000, 1000],
  '¹': ['onesuperior', 333, 333], '²': ['twosuperior', 333, 333], '³': ['threesuperior', 333, 333], '½': ['onehalf', 834, 834], '¼': ['onequarter', 834, 834], '¾': ['threequarters', 834, 834], 'ª': ['ordfeminine', 370, 370], 'º': ['ordmasculine', 365, 365], '¿': ['questiondown', 611, 611], '¡': ['exclamdown', 333, 333],
  'ß': ['germandbls', 611, 611], 'æ': ['ae', 889, 889], 'Æ': ['AE', 1000, 1000], 'œ': ['oe', 944, 944], 'Œ': ['OE', 1000, 1000], 'ø': ['oslash', 611, 611], 'Ø': ['Oslash', 778, 778], 'ł': ['lslash', 222, 278], 'Ł': ['Lslash', 556, 611], 'đ': ['dcroat', 556, 611], 'Đ': ['Dcroat', 722, 722], 'ð': ['eth', 556, 611], 'Ð': ['Eth', 722, 722], 'þ': ['thorn', 556, 611], 'Þ': ['Thorn', 667, 667], 'ı': ['dotlessi', 278, 278],
};
const ACCENTS: Record<string, string> = { '\u0300': 'grave', '\u0301': 'acute', '\u0302': 'circumflex', '\u0303': 'tilde', '\u0308': 'dieresis', '\u030a': 'ring', '\u0327': 'cedilla', '\u030c': 'caron', '\u0306': 'breve', '\u0328': 'ogonek', '\u0307': 'dotaccent', '\u030b': 'hungarumlaut', '\u0304': 'macron' };
/** What the fonts do not have, written with what they have. */
const INSTEAD: Record<string, string> = { '→': '->', '←': '<-', '↔': '<->', '⇒': '=>', '≤': '<=', '≥': '>=', '≠': '!=', '≈': '~', '☐': '[ ]', '☑': '[x]', '✓': '[x]', '✔': '[x]', '✅': '[x]', '✗': '[ ]', '✘': '[ ]', '❌': '[ ]', '‑': '-', '‐': '-', '―': '—', '●': '•', '▪': '•', '◦': '•', '■': '•', '\u00a0': ' ', '\u2009': ' ', '\u202f': ' ', '\u200b': '', '\ufeff': '', '\u200d': '', '\ufe0f': '', '\u00ad': '', '\t': '    ' };

function glyph(ch: string): [string, number, number] | undefined {
  if (SIGNS[ch]) return SIGNS[ch];
  const d = ch.normalize('NFD');
  if (d.length !== 2 || !/[A-Za-z]/.test(d[0]) || !ACCENTS[d[1]]) return;
  const at = d.charCodeAt(0) - 32;
  return [d[0] + ACCENTS[d[1]], REGULAR[at], BOLD[at]];
}

type Face = 0 | 1 | 2 | 3 | 4;
interface Seg {
  t: string;
  face: Face;
  href?: string;
}
const PAGE = { w: 595.28, h: 841.89, side: 62, top: 62, bottom: 62 };
const ROOM = PAGE.w - 2 * PAGE.side;
const hex = (n: number, w: number) => n.toString(16).toUpperCase().padStart(w, '0');

/** `lost`: signs that are not in the PDF (emoji); `split`: words that had to be cut in two. */
export function writePdf(blocks: Block[], source: string, title: string): { data: Buffer; lost: string[]; split: string[] } {
  const lost = new Set<string>();
  const split: string[] = [];
  const codes = new Map<string, number>();
  const clean = (text: string): string => {
    let out = '';
    for (const raw of text.normalize('NFC')) {
      const t = INSTEAD[raw] ?? raw;
      if (t !== raw || (raw >= ' ' && raw <= '~') || raw === '\n') {
        out += t;
        continue;
      }
      if (codes.has(raw)) out += raw;
      else if (glyph(raw)) {
        if (codes.size >= 128) throw new Error('This text has too many different letters for a PDF made here: make a .docx instead (same name, other extension).');
        codes.set(raw, 128 + codes.size);
        out += raw;
      } else if (/[\p{L}\p{N}]/u.test(raw)) throw new Error(`A PDF made here can hold Latin letters only, and this text has "${raw}". Make a .docx instead (same name, other extension): that holds every script.`);
      else if (!/[\p{M}\p{C}]/u.test(raw)) lost.add(raw);
    }
    return out;
  };
  const wide = (t: string, face: Face, size: number): number => {
    if (face === 4) return (t.length * 600 * size) / 1000;
    const bold = face === 1 || face === 3;
    let n = 0;
    for (const ch of t) n += ch <= '~' ? (bold ? BOLD : REGULAR)[ch.charCodeAt(0) - 32] : glyph(ch)![bold ? 2 : 1];
    return (n * size) / 1000;
  };
  const segs = (runs: Run[], bold = false): Seg[] => runs.map((r) => ({ t: clean(r.t), face: r.code ? 4 : (((r.b || bold ? 1 : 0) + (r.i ? 2 : 0)) as Face), ...(r.href && { href: r.href }) }));

  /** Words onto lines; pieces that look the same become one, so the text can be copied with its spaces. */
  const wrap = (list: Seg[], size: number, room: number): Seg[][] => {
    const lines: Seg[][] = [[]];
    let x = 0;
    const add = (s: Seg) => {
      const line = lines.at(-1)!;
      const last = line.at(-1);
      if (last && last.face === s.face && last.href === s.href) last.t += s.t;
      else line.push({ ...s });
      x += wide(s.t, s.face, size);
    };
    const next = () => (lines.push([]), (x = 0));
    let word: Seg[] = [];
    let space: Seg | undefined;
    const flush = () => {
      if (!word.length) return;
      const w = word.reduce((n, s) => n + wide(s.t, s.face, size), 0);
      const gap = space && x ? wide(space.t, space.face, size) : 0;
      if (x && x + gap + w > room) next();
      else if (gap) add(space!);
      if (w > room) {
        split.push(word.map((s) => s.t).join(''));
        for (const s of word)
          for (const ch of s.t) {
            if (x + wide(ch, s.face, size) > room && x) next();
            add({ ...s, t: ch });
          }
      } else word.forEach(add);
      word = [];
      space = undefined;
    };
    for (const s of list)
      for (const part of s.t.match(/\n| +|[^ \n]+/g) ?? []) {
        if (part === '\n') flush(), next(), (space = undefined);
        else if (part[0] === ' ') flush(), (space = { ...s, t: s.face === 4 ? part : ' ' });
        else word.push({ ...s, t: part });
      }
    flush();
    return lines;
  };

  const pages: { ops: string[]; links: string[] }[] = [];
  let y = 0;
  const page = () => pages.at(-1)!;
  const newPage = () => (pages.push({ ops: [], links: [] }), (y = PAGE.h - PAGE.top));
  newPage();
  const f = (n: number) => String(Math.round(n * 100) / 100);
  const line = (list: Seg[], x: number, at: number, size: number, color = '0 0 0') => {
    for (const s of list) {
      const w = wide(s.t, s.face, size);
      const code = [...s.t].map((ch) => hex(codes.get(ch) ?? ch.charCodeAt(0), 2)).join('');
      page().ops.push(`BT /F${s.face + 1} ${size} Tf ${s.href ? '0.02 0.39 0.76' : color} rg ${f(x)} ${f(at)} Td <${code}> Tj ET`);
      if (s.href) page().links.push(`<</Type/Annot/Subtype/Link/Border[0 0 0]/Rect[${f(x)} ${f(at - 2)} ${f(x + w)} ${f(at + size)}]/A<</S/URI/URI(${encodeURI(s.href).replace(/%25/g, '%').replace(/[()\\]/g, '\\$&')})>>>>`);
      x += w;
    }
  };
  const box = (x: number, at: number, w: number, h: number, color: string) => page().ops.push(`${color} rg ${f(x)} ${f(at)} ${f(w)} ${f(h)} re f`);
  const text = (list: Seg[], o: { size?: number; x?: number; after?: number; color?: string; mark?: string; bar?: boolean; back?: boolean; keep?: number }) => {
    const size = o.size ?? 11;
    const lh = size * 1.4;
    const x = PAGE.side + (o.x ?? 0);
    const lines = wrap(list, size, ROOM - (o.x ?? 0));
    if (y - lh * Math.min(lines.length, 2) - (o.keep ?? 0) < PAGE.bottom) newPage();
    lines.forEach((l, i) => {
      if (y - lh < PAGE.bottom) newPage();
      y -= lh;
      if (o.back) box(PAGE.side, y - size * 0.35, ROOM, lh, '0.95 0.95 0.95');
      if (o.bar) box(PAGE.side + 2, y - size * 0.35, 2.5, lh, '0.75 0.75 0.75');
      if (!i && o.mark) line([{ t: clean(o.mark), face: 0 }], x - 14 - (o.mark.length > 2 ? 4 : 0), y, size);
      line(l, x, y, size, o.color);
    });
    y -= o.after ?? 7;
  };
  const table = (rows: Run[][][]) => {
    const n = rows[0].length;
    const size = n > 8 ? 7 : n > 5 ? 8.5 : 10;
    const [lh, pad] = [size * 1.35, 4];
    const data = rows.map((r, i) => r.map((c) => segs(c, !i)));
    const measure = (c: number, by: RegExp) => Math.max(8, ...data.map((r) => Math.max(0, ...r[c].map((s) => s.t).join('').split(by).map((t) => wide(t, 1, size))))) + 2 * pad + 1;
    const [want, least] = [/\n/, /[\s\n]/].map((by) => Array.from({ length: n }, (_, c) => measure(c, by)));
    const sum = (a: number[]) => a.reduce((p, q) => p + q, 0);
    const [all, min] = [sum(want), sum(least)];
    const w = all <= ROOM ? want : min <= ROOM ? least.map((m, c) => m + ((ROOM - min) * (want[c] - m)) / Math.max(1, all - min)) : least.map((m) => (m * ROOM) / min);
    const right = Array.from({ length: n }, (_, c) => rows.length > 1 && rows.slice(1).filter((r) => plain(r[c]).trim()).every((r) => cellNumber(plain(r[c])) !== undefined));
    const lined = data.map((r) => r.map((c, k) => wrap(c, size, w[k] - 2 * pad)));
    const draw = (i: number, from: number, count: number) => {
      const h = count * lh + 2 * pad;
      if (!i) box(PAGE.side, y - h, sum(w), h, '0.95 0.95 0.95');
      let x = PAGE.side;
      lined[i].forEach((c, k) => {
        page().ops.push(`0.75 0.75 0.75 RG 0.5 w ${f(x)} ${f(y - h)} ${f(w[k])} ${f(h)} re S`);
        c.slice(from, from + count).forEach((l, m) => line(l, right[k] ? x + w[k] - pad - l.reduce((a, s) => a + wide(s.t, s.face, size), 0) : x + pad, y - pad - size * 0.95 - m * lh, size));
        x += w[k];
      });
      y -= h;
    };
    const tall = (i: number) => Math.max(1, ...lined[i].map((c) => c.length));
    const headTall = tall(0) * lh + 2 * pad;
    rows.forEach((_, i) => {
      let from = 0;
      while (from < tall(i)) {
        const left = tall(i) - from;
        const fits = Math.floor((y - PAGE.bottom - 2 * pad - (i ? 0 : headTall)) / lh);
        // The header never stands alone at the bottom; a row goes to the next page whole, unless it is longer than a page.
        const page1 = y > PAGE.h - PAGE.top - headTall - 1;
        if (fits < left && !page1) {
          newPage();
          if (i) draw(0, 0, tall(0));
          continue;
        }
        const count = Math.max(1, Math.min(left, i ? fits : left));
        draw(i, from, count);
        from += count;
      }
    });
    y -= 12;
  };

  blocks.forEach((b, i) => {
    if (b.k === 'h') {
      const size = [20, 16, 13.5, 12, 11, 11][b.level - 1];
      if (i) y -= size * 0.5;
      text(segs(b.runs, true), { size, color: '0.12 0.22 0.39', after: 6, keep: 30 });
    } else if (b.k === 'p') text(segs(b.runs), {});
    else if (b.k === 'quote') text(segs(b.runs), { x: 14, color: '0.35 0.35 0.35', bar: true });
    else if (b.k === 'code') text([{ t: clean(b.text), face: 4 }], { size: 9, x: 6, back: true, after: 10 });
    else if (b.k === 'hr') {
      if (y - 14 < PAGE.bottom) newPage();
      box(PAGE.side, y - 6, ROOM, 0.7, '0.75 0.75 0.75');
      y -= 16;
    } else if (b.k === 'table') table(b.rows);
    else text(segs(b.runs), { x: 20 + b.level * 18, mark: b.n === undefined ? '•' : `${b.n}.`, after: blocks[i + 1]?.k === 'li' ? 2 : 8 });
  });
  if (pages.length > 1)
    pages.forEach((p, i) => {
      const t = `${i + 1} / ${pages.length}`;
      p.ops.push(`BT /F1 9 Tf 0.45 0.45 0.45 rg ${f((PAGE.w - wide(t, 0, 9)) / 2)} 32 Td (${t}) Tj ET`);
    });

  // ---- the file: numbered objects and where each one starts
  const objects: (string | Buffer)[] = [];
  const add = (o: string | Buffer) => objects.push(o);
  const stream = (body: string | Buffer, more = '') => {
    const z = deflateSync(typeof body === 'string' ? Buffer.from(body, 'latin1') : body);
    return Buffer.concat([Buffer.from(`<<${more}/Length ${z.length}/Filter/FlateDecode>>\nstream\n`), z, Buffer.from('\nendstream')]);
  };
  const own = [...codes].sort((a, b) => a[1] - b[1]);
  const [catalog, tree, fontAt] = [1, 2, 5];
  add('');
  add('');
  // 3: the Markdown this was made of. 4: which code is which letter (for copying and searching).
  add(stream(Buffer.from(source, 'utf8'), '/Type/HiveMindSource'));
  const map = [...Array.from({ length: 95 }, (_, i) => [i + 32, i + 32] as const), ...own.map(([ch, c]) => [c, ch.charCodeAt(0)] as const)];
  const chunks = Array.from({ length: Math.ceil(map.length / 100) }, (_, i) => map.slice(i * 100, i * 100 + 100));
  add(stream(`/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /HM def /CMapType 2 def 1 begincodespacerange <00> <FF> endcodespacerange\n${chunks.map((c) => `${c.length} beginbfchar\n${c.map(([a, u]) => `<${hex(a, 2)}> <${hex(u, 4)}>`).join('\n')}\nendbfchar`).join('\n')}\nendcmap CMapName currentdict /CMap defineresource pop end end`));
  const names = own.length ? `/Differences[128 ${own.map(([ch]) => `/${glyph(ch)![0]}`).join(' ')}]` : '';
  ['Helvetica', 'Helvetica-Bold', 'Helvetica-Oblique', 'Helvetica-BoldOblique', 'Courier'].forEach((name, i) => {
    const widths = [...Array.from({ length: 95 }, (_, c) => (i === 4 ? 600 : (i % 2 ? BOLD : REGULAR)[c])), 0, ...own.map(([ch]) => (i === 4 ? 600 : glyph(ch)![i % 2 ? 2 : 1]))];
    add(`<</Type/Font/Subtype/Type1/BaseFont/${name}/Encoding<</Type/Encoding/BaseEncoding/WinAnsiEncoding${names}>>/FirstChar 32/LastChar ${31 + widths.length}/Widths[${widths.join(' ')}]/FontDescriptor ${fontAt + 5 + i} 0 R/ToUnicode 4 0 R>>`);
  });
  ['Helvetica', 'Helvetica-Bold', 'Helvetica-Oblique', 'Helvetica-BoldOblique', 'Courier'].forEach((name, i) => add(`<</Type/FontDescriptor/FontName/${name}/Flags ${i === 4 ? 33 : i === 2 || i === 3 ? 96 : 32}/FontBBox[-170 -228 1003 962]/ItalicAngle ${i === 2 || i === 3 ? -12 : 0}/Ascent 718/Descent -207/CapHeight 718/StemV ${i % 2 ? 140 : 88}>>`));
  const kids: number[] = [];
  for (const p of pages) {
    const content = add(stream(p.ops.join('\n')));
    kids.push(add(`<</Type/Page/Parent ${tree} 0 R/MediaBox[0 0 ${PAGE.w} ${PAGE.h}]/Resources<</Font<<${[0, 1, 2, 3, 4].map((i) => `/F${i + 1} ${fontAt + i} 0 R`).join('')}>>>>/Contents ${content} 0 R${p.links.length ? `/Annots[${p.links.join('')}]` : ''}>>`));
  }
  const info = add(`<</Title<FEFF${[...Buffer.from(title, 'utf16le').swap16()].map((x) => hex(x, 2)).join('')}>/Producer(HiveMind)>>`);
  objects[catalog - 1] = `<</Type/Catalog/Pages ${tree} 0 R/HiveMindSource 3 0 R>>`;
  objects[tree - 1] = `<</Type/Pages/Kids[${kids.map((k) => `${k} 0 R`).join(' ')}]/Count ${kids.length}>>`;
  const parts: Buffer[] = [Buffer.from('%PDF-1.7\n%\xE2\xE3\xCF\xD3\n', 'latin1')];
  let at = parts[0].length;
  const starts = objects.map((o, i) => {
    const here = at;
    const b = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), typeof o === 'string' ? Buffer.from(o, 'latin1') : o, Buffer.from('\nendobj\n')]);
    parts.push(b);
    at += b.length;
    return here;
  });
  parts.push(Buffer.from(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${starts.map((s) => `${String(s).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<</Size ${objects.length + 1}/Root ${catalog} 0 R/Info ${info} 0 R>>\nstartxref\n${at}\n%%EOF\n`));
  return { data: Buffer.concat(parts), lost: [...lost], split };
}

/** The Markdown a PDF of ours was made of; undefined for a PDF from elsewhere. */
export function pdfSource(data: Buffer): string | undefined {
  const at = data.indexOf('<</Type/HiveMindSource/Length ');
  if (at < 0) return;
  const n = Number(/^\d+/.exec(data.subarray(at + 30, at + 42).toString('latin1'))?.[0]);
  const from = data.indexOf('stream\n', at) + 7;
  try {
    return inflateSync(data.subarray(from, from + n), { maxOutputLength: 5_000_000 }).toString('utf8');
  } catch {
    return;
  }
}
