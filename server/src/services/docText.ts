// R244: the text of an office file or PDF, so a file dropped in the chat can really be read (before, an Excel or PDF was
// "not plain text" and the model guessed or asked). Tables also get their totals worked out by code: small models count
// wrong.
import { extname } from 'node:path';
import { readZip } from './zip.js';

export interface Sheet {
  name: string;
  rows: string[][];
}
export const isTable = (name: string) => /\.(xlsx|xlsm|csv|tsv)$/i.test(name);
export const isDoc = (name: string) => /\.(xlsx|xlsm|docx|pptx|pdf)$/i.test(name);

export const LIMITS = { file: 60 * 1024 * 1024, total: 200 * 1024 * 1024 };
export const unxml = (s: string) =>
  s.replace(/&(?:#(\d+)|#x([\da-f]+)|(lt|gt|quot|apos|amp));/gi, (_, d, h, n) => (d ? String.fromCodePoint(Number(d)) : h ? String.fromCodePoint(parseInt(h, 16)) : ({ lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' } as Record<string, string>)[String(n).toLowerCase()]));
export const texts = (xml: string, tag: string) => [...xml.matchAll(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'g'))].map((m) => unxml(m[1])).join('');
export const attr = (tag: string, name: string) => new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];

/** 45000 → 2023-03-15 (Excel counts days from 1899-12-30); with a part of a day: the time too. */
function excelDate(n: number): string {
  const d = new Date(Math.round((n - 25569) * 86_400_000));
  if (Number.isNaN(d.getTime())) return String(n);
  const iso = d.toISOString();
  return n < 1 ? iso.slice(11, 16) : n % 1 ? iso.slice(0, 16).replace('T', ' ') : iso.slice(0, 10);
}

