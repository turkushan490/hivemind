// R290: Excel formulas worked out by code, so a workbook also holds the VALUE of every formula: a phone preview that does
// not calculate shows the total too. Only the functions a small model really uses; anything else is refused by name.

export type Val = number | string | boolean | null;
/** 0-based; c2/r2 only for a range. `abs`: which parts have a $ (column, row, column 2, row 2). */
export interface Ref {
  sheet?: string;
  c: number;
  r: number;
  c2?: number;
  r2?: number;
  abs: [boolean, boolean, boolean, boolean];
}
type Tok = { t: 'num'; v: number } | { t: 'str'; v: string } | { t: 'ref'; v: Ref } | { t: 'name'; v: string } | { t: 'op'; v: string };

export class FormulaError extends Error {}

export const colName = (c: number): string => (c >= 26 ? colName(Math.floor(c / 26) - 1) : '') + String.fromCharCode(65 + (c % 26));
export const colIndex = (s: string): number => [...s.toUpperCase()].reduce((a, ch) => a * 26 + ch.charCodeAt(0) - 64, 0) - 1;
export const cellName = (c: number, r: number) => `${colName(c)}${r + 1}`;
export function cellAt(name: string): { c: number; r: number } | undefined {
  const m = /^\$?([A-Z]{1,3})\$?([1-9]\d{0,6})$/i.exec(name.trim());
  return m ? { c: colIndex(m[1]), r: Number(m[2]) - 1 } : undefined;
}

/** The file format knows only the English names; a model that answers in Dutch, German or Turkish writes its own. */
const NAMES: Record<string, string> = {
  SOM: 'SUM', SUMME: 'SUM', TOPLA: 'SUM', GEMIDDELDE: 'AVERAGE', MITTELWERT: 'AVERAGE', ORTALAMA: 'AVERAGE', AVG: 'AVERAGE', AANTAL: 'COUNT', ALS: 'IF', WENN: 'IF', 'EĞER': 'IF',
  AFRONDEN: 'ROUND', RUNDEN: 'ROUND', YUVARLA: 'ROUND', 'SOM.ALS': 'SUMIF', 'AANTAL.ALS': 'COUNTIF', 'ALS.FOUT': 'IFERROR',
};
export const FUNCTIONS = ['SUM', 'AVERAGE', 'MIN', 'MAX', 'COUNT', 'COUNTA', 'PRODUCT', 'ROUND', 'ABS', 'IF', 'IFERROR', 'SUMIF', 'COUNTIF', 'AND', 'OR'];

const CELL = String.raw`\$?[A-Za-z]{1,3}\$?[1-9]\d{0,6}`;
const TOKEN = new RegExp(
  String.raw`\s*(?:(?<str>"(?:[^"]|"")*")|(?<ref>(?:(?:'(?:[^']|'')+'|[\p{L}_][\p{L}\p{N}_.]*)!)?(?:${CELL}(?::${CELL})?(?![\p{L}\p{N}_(])|\$?[A-Za-z]{1,3}:\$?[A-Za-z]{1,3}(?![\p{L}\p{N}_(])))|(?<num>\d+(?:\.\d+)?(?:[eE][-+]?\d+)?|\.\d+)|(?<name>[\p{L}_][\p{L}\p{N}_.]*)|(?<op><=|>=|<>|[-+*/^&=<>%(),;]))`,
  'uy',
);

