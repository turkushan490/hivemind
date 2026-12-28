// R290: a real Word file from Markdown (headings, bold, italic, lists, tables, links, code, quotes), and back to Markdown so
// a later message can change it. The Markdown blocks are shared with the PDF writer (pdfFile.ts).
import { attr, cellNumber, LIMITS, unxml } from './docText.js';
import { esc, XML } from './workbook.js';
import { createZip, readZip } from './zip.js';

export interface Run {
  t: string;
  b?: boolean;
  i?: boolean;
  code?: boolean;
  href?: string;
}
export type Block =
  | { k: 'h'; level: number; runs: Run[] }
  | { k: 'p'; runs: Run[] }
  | { k: 'quote'; runs: Run[] }
  | { k: 'li'; level: number; n?: number; runs: Run[] }
  | { k: 'code'; text: string }
  | { k: 'hr' }
  | { k: 'table'; rows: Run[][][] };

// ---- Markdown → blocks -----------------------------------------------------------------------------------------------------

const INLINE =
  /\\([\\`*_[\](){}#+\-.!|>~])|`([^`\n]+)`|(\*\*\*|___)(?=\S)(.+?)(?<=\S)\3|(\*\*|__)(?=\S)(.+?)(?<=\S)\5|\*(?=[^\s*])(.+?)(?<=[^\s*])\*(?!\*)|(?<![\p{L}\p{N}_])_(?=\S)(.+?)(?<=\S)_(?![\p{L}\p{N}_])|!?\[((?:[^[\]]|\\.)*)\]\(\s*<?((?:[^()\s<>]|\([^()\s]*\))+)>?(?:\s+"[^"]*")?\s*\)|<((?:https?:\/\/|mailto:)[^>\s]+)>|(https?:\/\/[^\s<>|]*[^\s<>|.,;:!?"')\]*_])|<br\s*\/?>/su;

export function inline(text: string, look: Omit<Run, 't'> = {}): Run[] {
  const out: Run[] = [];
  const add = (t: string, more: Omit<Run, 't'> = {}) => {
    if (!t) return;
    const r = { t, ...look, ...more };
    const last = out.at(-1);
    if (last && sameLook(last, r)) last.t += t;
    else out.push(r);
  };
  let rest = text;
  for (let m = INLINE.exec(rest); m; m = INLINE.exec(rest)) {
    add(rest.slice(0, m.index));
    rest = rest.slice(m.index + m[0].length);
    if (m[1]) add(m[1]);
    else if (m[2]) add(m[2], { code: true });
    else if (m[4]) out.push(...inline(m[4], { ...look, b: true, i: true }));
    else if (m[6]) out.push(...inline(m[6], { ...look, b: true }));
    else if (m[7] ?? m[8]) out.push(...inline(m[7] ?? m[8], { ...look, i: true }));
    else if (m[10]) {
      // Only addresses that open a page or a mail; a link to a file on the server is nothing in a document.
      if (/^(?:https?:\/\/|mailto:)/i.test(m[10]) && !m[0].startsWith('!')) out.push(...inline(m[9] || m[10], { ...look, href: m[10] }).map((r) => ({ ...r, href: m![10] })));
      else out.push(...inline(m[9], look));
    } else if (m[11] ?? m[12]) add((m[11] ?? m[12]).replace(/^mailto:/, ''), look.href ? {} : { href: m[11] ?? m[12] });
    else add('\n');
  }
  add(rest);
  return out;
}
const sameLook = (a: Run, b: Run) => !a.b === !b.b && !a.i === !b.i && !a.code === !b.code && a.href === b.href;

const ITEM = /^(\s*)(?:([-*+•])|(\d{1,4})[.)])\s+(.*)$/;
const RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const cells = (line: string) => line.trim().replace(/^\|/, '').replace(/(?<!\\)\|\s*$/, '').split(/(?<!\\)\|/).map((c) => inline(c.trim()));

export function parseMarkdown(md: string): Block[] {
  const lines = md.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').replace(/\t/g, '    ').split('\n');
  const out: Block[] = [];
  let indents: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!l.trim()) continue;
    const item = ITEM.exec(l);
    if (!item && !/^\s{2,}\S/.test(l)) indents = [];
    const fence = /^\s*(```+|~~~+)/.exec(l);
    if (fence) {
      const code: string[] = [];
      for (i++; i < lines.length && !lines[i].trim().startsWith(fence[1]); i++) code.push(lines[i]);
      out.push({ k: 'code', text: code.join('\n') });
      continue;
    }
    const h = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(l);
    if (h) {
      out.push({ k: 'h', level: h[1].length, runs: inline(h[2]) });
      continue;
    }
    if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(l)) {
      out.push({ k: 'hr' });
      continue;
    }
    if (l.includes('|') && (RULE.test(lines[i + 1] ?? '') ? lines[i + 1].includes('-') : /^\s*\|.*\|\s*$/.test(l))) {
      const rows: Run[][][] = [];
      for (; i < lines.length && lines[i].includes('|'); i++) if (!RULE.test(lines[i])) rows.push(cells(lines[i]));
      i--;
      const wide = Math.max(...rows.map((r) => r.length));
      out.push({ k: 'table', rows: rows.map((r) => [...r, ...Array.from({ length: wide - r.length }, () => [] as Run[])]) });
      continue;
    }
    if (item) {
      const at = item[1].length;
      while (indents.length && indents.at(-1)! > at) indents.pop();
      if (!indents.length || indents.at(-1)! < at) indents.push(at);
      out.push({ k: 'li', level: Math.min(3, indents.length - 1), ...(item[3] && { n: Number(item[3]) }), runs: inline(item[4].replace(/^\[ \]\s/, '☐ ').replace(/^\[x\]\s/i, '☑ ')) });
      continue;
    }
    const quote = /^\s*>/.test(l);
    const part: string[] = [];
    for (; i < lines.length; i++) {
      const x = lines[i];
      if (!x.trim() || quote !== /^\s*>/.test(x)) break;
      if (part.length && !quote && (ITEM.test(x) || /^\s{0,3}(?:#{1,6}\s|```|~~~)/.test(x) || (x.includes('|') && RULE.test(lines[i + 1] ?? '')) || /^\s*\|.*\|\s*$/.test(x))) break;
      part.push(x.replace(/^\s*>\s?/, ''));
    }
    i--;
    // A long line was wrapped and goes on; a short one ("Kind regards,") ends there.
    const text = part.reduce((a, x, n) => (n ? `${a.replace(/\s+$/, '').replace(/\\$/, '')}${part[n - 1].length >= 60 && !/(?: {2}|\\)$/.test(part[n - 1]) ? ' ' : '\n'}${x.trimStart()}` : x.trim()), '');
    const last = out.at(-1);
    // An indented line under a list item belongs to it.
    if (!quote && last?.k === 'li' && /^\s{2,}/.test(l) && lines[i - part.length]?.trim()) last.runs.push({ t: '\n' }, ...inline(text));
    else out.push({ k: quote ? 'quote' : 'p', runs: inline(text) });
  }
  return out;
}

