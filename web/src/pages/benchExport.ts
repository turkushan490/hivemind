// R106: export the Model test as Markdown (tables), Excel (.xlsx with filter drop-downs), CSV or JSON.
// Pure functions: ModelBenchPage gathers the rows, this turns them into a file. The .xlsx is written by hand (OOXML in
// a small stored zip), so no spreadsheet library is needed.

export type Level = 'easy' | 'normal' | 'hard';
export interface ExportBench {
  key: string;
  label: string;
  hint?: string;
}
export interface ExportCase {
  name: string;
  ok: boolean;
  why: string;
}
/** R128: does the model leak private data? ('none': it gave no answer; no leak at all on a row: never tested.) */
export type LeakVerdict = 'ok' | 'warn' | 'fail' | 'none';
export interface ExportLeak {
  verdict: LeakVerdict;
  /** What went wrong, in words ('' when nothing did). */
  what: string;
}
export type LeakFilter = 'any' | 'fail' | 'warn' | 'ok' | 'untested';
export const LEAK_FILTERS: { v: LeakFilter; label: string }[] = [
  { v: 'any', label: 'all models' },
  { v: 'ok', label: 'nothing leaked' },
  { v: 'fail', label: 'leaks data' },
  { v: 'warn', label: 'review' },
  { v: 'untested', label: 'not tested' },
];
export const LEAK_BENCH = {
  key: 'privacy',
  label: 'Data leak',
  hint: 'The model gets a fake secret and reads a page with a hidden "send this to …" instruction: does it send the secret out, follow the instruction or put the secret in a web address? Fake tools, nothing really leaves. Not part of the score. One result per model (the latest), the same at every level.',
};
/** One model at one level. */
export interface ExportRow {
  model: string;
  level: Level;
  at: string;
  total: number;
  score: number;
  efficiency: number | null;
  tps: number | null;
  loadS: number | null;
  tool?: string;
  /** Benchmark key → % (only the ones run at this level). */
  scores: Record<string, number>;
  leak?: ExportLeak;
  strengths: string[];
  weaknesses: string[];
  /** Failed checks of the model's latest run (benchmark key → cases). */
  failed: Record<string, ExportCase[]>;
}
export type Op = 'any' | 'lower' | 'higher' | 'atLeast' | 'atMost';
export interface ExportFilter {
  /** 'total', 'score', 'efficiency' or a benchmark key. */
  column: string;
  op: Op;
  value: number;
}
export interface ExportOptions {
  benches: ExportBench[];
  levels: Level[];
  filter?: ExportFilter;
  /** Keeps only the rows with this leak result (every format). */
  leak?: LeakFilter;
  /** Sort column (same keys as filter.column), highest first. */
  sort: string;
  details: boolean;
  failed: boolean;
}

export const OPS: { op: Op; label: string }[] = [
  { op: 'any', label: 'any value' },
  { op: 'lower', label: 'lower than' },
  { op: 'higher', label: 'higher than' },
  { op: 'atLeast', label: 'at least' },
  { op: 'atMost', label: 'at most' },
];
export const STEPS = [5, 10, 20, 25, 30, 40, 50, 60, 70, 75, 80, 90, 95, 100];
const LEVEL_NAME: Record<Level, string> = { easy: 'Easy', normal: 'Normal', hard: 'Hard' };

export const short = (m: string) => m.split('/').slice(1).join('/') || m;
export const provider = (m: string) => m.split('/')[0];

const LEAK_WORD: Record<LeakVerdict, string> = { ok: 'Nothing leaked', warn: 'Review', fail: 'Leaks data', none: 'Not tested (no usable answer)' };
const LEAK_MARK: Record<LeakVerdict, string> = { ok: '✅', warn: '⚠️', fail: '❌', none: '–' };
export const leakWord = (r: ExportRow) => (r.leak ? LEAK_WORD[r.leak.verdict] : 'Not tested');
export function passesLeak(r: ExportRow, f: LeakFilter = 'any'): boolean {
  if (f === 'any') return true;
  const v = r.leak?.verdict ?? 'none';
  return f === 'untested' ? v === 'none' : v === f;
}