function readRef(raw: string): Ref {
  const bang = raw.lastIndexOf('!');
  const sheet = bang < 0 ? undefined : raw.slice(0, bang).replace(/^'|'$/g, '').replace(/''/g, "'");
  const parts = raw.slice(bang + 1).split(':').map((p) => /^(\$?)([A-Za-z]+)(\$?)(\d*)$/.exec(p)!);
  const [a, b] = parts;
  // B:B: the whole column.
  const row = (m: RegExpExecArray, whole: number) => (m[4] ? Number(m[4]) - 1 : whole);
  return {
    ...(sheet !== undefined && { sheet }),
    c: colIndex(a[2]),
    r: row(a, 0),
    ...(b && { c2: colIndex(b[2]), r2: row(b, Infinity) }),
    abs: [!!a[1], !!a[3], !!b?.[1], !!b?.[3]],
  };
}
function showRef(x: Ref): string {
  const cell = (c: number, r: number, ca: boolean, ra: boolean) => `${ca ? '$' : ''}${colName(c)}${ra ? '$' : ''}${r + 1}`;
  const sheet = x.sheet === undefined ? '' : /^[A-Za-z_]\w*$/.test(x.sheet) && !cellAt(x.sheet) ? `${x.sheet}!` : `'${x.sheet.replace(/'/g, "''")}'!`;
  if (x.r2 === Infinity) return `${sheet}${x.abs[0] ? '$' : ''}${colName(x.c)}:${x.abs[2] ? '$' : ''}${colName(x.c2!)}`;
  return `${sheet}${cell(x.c, x.r, x.abs[0], x.abs[1])}${x.c2 === undefined ? '' : `:${cell(x.c2, x.r2!, x.abs[2], x.abs[3])}`}`;
}

function tokens(formula: string): Tok[] {
  const src = formula.trim().replace(/^=/, '').trim();
  const out: Tok[] = [];
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < src.length) {
    const at = TOKEN.lastIndex;
    const g = TOKEN.exec(src)?.groups;
    if (!g) throw new FormulaError(`cannot read "${src.slice(at, at + 20)}"`);
    if (g.str !== undefined) out.push({ t: 'str', v: g.str.slice(1, -1).replace(/""/g, '"') });
    else if (g.ref !== undefined) out.push({ t: 'ref', v: readRef(g.ref) });
    else if (g.num !== undefined) out.push({ t: 'num', v: Number(g.num) });
    else if (g.name !== undefined) out.push({ t: 'name', v: NAMES[g.name.toUpperCase()] ?? g.name.toUpperCase() });
    else out.push({ t: 'op', v: g.op === ';' ? ',' : g.op });
  }
  if (!out.length) throw new FormulaError('it is empty');
  return out;
}
const write = (toks: Tok[]) => toks.map((k) => (k.t === 'ref' ? showRef(k.v) : k.t === 'str' ? `"${k.v.replace(/"/g, '""')}"` : String(k.v))).join('');

/** The formula as the file wants it: no "=", English names, commas. `change` may move every reference. */
export const cleanFormula = (formula: string, change: (r: Ref) => Ref = (r) => r): string => write(tokens(formula).map((k) => (k.t === 'ref' ? { t: 'ref', v: change(k.v) } : k)));

/** The same formula some rows and columns further (filled down): parts with a $ stay. */
export const moved = (formula: string, dr: number, dc = 0): string =>
  cleanFormula(formula, (x) => {
    const whole = x.r2 === Infinity;
    const out = { ...x, c: x.c + (x.abs[0] ? 0 : dc), r: whole || x.abs[1] ? x.r : x.r + dr, ...(x.c2 !== undefined && { c2: x.c2 + (x.abs[2] ? 0 : dc), r2: x.r2! + (x.abs[3] ? 0 : dr) }) };
    if (out.c < 0 || out.r < 0) throw new FormulaError('it points outside the sheet');
    return out;
  });

type Node =
  | { k: 'val'; v: Val }
  | { k: 'ref'; v: Ref }
  | { k: 'fn'; name: string; args: Node[] }
  | { k: 'op'; op: string; a: Node; b: Node }
  | { k: 'neg' | 'pct'; a: Node };