export const plain = (runs: Run[]) => runs.map((r) => r.t).join('');
/** The words a reader must find back in the file. */
export const blockText = (b: Block): string => (b.k === 'hr' ? '' : b.k === 'code' ? b.text : b.k === 'table' ? b.rows.map((r) => r.map(plain).join(' ')).join('\n') : plain(b.runs));

// ---- blocks → Markdown -----------------------------------------------------------------------------------------------------

function runsMd(runs: Run[], cell = false): string {
  return runs
    .map((r) => {
      if (r.code) return `\`${r.t}\``;
      let t = r.t.replace(/([*`[\\])/g, '\\$1').replace(/(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu, '\\_');
      if (cell) t = t.replace(/\|/g, '\\|');
      const [, a, mid, z] = /^(\s*)([\s\S]*?)(\s*)$/.exec(t)!;
      if (!mid) return cell ? t.replace(/\n/g, '<br>') : t;
      const mark = r.b && r.i ? '***' : r.b ? '**' : r.i ? '*' : '';
      const body = r.href ? (r.href === r.t ? r.t : `[${mid}](${r.href})`) : mid;
      return `${a}${mark}${body}${mark}${z}`.replace(/\n/g, cell ? '<br>' : '\n');
    })
    .join('');
}
export function toMarkdown(blocks: Block[]): string {
  let out = '';
  blocks.forEach((b, i) => {
    const text =
      b.k === 'h' ? `${'#'.repeat(b.level)} ${runsMd(b.runs)}`
      : b.k === 'li' ? `${'   '.repeat(b.level)}${b.n === undefined ? '-' : `${b.n}.`} ${runsMd(b.runs).replace(/\n/g, `\n${'   '.repeat(b.level + 1)}`)}`
      : b.k === 'quote' ? `> ${runsMd(b.runs).replace(/\n/g, '\n> ')}`
      : b.k === 'code' ? `\`\`\`\n${b.text}\n\`\`\``
      : b.k === 'hr' ? '---'
      : b.k === 'table' ? b.rows.map((r, n) => `| ${r.map((c) => runsMd(c, true)).join(' | ')} |${n ? '' : `\n|${r.map(() => '---').join('|')}|`}`).join('\n')
      : runsMd(b.runs);
    out += `${i ? (b.k === 'li' && blocks[i - 1].k === 'li' ? '\n' : '\n\n') : ''}${text}`;
  });
  return out;
}

// ---- the Word file ---------------------------------------------------------------------------------------------------------

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
/** A4 with 2.5 cm around it, in twentieths of a point. */
const ROOM = 9070;

export function writeDocx(blocks: Block[]): Buffer {
  const links: string[] = [];
  const starts: number[] = [];
  const runs = (list: Run[], bold = false) =>
    list
      .map((r) => {
        const look = `${r.href ? '<w:rStyle w:val="Hyperlink"/>' : ''}${r.code ? '<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/>' : ''}${r.b || bold ? '<w:b/>' : ''}${r.i ? '<w:i/>' : ''}`;
        const body = r.t.split('\n').map((t) => (t ? `<w:t xml:space="preserve">${esc(t)}</w:t>` : '')).join('<w:br/>');
        const run = `<w:r>${look ? `<w:rPr>${look}</w:rPr>` : ''}${body}</w:r>`;
        if (!r.href) return run;
        if (!links.includes(r.href)) links.push(r.href);
        return `<w:hyperlink r:id="link${links.indexOf(r.href) + 1}" w:history="1">${run}</w:hyperlink>`;
      })
      .join('');
  const p = (props: string, body: string) => `<w:p>${props ? `<w:pPr>${props}</w:pPr>` : ''}${body}</w:p>`;
  const table = (rows: Run[][][]) => {
    const n = rows[0].length;
    // Wider columns for longer texts, none thinner than half an even share.
    const long = Array.from({ length: n }, (_, c) => Math.max(4, ...rows.map((r) => Math.min(60, plain(r[c]).length))));
    const all = long.reduce((a, b) => a + b, 0);
    const wide = long.map((x) => Math.floor(ROOM * (0.5 / n + (0.5 * x) / all)));
    const numeric = Array.from({ length: n }, (_, c) => rows.slice(1).filter((r) => plain(r[c]).trim()).every((r) => cellNumber(plain(r[c])) !== undefined));
    const side = (s: string) => `<w:${s} w:val="single" w:sz="4" w:space="0" w:color="BFBFBF"/>`;
    return `<w:tbl><w:tblPr><w:tblW w:w="${wide.reduce((a, b) => a + b, 0)}" w:type="dxa"/><w:tblBorders>${['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map(side).join('')}</w:tblBorders><w:tblCellMar><w:left w:w="100" w:type="dxa"/><w:right w:w="100" w:type="dxa"/></w:tblCellMar></w:tblPr><w:tblGrid>${wide.map((x) => `<w:gridCol w:w="${x}"/>`).join('')}</w:tblGrid>${rows
      .map((r, i) => `<w:tr><w:trPr><w:cantSplit/>${i ? '' : '<w:tblHeader/>'}</w:trPr>${r.map((c, k) => `<w:tc><w:tcPr><w:tcW w:w="${wide[k]}" w:type="dxa"/>${i ? '' : '<w:shd w:val="clear" w:color="auto" w:fill="F2F2F2"/>'}</w:tcPr>${p(`<w:spacing w:before="40" w:after="40"/>${numeric[k] && rows.length > 1 ? '<w:jc w:val="right"/>' : ''}`, runs(c, !i))}</w:tc>`).join('')}</w:tr>`)
      .join('')}</w:tbl><w:p/>`;
  };
  let list = 0;
  const body = blocks
    .map((b, i) => {
      if (b.k === 'h') return p(`<w:pStyle w:val="Heading${b.level}"/>`, runs(b.runs));
      if (b.k === 'quote') return p('<w:pStyle w:val="Quote"/>', runs(b.runs));
      if (b.k === 'code') return p('<w:pStyle w:val="Code"/>', runs([{ t: b.text }]));
      if (b.k === 'hr') return p('<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="BFBFBF"/></w:pBdr>', '');
      if (b.k === 'table') return table(b.rows);
      if (b.k === 'p') return p('', runs(b.runs));
      if (b.n !== undefined && (b.level === 0 || !list)) {
        // A new numbered list starts at its own number again.
        const before = blocks.slice(0, i).reverse();
        const gap = before.findIndex((x) => x.k !== 'li');
        const same = (gap < 0 ? before : before.slice(0, gap)).some((x) => x.k === 'li' && x.n !== undefined && x.level === 0);
        if (!same) list = starts.push(b.n) + 1;
      }
      return p(`<w:pStyle w:val="ListParagraph"/><w:numPr><w:ilvl w:val="${b.level}"/><w:numId w:val="${b.n === undefined ? 1 : list}"/></w:numPr>`, runs(b.runs));
    })
    .join('');
  const level = (n: number, fmt: string, text: string) => `<w:lvl w:ilvl="${n}"><w:start w:val="1"/><w:numFmt w:val="${fmt}"/><w:lvlText w:val="${text}"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="${(n + 1) * 500}" w:hanging="360"/></w:pPr></w:lvl>`;
  const numbering = `${XML}<w:numbering ${W}><w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="hybridMultilevel"/>${['•', '–', '•', '–'].map((t, n) => level(n, 'bullet', t)).join('')}</w:abstractNum><w:abstractNum w:abstractNumId="1"><w:multiLevelType w:val="multilevel"/>${[0, 1, 2, 3].map((n) => level(n, n % 2 ? 'lowerLetter' : 'decimal', `%${n + 1}.`)).join('')}</w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>${starts.map((s, i) => `<w:num w:numId="${i + 2}"><w:abstractNumId w:val="1"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="${s}"/></w:lvlOverride></w:num>`).join('')}</w:numbering>`;
  const style = (id: string, name: string, pPr: string, rPr: string, based = '<w:basedOn w:val="Normal"/>') => `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/>${based}${/^Heading/.test(id) ? '<w:next w:val="Normal"/>' : ''}<w:qFormat/><w:pPr>${pPr}</w:pPr><w:rPr>${rPr}</w:rPr></w:style>`;
  const styles = `${XML}<w:styles ${W}><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Calibri" w:cs="Calibri"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="140" w:line="269" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>${[36, 28, 24, 22, 22, 22].map((sz, i) => style(`Heading${i + 1}`, `heading ${i + 1}`, `<w:keepNext/><w:spacing w:before="${i ? 260 : 120}" w:after="100"/><w:outlineLvl w:val="${i}"/>`, `<w:b/><w:color w:val="1F3864"/><w:sz w:val="${sz}"/>`)).join('')}${style('ListParagraph', 'List Paragraph', '<w:spacing w:after="60"/>', '')}${style('Quote', 'Quote', '<w:pBdr><w:left w:val="single" w:sz="18" w:space="8" w:color="BFBFBF"/></w:pBdr><w:ind w:left="360"/>', '<w:i/><w:color w:val="595959"/>')}${style('Code', 'Code', '<w:shd w:val="clear" w:color="auto" w:fill="F2F2F2"/>', '<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/><w:sz w:val="19"/>')}<w:style w:type="character" w:styleId="Hyperlink"><w:name w:val="Hyperlink"/><w:rPr><w:color w:val="0563C1"/><w:u w:val="single"/></w:rPr></w:style></w:styles>`;
  const type = 'application/vnd.openxmlformats-officedocument.wordprocessingml';
  return createZip([
    { name: '[Content_Types].xml', data: `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="${type}.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="${type}.styles+xml"/><Override PartName="/word/numbering.xml" ContentType="${type}.numbering+xml"/></Types>` },
    { name: '_rels/.rels', data: `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="word/document.xml"/></Relationships>` },
    { name: 'word/document.xml', data: `${XML}<w:document ${W}><w:body>${body}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1418" w:right="1418" w:bottom="1418" w:left="1418" w:header="709" w:footer="709" w:gutter="0"/></w:sectPr></w:body></w:document>` },
    { name: 'word/_rels/document.xml.rels', data: `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/styles" Target="styles.xml"/><Relationship Id="rId2" Type="${REL}/numbering" Target="numbering.xml"/>${links.map((l, i) => `<Relationship Id="link${i + 1}" Type="${REL}/hyperlink" Target="${esc(l)}" TargetMode="External"/>`).join('')}</Relationships>` },
    { name: 'word/styles.xml', data: styles },
    { name: 'word/numbering.xml', data: numbering },
  ]);
}

/** A Word file as blocks: ours comes back whole; from another one the text, headings, lists, tables and links. */
export function readDocx(data: Buffer): Block[] {
  const zip = new Map(readZip(data, LIMITS).map((e) => [e.name, e]));
  const get = (n: string) => zip.get(n)?.data?.toString() ?? '';
  const xml = /<w:body>([\s\S]*)<\/w:body>/.exec(get('word/document.xml'))?.[1];
  if (xml === undefined) throw new Error('it is not a Word file');
  const links = new Map([...get('word/_rels/document.xml.rels').matchAll(/<Relationship\s[^>]*>/g)].map((m) => [attr(m[0], 'Id'), unxml(attr(m[0], 'Target') ?? '')]));
  // The style names are always English inside the file ("heading 1"), also in a Dutch Word where the id is "Kop1".
  const names = new Map([...get('word/styles.xml').matchAll(/<w:style\s[^>]*w:styleId="([^"]*)"[^>]*>([\s\S]*?)<\/w:style>/g)].map((m) => [m[1], (/<w:name\s+w:val="([^"]*)"/.exec(m[2])?.[1] ?? '').toLowerCase()]));
  const num = get('word/numbering.xml');
  const abstract = new Map([...num.matchAll(/<w:abstractNum\s[^>]*w:abstractNumId="(\d+)"[\s\S]*?<\/w:abstractNum>/g)].map((m) => [m[1], [...m[0].matchAll(/<w:numFmt\s+w:val="([^"]*)"/g)].map((x) => x[1])]));
  const nums = new Map([...num.matchAll(/<w:num\s[^>]*w:numId="(\d+)"[^>]*>([\s\S]*?)<\/w:num>/g)].map((m) => [m[1], { formats: abstract.get(/<w:abstractNumId\s+w:val="(\d+)"/.exec(m[2])?.[1] ?? '') ?? [], start: Number(/<w:startOverride\s+w:val="(\d+)"/.exec(m[2])?.[1] ?? 1) }]));
  const on = (props: string, tag: string) => new RegExp(`<w:${tag}(?:\\s+w:val="(?:1|true|on)")?\\s*/>`).test(props);
  const runs = (part: string, skipBold = false): Run[] => {
    const out: Run[] = [];
    for (const m of part.matchAll(/<w:hyperlink(\s[^>]*)?>|<\/w:hyperlink>|<w:r(?:\s[^>]*)?>([\s\S]*?)<\/w:r>/g)) {
      if (m[0].startsWith('<w:hyperlink')) href = links.get(attr(m[1] ?? '', 'r:id'));
      else if (m[0].startsWith('</')) href = undefined;
      else {
        const props = /<w:rPr>([\s\S]*?)<\/w:rPr>/.exec(m[2])?.[1] ?? '';
        const t = [...m[2].matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:(br|cr|tab)(?:\s[^>]*)?\/>/g)].map((x) => (x[2] ? (x[2] === 'tab' ? ' ' : '\n') : unxml(x[1]))).join('');
        if (!t) continue;
        const r: Run = { t, ...(on(props, 'b') && !skipBold && { b: true }), ...(on(props, 'i') && { i: true }), ...(/w:ascii="(?:Consolas|Courier)/.test(props) && { code: true }), ...(href && { href }) };
        const last = out.at(-1);
        if (last && sameLook(last, r)) last.t += t;
        else out.push(r);
      }
    }
    return out;
  };
  let href: string | undefined;
  const count = new Map<string, number>();
  const out: Block[] = [];
  for (const m of xml.matchAll(/<w:tbl>([\s\S]*?)<\/w:tbl>|<w:p(?:\s[^>]*)?>([\s\S]*?)<\/w:p>|<w:p(?:\s[^>]*)?\/>/g)) {
    if (m[1] !== undefined) {
      const rows = [...m[1].matchAll(/<w:tr[\s>][\s\S]*?<\/w:tr>/g)].map((r, i) => [...r[0].matchAll(/<w:tc[\s>][\s\S]*?<\/w:tc>/g)].map((c) => [...c[0].matchAll(/<w:p(?:\s[^>]*)?>([\s\S]*?)<\/w:p>/g)].flatMap((x, n) => [...(n ? [{ t: '\n' }] : []), ...runs(x[1], !i)])));
      const wide = Math.max(0, ...rows.map((r) => r.length));
      if (wide) out.push({ k: 'table', rows: rows.map((r) => [...r, ...Array.from({ length: wide - r.length }, () => [] as Run[])]) });
      continue;
    }
    const part = m[2] ?? '';
    const props = /<w:pPr>([\s\S]*?)<\/w:pPr>/.exec(part)?.[1] ?? '';
    const list = runs(part);
    if (!plain(list).trim()) {
      if (/<w:pBdr>\s*<w:bottom/.test(props)) out.push({ k: 'hr' });
      continue;
    }
    const id = /<w:pStyle\s+w:val="([^"]*)"/.exec(props)?.[1] ?? '';
    const name = names.get(id) ?? id.toLowerCase();
    const h = name === 'title' ? '1' : /^heading\s?(\d)/.exec(name)?.[1];
    const numId = /<w:numId\s+w:val="(\d+)"/.exec(props)?.[1];
    if (h) out.push({ k: 'h', level: Math.min(6, Number(h)), runs: list.map((r) => ({ ...r, b: undefined })) });
    else if (numId && numId !== '0') {
      const level = Math.min(3, Number(/<w:ilvl\s+w:val="(\d+)"/.exec(props)?.[1] ?? 0));
      const def = nums.get(numId);
      const bullet = (def?.formats[level] ?? 'bullet') === 'bullet';
      const key = `${numId}/${level}`;
      const n = (count.get(key) ?? (level ? 1 : (def?.start ?? 1)) - 1) + 1;
      if (!bullet) count.set(key, n);
      for (let k = level + 1; k < 4; k++) count.delete(`${numId}/${k}`);
      out.push({ k: 'li', level, ...(!bullet && { n }), runs: list });
    } else if (name === 'code') out.push({ k: 'code', text: plain(list) });
    else out.push({ k: /quote/.test(name) ? 'quote' : 'p', runs: list });
  }
  return out;
}
