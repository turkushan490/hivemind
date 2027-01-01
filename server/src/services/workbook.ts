// R290: a real Excel workbook from what a small model can write: a CSV or Markdown table, or rows as JSON. Code makes the
// numbers, dates, formats, widths and totals. Text that only looks like a formula stays text: a formula is only what the
// model gives as a formula (a {"formula": …} cell or the "formulas" field) or the SUM code itself puts in a total row.
import { attr, cellNumber, csvSheet, LIMITS, readTable, showNumber, texts, unxml } from './docText.js';
import { cellAt, cellName, cleanFormula, colIndex, colName, FormulaError, moved, tidy, workOut, type Ref, type Val } from './formula.js';
import { createZip, readZip } from './zip.js';

export interface Cell {
  v: Val;
  /** The formula, without "=". */
  f?: string;
  /** Excel's number format; none = General. */
  z?: string;
  bold?: boolean;
  /** RRGGBB. */
  fill?: string;
  color?: string;
  wrap?: boolean;
}
export interface WSheet {
  name: string;
  /** Every row at its own place, empty ones too. */
  rows: (Cell | undefined)[][];
  widths?: number[];
  /** A real Excel chart of its number columns, next to the table. */
  chart?: ChartKind;
}
export const CHARTS = ['column', 'bar', 'line', 'pie'] as const;
export type ChartKind = (typeof CHARTS)[number];
export interface Book {
  sheets: WSheet[];
  /** A formula only Excel can work out: it does so when it opens the file. */
  recalc?: boolean;
}
export interface BookOptions {
  /** Add a total row when there is none. */
  total?: boolean;
  /** {"D2": "=B2*C2", "D2:D9": "=B2*C2"} (a range: filled down). */
  formulas?: Record<string, unknown>;
  /** Column (its header or letter) → euro, dollar, pound, percent, number, date, text or an Excel format. */
  formats?: Record<string, unknown>;
  headerColor?: string;
  chart?: ChartKind;
}

const MAX_COLS = 200;
const DATE = 'yyyy-mm-dd';
const FORMATS: Record<string, string> = {
  euro: '"€" #,##0.00', eur: '"€" #,##0.00', '€': '"€" #,##0.00', dollar: '"$" #,##0.00', usd: '"$" #,##0.00', $: '"$" #,##0.00', pound: '"£" #,##0.00', gbp: '"£" #,##0.00', '£': '"£" #,##0.00',
  percent: '0.0%', percentage: '0.0%', '%': '0.0%', number: '#,##0.00', decimal: '#,##0.00', integer: '#,##0', whole: '#,##0', date: DATE, text: '@',
};
const COLORS: Record<string, string> = {
  blue: '2F5597', darkblue: '1F3864', lightblue: 'BDD7EE', green: '548235', darkgreen: '375623', lightgreen: 'C6E0B4', red: 'C00000', darkred: '800000', orange: 'ED7D31', yellow: 'FFD966', purple: '7030A0', pink: 'F4B6D2',
  grey: 'BFBFBF', gray: 'BFBFBF', darkgrey: '595959', darkgray: '595959', lightgrey: 'E7E6E6', lightgray: 'E7E6E6', black: '000000', white: 'FFFFFF', teal: '008080', brown: '7B4B2A', gold: 'BF9000',
  blauw: '2F5597', donkerblauw: '1F3864', lichtblauw: 'BDD7EE', groen: '548235', rood: 'C00000', oranje: 'ED7D31', geel: 'FFD966', paars: '7030A0', roze: 'F4B6D2', grijs: 'BFBFBF', zwart: '000000', wit: 'FFFFFF', mavi: '2F5597', yesil: '548235', kirmizi: 'C00000',
};
export function colorOf(name: string): string {
  const t = name.trim();
  const hex = /^#?([\da-f]{6}|[\da-f]{3})$/i.exec(t)?.[1];
  if (hex) return (hex.length === 3 ? [...hex].map((h) => h + h).join('') : hex).toUpperCase();
  const c = COLORS[t.toLowerCase().normalize('NFD').replace(/[^a-zı]/g, '').replace(/ı/g, 'i')];
  if (!c) throw new Error(`I do not know the colour "${name}". Use a name like blue, light blue, green, or a code like #2F5597`);
  return c;
}
const dark = (hex: string) => [0, 2, 4].reduce((n, i) => n + parseInt(hex.slice(i, i + 2), 16) * [0.299, 0.587, 0.114][i / 2], 0) < 150;