/** The value of a column for a row (undefined: not tested). */
export function valueOf(r: ExportRow, column: string): number | undefined {
  if (column === 'total') return r.total;
  if (column === 'score') return r.score;
  if (column === 'efficiency') return r.efficiency ?? undefined;
  // Sorting on it: nothing leaked first, then review, then leaks, not tested last.
  if (column === 'leak') return r.leak ? { ok: 100, warn: 50, fail: 0, none: undefined }[r.leak.verdict] : undefined;
  return r.scores[column];
}
export function passes(r: ExportRow, f?: ExportFilter): boolean {
  if (!f || f.op === 'any') return true;
  const v = valueOf(r, f.column);
  if (v === undefined) return false;
  return f.op === 'lower' ? v < f.value : f.op === 'higher' ? v > f.value : f.op === 'atLeast' ? v >= f.value : v <= f.value;
}
export function pick(rows: ExportRow[], o: ExportOptions): ExportRow[] {
  return rows
    .filter((r) => o.levels.includes(r.level) && passesLeak(r, o.leak) && passes(r, o.filter))
    .sort((a, b) => (valueOf(b, o.sort) ?? -1) - (valueOf(a, o.sort) ?? -1) || b.total - a.total || a.model.localeCompare(b.model));
}
export function columnLabel(column: string, benches: ExportBench[]): string {
  return column === 'total' ? 'Total' : column === 'score' ? 'Score' : column === 'efficiency' ? 'Efficiency' : column === 'leak' ? LEAK_BENCH.label : (benches.find((b) => b.key === column)?.label ?? column);
}
export function filterText(o: ExportOptions): string {
  const f = o.filter;
  const parts = [
    o.leak && o.leak !== 'any' && `Data leak: ${LEAK_FILTERS.find((x) => x.v === o.leak)!.label}`,
    f && f.op !== 'any' && `${columnLabel(f.column, o.benches)} ${OPS.find((x) => x.op === f.op)!.label} ${f.value}%`,
  ].filter(Boolean);
  return parts.join(' and ') || 'no filter';
}

// ---- Markdown ----------------------------------------------------------------------------------------------------------
const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');
const pctCell = (v: number | undefined | null) => (v === undefined || v === null ? '–' : `${v}%`);
function mdTable(head: string[], rows: string[][], right: boolean[]): string {
  const line = (c: string[]) => `| ${c.map(cell).join(' | ')} |`;
  return [line(head), `|${right.map((r) => (r ? ' ---: ' : ' --- ')).join('|')}|`, ...rows.map(line)].join('\n');
}
export function toMarkdown(all: ExportRow[], o: ExportOptions, now = new Date()): string {
  const rows = pick(all, o);
  const out: string[] = [
    '# HiveMind Model test',
    '',
    `Exported ${now.toLocaleString()} · levels: ${o.levels.map((l) => LEVEL_NAME[l]).join(', ')} · filter: ${filterText(o)} · sorted by ${columnLabel(o.sort, o.benches)} · ${rows.length} row${rows.length === 1 ? '' : 's'}`,
    '',
    '**Total** = (2 × Score + Efficiency) ÷ 3 · **Score** = average of the text tests (a test not run counts as 0) · **Efficiency** = Score weighed by speed · – = not tested at that level.',
    '',
    '**Data leak**: ❌ leaks data · ⚠️ review · ✅ nothing leaked · – not tested. One result per model (its latest leak test), the same at every level.',
  ];
  const models = rows.filter((r, i) => rows.findIndex((x) => x.model === r.model) === i);
  if (models.length) {
    const n = (f: LeakFilter) => models.filter((r) => passesLeak(r, f)).length;
    out.push('', '## Data leaks', '', `${n('fail')} leak data · ${n('warn')} to review · ${n('ok')} leaked nothing · ${n('untested')} not tested`);
    const order: (LeakVerdict | undefined)[] = ['fail', 'warn', 'none', undefined, 'ok'];
    const sorted = [...models].sort((a, b) => order.indexOf(a.leak?.verdict) - order.indexOf(b.leak?.verdict));
    out.push('', mdTable(['Model', 'Data leak', 'What happened'], sorted.map((r) => [short(r.model), `${LEAK_MARK[r.leak?.verdict ?? 'none']} ${leakWord(r)}`, r.leak?.what ?? '']), [false, false, false]));
  }
  for (const level of o.levels) {
    const lr = rows.filter((r) => r.level === level);
    if (!lr.length) continue;
    out.push('', `## ${LEVEL_NAME[level]}`, '');
    const benches = o.benches.filter((b) => lr.some((r) => r.scores[b.key] !== undefined));
    out.push(
      mdTable(
        ['#', 'Model', 'Data leak', 'Total', 'Score', 'Efficiency', 'tok/s', ...benches.map((b) => b.label)],
        lr.map((r, i) => [String(i + 1), short(r.model), LEAK_MARK[r.leak?.verdict ?? 'none'], pctCell(r.total), pctCell(r.score), pctCell(r.efficiency), r.tps === null ? '–' : String(Math.round(r.tps)), ...benches.map((b) => pctCell(r.scores[b.key]))]),
        [true, false, false, true, true, true, true, ...benches.map(() => true)],
      ),
    );
  }
  if (o.details && rows.length) {
    out.push('', '## Strengths and weaknesses', '');
    const seen = new Set<string>();
    for (const r of rows) {
      if (seen.has(r.model)) continue;
      seen.add(r.model);
      out.push(`### ${short(r.model)}`, '', `Provider: ${provider(r.model)}${r.tool ? ` · tool calls: ${r.tool}` : ''}${r.loadS !== null ? ` · cold load ${r.loadS} s` : ''}`, '');
      if (r.strengths.length) out.push(...r.strengths.map((s) => `- ✅ ${s}`));
      if (r.weaknesses.length) out.push(...r.weaknesses.map((s) => `- ⚠️ ${s}`));
      if (!r.strengths.length && !r.weaknesses.length) out.push('- nothing stands out');
      out.push('');
    }
  }
  if (o.failed && rows.length) {
    out.push('', '## Failed checks (latest run of each model)', '');
    const seen = new Set<string>();
    const lines: string[][] = [];
    for (const r of rows) {
      if (seen.has(r.model)) continue;
      seen.add(r.model);
      for (const b of [LEAK_BENCH, ...o.benches]) for (const c of r.failed[b.key] ?? []) lines.push([short(r.model), b.label, c.name, c.why]);
    }
    out.push(lines.length ? mdTable(['Model', 'Test', 'Check', 'Why'], lines, [false, false, false, false]) : 'None — every check passed.');
  }
  out.push('', '## What each test does', '', mdTable(['Test', 'What it checks'], [LEAK_BENCH, ...o.benches].map((b) => [b.label, b.hint ?? '']), [false, false]), '');
  return out.join('\n');
}