function xlsxSheets(data: Buffer): Sheet[] {
  const zip = new Map(readZip(data, LIMITS).map((e) => [e.name, e]));
  const get = (n: string) => zip.get(n)?.data?.toString() ?? '';
  const shared = [...get('xl/sharedStrings.xml').matchAll(/<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/g)].map((m) => texts(m[1].replace(/<rPh[\s\S]*?<\/rPh>/g, ''), 't'));
  const styles = get('xl/styles.xml');
  const custom = new Map([...styles.matchAll(/<numFmt\s[^>]*>/g)].map((m) => [attr(m[0], 'numFmtId'), unxml(attr(m[0], 'formatCode') ?? '')]));
  const xfs = /<cellXfs[\s\S]*?<\/cellXfs>/.exec(styles)?.[0] ?? '';
  const dated = [...xfs.matchAll(/<xf\s[^>]*>/g)].map((m) => {
    const id = attr(m[0], 'numFmtId') ?? '0';
    const n = Number(id);
    return (n >= 14 && n <= 22) || (n >= 45 && n <= 47) || /[ymdh]/i.test((custom.get(id) ?? '').replace(/"[^"]*"|\[[^\]]*\]|\\./g, ''));
  });
  const rels = new Map([...get('xl/_rels/workbook.xml.rels').matchAll(/<Relationship\s[^>]*>/g)].map((m) => [attr(m[0], 'Id'), (attr(m[0], 'Target') ?? '').replace(/^\/?(?:xl\/)?/, 'xl/')]));
  const out: Sheet[] = [];
  for (const m of get('xl/workbook.xml').matchAll(/<sheet\s[^>]*>/g)) {
    const xml = get(rels.get(attr(m[0], 'r:id')) ?? '');
    const rows: string[][] = [];
    for (const r of xml.matchAll(/<row(?:\s[^>]*)?>([\s\S]*?)<\/row>/g)) {
      const row: string[] = [];
      for (const c of r[1].matchAll(/<c(\s[^>]*?)?(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const head = c[1] ?? '';
        const ref = attr(head, 'r')?.replace(/\d+/g, '');
        const at = ref ? [...ref].reduce((a, ch) => a * 26 + ch.charCodeAt(0) - 64, 0) - 1 : row.length;
        if (at > 500) continue;
        const type = attr(head, 't');
        const body = c[2] ?? '';
        const v = /<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/.exec(body)?.[1];
        const f = /<f(?:\s[^>]*)?>([\s\S]*?)<\/f>/.exec(body)?.[1];
        const value =
          type === 'inlineStr' ? texts(body, 't')
          : v === undefined ? (f ? `=${unxml(f)}` : '')
          : type === 's' ? shared[Number(v)] ?? ''
          : type === 'b' ? (v === '1' ? 'TRUE' : 'FALSE')
          : type === 'str' || type === 'e' ? unxml(v)
          : dated[Number(attr(head, 's') ?? 0)] ? excelDate(Number(v))
          : String(Number(Number(v).toPrecision(15)));
        while (row.length < at) row.push('');
        row[at] = value.trim();
      }
      if (row.some(Boolean)) rows.push(row);
      if (rows.length >= 100_000) break;
    }
    out.push({ name: unxml(attr(m[0], 'name') ?? `Sheet ${out.length + 1}`), rows });
  }
  return out;
}

/** `blank`: keep empty lines (R290: cell addresses must stay right). */
export function csvSheet(name: string, text: string, blank = false): Sheet {
  const first = text.split(/\r?\n/, 1)[0];
  const sep = /\.tsv$/i.test(name) ? '\t' : ([';', ',', '\t', '|'] as const).map((s) => [s, first.split(s).length] as const).sort((a, b) => b[1] - a[1])[0][0];
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  const end = () => (row.push(cell.trim()), (cell = ''));
  const line = () => (end(), (blank || row.some(Boolean)) && rows.push(row), (row = []));
  for (let i = 0; i < text.length && rows.length < 100_000; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch !== '"') cell += ch;
      else if (text[i + 1] === '"') (cell += '"'), i++;
      else quoted = false;
    } else if (ch === '"' && !cell.trim()) (quoted = true), (cell = '');
    else if (ch === sep) end();
    else if (ch === '\n') line();
    else if (ch !== '\r') cell += ch;
  }
  if (cell || row.length) line();
  return { name, rows };
}

/** The sheets of an Excel or CSV file. */
export const readTable = (name: string, data: Buffer): Sheet[] => (/\.(csv|tsv)$/i.test(name) ? [csvSheet(name, data.toString('utf8').replace(/^\uFEFF/, ''))] : xlsxSheets(data));

/** "1.234,50", "€ 1,234.50", "12%" → a number; a date, a code or plain words → undefined. */
export function cellNumber(v: string | undefined): number | undefined {
  let t = (v ?? '').replace(/[\s€$£%\u00a0]|EUR|USD/g, '');
  if (!/^[-+(]?\d[\d.,']*\)?$/.test(t)) return undefined;
  const minus = /^\(.*\)$/.test(t) || t.startsWith('-');
  t = t.replace(/[()+\-']/g, '');
  if (/^0\d+$/.test(t)) return undefined; // 0612345678, 007: a code
  const dot = t.lastIndexOf('.');
  const comma = t.lastIndexOf(',');
  if (dot >= 0 && comma >= 0) t = dot > comma ? t.replace(/,/g, '') : t.replace(/\./g, '').replace(',', '.');
  else if (comma >= 0) t = /^\d{1,3}(,\d{3})+$/.test(t) ? t.replace(/,/g, '') : t.replace(',', '.');
  else if ((t.match(/\./g) ?? []).length > 1) t = t.replace(/\./g, '');
  const n = Number(t);
  return Number.isFinite(n) ? (minus ? -n : n) : undefined;
}
export const showNumber = (n: number) => String(Math.round(n * 100) / 100);

/** The header row and what is under it: the first row with two or more filled cells. */
export function tableOf(s: Sheet): { head: string[]; body: string[][] } {
  const at = Math.max(0, s.rows.findIndex((r) => r.filter(Boolean).length >= 2));
  const wide = Math.max(0, ...s.rows.slice(at, at + 200).map((r) => r.length));
  const head = Array.from({ length: wide }, (_, i) => s.rows[at]?.[i] || `Column ${i + 1}`);
  // A total line at the end of the sheet is not a row to add up again.
  const body = s.rows.slice(at + 1).filter((r) => !r.some((c) => /^(grand |sub)?tota+l(en)?\b/i.test(c)));
  return { head, body };
}

const COUNT = /\b(pieces|pcs|qty|quantity|units|amount sold|hours|aantal|stuks|uren)\b/i;
const EACH = /\b(price|prijs|rate|tarief|cost|each|per (?:unit|piece|hour|stuk|uur))\b/i;

/** What code worked out of one sheet: totals, and totals per group and month. */
export function tableFacts(s: Sheet): string {
  const { head, body } = tableOf(s);
  if (body.length < 2) return '';
  const nums = head.map((_, i) => {
    const filled = body.filter((r) => r[i]);
    return filled.length > 0 && filled.filter((r) => cellNumber(r[i]) !== undefined).length >= filled.length * 0.8;
  });
  const cols = head.flatMap((h, i) => (nums[i] && !/\b(id|nr|no|number|year|jaar|code|zip|postcode)\b/i.test(h) ? [{ name: h, of: (r: string[]) => cellNumber(r[i]) }] : []));
  const count = head.findIndex((h, i) => nums[i] && COUNT.test(h));
  const each = head.findIndex((h, i) => nums[i] && i !== count && EACH.test(h) && !/tota/i.test(h));
  if (count >= 0 && each >= 0) cols.unshift({ name: `${head[count]} × ${head[each]}`, of: (r) => (cellNumber(r[count]) === undefined || cellNumber(r[each]) === undefined ? undefined : cellNumber(r[count])! * cellNumber(r[each])!) });
  if (!cols.length) return '';
  const sum = (rows: string[][], c: (typeof cols)[0]) => rows.reduce((a, r) => a + (c.of(r) ?? 0), 0);
  const out = cols.slice(0, 8).map((c) => {
    const v = body.map(c.of).filter((x): x is number => x !== undefined);
    return `- ${c.name}: total ${showNumber(v.reduce((a, b) => a + b, 0))}, average ${showNumber(v.reduce((a, b) => a + b, 0) / Math.max(1, v.length))}, lowest ${showNumber(v.reduce((a, b) => Math.min(a, b), Infinity))}, highest ${showNumber(v.reduce((a, b) => Math.max(a, b), -Infinity))}`;
  });
  let groups = 0;
  for (const [i, h] of head.entries()) {
    if (nums[i] || groups >= 4) continue;
    const dates = body.filter((r) => /^\d{4}-\d{2}-\d{2}/.test(r[i] ?? '')).length > body.length * 0.8;
    const by = new Map<string, string[][]>();
    for (const r of body) if (r[i]) by.set(dates ? r[i].slice(0, 7) : r[i], [...(by.get(dates ? r[i].slice(0, 7) : r[i]) ?? []), r]);
    if (by.size < 2 || by.size > 30 || by.size > body.length * 0.7) continue;
    groups++;
    for (const c of cols.filter((_, n) => n < 3)) if (!EACH.test(c.name) || c.name.includes('×')) out.push(`- ${c.name} per ${dates ? `month of ${h}` : h}: ${[...by].map(([k, rows]) => `${k} ${showNumber(sum(rows, c))}`).join(', ')}`);
  }
  return out.join('\n');
}

function sheetText(s: Sheet, max: number): string {
  const { head, body } = tableOf(s);
  const facts = tableFacts(s);
  let table = head.join(' | ');
  let shown = 0;
  for (const r of body) {
    const line = `\n${head.map((_, i) => r[i] ?? '').join(' | ')}`;
    if (table.length + line.length > max) break;
    table += line;
    shown++;
  }
  return `## Sheet "${s.name}" (${body.length} rows)${facts ? `\nWorked out by code over ALL rows (exact, use these numbers):\n${facts}` : ''}\n\n${table}${shown < body.length ? `\n(only the first ${shown} of ${body.length} rows are shown; use table_math for sums over all rows)` : ''}`;
}

/** The readable text of an Excel, CSV, Word, PowerPoint or PDF file. Throws with a clear reason when there is none. */
export async function docText(name: string, data: Buffer, max: number): Promise<string> {
  const ext = extname(name).toLowerCase();
  if (isTable(name)) {
    const sheets = readTable(name, data).filter((s) => s.rows.length);
    if (!sheets.length) throw new Error('the sheets are empty');
    return sheets.slice(0, 20).map((s) => sheetText(s, Math.floor(max / Math.min(20, sheets.length)))).join('\n\n');
  }
  if (ext === '.docx' || ext === '.pptx') {
    const zip = readZip(data, LIMITS);
    const para = (xml: string, p: string, t: string) =>
      [...xml.matchAll(new RegExp(`<${p}(?:\\s[^>]*)?>([\\s\\S]*?)</${p}>`, 'g'))].map((m) => texts(m[1].replace(/<(?:w:tab|w:br|a:br)\s*\/>/g, `<${t}> </${t}>`), t)).filter((x) => x.trim()).join('\n');
    if (ext === '.docx') {
      const xml = zip.find((e) => e.name === 'word/document.xml')?.data?.toString() ?? '';
      // A table row on one line, its cells apart.
      const rows = xml.replace(/<w:tr[\s>][\s\S]*?<\/w:tr>/g, (tr) => `<w:p><w:t>${[...tr.matchAll(/<w:tc[\s>][\s\S]*?<\/w:tc>/g)].map((c) => [...c[0].matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)].map((x) => x[1]).join('')).join(' | ')}</w:t></w:p>`);
      const text = para(rows, 'w:p', 'w:t');
      if (!text) throw new Error('there is no text in it');
      return text;
    }
    const slides = zip.filter((e) => /^ppt\/slides\/slide\d+\.xml$/.test(e.name)).sort((a, b) => Number(/\d+/.exec(a.name)) - Number(/\d+/.exec(b.name)));
    return slides.map((e, i) => `## Slide ${i + 1}\n${para(e.data!.toString(), 'a:p', 'a:t')}`).join('\n\n');
  }
  if (ext === '.pdf') {
    const { extractText, getDocumentProxy } = await import('unpdf');
    const pdf = await getDocumentProxy(new Uint8Array(data));
    const { text } = await extractText(pdf, { mergePages: false });
    if (text.join('').replace(/\s/g, '').length < 10) throw new Error('its pages hold no text, only pictures (a scan)');
    return text.map((t, i) => `## Page ${i + 1}\n${t.trim()}`).join('\n\n');
  }
  throw new Error(`a ${ext || 'binary'} file cannot be read as text`);
}