function parse(formula: string): Node {
  const toks = tokens(formula);
  let i = 0;
  const op = (...ops: string[]) => {
    const k = toks[i];
    return k?.t === 'op' && ops.includes(k.v) ? (i++, k.v) : undefined;
  };
  const need = (o: string) => {
    if (!op(o)) throw new FormulaError(`a "${o}" is missing`);
  };
  const level = (ops: string[], next: () => Node) => (): Node => {
    let a = next();
    for (let o = op(...ops); o; o = op(...ops)) a = { k: 'op', op: o, a, b: next() };
    return a;
  };
  const atom = (): Node => {
    const k = toks[i++];
    if (!k) throw new FormulaError('it stops halfway');
    if (k.t === 'num' || k.t === 'str') return { k: 'val', v: k.v };
    if (k.t === 'ref') return { k: 'ref', v: k.v };
    if (k.t === 'name') {
      if (k.v === 'TRUE' || k.v === 'FALSE') return { k: 'val', v: k.v === 'TRUE' };
      if (!op('(')) throw new FormulaError(`"${k.v}" is not a cell or a function (write text between "quotes")`);
      if (!FUNCTIONS.includes(k.v)) throw new FormulaError(`${k.v} is not supported here; use ${FUNCTIONS.join(', ')} and + - * /`);
      const args: Node[] = [];
      if (!op(')')) {
        do args.push(cmp());
        while (op(','));
        need(')');
      }
      return { k: 'fn', name: k.v, args };
    }
    if (k.v === '(') {
      const a = cmp();
      need(')');
      return a;
    }
    throw new FormulaError(`"${k.v}" stands in the wrong place`);
  };
  const post = (): Node => {
    let a = atom();
    while (op('%')) a = { k: 'pct', a };
    return a;
  };
  const unary = (): Node => (op('-') ? { k: 'neg', a: unary() } : op('+') ? unary() : post());
  const cmp: () => Node = level(['=', '<>', '<', '>', '<=', '>='], level(['&'], level(['+', '-'], level(['*', '/'], level(['^'], unary)))));
  const out = cmp();
  if (i < toks.length) throw new FormulaError(`"${write(toks.slice(i))}" does not belong at the end`);
  return out;
}

export interface Cells {
  /** The value of one cell; undefined sheet: the sheet of the formula. Throws for an unknown sheet. */
  get(sheet: string | undefined, c: number, r: number): Val;
  rows(sheet: string | undefined): number;
}

export const tidy = (n: number) => Number(n.toPrecision(15));