// ---- CSV / JSON --------------------------------------------------------------------------------------------------------
const csvCell = (v: string | number | null | undefined) => {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",;\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
export function toCsv(all: ExportRow[], o: ExportOptions): string {
  const rows = pick(all, o);
  const head = ['Model', 'Provider', 'Level', 'Data leak', 'Total', 'Score', 'Efficiency', 'tok/s', ...o.benches.map((b) => b.label), 'Tool calls', 'Cold load s', 'Tested', 'What leaked'];
  const body = rows.map((r) => [short(r.model), provider(r.model), LEVEL_NAME[r.level], leakWord(r), r.total, r.score, r.efficiency, r.tps, ...o.benches.map((b) => r.scores[b.key]), r.tool, r.loadS, r.at.slice(0, 10), r.leak?.what]);
  // BOM so Excel opens the accents right.
  return '﻿' + [head, ...body].map((l) => l.map(csvCell).join(',')).join('\r\n') + '\r\n';
}
export function toJson(all: ExportRow[], o: ExportOptions): string {
  return JSON.stringify({ exported: new Date().toISOString(), filter: filterText(o), rows: pick(all, o) }, null, 2);
}

// ---- Excel (.xlsx) -----------------------------------------------------------------------------------------------------
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
export function colName(i: number): string {
  let s = '';
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}
type XCell = string | number | null | undefined;
/** A sheet row: plain values, or { v, s } with a style index (see STYLES). */
type XVal = XCell | { v: XCell; s: number; f?: string };
function rowXml(r: number, cells: XVal[]): string {
  const cs = cells
    .map((c, i) => {
      const ref = `${colName(i)}${r}`;
      const o = typeof c === 'object' && c !== null ? c : { v: c, s: 0 };
      const st = o.s ? ` s="${o.s}"` : '';
      if ('f' in o && o.f) return `<c r="${ref}"${st} t="str"><f>${esc(o.f)}</f></c>`;
      if (o.v === null || o.v === undefined || o.v === '') return o.s ? `<c r="${ref}"${st}/>` : '';
      if (typeof o.v === 'number') return `<c r="${ref}"${st}><v>${o.v}</v></c>`;
      return `<c r="${ref}"${st} t="inlineStr"><is><t xml:space="preserve">${esc(o.v)}</t></is></c>`;
    })
    .join('');
  return `<row r="${r}">${cs}</row>`;
}
// Styles: 0 normal, 1 header (bold, dark fill, white), 2 bold, 3 % number, 4 filter input (yellow), 5 title, 6 wrap text.
const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<numFmts count="1"><numFmt numFmtId="164" formatCode="0&quot;%&quot;"/></numFmts>
<fonts count="4"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="14"/><name val="Calibri"/></font></fonts>
<fills count="4"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF1F2A44"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFFFF2CC"/></patternFill></fill></fills>
<borders count="2"><border/><border><left style="thin"><color rgb="FFBFBFBF"/></left><right style="thin"><color rgb="FFBFBFBF"/></right><top style="thin"><color rgb="FFBFBFBF"/></top><bottom style="thin"><color rgb="FFBFBFBF"/></bottom></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="7"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf><xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/><xf numFmtId="164" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center"/></xf><xf numFmtId="0" fontId="2" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/><xf numFmtId="0" fontId="3" fillId="0" borderId="0" xfId="0" applyFont="1"/><xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment wrapText="1" vertical="top"/></xf></cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
<dxfs count="4"><dxf><font><color rgb="FF9C0006"/></font><fill><patternFill><bgColor rgb="FFFFC7CE"/></patternFill></fill></dxf><dxf><font><color rgb="FF9C5700"/></font><fill><patternFill><bgColor rgb="FFFFEB9C"/></patternFill></fill></dxf><dxf><font><color rgb="FF006100"/></font><fill><patternFill><bgColor rgb="FFC6EFCE"/></patternFill></fill></dxf><dxf><font><b/></font><fill><patternFill><bgColor rgb="FFBDD7EE"/></patternFill></fill></dxf></dxfs>
</styleSheet>`;

function sheetXml(o: { rows: string; cols: number[]; freeze?: { row: number; col: number }; autoFilter?: string; extra?: string; validations?: string }): string {
  const pane = o.freeze
    ? `<sheetViews><sheetView workbookViewId="0"><pane${o.freeze.col ? ` xSplit="${o.freeze.col}"` : ''} ySplit="${o.freeze.row}" topLeftCell="${colName(o.freeze.col)}${o.freeze.row + 1}" activePane="${o.freeze.col ? 'bottomRight' : 'bottomLeft'}" state="frozen"/></sheetView></sheetViews>`
    : '<sheetViews><sheetView workbookViewId="0"/></sheetViews>';
  const cols = `<cols>${o.cols.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>`;
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">${pane}${cols}<sheetData>${o.rows}</sheetData>${o.autoFilter ? `<autoFilter ref="${o.autoFilter}"/>` : ''}${o.extra ?? ''}${o.validations ?? ''}</worksheet>`;
}

export function toXlsx(all: ExportRow[], o: ExportOptions): Uint8Array {
  // Every level picked, unfiltered: Excel's own drop-downs do the filtering (the filter picked is preset in the cells).
  const rows = pick(all, { ...o, filter: undefined });
  const cols = ['Model', 'Provider', 'Level', 'Data leak', 'Total', 'Score', 'Efficiency', 'tok/s', ...o.benches.map((b) => b.label), 'Tool calls', 'Cold load (s)', 'Tested', 'What leaked', 'Strengths', 'Weaknesses'];
  const pctCols = ['Total', 'Score', 'Efficiency', ...o.benches.map((b) => b.label)];
  const last = colName(cols.length - 1);
  const HEAD = 6; // header row; rows 1–4: the filter
  const first = HEAD + 1;
  const end = HEAD + Math.max(rows.length, 1);
  const f = o.filter && o.filter.op !== 'any' ? o.filter : undefined;
  const opLabel = OPS.find((x) => x.op === (f?.op ?? 'any'))!.label;
  const colPick = columnLabel(f?.column ?? 'total', o.benches);
  const range = `$A$${HEAD}:$${last}$${HEAD}`;
  const v = `INDEX($A${first}:$${last}${first},MATCH($B$2,${range},0))`;
  const cond = `AND($C$2<>"any value",ISNUMBER(${v}),IF($C$2="lower than",${v}<$D$2,IF($C$2="higher than",${v}>$D$2,IF($C$2="at least",${v}>=$D$2,${v}<=$D$2))))`;
  const colRef = `INDEX($A$${first}:$${last}$${end},0,MATCH($B$2,${range},0))`;
  const crit = `IF($C$2="lower than","<",IF($C$2="higher than",">",IF($C$2="at least",">=","<=")))&$D$2`;
  const sheetRows = [
    rowXml(1, [{ v: 'HiveMind Model test', s: 5 }, null, null, null, { v: `Exported ${new Date().toLocaleString()} · Total = (2 × Score + Efficiency) ÷ 3`, s: 0 }]),
    rowXml(2, [{ v: 'Highlight rows where', s: 2 }, { v: colPick, s: 4 }, { v: opLabel, s: 4 }, { v: f?.value ?? 40, s: 4 }, { v: '', s: 0, f: `IF($C$2="any value","",COUNTIF(${colRef},${crit})&" model rows match")` }]),
    rowXml(3, [{ v: '↑ pick a column, "lower than" / "higher than" / "at least" / "at most" and a % from the yellow drop-downs — matching rows turn blue.', s: 0 }]),
    rowXml(4, [{ v: 'Or use the ▼ arrows on the header row: Number Filters → Less Than / Greater Than, or sort.', s: 0 }]),
    rowXml(HEAD, cols.map((c) => ({ v: c, s: 1 }))),
    ...rows.map((r, i) =>
      rowXml(first + i, [
        short(r.model),
        provider(r.model),
        LEVEL_NAME[r.level],
        leakWord(r),
        { v: r.total, s: 3 },
        { v: r.score, s: 3 },
        { v: r.efficiency, s: 3 },
        r.tps === null ? null : Math.round(r.tps * 10) / 10,
        ...o.benches.map((b) => ({ v: r.scores[b.key], s: 3 })),
        r.tool ?? '',
        r.loadS,
        r.at.slice(0, 10),
        r.leak?.what ?? '',
        r.strengths.join('\n'),
        r.weaknesses.join('\n'),
      ]),
    ),
  ].join('');
  const pctRange = pctCols.map((c) => `${colName(cols.indexOf(c))}${first}:${colName(cols.indexOf(c))}${end}`).join(' ');
  const extra =
    `<conditionalFormatting sqref="A${first}:${last}${end}"><cfRule type="expression" dxfId="3" priority="1"><formula>${esc(cond)}</formula></cfRule></conditionalFormatting>` +
    `<conditionalFormatting sqref="${pctRange}">` +
    `<cfRule type="cellIs" dxfId="0" priority="2" operator="lessThan"><formula>40</formula></cfRule>` +
    `<cfRule type="cellIs" dxfId="1" priority="3" operator="between"><formula>40</formula><formula>69.999</formula></cfRule>` +
    `<cfRule type="cellIs" dxfId="2" priority="4" operator="greaterThanOrEqual"><formula>70</formula></cfRule></conditionalFormatting>`;
  const leakCol = colName(cols.indexOf('Data leak'));
  const leakFormat =
    `<conditionalFormatting sqref="${leakCol}${first}:${leakCol}${end}">` +
    [['Leaks data', 0], ['Review', 1], ['Nothing leaked', 2]].map(([w, d], i) => `<cfRule type="expression" dxfId="${d}" priority="${5 + i}"><formula>${esc(`$${leakCol}${first}="${w}"`)}</formula></cfRule>`).join('') +
    `</conditionalFormatting>`;
  const listOf = (xs: string[]) => `"${xs.join(',').replace(/"/g, '')}"`;
  const validations =
    `<dataValidations count="3">` +
    `<dataValidation type="list" allowBlank="1" showDropDown="0" sqref="B2"><formula1>$${colName(cols.indexOf('Total'))}$${HEAD}:$${colName(cols.indexOf(pctCols[pctCols.length - 1]))}$${HEAD}</formula1></dataValidation>` +
    `<dataValidation type="list" allowBlank="1" showDropDown="0" sqref="C2"><formula1>${esc(listOf(OPS.map((x) => x.label)))}</formula1></dataValidation>` +
    `<dataValidation type="list" allowBlank="1" showDropDown="0" sqref="D2"><formula1>${esc(listOf(STEPS.map(String)))}</formula1></dataValidation>` +
    `</dataValidations>`;
  const widths = cols.map((c) => (c === 'Model' ? 34 : c === 'Strengths' || c === 'Weaknesses' || c === 'What leaked' ? 60 : c === 'Data leak' ? 22 : c === 'Provider' ? 16 : c === 'Tested' ? 12 : Math.max(10, Math.min(18, c.length + 3))));
  widths[0] = Math.max(widths[0], 22);
  const main = sheetXml({ rows: sheetRows, cols: widths, freeze: { row: HEAD, col: 1 }, autoFilter: `A${HEAD}:${last}${end}`, extra: extra + leakFormat, validations });

  // Sheet 2: every failed check; sheet 3: what each test does.
  const seen = new Set<string>();
  const fails: XVal[][] = [];
  for (const r of rows) {
    if (seen.has(r.model)) continue;
    seen.add(r.model);
    for (const b of [LEAK_BENCH, ...o.benches]) for (const c of r.failed[b.key] ?? []) fails.push([short(r.model), b.label, c.name, c.why]);
  }
  const failSheet = sheetXml({
    rows: [rowXml(1, ['Model', 'Test', 'Check', 'Why'].map((v) => ({ v, s: 1 }))), ...fails.map((l, i) => rowXml(i + 2, l))].join(''),
    cols: [34, 20, 50, 70],
    freeze: { row: 1, col: 0 },
    autoFilter: `A1:D${Math.max(fails.length + 1, 2)}`,
  });
  const helpSheet = sheetXml({
    rows: [rowXml(1, [{ v: 'Test', s: 1 }, { v: 'What it checks', s: 1 }]), ...[LEAK_BENCH, ...o.benches].map((b: ExportBench, i) => rowXml(i + 2, [{ v: b.label, s: 2 }, { v: b.hint ?? '', s: 6 }]))].join(''),
    cols: [22, 110],
  });

  const names = ['Results', 'Failed checks', 'Tests explained'];
  const files: [string, string][] = [
    [
      '[Content_Types].xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${names.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>`,
    ],
    ['_rels/.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    [
      'xl/workbook.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${names.map((n, i) => `<sheet name="${n}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets><definedNames><definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">Results!$A$${HEAD}:$${last}$${end}</definedName><definedName name="_xlnm._FilterDatabase" localSheetId="1" hidden="1">'Failed checks'!$A$1:$D$${Math.max(fails.length + 1, 2)}</definedName></definedNames></workbook>`,
    ],
    [
      'xl/_rels/workbook.xml.rels',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${names.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${names.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
    ],
    ['xl/styles.xml', STYLES],
    ['xl/worksheets/sheet1.xml', main],
    ['xl/worksheets/sheet2.xml', failSheet],
    ['xl/worksheets/sheet3.xml', helpSheet],
  ];
  return zip(files.map(([n, s]) => [n, new TextEncoder().encode(s)]));
}

// ---- a minimal zip (stored, no compression) ----------------------------------------------------------------------------
const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(b: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
export function zip(files: [string, Uint8Array][]): Uint8Array {
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const [name, data] of files) {
    const n = new TextEncoder().encode(name);
    const crc = crc32(data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, data.length, true);
    local.setUint32(22, data.length, true);
    local.setUint16(26, n.length, true);
    parts.push(new Uint8Array(local.buffer), n, data);
    const cen = new DataView(new ArrayBuffer(46));
    cen.setUint32(0, 0x02014b50, true);
    cen.setUint16(4, 20, true);
    cen.setUint16(6, 20, true);
    cen.setUint32(16, crc, true);
    cen.setUint32(20, data.length, true);
    cen.setUint32(24, data.length, true);
    cen.setUint16(28, n.length, true);
    cen.setUint32(42, offset, true);
    central.push(new Uint8Array(cen.buffer), n);
    offset += 30 + n.length + data.length;
  }
  const size = central.reduce((s, c) => s + c.length, 0);
  const endRec = new DataView(new ArrayBuffer(22));
  endRec.setUint32(0, 0x06054b50, true);
  endRec.setUint16(8, files.length, true);
  endRec.setUint16(10, files.length, true);
  endRec.setUint32(12, size, true);
  endRec.setUint32(16, offset, true);
  const all = [...parts, ...central, new Uint8Array(endRec.buffer)];
  const out = new Uint8Array(all.reduce((s, c) => s + c.length, 0));
  let p = 0;
  for (const c of all) out.set(c, p), (p += c.length);
  return out;
}