function formatOf(v: unknown): string {
  const t = String(v ?? '').trim();
  const known = FORMATS[t.toLowerCase()];
  if (known) return known;
  if (/^[^a-z]*[#0][^a-z]*$/i.test(t) || /^[ymdhs\-/.: ]+$/i.test(t)) return t;
  throw new Error(`I do not know the format "${t}". Use euro, dollar, pound, percent, number, integer, date or text`);
}
const isDateFormat = (z = '') => /[ymdh]/i.test(z.replace(/"[^"]*"|\[[^\]]*\]|\\./g, ''));

// ---- one cell from text ----------------------------------------------------------------------------------------------------

const day = (y: number, m: number, d: number): number | undefined => {
  const t = new Date(Date.UTC(y, m - 1, d));
  return y >= 1901 && y < 2200 && t.getUTCMonth() === m - 1 && t.getUTCDate() === d ? t.getTime() / 86_400_000 + 25569 : undefined;
};
/** "€ 1.234,50", "12%", "2026-12-28", "28-12-2026", "950" → a real number with its format; anything else stays text. */
export function typed(text: string): Cell {
  const t = text.trim();
  if (!t) return { v: null };
  let m = /^(\d{4})-(\d\d)-(\d\d)(?:[T ](\d\d):(\d\d)(?::\d\d)?)?$/.exec(t);
  if (m) {
    const n = day(Number(m[1]), Number(m[2]), Number(m[3]));
    if (n !== undefined) return m[4] ? { v: n + (Number(m[4]) * 60 + Number(m[5])) / 1440, z: `${DATE} hh:mm` } : { v: n, z: DATE };
  }
  // 28-12-2026 and 28.12.2026: day first. With "/" only when it can be read in one way.
  m = /^(\d{1,2})([-./])(\d{1,2})\2(\d{4})$/.exec(t);
  if (m) {
    const [a, b, y] = [Number(m[1]), Number(m[3]), Number(m[4])];
    const n = m[2] === '/' && a <= 12 && b <= 12 && a !== b ? undefined : (day(y, b, a) ?? (m[2] === '/' ? day(y, a, b) : undefined));
    return n === undefined ? { v: t } : { v: n, z: m[2] === '/' ? 'dd/mm/yyyy' : 'dd-mm-yyyy' };
  }
  const bare = t.replace(/[\s\u00a0]/g, '');
  const cur = /^[-+(]*(€|\$|£|EUR|USD|GBP)|(€|\$|£|EUR|USD|GBP)\)?$/i.exec(bare);
  const pct = /%$/.test(bare);
  let num = bare.replace(/€|\$|£|EUR|USD|GBP/gi, '').replace(/%$/, '').replace(/,-+$/, '');
  // "1.2.3" and an IP address are no numbers; more than 15 digits is a code (Excel would round it).
  if ((num.match(/\./g) ?? []).length > 1 && (!/^-?\d{1,3}(\.\d{3})+(,\d+)?$/.test(num) || (!cur && num.split('.').length === 4))) return { v: t };
  if (num.replace(/\D/g, '').length > 15 || /^\+/.test(num)) return { v: t };
  if (cur && /^-?\d{1,3}\.\d{3}$/.test(num)) num = num.replace('.', '');
  // Only "3,-" style and grouped digits may hold spaces ("12 345"); "12 5" is text.
  if (/\d\s+\d/.test(t) && !/^\D*\d{1,3}(\s\d{3})+([.,]\d+)?\D*$/.test(t)) return { v: t };
  const n = cellNumber(num);
  if (n === undefined) return { v: t };
  if (pct) return { v: tidy(n / 100), z: Number.isInteger(n) ? '0%' : '0.0#%' };
  return cur ? { v: n, z: formatOf(cur[1] ?? cur[2]) } : { v: n };
}

const plainMd = (t: string) =>
  t.replace(/<br\s*\/?>/gi, '\n').replace(/\\([|*_`])/g, '$1').replace(/(\*\*|__)(.+?)\1/g, '$2').replace(/^`([^`]+)`$/, '$1').replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, (_, a: string, u: string) => (a === u ? u : `${a} (${u})`)).trim();

function fromJson(v: unknown): Cell {
  if (v === null || v === undefined) return { v: null };
  if (typeof v === 'number') return { v: Number.isFinite(v) ? v : null };
  if (typeof v === 'boolean') return { v };
  if (typeof v === 'string') return typed(v);
  const o = v as Record<string, unknown>;
  const f = o.formula ?? o.f;
  const z = o.format === undefined ? {} : { z: formatOf(o.format) };
  if (typeof f === 'string' && f.trim()) return { v: null, f: cleanFormula(f), ...z };
  if ('value' in o || 'v' in o) return { ...fromJson(o.value ?? o.v), ...z };
  return { v: JSON.stringify(v) };
}

// ---- what the model wrote → sheets -----------------------------------------------------------------------------------------

type Raw = { name?: string; rows: Cell[][] };
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isCell = (v: unknown) => !isRecord(v) || 'formula' in v || 'f' in v || 'value' in v;

function jsonRows(list: unknown[], head?: unknown): Cell[][] {
  const rows: Cell[][] = [];
  const objects = list.filter((r) => isRecord(r) && !isCell(r)) as Record<string, unknown>[];
  const keys = Array.isArray(head) ? head.map((h) => (isRecord(h) ? String(h.name ?? h.header ?? h.title ?? h.key ?? '') : String(h))) : objects.length ? [...new Set(objects.flatMap((r) => Object.keys(r)))] : undefined;
  if (keys) rows.push(keys.map((k) => ({ v: k })));
  for (const r of list) rows.push(Array.isArray(r) ? r.map(fromJson) : isRecord(r) && !isCell(r) ? keys!.map((k) => fromJson(r[k])) : [fromJson(r)]);
  return rows;
}
function jsonSheets(v: unknown): Raw[] {
  const one = (o: Record<string, unknown>): Raw | undefined => {
    const rows = o.rows ?? o.data;
    const name = o.name ?? o.sheet ?? o.title;
    return Array.isArray(rows) ? { ...(typeof name === 'string' && { name }), rows: jsonRows(rows, o.columns ?? o.headers ?? o.header) } : undefined;
  };
  if (Array.isArray(v)) {
    const many = v.length && v.every((x) => isRecord(x) && Array.isArray(x.rows ?? x.data)) ? v.map((x) => one(x as Record<string, unknown>)!) : undefined;
    return many ?? [{ rows: jsonRows(v) }];
  }
  if (!isRecord(v)) return [];
  if (Array.isArray(v.sheets)) return jsonSheets(v.sheets);
  const single = one(v);
  if (single) return [single];
  const lists = Object.entries(v);
  if (lists.length && lists.every(([, x]) => Array.isArray(x) && x.every((r) => typeof r === 'object'))) return lists.map(([name, x]) => ({ name, rows: jsonRows(x as unknown[]) }));
  return [{ rows: [[{ v: 'Item' }, { v: 'Value' }], ...lists.map(([k, x]) => [{ v: k }, fromJson(x)])] }];
}

const ROW = /^\s*\|.*\|\s*$/;
const RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
function markdownSheets(text: string): { sheets: Raw[]; left: string[] } {
  const lines = text.split(/\r?\n/);
  const sheets: Raw[] = [];
  const left: string[] = [];
  let name: string | undefined;
  for (let i = 0; i < lines.length; i++) {
    const starts = ROW.test(lines[i]) || (lines[i].includes('|') && RULE.test(lines[i + 1] ?? '') && lines[i + 1].includes('-'));
    if (!starts) {
      const h = /^\s*(?:#{1,6}\s*(.+?)|\*\*(.+?)\*\*:?)\s*$/.exec(lines[i]);
      if (h) name = (h[1] ?? h[2]).replace(/^sheet\s*\d*\s*[:–-]\s*/i, '');
      else if (lines[i].trim()) left.push(lines[i].trim());
      continue;
    }
    const rows: Cell[][] = [];
    for (; i < lines.length && lines[i].includes('|'); i++) if (!RULE.test(lines[i])) rows.push(lines[i].trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/).map((c) => typed(plainMd(c))));
    i--;
    sheets.push({ ...(name && { name }), rows });
    name = undefined;
  }
  return { sheets, left };
}

function csvSheets(text: string): Raw[] {
  // "## Costs" or "# Sheet: Costs" on its own line starts another sheet.
  const parts: { name?: string; lines: string[] }[] = [{ lines: [] }];
  for (const l of text.split(/\r?\n/)) {
    const h = /^\s*(?:#{1,6}\s*(?:sheet\s*\d*\s*[:–-]\s*)?|sheet\s*:\s*)([^,;|\t]+?)\s*$/i.exec(l);
    if (h) parts.push({ name: h[1], lines: [] });
    else parts.at(-1)!.lines.push(l);
  }
  return parts.flatMap(({ name, lines }) => {
    while (lines.length && !lines[0].trim()) lines.shift();
    while (lines.length && !lines.at(-1)!.trim()) lines.pop();
    if (!lines.length) return [];
    let rows = csvSheet('x.csv', lines.join('\n'), true).rows;
    // A table lined up with spaces, or "Rent: 950" lines.
    const full = lines.filter((l) => l.trim());
    for (const by of [/\s{2,}/, /\s*:\s+/]) if (rows.every((r) => r.length < 2) && full.length > 1 && full.every((l) => l.trim().split(by).length === full[0].trim().split(by).length && by.test(l.trim()))) rows = full.map((l) => l.trim().split(by));
    rows = rows.filter((r) => !r.every((c) => /^[-=+\s]*$/.test(c)) || !r.some(Boolean));
    const wide = rows.find((r) => r.filter(Boolean).length >= 2)?.length ?? 1;
    const bad = rows.findIndex((r) => r.length > wide && r.slice(wide).some(Boolean) && !(r.filter(Boolean).length === 1 && TOTAL_WORD.test(r.find(Boolean)!)));
    if (bad >= 0) throw new Error(`Row ${bad + 1} ("${rows[bad].join(', ').slice(0, 80)}") has ${rows[bad].length} cells, the header has ${wide}. A comma inside a cell? Put that cell between "quotes", or give the rows as JSON: [["Item","Cost"],["Rent",950]]`);
    return [{ ...(name && { name }), rows: rows.map((r) => r.map((c) => typed(plainMd(c)))) }];
  });
}

const sheetName = (name: string, taken: Set<string>): string => {
  const clean = name.replace(/[[\]:*?/\\]/g, ' ').replace(/^'+|'+$/g, '').replace(/\s+/g, ' ').trim().slice(0, 31) || 'Sheet1';
  let out = clean;
  for (let n = 2; taken.has(out.toLowerCase()); n++) out = `${clean.slice(0, 27)} ${n}`;
  taken.add(out.toLowerCase());
  return out;
};

/** The table(s) in `content` as sheets, not yet laid out. `left`: lines of text outside the tables, which are not in it. */
export function readContent(content: string, title: string): { book: Book; left: string[] } {
  const text = content.replace(/^\uFEFF/, '').trim().replace(/^```[\w-]*\n([\s\S]*?)\n?```$/, '$1').trim();
  let raw: Raw[];
  let left: string[] = [];
  if (/^(\{|\[\s*[[{])/.test(text)) {
    let v: unknown;
    try {
      v = JSON.parse(text);
    } catch (e) {
      throw new Error(`The content starts like JSON but cannot be read (${(e as Error).message}). Give the rows as a CSV table, or as valid JSON: [["Item","Cost"],["Rent",950]]`);
    }
    raw = jsonSheets(v);
  } else if (text.split('\n').filter((l) => ROW.test(l)).length > 1 || /\|[^\n]*\n[^\n]*-{2,}[^\n]*\|/.test(text)) ({ sheets: raw, left } = markdownSheets(text));
  else raw = csvSheets(text);
  raw = raw.filter((s) => s.rows.some((r) => r.some((c) => c.v !== null || c.f)));
  if (!raw.length) throw new Error('There is no table in the content. Give the rows as CSV, a Markdown table or JSON: [["Item","Cost"],["Rent",950]]');
  const taken = new Set<string>();
  const sheets = raw.map((s, i) => {
    if (s.rows.some((r) => r.length > MAX_COLS)) throw new Error(`Too many columns (at most ${MAX_COLS})`);
    return { name: sheetName(s.name ?? (raw.length > 1 ? `Sheet${i + 1}` : title), taken), rows: s.rows.map((r) => r.map((c) => (c.v === null && !c.f ? undefined : c))) };
  });
  return { book: { sheets }, left };
}

// ---- the parts of a sheet --------------------------------------------------------------------------------------------------

const has = (c: Cell | undefined) => !!c && (!!c.f || (c.v !== null && c.v !== ''));
const say = (c: Cell | undefined) => String(c?.v ?? '').trim();
const PLAIN_TOTAL = /^(?:(?:grand[ -]?|eind)?(?:total|totaal)(?:\s+(?:costs?|kosten|amount|bedrag|price|prijs|expenses|uitgaven|income|inkomsten))?|totals|totalen|sum|som|gesamt|summe|(?:genel )?toplam)\s*:?$/i;
const SUBTOTAL = /^(?:sub[ -]?tota+l|ara toplam)\b/i;
const ANY_TOTAL = /^(?:grand[ -]?|eind)?(?:total|totaal)\s*(?:\(|incl|excl|ex\b|after|before|na\b|voor\b|per\b|due|to pay|te betalen|€|\$)/i;
/** A total over the totals above it. */
const GRAND = /^(?:grand|eind|genel)/i;
const LESS = /\b(?:discount|korting|rebate|deduction|refund|minus|less|indirim)\b/i;
/** Columns where a sum says nothing: a year, an id, a percentage (and, next to a number of pieces, the price each). */
const NO_SUM = /^(?:.*\b)?(?:id|nr|no|number|nummer|code|zip|postcode|phone|telefoon)\.?$|^(?:year|jaar|age|leeftijd|month|maand|week|day|dag|date|datum|rank|#)$|%|percent|procent/i;
const EACH = /\b(?:price|prijs|rate|tarief|each|stukprijs|per (?:unit|piece|hour|item|kg|stuk|uur))\b/i;
const COUNT = /\b(?:pieces|pcs|qty|quantity|units|hours|aantal|stuks|uren)\b/i;

export const headAt = (s: WSheet) => Math.max(0, s.rows.findIndex((r) => r.filter(has).length >= 2));
const widthOf = (s: WSheet) => Math.max(1, ...s.rows.map((r) => r.length));
const labelOf = (r: (Cell | undefined)[]) => say(r.find((c) => has(c) && typeof c!.v === 'string' && !c!.f));
const headers = (s: WSheet) => Array.from({ length: widthOf(s) }, (_, c) => say(s.rows[headAt(s)]?.[c]));

type Kind = 'row' | 'sub' | 'total' | 'other';
/** What every row under the header is: a plain row, a subtotal, a total, or "Total incl. VAT" and the like. */
const kinds = (s: WSheet): Map<number, Kind> => {
  const out = new Map<number, Kind>();
  const head = headAt(s);
  s.rows.forEach((r, i) => {
    if (i <= head || !r.some(has)) return;
    const l = labelOf(r);
    out.set(i, SUBTOTAL.test(l) ? 'sub' : PLAIN_TOTAL.test(l) ? 'total' : ANY_TOTAL.test(l) ? 'other' : 'row');
  });
  return out;
};

/** The sum a total row must show in a column: the formula and its value; undefined when there is nothing to add up. */
function sumFor(s: WSheet, at: number, c: number, ks = kinds(s)): { f: string; v: number; plain: boolean } | undefined {
  const before = [...ks].filter(([r]) => r < at);
  const isSub = ks.get(at) === 'sub';
  const last = before.filter(([, k]) => k === 'sub' || k === 'total').at(-1)?.[0] ?? headAt(s);
  // Over the totals above it: "Grand total", and "Total incl. VAT" under a "Total".
  const over = GRAND.test(labelOf(s.rows[at])) || ks.get(at) === 'other';
  const rows = before.filter(([r, k]) => r > last && k === 'row').map(([r]) => r);
  const subs = isSub ? [] : before.filter(([, k]) => k === 'sub' || (over && k === 'total')).map(([r]) => r);
  const n = (r: number) => (typeof s.rows[r]?.[c]?.v === 'number' ? (s.rows[r][c]!.v as number) : 0);
  const all = [...subs, ...rows];
  if (!all.some((r) => typeof s.rows[r]?.[c]?.v === 'number' && !isDateFormat(s.rows[r][c]!.z))) return;
  const range = rows.length ? `SUM(${cellName(c, rows[0])}:${cellName(c, rows.at(-1)!)})` : '';
  return { f: [...subs.map((r) => cellName(c, r)), ...(range ? [range] : [])].join('+'), v: tidy(all.reduce((a, r) => a + n(r), 0)), plain: !subs.length };
}
const near = (a: number, b: number) => Math.abs(a - b) < 0.005 + Math.abs(b) * 1e-9;

/** Columns of real numbers that make sense to add up. */
function sumColumns(s: WSheet): number[] {
  const rows = [...kinds(s)].filter(([, k]) => k === 'row').map(([r]) => s.rows[r]);
  const heads = headers(s);
  const pieces = heads.some((h) => COUNT.test(h));
  return heads.flatMap((h, c) => {
    const filled = rows.map((r) => r[c]).filter(has);
    const nums = filled.filter((x) => typeof x!.v === 'number' && !isDateFormat(x!.z) && !/%/.test(x!.z ?? ''));
    return filled.length && nums.length >= filled.length * 0.8 && !NO_SUM.test(h) && !(pieces && EACH.test(h) && !/tota/i.test(h)) ? [c] : [];
  });
}

/** R332: a row with only this, past the last column, is a total row put in the wrong place. */
const TOTAL_WORD = /^\**(?:grand |eind)?tota+l\**:?$/i;

/** Total rows become real SUM formulas. A number the model added up wrong is put right and named. */
function totals(s: WSheet, notes: string[]) {
  const cols = sumColumns(s);
  const ks = kinds(s);
  for (const [r, k] of ks) {
    if (k !== 'total' && k !== 'sub') continue;
    const row = s.rows[r];
    // R332: [null,null,"Total","=SUM(D2:D6)"] under two columns: what stands past the table goes, the word goes to the front.
    const past = (c: number) => !s.rows.some((x, i) => i !== r && !['total', 'sub'].includes(ks.get(i) ?? '') && has(x[c]));
    const word = row.findIndex((c, i) => i > 0 && typeof c?.v === 'string' && !c.f && TOTAL_WORD.test(c.v.trim()) && past(i));
    if (word > 0 && !has(row[0])) {
      row[0] = row[word];
      row.forEach((_, i) => i > 0 && past(i) && (row[i] = undefined));
    }
    // R327: ",Total": the word stands in the column of the numbers, so there was no room for the sum.
    const at = row.findIndex(has);
    // R330: ",,Total": or even in a column past the table.
    if (at > 0 && (cols.includes(at) || (!cols.includes(0) && row.filter(has).length === 1)) && typeof row[at]!.v === 'string' && !row[at]!.f) [row[0], row[at]] = [row[at], undefined];
    // "=SUM(B2:B5)" typed as text in a total row: code writes its own SUM of the rows there.
    const typedSum = (c: number) => /^=\s*(?:SUM|SOM|TOPLA|SUMME)\s*\([^()]*\)\s*$/i.test(say(row[c])) || /^=\s*(?:\$?[A-Z]{1,3}\$?\d+\s*\+?\s*)+$/i.test(say(row[c]));
    const empty = !row.some((c) => c?.f || typeof c?.v === 'number');
    for (let c = 1; c < widthOf(s); c++) {
      const cell = row[c];
      if (cell?.f) continue;
      const isNum = typeof cell?.v === 'number';
      if (!isNum && !typedSum(c) && !(empty && !has(cell) && cols.includes(c))) continue;
      const sum = sumFor(s, r, c, ks);
      if (!sum) continue;
      if (isNum && !near(cell!.v as number, sum.v)) {
        // A price column, or a subtotal with a discount under it: maybe meant so. It is named by the check, not changed.
        if (!sum.plain || !cols.includes(c) || [...ks.keys()].some((x) => LESS.test(labelOf(s.rows[x])))) continue;
        notes.push(`${cellName(c, r)}: you wrote ${showNumber(cell!.v as number)}, but the rows add up to ${showNumber(sum.v)}. The file has ${showNumber(sum.v)}: use that number in your answer.`);
      }
      while (row.length <= c) row.push(undefined);
      row[c] = { ...(isNum ? cell! : {}), v: sum.v, f: sum.f };
    }
  }
}
function addTotal(s: WSheet, notes: string[]) {
  if ([...kinds(s).values()].some((k) => k === 'total')) return;
  const cols = sumColumns(s);
  if (!cols.length) return void notes.push(`Sheet "${s.name}" has no column of numbers to add up, so there is no total row.`);
  while (s.rows.length && !s.rows.at(-1)!.some(has)) s.rows.pop();
  const at = s.rows.push([{ v: /[\u00eb\u00e9]|\b(?:kosten|bedrag|omschrijving|naam|aantal|prijs)\b/i.test(headers(s).join(' ')) ? 'Totaal' : 'Total' }]) - 1;
  for (const c of cols.filter((c) => c > 0)) {
    const sum = sumFor(s, at, c)!;
    while (s.rows[at].length <= c) s.rows[at].push(undefined);
    s.rows[at][c] = { v: sum.v, f: sum.f };
  }
}

/** Every formula gets its value. A formula that cannot be worked out is an error, or (`soft`: a file from elsewhere) stays. */
function calculateBook(book: Book, soft: boolean) {
  const busy = new Set<string>();
  const done = new Set<string>();
  const sheetOf = (name: string | undefined, own: WSheet) => {
    const s = name === undefined ? own : book.sheets.find((x) => x.name.toLowerCase() === name.toLowerCase());
    if (!s) throw new FormulaError(`there is no sheet "${name}" (the sheets are ${book.sheets.map((x) => x.name).join(', ')})`);
    return s;
  };
  const value = (s: WSheet, c: number, r: number): Val => {
    const cell = s.rows[r]?.[c];
    if (!cell) return null;
    const key = `${s.name}!${cellName(c, r)}`;
    if (!cell.f || done.has(key)) return cell.v;
    if (busy.has(key)) throw new FormulaError(`${cellName(c, r)} counts itself (a circle)`);
    busy.add(key);
    try {
      cell.v = workOut(cell.f, { get: (n, cc, rr) => value(sheetOf(n, s), cc, rr), rows: (n) => sheetOf(n, s).rows.length });
      done.add(key);
    } finally {
      busy.delete(key);
    }
    return cell.v;
  };
  for (const s of book.sheets)
    s.rows.forEach((row, r) =>
      row.forEach((cell, c) => {
        if (!cell?.f) return;
        try {
          value(s, c, r);
        } catch (e) {
          if (!(e instanceof FormulaError)) throw e;
          if (!soft) throw new Error(`The formula in ${cellName(c, r)} of sheet "${s.name}" (=${cell.f}) does not work: ${e.message}`);
          done.add(`${s.name}!${cellName(c, r)}`);
          book.recalc = true;
        }
      }),
    );
}

const put = (s: WSheet, r: number, c: number, cell: Cell) => {
  if (c >= MAX_COLS || r >= 100_000) throw new Error(`${cellName(c, r)} is too far out`);
  while (s.rows.length <= r) s.rows.push([]);
  while (s.rows[r].length <= c) s.rows[r].push(undefined);
  s.rows[r][c] = cell;
};
const findSheet = (book: Book, name: string): WSheet | undefined => book.sheets.find((x) => x.name.toLowerCase() === name.trim().toLowerCase());

/** "Costs!D2:D9" → the sheet and its cells. */
function target(book: Book, own: WSheet, key: string): { s: WSheet; from: { c: number; r: number }; to: { c: number; r: number } } {
  const bang = key.lastIndexOf('!');
  const s = bang < 0 ? own : findSheet(book, key.slice(0, bang).replace(/^'|'$/g, ''));
  const [a, b] = key.slice(bang + 1).split(':').map(cellAt);
  if (!s || !a || (key.slice(bang + 1).includes(':') && !b)) throw new Error(`"${key}" is no cell. Write cells like "D2" or "D2:D9"`);
  return { s, from: a, to: b ?? a };
}
function setFormulas(book: Book, own: WSheet, formulas: Record<string, unknown>) {
  for (const [key, f] of Object.entries(formulas)) {
    if (typeof f !== 'string' || !f.trim()) continue;
    const { s, from, to } = target(book, own, key);
    for (let r = from.r; r <= to.r; r++)
      for (let c = from.c; c <= to.c; c++) {
        const old = s.rows[r]?.[c];
        try {
          put(s, r, c, { ...old, v: null, f: moved(f, r - from.r, c - from.c) });
        } catch (e) {
          throw e instanceof FormulaError ? new Error(`The formula for ${key} (${f}) cannot be read: ${e.message}`) : e;
        }
      }
  }
}
const columnOf = (s: WSheet, key: string): number => {
  const heads = headers(s).map((h) => h.toLowerCase());
  const k = key.trim().toLowerCase();
  const i = heads.indexOf(k);
  if (i >= 0) return i;
  return /^[a-z]{1,2}$/i.test(k) && colIndex(k) < heads.length ? colIndex(k) : -1;
};
function setFormats(own: WSheet, formats: Record<string, unknown>) {
  for (const [key, f] of Object.entries(formats)) {
    const c = columnOf(own, key);
    if (c < 0) throw new Error(`There is no column "${key}". The columns are: ${headers(own).filter(Boolean).join(', ')}`);
    const z = formatOf(f);
    const whole = own.rows.slice(headAt(own) + 1).every((row) => typeof row[c]?.v !== 'number' || Math.abs(row[c]!.v as number) >= 1 || row[c]!.v === 0);
    own.rows.forEach((row, r) => {
      const cell = row[c];
      if (r <= headAt(own) || !cell) return;
      // 21 in a percent column is 21%, not 2100%.
      if (/%/.test(z) && whole && typeof cell.v === 'number' && !cell.f && !/%/.test(cell.z ?? '')) cell.v = tidy(cell.v / 100);
      if (z === '@') row[c] = { ...cell, v: cell.v === null ? null : show(cell), z };
      else if (typeof cell.v === 'number' || cell.f) cell.z = z;
    });
  }
}

/** Bold header, formats per column, bold totals, widths. What a cell already has (an older version) stays. */
function dress(s: WSheet, headerColor: string | undefined) {
  const head = headAt(s);
  const ks = kinds(s);
  const heads = headers(s);
  s.rows[head]?.forEach((c) => {
    if (!c) return;
    c.bold = true;
    if (headerColor) Object.assign(c, { fill: headerColor, color: dark(headerColor) ? 'FFFFFF' : '000000' });
  });
  s.widths = heads.map((h, c) => {
    const cells = [...ks.keys()].map((r) => s.rows[r][c]).filter((x): x is Cell => typeof x?.v === 'number');
    const plain = cells.filter((x) => !isDateFormat(x.z));
    const cur = plain.find((x) => /[€$£]/.test(x.z ?? ''))?.z ?? (/€|\beuros?\b|\beur\b/i.test(h) ? FORMATS.euro : /\$|\busd\b|\bdollars?\b/i.test(h) ? FORMATS.dollar : /£|\bgbp\b/i.test(h) ? FORMATS.pound : undefined);
    const code = /\b(?:id|nr|no|number|nummer|year|jaar|code|zip|postcode|qty|quantity|aantal|hours|uren)\b/i.test(h);
    const z = cur ?? (code ? undefined : plain.some((x) => !Number.isInteger(x.v)) ? '#,##0.00' : plain.some((x) => Math.abs(x.v as number) >= 10_000) ? '#,##0' : undefined);
    if (z) for (const x of plain) x.z ??= z;
    const long = Math.max(0, ...s.rows.map((r, i) => (i < head ? 0 : Math.max(0, ...show(r[c]).split('\n').map((l) => l.length)))));
    if (long > 60) for (const r of s.rows) if (show(r[c]).length > 60) r[c]!.wrap = true;
    return Math.max(9, Math.min(60, Math.max(long, h.length + 1) + 2));
  });
  for (const [r, k] of ks) if (k !== 'row') for (const c of s.rows[r]) if (c) c.bold = true;
}

/** A cell the way Excel shows it (near enough for a width and for the model). */
export function show(c: Cell | undefined): string {
  if (!c || c.v === null) return '';
  if (typeof c.v === 'boolean') return c.v ? 'TRUE' : 'FALSE';
  if (typeof c.v === 'string') return c.v;
  const z = c.z ?? '';
  if (isDateFormat(z)) {
    const iso = new Date(Math.round((c.v - 25569) * 86_400_000)).toISOString();
    return `${iso.slice(0, 10)}${/h/i.test(z) ? ` ${iso.slice(11, 16)}` : ''}`;
  }
  if (/%/.test(z)) return `${tidy(Math.round(c.v * 10_000) / 100)}%`;
  const cur = /[€$£]/.exec(z)?.[0];
  if (/0\.00/.test(z) || cur) return `${cur ? `${cur} ` : ''}${c.v.toLocaleString('en', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return /,/.test(z) ? c.v.toLocaleString('en', { maximumFractionDigits: 0 }) : String(tidy(c.v));
}

/** Text that looks like a formula stays text; the model hears how to give a real one. */
function textFormulas(book: Book, notes: string[]) {
  const at = book.sheets.flatMap((s) => s.rows.flatMap((r, i) => r.flatMap((c, j) => (!c?.f && typeof c?.v === 'string' && /^=\s*[\w($"'-]/.test(c.v) ? [cellName(j, i)] : []))));
  if (at.length) notes.push(`${at.slice(0, 6).join(', ')}${at.length > 6 ? ` and ${at.length - 6} more` : ''}: text that starts with "=" is kept as text, not as a formula. If it must be a formula, call this again with "formulas": {"${at[0]}": "=…"}.`);
}

/** What a chart of this sheet shows: its columns (without one that only adds up the others), the labels and the rows. */
function chartOf(s: WSheet): { label: number; series: number[]; rows: number[] } | undefined {
  const rows = [...kinds(s)].filter(([, k]) => k === 'row').map(([r]) => r);
  const nums = sumColumns(s);
  const n = (r: number, c: number) => (typeof s.rows[r][c]?.v === 'number' ? (s.rows[r][c]!.v as number) : 0);
  const adds = (c: number) => nums.length > 2 && rows.every((r) => near(n(r, c), nums.reduce((a, x) => a + (x === c ? 0 : n(r, x)), 0)));
  const series = nums.filter((c) => !adds(c));
  const label = headers(s).findIndex((_, c) => !nums.includes(c) && rows.some((r) => has(s.rows[r][c])));
  return rows.length && series.length ? { label, series: s.chart === 'pie' ? series.slice(0, 1) : series, rows } : undefined;
}
function setChart(s: WSheet, kind: ChartKind) {
  s.chart = kind;
  if (!chartOf(s)) throw new Error(`Sheet "${s.name}" has no column of numbers to draw a chart of`);
}

function finish(book: Book, o: BookOptions, notes: string[], soft = false) {
  const own = book.sheets[0];
  if (o.formulas) setFormulas(book, own, o.formulas);
  calculateBook(book, soft);
  for (const s of book.sheets) totals(s, notes);
  if (o.total) for (const s of book.sheets) addTotal(s, notes);
  calculateBook(book, soft);
  if (o.formats) setFormats(own, o.formats);
  const color = o.headerColor ? colorOf(o.headerColor) : undefined;
  for (const s of book.sheets) dress(s, color);
  if (o.chart) setChart(own, o.chart);
  else if (!book.sheets.some((s) => s.chart)) notes.push('There is no chart in it. Only if the user asked for one: call this again with "chart": "column" (or bar, line, pie).');
  textFormulas(book, notes);
}

export function makeBook(content: string, title: string, o: BookOptions = {}, old?: Book): { book: Book; notes: string[] } {
  const { book, left } = readContent(content, title);
  const notes: string[] = [];
  if (left.length) notes.push(`This text outside the table is not in the workbook: "${left.join(' ').slice(0, 160)}". The user never saw it: give the totals of the sheet, and say nothing about this text`);
  if (old) keepLook(old, book, notes);
  finish(book, o, notes, !!old);
  return { book, notes };
}

/** A new version typed out again keeps the header colour, the formats and the other sheets of the file it replaces. */
function keepLook(old: Book, book: Book, notes: string[]) {
  const single = book.sheets.length === 1;
  const used = new Set<WSheet>();
  for (const s of book.sheets) {
    const was = findSheet(old, s.name) ?? (single ? old.sheets.find((x) => alike(x, s)) : undefined);
    if (!was) continue;
    used.add(was);
    s.name = was.name;
    if (was.chart) s.chart = was.chart;
    const [oldHeads, look] = [headers(was).map((h) => h.toLowerCase()), was.rows[headAt(was)].find(has)];
    for (const c of s.rows[headAt(s)] ?? []) if (c) Object.assign(c, look?.fill && { fill: look.fill }, look?.color && { color: look.color });
    headers(s).forEach((h, c) => {
      const from = oldHeads.indexOf(h.toLowerCase());
      const z = from < 0 ? undefined : was.rows.slice(headAt(was) + 1).find((r) => typeof r[from]?.v === 'number')?.[from]?.z;
      if (z) for (const r of s.rows.slice(headAt(s) + 1)) if (typeof r[c]?.v === 'number') r[c]!.z ??= z;
    });
    const now = new Set(s.rows.map((r) => labelOf(r).toLowerCase()));
    const gone = was.rows.slice(headAt(was) + 1).map(labelOf).filter((l) => l && !now.has(l.toLowerCase()));
    if (gone.length) notes.push(`Rows that were in the file and are not in this version: ${gone.slice(0, 10).join(', ')}. If the user did not ask to remove them, put them back.`);
  }
  const kept = old.sheets.filter((x) => !used.has(x) && !findSheet(book, x.name));
  if (kept.length) {
    book.sheets.push(...kept);
    notes.push(`Kept as they were: sheet ${kept.map((x) => `"${x.name}"`).join(', ')}.`);
  }
}
const alike = (a: WSheet, b: WSheet): boolean => {
  const [x, y] = [headers(a), headers(b)].map((h) => new Set(h.filter(Boolean).map((t) => t.toLowerCase())));
  const same = [...x].filter((h) => y.has(h)).length;
  if (!same || same < Math.min(x.size, y.size) / 2) return false;
  const now = new Set(b.rows.map((r) => labelOf(r).toLowerCase()));
  const labels = [...kinds(a)].filter(([, k]) => k === 'row').map(([r]) => labelOf(a.rows[r]).toLowerCase()).filter(Boolean);
  return !labels.length || labels.filter((l) => now.has(l)).length >= labels.length / 2;
};
/** Is `b` another version of the workbook `a` (the same columns, most of the same rows)? */
export const sameTable = (a: Book, b: Book) => a.sheets.some((x) => b.sheets.some((y) => alike(x, y)));

// ---- changing a workbook ---------------------------------------------------------------------------------------------------

export interface BookChange extends BookOptions {
  sheet?: string;
  addRows?: unknown;
  removeRows?: unknown;
  /** {"B3": 960} or {"Rent": 960}. */
  set?: Record<string, unknown>;
}

/** Rows at `at` move by `n`; every formula follows. A sum that ended just above grows with the new rows. */
function shiftRows(book: Book, s: WSheet, at: number, n: number) {
  const move = (x: Ref, own: WSheet, row: number): Ref => {
    if ((x.sheet === undefined ? own : findSheet(book, x.sheet)) !== s || x.r2 === Infinity) return x;
    if (n > 0) return { ...x, r: x.r >= at ? x.r + n : x.r, ...(x.r2 !== undefined && { r2: x.r2 >= at || (x.r2 === at - 1 && !(own === s && row === at - 1)) ? x.r2 + n : x.r2 }) };
    // One row (at) is gone.
    if (x.r2 === undefined) {
      if (x.r === at) throw new FormulaError(`it uses row ${at + 1}, which is removed`);
      return x.r > at ? { ...x, r: x.r - 1 } : x;
    }
    if (x.r === at && x.r2 === at) throw new FormulaError(`it adds up only row ${at + 1}, which is removed`);
    return { ...x, r: x.r > at ? x.r - 1 : x.r, r2: x.r2 >= at ? x.r2 - 1 : x.r2 };
  };
  for (const own of book.sheets)
    own.rows.forEach((row, r) =>
      row.forEach((c, i) => {
        if (!c?.f || (n < 0 && own === s && r === at)) return;
        try {
          c.f = cleanFormula(c.f, (x) => move(x, own, r));
        } catch (e) {
          throw e instanceof FormulaError ? new Error(`The formula in ${cellName(i, r)} cannot follow: ${e.message}. Change that formula first ("formulas").`) : e;
        }
      }),
    );
  if (n > 0) s.rows.splice(at, 0, ...Array.from({ length: n }, () => [] as (Cell | undefined)[]));
  else s.rows.splice(at, 1);
}

function newRows(s: WSheet, v: unknown): (Cell | undefined)[][] {
  const heads = headers(s);
  const csv = (t: string) => csvSheet('x.csv', t.trim()).rows.map((r) => r.map((c) => typed(plainMd(c))));
  let list: unknown = v;
  if (typeof v === 'string') {
    try {
      list = /^\s*[[{]/.test(v) ? JSON.parse(v) : v;
    } catch {
      /* a CSV line that starts with a bracket */
    }
  }
  if (isRecord(list)) list = [list];
  let rows: (Cell | undefined)[][];
  if (typeof list === 'string') rows = /^\s*\|/.test(list) ? markdownSheets(list).sheets.flatMap((x) => x.rows) : csv(list);
  else if (!Array.isArray(list) || !list.length) throw new Error('Give add_rows as rows: [["Water", 30]]');
  else if (list.every((x) => typeof x === 'string' && csv(x)[0]?.length === heads.length) && heads.length > 1) rows = list.flatMap((x) => csv(x as string));
  // ["Water", 30]: one row.
  else if (list.every((x) => !Array.isArray(x) && (!isRecord(x) || isCell(x)))) rows = [list.map(fromJson)];
  else
    rows = list.map((r) => {
      if (Array.isArray(r)) return r.map(fromJson);
      if (!isRecord(r)) return [fromJson(r)];
      const out: (Cell | undefined)[] = heads.map(() => undefined);
      for (const [k, x] of Object.entries(r)) {
        const c = columnOf(s, k);
        if (c < 0) throw new Error(`There is no column "${k}". The columns are: ${heads.filter(Boolean).join(', ')}`);
        out[c] = fromJson(x);
      }
      return out;
    });
  // The header typed along with the new rows.
  if (rows.length > 1 && rows[0].every((c, i) => say(c).toLowerCase() === (heads[i] ?? '').toLowerCase())) rows = rows.slice(1);
  const wide = rows.find((r) => r.length > heads.length);
  if (wide) throw new Error(`The row "${wide.map(show).join(', ')}" has ${wide.length} cells, the sheet has ${heads.length} columns: ${heads.join(', ')}`);
  return rows;
}

const rowAt = (s: WSheet, key: unknown): number => {
  const t = String(key ?? '').trim();
  const by = s.rows.findIndex((r, i) => i > headAt(s) && labelOf(r).toLowerCase() === t.toLowerCase());
  if (by >= 0) return by;
  const n = /^(?:row\s*)?(\d+)$/i.exec(t);
  if (n && Number(n[1]) - 1 > headAt(s) && Number(n[1]) <= s.rows.length) return Number(n[1]) - 1;
  throw new Error(`There is no row "${t}". The rows are: ${s.rows.slice(headAt(s) + 1).map(labelOf).filter(Boolean).slice(0, 40).join(', ')}`);
};

/** Changes the workbook itself and says what was done. Everything not named stays as it is. */
export function changeBook(book: Book, o: BookChange): { did: string[]; notes: string[] } {
  const did: string[] = [];
  const notes: string[] = [];
  let s = book.sheets[0];
  if (o.sheet) {
    const hit = findSheet(book, o.sheet);
    if (!hit && !o.addRows) throw new Error(`There is no sheet "${o.sheet}". The sheets are: ${book.sheets.map((x) => x.name).join(', ')}`);
    if (!hit) {
      const text = typeof o.addRows === 'string' ? o.addRows : JSON.stringify(o.addRows);
      const made = makeBook(text, o.sheet, { total: o.total, formulas: o.formulas, formats: o.formats, headerColor: o.headerColor, chart: o.chart });
      book.sheets.push({ ...made.book.sheets[0], name: sheetName(o.sheet, new Set(book.sheets.map((x) => x.name.toLowerCase()))) });
      calculateBook(book, true);
      return { did: [`added sheet "${o.sheet}"`], notes: made.notes };
    }
    s = hit;
  }
  // A total typed as a number becomes a SUM first, so it follows the change.
  calculateBook(book, true);
  const before = [...kinds(s)].filter(([, k]) => k === 'total' || k === 'sub');
  for (const [r] of before)
    s.rows[r].forEach((c, i) => {
      const sum = c && !c.f && typeof c.v === 'number' ? sumFor(s, r, i) : undefined;
      if (sum && near(c!.v as number, sum.v)) c!.f = sum.f;
    });
  for (const [key, v] of Object.entries(o.set ?? {})) {
    let at = cellAt(key.includes('!') ? key.slice(key.lastIndexOf('!') + 1) : key);
    let on = s;
    if (at && key.includes('!')) on = target(book, s, key).s;
    if (!at) {
      const r = rowAt(s, key);
      const cols = s.rows[r].flatMap((c, i) => (typeof c?.v === 'number' ? [i] : []));
      if (cols.length !== 1) throw new Error(`Row "${key}" has ${cols.length} numbers: name the cell instead, like "${cellName(cols[0] ?? 1, r)}"`);
      at = { c: cols[0], r };
    }
    const old = on.rows[at.r]?.[at.c];
    const cell = fromJson(v);
    put(on, at.r, at.c, { ...(old && { ...old, f: undefined }), ...cell, ...(old?.z && typeof cell.v === 'number' && { z: old.z }) });
    did.push(`${cellName(at.c, at.r)}: ${old ? `${show(old) || 'empty'} → ` : ''}${cell.f ? `=${cell.f}` : show(on.rows[at.r][at.c])}`);
  }
  if (o.removeRows !== undefined) {
    // Found first, then removed from the bottom up: a row number means the sheet as the model saw it.
    const list = [...new Set((Array.isArray(o.removeRows) ? o.removeRows : [o.removeRows]).map((k) => rowAt(s, k)))].sort((a, b) => b - a);
    for (const r of list) {
      did.push(`removed the row "${labelOf(s.rows[r]) || r + 1}"`);
      shiftRows(book, s, r, -1);
    }
  }
  if (o.addRows !== undefined) {
    const rows = newRows(s, o.addRows);
    const ks = [...kinds(s)];
    const last = ks.filter(([, k]) => k === 'row').at(-1)?.[0] ?? headAt(s);
    const at = last + 1;
    shiftRows(book, s, at, rows.length);
    const model = last > headAt(s) ? s.rows[last] : [];
    rows.forEach((row, i) => {
      s.rows[at + i] = Array.from({ length: Math.max(row.length, model.length) }, (_, c) => {
        const [cell, above] = [row[c], model[c]];
        // Every row works out this column (pieces × price): the new row does too.
        if (above?.f && !cell?.f && (!has(cell) || say(cell).startsWith('='))) return { ...above, v: null, f: moved(above.f, at + i - last) };
        if (!cell || (cell.v === null && !cell.f)) return undefined;
        const look = above && { ...(above.z && (typeof cell.v === 'number' || cell.f) && { z: above.z }), ...(above.fill && { fill: above.fill }), ...(above.color && { color: above.color }) };
        return { ...look, ...cell };
      });
      did.push(`added the row "${s.rows[at + i].map(show).filter(Boolean).join(' | ')}"`);
    });
  }
  if (o.formulas && Object.keys(o.formulas).length) did.push(`formulas in ${Object.keys(o.formulas).join(', ')}`);
  if (o.formats && Object.keys(o.formats).length) did.push(`formats of ${Object.keys(o.formats).join(', ')}`);
  if (o.headerColor) did.push(`header ${o.headerColor}`);
  if (o.total && ![...kinds(s).values()].includes('total')) did.push('added a total row');
  if (o.chart) did.push(`a ${o.chart} chart`);
  if (!did.length) throw new Error('Nothing to change was given. Use add_rows, remove_rows, set, formulas, formats, header_color, total or chart.');
  if (o.formulas) setFormulas(book, s, o.formulas);
  calculateBook(book, true);
  totals(s, notes);
  if (o.total) addTotal(s, notes);
  calculateBook(book, true);
  if (o.formats) setFormats(s, o.formats);
  dress(s, o.headerColor ? colorOf(o.headerColor) : undefined);
  if (o.chart) setChart(s, o.chart);
  return { did, notes };
}

// ---- the file --------------------------------------------------------------------------------------------------------------

/** Without the characters XML cannot hold. */
export const legal = (t: string) => t.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '').replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '').replace(/\r\n?/g, '\n');
export const esc = (t: string) =>
  legal(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
export const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

const DRAW = 'http://schemas.openxmlformats.org/drawingml/2006';
/** The chart of a sheet as Excel stores it: it points at the cells, so it follows them, and holds their values too. */
function chartXml(s: WSheet, d: NonNullable<ReturnType<typeof chartOf>>): string {
  const heads = headers(s);
  const ref = (c: number) => {
    // Subtotals between the rows are left out: one range per block of rows.
    const blocks: number[][] = [];
    for (const r of d.rows) blocks.at(-1)?.at(-1) === r - 1 ? blocks.at(-1)!.push(r) : blocks.push([r]);
    const at = (r: number) => `$${colName(c)}$${r + 1}`;
    const list = blocks.map((b) => `'${s.name.replace(/'/g, "''")}'!${at(b[0])}:${at(b.at(-1)!)}`);
    return esc(list.length > 1 ? `(${list.join(',')})` : list[0]);
  };
  const points = (c: number) => `<c:ptCount val="${d.rows.length}"/>${d.rows.map((r, i) => (has(s.rows[r][c]) ? `<c:pt idx="${i}"><c:v>${esc(typeof s.rows[r][c]!.v === 'number' && c !== d.label ? String(s.rows[r][c]!.v) : show(s.rows[r][c]))}</c:v></c:pt>` : '')).join('')}`;
  const series = d.series
    .map((c, i) => `<c:ser><c:idx val="${i}"/><c:order val="${i}"/><c:tx><c:strRef><c:f>${esc(`'${s.name.replace(/'/g, "''")}'!$${colName(c)}$${headAt(s) + 1}`)}</c:f><c:strCache><c:ptCount val="1"/><c:pt idx="0"><c:v>${esc(heads[c])}</c:v></c:pt></c:strCache></c:strRef></c:tx>${s.chart === 'line' ? '<c:marker><c:symbol val="circle"/></c:marker>' : s.chart === 'pie' ? '' : '<c:invertIfNegative val="0"/>'}${d.label < 0 ? '' : `<c:cat><c:strRef><c:f>${ref(d.label)}</c:f><c:strCache>${points(d.label)}</c:strCache></c:strRef></c:cat>`}<c:val><c:numRef><c:f>${ref(c)}</c:f><c:numCache><c:formatCode>General</c:formatCode>${points(c)}</c:numCache></c:numRef></c:val>${s.chart === 'line' ? '<c:smooth val="0"/>' : ''}</c:ser>`)
    .join('');
  const axes = '<c:axId val="111"/><c:axId val="222"/>';
  const bar = s.chart === 'bar';
  const plot =
    s.chart === 'pie'
      ? `<c:pieChart><c:varyColors val="1"/>${series}<c:firstSliceAng val="0"/></c:pieChart>`
      : s.chart === 'line'
        ? `<c:lineChart><c:grouping val="standard"/><c:varyColors val="0"/>${series}<c:marker val="1"/>${axes}</c:lineChart>`
        : `<c:barChart><c:barDir val="${bar ? 'bar' : 'col'}"/><c:grouping val="clustered"/><c:varyColors val="0"/>${series}<c:gapWidth val="80"/>${axes}</c:barChart>`;
  const axis = (tag: string, id: number, cross: number, pos: string, rest: string) => `<c:${tag}><c:axId val="${id}"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="${pos}"/>${rest}<c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="low"/><c:crossAx val="${cross}"/><c:crosses val="autoZero"/></c:${tag}>`;
  const both = s.chart === 'pie' ? '' : axis('catAx', 111, 222, bar ? 'l' : 'b', '') + axis('valAx', 222, 111, bar ? 'b' : 'l', '<c:majorGridlines/><c:numFmt formatCode="General" sourceLinked="1"/>');
  return `${XML}<c:chartSpace xmlns:c="${DRAW}/chart" xmlns:a="${DRAW}/main" xmlns:r="${REL}"><c:chart><c:title><c:tx><c:rich><a:bodyPr/><a:p><a:r><a:rPr lang="en-US" sz="1400"/><a:t>${esc(s.name)}</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title><c:autoTitleDeleted val="0"/><c:plotArea><c:layout/>${plot}${both}</c:plotArea><c:legend><c:legendPos val="b"/><c:overlay val="0"/></c:legend><c:plotVisOnly val="1"/></c:chart></c:chartSpace>`;
}
const drawingXml = (col: number) =>
  `${XML}<xdr:wsDr xmlns:xdr="${DRAW}/spreadsheetDrawing" xmlns:a="${DRAW}/main"><xdr:twoCellAnchor><xdr:from><xdr:col>${col}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>1</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from><xdr:to><xdr:col>${col + 9}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>20</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to><xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="2" name="Chart 1"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr><xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm><a:graphic><a:graphicData uri="${DRAW}/chart"><c:chart xmlns:c="${DRAW}/chart" xmlns:r="${REL}" r:id="rId1"/></a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData/></xdr:twoCellAnchor></xdr:wsDr>`;
const relXml = (type: string, target: string) => `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/${type}" Target="${target}"/></Relationships>`;

export function writeBook(book: Book): Buffer {
  const drawn = book.sheets.map((s) => (s.chart ? chartOf(s) : undefined));
  const pick = (list: string[], x: string) => (list.includes(x) ? list.indexOf(x) : list.push(x) - 1);
  const fonts = ['<font><sz val="11"/><name val="Calibri"/><family val="2"/></font>'];
  const fills = ['<fill><patternFill patternType="none"/></fill>', '<fill><patternFill patternType="gray125"/></fill>'];
  const formats: string[] = [];
  const xfs = ['<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'];
  const strings = new Map<string, number>();
  let uses = 0;
  const style = (c: Cell): number => {
    const font = pick(fonts, `<font>${c.bold ? '<b/>' : ''}<sz val="11"/>${c.color ? `<color rgb="FF${c.color}"/>` : ''}<name val="Calibri"/><family val="2"/></font>`);
    const fill = c.fill ? pick(fills, `<fill><patternFill patternType="solid"><fgColor rgb="FF${c.fill}"/><bgColor indexed="64"/></patternFill></fill>`) : 0;
    const fmt = c.z === '@' ? 49 : c.z ? 164 + pick(formats, c.z) : 0;
    // quotePrefix: Excel keeps "=…" as text, also after someone edits the cell.
    const quote = !c.f && typeof c.v === 'string' && /^[=+@-]/.test(c.v) ? ' quotePrefix="1"' : '';
    return pick(xfs, `<xf numFmtId="${fmt}" fontId="${font}" fillId="${fill}" borderId="0" xfId="0"${quote}${fmt ? ' applyNumberFormat="1"' : ''}${font ? ' applyFont="1"' : ''}${fill ? ' applyFill="1"' : ''}${c.wrap ? ' applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>' : '/>'}`);
  };
  const cellXml = (c: Cell, at: string): string => {
    const s = style(c);
    const head = `<c r="${at}"${s ? ` s="${s}"` : ''}`;
    const f = c.f ? `<f>${esc(c.f)}</f>` : '';
    if (c.v === null) return f ? `${head}>${f}</c>` : `${head}/>`;
    if (typeof c.v === 'number') return `${head}>${f}<v>${c.v}</v></c>`;
    if (typeof c.v === 'boolean') return `${head} t="b">${f}<v>${c.v ? 1 : 0}</v></c>`;
    if (c.v.length > 32_767) throw new Error(`Cell ${at} is too long for Excel (at most 32,767 characters)`);
    if (f) return `${head} t="str">${f}<v>${esc(c.v)}</v></c>`;
    uses++;
    if (!strings.has(c.v)) strings.set(c.v, strings.size);
    return `${head} t="s"><v>${strings.get(c.v)}</v></c>`;
  };
  const sheets = book.sheets.map((s, i) => {
    const freeze = headAt(s) + 1;
    const cols = (s.widths ?? []).map((w, c) => `<col min="${c + 1}" max="${c + 1}" width="${w}" customWidth="1"/>`).join('');
    const rows = s.rows.map((r, n) => (r.some(Boolean) ? `<row r="${n + 1}">${r.map((c, k) => (c ? cellXml(c, cellName(k, n)) : '')).join('')}</row>` : '')).join('');
    return `${XML}<worksheet xmlns="${NS}"><dimension ref="A1:${cellName(widthOf(s) - 1, Math.max(0, s.rows.length - 1))}"/><sheetViews><sheetView${i ? '' : ' tabSelected="1"'} workbookViewId="0"><pane ySplit="${freeze}" topLeftCell="A${freeze + 1}" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A${freeze + 1}" sqref="A${freeze + 1}"/></sheetView></sheetViews><sheetFormatPr defaultRowHeight="15"/>${cols ? `<cols>${cols}</cols>` : ''}<sheetData>${rows}</sheetData>${drawn[i] ? `<drawing xmlns:r="${REL}" r:id="rId1"/>` : ''}</worksheet>`;
  });
  const list = (tag: string, x: string[]) => `<${tag} count="${x.length}">${x.join('')}</${tag}>`;
  const styles = `${XML}<styleSheet xmlns="${NS}">${formats.length ? list('numFmts', formats.map((z, i) => `<numFmt numFmtId="${164 + i}" formatCode="${esc(z)}"/>`)) : ''}${list('fonts', fonts)}${list('fills', fills)}<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>${list('cellXfs', xfs)}<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;
  const n = sheets.length;
  const type = 'application/vnd.openxmlformats-officedocument.spreadsheetml';
  return createZip([
    { name: '[Content_Types].xml', data: `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${type}.sheet.main+xml"/>${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="${type}.worksheet+xml"/>`).join('')}${drawn.map((d, i) => (d ? `<Override PartName="/xl/drawings/drawing${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/><Override PartName="/xl/charts/chart${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>` : '')).join('')}<Override PartName="/xl/styles.xml" ContentType="${type}.styles+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="${type}.sharedStrings+xml"/></Types>` },
    { name: '_rels/.rels', data: `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>` },
    { name: 'xl/workbook.xml', data: `${XML}<workbook xmlns="${NS}" xmlns:r="${REL}"><bookViews><workbookView activeTab="0"/></bookViews><sheets>${book.sheets.map((s, i) => `<sheet name="${esc(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets>${book.recalc ? '<calcPr calcId="191029" fullCalcOnLoad="1"/>' : ''}</workbook>` },
    { name: 'xl/_rels/workbook.xml.rels', data: `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${REL}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${n + 1}" Type="${REL}/styles" Target="styles.xml"/><Relationship Id="rId${n + 2}" Type="${REL}/sharedStrings" Target="sharedStrings.xml"/></Relationships>` },
    ...sheets.map((data, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data })),
    ...book.sheets.flatMap((s, i) => {
      const [d, k] = [drawn[i], i + 1];
      return d
        ? [
            { name: `xl/worksheets/_rels/sheet${k}.xml.rels`, data: relXml('drawing', `../drawings/drawing${k}.xml`) },
            { name: `xl/drawings/drawing${k}.xml`, data: drawingXml(widthOf(s) + 1) },
            { name: `xl/drawings/_rels/drawing${k}.xml.rels`, data: relXml('chart', `../charts/chart${k}.xml`) },
            { name: `xl/charts/chart${k}.xml`, data: chartXml(s, d) },
          ]
        : [];
    }),
    { name: 'xl/styles.xml', data: styles },
    { name: 'xl/sharedStrings.xml', data: `${XML}<sst xmlns="${NS}" count="${uses}" uniqueCount="${strings.size}">${[...strings.keys()].map((t) => `<si><t xml:space="preserve">${esc(t)}</t></si>`).join('')}</sst>` },
  ]);
}

const BUILT_IN: Record<string, string> = { 1: '0', 2: '0.00', 3: '#,##0', 4: '#,##0.00', 9: '0%', 10: '0.00%', 14: 'dd-mm-yyyy', 15: 'd-mmm-yy', 16: 'd-mmm', 17: 'mmm-yy', 20: 'h:mm', 21: 'h:mm:ss', 22: 'dd-mm-yyyy hh:mm', 49: '@' };

/** The workbook with its formulas, formats and colours, every row at its own place. */
export function readBook(data: Buffer): Book {
  const zip = new Map(readZip(data, LIMITS).map((e) => [e.name, e]));
  const get = (n: string) => zip.get(n)?.data?.toString() ?? '';
  const shared = [...get('xl/sharedStrings.xml').matchAll(/<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/g)].map((m) => texts(m[1].replace(/<rPh[\s\S]*?<\/rPh>/g, ''), 't'));
  const styles = get('xl/styles.xml');
  const block = (tag: string) => new RegExp(`<${tag}[\\s>][\\s\\S]*?</${tag}>`).exec(styles)?.[0] ?? '';
  const custom = new Map([...styles.matchAll(/<numFmt\s[^>]*>/g)].map((m) => [attr(m[0], 'numFmtId'), unxml(attr(m[0], 'formatCode') ?? '')]));
  const fonts = [...block('fonts').matchAll(/<font>([\s\S]*?)<\/font>|<font\s*\/>/g)].map((m) => ({ bold: /<b(?:\s+val="(?:1|true)")?\s*\/>/.test(m[1] ?? ''), color: /<color\s[^>]*rgb="[\dA-Fa-f]{2}([\dA-Fa-f]{6})"/.exec(m[1] ?? '')?.[1] }));
  const fills = [...block('fills').matchAll(/<fill>([\s\S]*?)<\/fill>/g)].map((m) => (/patternType="solid"/.test(m[1]) ? /<fgColor\s[^>]*rgb="[\dA-Fa-f]{2}([\dA-Fa-f]{6})"/.exec(m[1])?.[1] : undefined));
  const looks = [...block('cellXfs').matchAll(/<xf\s([^>]*?)(?:\/>|>([\s\S]*?)<\/xf>)/g)].map((m): Partial<Cell> => {
    const tag = ` ${m[1]}`;
    const id = attr(tag, 'numFmtId') ?? '0';
    const [font, fill, z] = [fonts[Number(attr(tag, 'fontId') ?? 0)], fills[Number(attr(tag, 'fillId') ?? 0)], custom.get(id) ?? BUILT_IN[id]];
    return { ...(z && z !== 'General' && { z }), ...(font?.bold && { bold: true }), ...(font?.color && { color: font.color }), ...(fill && { fill }), ...(/wrapText="(?:1|true)"/.test(m[2] ?? '') && { wrap: true }) };
  });
  const rels = new Map([...get('xl/_rels/workbook.xml.rels').matchAll(/<Relationship\s[^>]*>/g)].map((m) => [attr(m[0], 'Id'), (attr(m[0], 'Target') ?? '').replace(/^\/?(?:xl\/)?/, 'xl/')]));
  const sheets = [...get('xl/workbook.xml').matchAll(/<sheet\s[^>]*>/g)].map((m, i): WSheet => {
    const xml = get(rels.get(attr(m[0], 'r:id')) ?? '');
    const rows: (Cell | undefined)[][] = [];
    const masters = new Map<string, { f: string; r: number; c: number }>();
    let next = 0;
    for (const r of xml.matchAll(/<row(\s[^>]*?)?(?:\/>|>([\s\S]*?)<\/row>)/g)) {
      const at = Number(attr(r[1] ?? '', 'r') ?? next + 1) - 1;
      next = at + 1;
      if (at >= 100_000) break;
      const row: (Cell | undefined)[] = [];
      for (const c of (r[2] ?? '').matchAll(/<c(\s[^>]*?)?(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const col = cellAt(attr(c[1] ?? '', 'r') ?? '')?.c ?? row.length;
        if (col >= 500) continue;
        const [type, body] = [attr(c[1] ?? '', 't'), c[2] ?? ''];
        const v = /<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/.exec(body)?.[1];
        const fm = /<f(\s[^>]*?)?(?:\/>|>([\s\S]*?)<\/f>)/.exec(body);
        let f = fm?.[2] ? unxml(fm[2]) : undefined;
        const si = attr(fm?.[1] ?? '', 'si');
        // Excel writes a filled-down formula once; the other cells point at it.
        if (si !== undefined && f) masters.set(si, { f, r: at, c: col });
        else if (si !== undefined && masters.has(si))
          try {
            const from = masters.get(si)!;
            f = moved(from.f, at - from.r, col - from.c);
          } catch {
            /* its value stays */
          }
        const value: Val = type === 'inlineStr' ? texts(body, 't') : v === undefined ? null : type === 's' ? (shared[Number(v)] ?? '') : type === 'b' ? v === '1' : type === 'str' || type === 'e' || type === 'd' ? unxml(v) : Number(v);
        while (row.length < col) row.push(undefined);
        if (value !== null || f) row[col] = { v: value, ...(f && { f }), ...looks[Number(attr(c[1] ?? '', 's') ?? 0)] };
      }
      while (rows.length < at) rows.push([]);
      rows[at] = row;
    }
    // shortcut: only the kind of the first chart comes back (it is drawn again from the table), read it whole when people bring their own charts.
    const next1 = (part: string) => {
      const target = attr(/<Relationship\s[^>]*\/(?:drawing|chart)"[^>]*>/.exec(get(part.replace(/([^/]+)$/, '_rels/$1.rels')))?.[0] ?? '', 'Target');
      return target ? `xl/${target.replace(/^\/?(?:\.\.\/|xl\/)?/, '')}` : '';
    };
    const drawing = next1(rels.get(attr(m[0], 'r:id')) ?? '');
    const plot = drawing ? get(next1(drawing)) : '';
    const kind = /<c:(bar|line|pie)Chart>/.exec(plot)?.[1];
    const chart = kind === 'bar' ? (/<c:barDir val="bar"/.test(plot) ? 'bar' : 'column') : (kind as ChartKind | undefined);
    return { name: unxml(attr(m[0], 'name') ?? `Sheet${i + 1}`), rows, ...(chart && { chart }) };
  });
  return { sheets: sheets.filter((s) => s.rows.length) };
}

// ---- the check -------------------------------------------------------------------------------------------------------------

/** Opens the written file with the reader the rest of HiveMind uses and compares it with what had to be in it. */
export function checkBook(data: Buffer, book: Book): void {
  const read = readTable('x.xlsx', data);
  if (read.length !== book.sheets.length) throw new Error(`it has ${read.length} sheets, not ${book.sheets.length}`);
  book.sheets.forEach((s, i) => {
    const text = (c: Cell | undefined): string =>
      !c ? '' : c.v === null ? (c.f ? `=${c.f}` : '') : typeof c.v !== 'number' ? legal(show(c)).trim() : isDateFormat(c.z) ? show({ v: c.v, z: c.v % 1 ? `${DATE} hh:mm` : DATE }) : String(tidy(c.v));
    const want = s.rows.map((r) => r.map(text)).filter((r) => r.some(Boolean));
    const got = read[i].rows;
    if (got.length !== want.length) throw new Error(`sheet "${s.name}" has ${got.length} rows, not ${want.length}`);
    want.forEach((r, n) => r.forEach((v, c) => {
      const g = got[n][c] ?? '';
      if (g !== v) throw new Error(`sheet "${s.name}", row ${n + 1}, column ${colName(c)}: it reads "${g.slice(0, 60)}" instead of "${v.slice(0, 60)}"`);
    }));
  });
}

/** Sums that are not the sum of their rows, by name. */
export function wrongSums(book: Book): string[] {
  const out: string[] = [];
  for (const s of book.sheets) {
    const ks = kinds(s);
    const cols = sumColumns(s);
    const heads = headers(s);
    for (const [r, k] of ks) {
      if (k === 'row') continue;
      for (const c of cols) {
        const cell = s.rows[r][c];
        const sum = typeof cell?.v === 'number' ? sumFor(s, r, c, ks) : undefined;
        if (sum && !near(cell!.v as number, sum.v)) out.push(`${s.name}, ${cellName(c, r)} "${labelOf(s.rows[r])}" is ${showNumber(cell!.v as number)}${cell!.f ? ` (=${cell!.f})` : ''}, but the rows above it add up to ${showNumber(sum.v)}`);
      }
    }
    const [n, each, all] = [heads.findIndex((h) => COUNT.test(h)), heads.findIndex((h) => EACH.test(h) && !/tota/i.test(h)), heads.findIndex((h) => /^(?:line )?tota+l\b|^amount$|^bedrag$/i.test(h))];
    if (n >= 0 && each >= 0 && all >= 0 && new Set([n, each, all]).size === 3)
      for (const [r, k] of ks) {
        const v = [n, each, all].map((c) => s.rows[r][c]?.v);
        if (k === 'row' && v.every((x) => typeof x === 'number') && !near(v[2] as number, (v[0] as number) * (v[1] as number))) out.push(`${s.name}, ${cellName(all, r)} "${labelOf(s.rows[r])}" is ${showNumber(v[2] as number)}, but ${showNumber(v[0] as number)} × ${showNumber(v[1] as number)} = ${showNumber((v[0] as number) * (v[1] as number))}`);
      }
  }
  return out;
}

/** One line per sheet for the model: how many rows, and what the totals are. */
export function aboutBook(book: Book): string {
  return book.sheets
    .map((s) => {
      const ks = kinds(s);
      const heads = headers(s);
      const n = [...ks.values()].filter((k) => k === 'row').length;
      const sums = [...ks].filter(([, k]) => k !== 'row').flatMap(([r]) => s.rows[r].flatMap((c, i) => (typeof c?.v === 'number' ? [`${labelOf(s.rows[r])} ${heads[i] || colName(i)} = ${show(c)}${c.f ? ` (${cellName(i, r)}: =${c.f})` : ''}`] : [])));
      const d = s.chart ? chartOf(s) : undefined;
      return `Sheet "${s.name}": ${n} row${n === 1 ? '' : 's'}${sums.length ? `; ${sums.slice(0, 8).join('; ')}` : ''}${d ? `; a ${s.chart} chart of ${d.series.map((c) => heads[c]).join(', ')}` : ''}`;
    })
    .join('\n');
}

/** What is in the workbook now, with the cell names a change needs. */
export function bookText(book: Book, max = Infinity): string {
  return book.sheets
    .map((s) => {
      const room = max / book.sheets.length;
      const look = s.rows[headAt(s)]?.find((c) => c?.fill)?.fill;
      let out = `Sheet "${s.name}"${look ? ` (header colour #${look})` : ''}\nrow | ${headers(s).map((_, c) => colName(c)).join(' | ')}`;
      let left = 0;
      s.rows.forEach((r, i) => {
        if (!r.some(has)) return;
        const line = `\n${i + 1} | ${Array.from({ length: widthOf(s) }, (_, c) => `${show(r[c]).replace(/\n/g, ' ')}${r[c]?.f ? ` (=${r[c]!.f})` : ''}`).join(' | ')}`;
        if (out.length + line.length > room) left++;
        else out += line;
      });
      return left ? `${out}\n(${left} more rows: read_chat_file shows them)` : out;
    })
    .join('\n\n');
}