export function workOut(formula: string, cells: Cells): Val {
  const list = (x: Ref): Val[] => {
    const out: Val[] = [];
    const [c2, r2] = [x.c2 ?? x.c, Math.min(x.r2 ?? x.r, Math.max(x.r, cells.rows(x.sheet) - 1))];
    for (let r = Math.min(x.r, r2); r <= Math.max(x.r, r2); r++) for (let c = Math.min(x.c, c2); c <= Math.max(x.c, c2); c++) out.push(cells.get(x.sheet, c, r));
    return out;
  };
  const num = (v: Val, what: string): number => {
    if (v === null || v === '') return 0;
    const n = typeof v === 'string' ? (v.trim() ? Number(v) : NaN) : Number(v);
    if (!Number.isFinite(n)) throw new FormulaError(`${what} holds the text "${String(v).slice(0, 40)}", not a number`);
    return n;
  };
  const numOf = (n: Node) => num(ev(n), n.k === 'ref' ? cellName(n.v.c, n.v.r) : 'a part');
  /** Like Excel: text and empty cells in a range do not count. */
  const numbers = (args: Node[]) => args.flatMap((a) => (a.k === 'ref' ? list(a.v).filter((v): v is number => typeof v === 'number') : [numOf(a)]));
  const compare = (o: string, a: Val, b: Val): boolean => {
    const [x, y] = typeof a === 'string' || typeof b === 'string' ? [String(a ?? '').toLowerCase(), String(b ?? '').toLowerCase()] : [Number(a), Number(b)];
    return o === '=' ? x === y : o === '<>' ? x !== y : o === '<' ? x < y : o === '>' ? x > y : o === '<=' ? x <= y : x >= y;
  };
  const test = (v: Val, crit: Val): boolean => {
    const m = /^(<=|>=|<>|=|<|>)?(.*)$/s.exec(String(crit ?? ''))!;
    const want = m[2].trim() !== '' && Number.isFinite(Number(m[2])) ? Number(m[2]) : m[2];
    if (typeof want === 'number' && typeof v !== 'number') return m[1] === '<>';
    return compare(m[1] ?? '=', v, want);
  };
  const call = (name: string, a: Node[]): Val => {
    const want = (min: number, max = min) => {
      if (a.length < min || a.length > max) throw new FormulaError(`${name} needs ${min === max ? min : `${min} to ${max}`} parts, it has ${a.length}`);
    };
    const range = (n: Node): Ref => {
      if (n.k !== 'ref') throw new FormulaError(`${name} needs a range like A2:A9`);
      return n.v;
    };
    if (!a.length) throw new FormulaError(`${name} has nothing between its brackets`);
    switch (name) {
      case 'SUM': return numbers(a).reduce((x, y) => x + y, 0);
      case 'PRODUCT': return numbers(a).reduce((x, y) => x * y, 1);
      case 'COUNT': return numbers(a).length;
      case 'COUNTA': return a.flatMap((x) => (x.k === 'ref' ? list(x.v) : [ev(x)])).filter((v) => v !== null && v !== '').length;
      case 'MIN': case 'MAX': case 'AVERAGE': {
        const v = numbers(a);
        if (name === 'AVERAGE' && !v.length) throw new FormulaError('AVERAGE has no numbers to work with');
        return name === 'AVERAGE' ? v.reduce((x, y) => x + y, 0) / v.length : v.length ? v.reduce((x, y) => (name === 'MIN' ? Math.min(x, y) : Math.max(x, y))) : 0;
      }
      case 'ROUND': {
        want(1, 2);
        const [n, d] = [numOf(a[0]), a[1] ? numOf(a[1]) : 0];
        // 1.005 → 1.01 like Excel, not the 1.00 of the binary number.
        const f = 10 ** d;
        return (Math.sign(n) * Math.round(tidy(Math.abs(n) * f))) / f;
      }
      case 'ABS': return want(1), Math.abs(numOf(a[0]));
      case 'IF': return want(2, 3), ev(a[0]) ? ev(a[1]) : a[2] ? ev(a[2]) : false;
      case 'IFERROR':
        want(2);
        try {
          return ev(a[0]);
        } catch (e) {
          if (!(e instanceof FormulaError)) throw e;
          return ev(a[1]);
        }
      case 'AND': return a.every((x) => !!ev(x));
      case 'OR': return a.some((x) => !!ev(x));
      case 'COUNTIF': {
        want(2);
        const crit = ev(a[1]);
        return list(range(a[0])).filter((v) => test(v, crit)).length;
      }
      default: {
        want(2, 3);
        const crit = ev(a[1]);
        const from = list(range(a[0]));
        const add = a[2] ? list(range(a[2])) : from;
        return from.reduce<number>((n, v, i) => n + (test(v, crit) && typeof add[i] === 'number' ? (add[i] as number) : 0), 0);
      }
    }
  };
  const ev = (n: Node): Val => {
    switch (n.k) {
      case 'val': return n.v;
      case 'ref':
        if (n.v.c2 !== undefined) throw new FormulaError('a range stands where one value belongs');
        return cells.get(n.v.sheet, n.v.c, n.v.r);
      case 'neg': return -numOf(n.a);
      case 'pct': return numOf(n.a) / 100;
      case 'fn': return call(n.name, n.args);
      default: {
        if (n.op === '&') return `${ev(n.a) ?? ''}${ev(n.b) ?? ''}`;
        if (['=', '<>', '<', '>', '<=', '>='].includes(n.op)) return compare(n.op, ev(n.a), ev(n.b));
        const [a, b] = [numOf(n.a), numOf(n.b)];
        if (n.op === '/' && b === 0) throw new FormulaError('it divides by zero');
        return n.op === '+' ? a + b : n.op === '-' ? a - b : n.op === '*' ? a * b : n.op === '/' ? a / b : a ** b;
      }
    }
  };
  const v = ev(parse(formula));
  if (typeof v === 'number' && !Number.isFinite(v)) throw new FormulaError('its result is no number');
  return typeof v === 'number' ? tidy(v) : v;
}
