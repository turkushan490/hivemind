// R264: a real thing that was looked up ("the exact sizes of a Euro pallet, as a 3D model") first gets a size sheet. The
// model read "1200 x 800 x 144 mm" and made up everything else (9 boards, then 7, of 10 mm wide) without saying so. Now:
// 1. the AI copies only the facts about the build and the sizes from the pages;
// 2. the AI writes the layers from the bottom up: which parts, how many in a row, how big;
// 3. code does the sums it kept getting wrong: it stacks the layers to the real height and spreads the rows evenly;
// 4. what no page gave stays marked, and the user is told.
import { blocksToScript } from './blocks3d.js';

export interface SheetLayer {
  name: string;
  /** How many next to each other along x and along y. */
  along_x: number;
  along_y: number;
  /** One part as it lies. */
  x: number;
  y: number;
  z: number;
  /** Not on top of the layer before it, but starting at this height (a rail between legs); -1 = on top. */
  at_height: number;
  /** Two or more widths in one row of boards ("145, 100, 145, 100, 145"), in order; empty when they are all the same. */
  widths: number[];
  /** "#c49a6c" */
  color?: string;
}
export interface SizeSheet {
  object: string;
  x: number;
  y: number;
  z: number;
  layers: (SheetLayer & { from: number; known: boolean; fitted?: boolean; /** The widths follow from this gap on a page. */ gap?: number })[];
}
export interface SheetPart {
  name: string;
  color?: string;
  x: [number, number];
  y: [number, number];
  z: [number, number];
}

/** First only the facts: in 8,000 words of pages the model read over "five top boards, three cross boards, three bottom boards". */
export const PARTS_SYSTEM = `From the PAGES, copy every fact about how the ASKED object is put together and how big it and its parts are, translated to English. Only this object, not other models of it.
One fact per line, at most 25 lines, no other text:
- the outside size
- how many of EVERY kind of part (never leave one out), and where: top, middle, between, bottom, side, which way they run
- every size in mm that stands on a page, with what it belongs to; on a drawing the numbers stand loose: copy them all on one line ("on the drawing: 145 mm, 100 mm, ...")
- gaps, openings, thicknesses, rounded or cut corners (a size with "x 45°" is a cut corner, never a thickness)
The pages are in several languages; the detailed facts often stand in only one of them. Never add a fact that is not on a page. A page about another object, another model of it or the kind in general: leave its sizes and counts out. No facts at all: NONE.`;

const num = { type: 'number' } as const;
const txt = { type: 'string' } as const;
export const SHEET_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    object: txt,
    x: num,
    y: num,
    z: num,
    layers: {
      type: 'array',
      maxItems: 12,
      items: {
        type: 'object',
        properties: { name: txt, color: txt, along_x: num, along_y: num, x: num, y: num, z: num, at_height: num, widths: { type: 'array', maxItems: 20, items: num } },
        required: ['name', 'along_x', 'along_y', 'x', 'y', 'z', 'at_height', 'widths'],
      },
    },
  },
  required: ['object', 'x', 'y', 'z', 'layers'],
};

export const SHEET_SYSTEM = `You write how a REAL object is built up, before it is drawn in 3D, from facts found on web pages. Sizes in mm at full size, never scaled. x = the long side, y = the short side, z = height.
- x, y, z: the outside of the whole object.
- layers: every kind of part, from the bottom up. Every part and every count in the facts must be there; a total ("11 boards") is all layers together. The same kind of part in one layer is ONE entry with along_x and along_y, never one entry per piece. A layer lies on top of the one before it (at_height -1). Only a part that sits beside or between others gets at_height = the height where it starts.
- x, y, z of a layer: ONE part as it lies. A board that runs along the long side has x = the whole long side and its own width as y; one that runs across has y = the whole short side and its own width as x. z = its thickness.
- along_x and along_y: how many of them next to each other in each direction; together they give the count. Five boards that run along x: along_x 1, along_y 5. Nine blocks in three rows of three: along_x 3, along_y 3.
- widths: only when the boards of one row are not all as wide: the widths in order (two widths on a drawing usually alternate, the wide ones on the outside; they plus the gaps from the facts make the outside size). Otherwise [].
- Parts that rest on each other line up: a board on a row of blocks is about as wide as those blocks.
- The widths of a row plus its gaps are the outside size; the thicknesses of the layers together are the height.
- color: the real colour of that part as #rrggbb.
Use the sizes from the facts; where there is none, give the size that fits best.`;

/** The pages in portions a small model reads well: whole pages together up to `size`, at most `most` portions. */
export function pagePortions(pages: string, size = 6000, most = 6): string[] {
  const out: string[] = [];
  for (const page of pages.split(/\n(?=## )/)) {
    const p = page.slice(0, size).trim();
    if (!p) continue;
    if (out.length && out.at(-1)!.length + p.length < size) out[out.length - 1] += `\n\n${p}`;
    else out.push(p);
  }
  return out.slice(0, most);
}

const NUMBER_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];
/** Pages say planks, slats, stringers and boards for the same thing: counted as one. */
const same = (t: string) => t.toLowerCase().replace(/\b(?:cross|deck|top|bottom|base)?(?:plank|slat|board|stringer)(s?)\b/g, (w, end) => (/^(cross|deck|top|bottom|base)/.test(w) ? `${/^(cross|deck|top|bottom|base)/.exec(w)![1]} board${end}` : `board${end}`));

/** "11 boards", "Number of blocks: 9", "5 top boards" → the count per thing that at least two lines of the facts agree on. */
export function countsIn(facts: string): Map<string, number> {
  const seen = new Map<string, Map<number, number>>();
  const unit = /^(?:mm|cm|kg|m|years?|times|percent|degrees|and|of|to|or|x|by|for|with|in)$/;
  for (const line of same(facts).split('\n')) {
    const here = new Map<string, number>();
    const add = (n: number, thing: string) => {
      if (n >= 2 && n <= 40 && !/^(?:side|row|layer|corner|type|kind|way|nail|screw|gap|edge|size|piece|part|page)$/.test(thing)) here.set(thing, Math.max(n, here.get(thing) ?? 0));
    };
    for (const m of line.matchAll(new RegExp(`(?<![\\d.,:x×-])\\b(\\d{1,2}|${NUMBER_WORDS.join('|')})[ ]+((?:[a-z-]+[ ]+){0,2}?)([a-z]{3,}?)s\\b`, 'g')))
      if (!m[2].trim().split(/ +/).some((w) => unit.test(w)) && !unit.test(m[3])) add(/\d/.test(m[1]) ? Number(m[1]) : NUMBER_WORDS.indexOf(m[1]), m[3]);
    const named = /number of (?:[a-z-]+ ){0,2}?([a-z]{3,}?)s\b[^:]*:[ ]*(\d{1,2})\b(?![ ]*(?:mm|cm|kg|[.,]\d))/.exec(line);
    if (named) add(Number(named[2]), named[1]);
    for (const [thing, n] of here) {
      const t = seen.get(thing) ?? new Map<number, number>();
      seen.set(thing, t.set(n, (t.get(n) ?? 0) + 1));
    }
  }
  const out = new Map<string, number>();
  for (const [thing, t] of seen) {
    const sure = [...t].filter(([, times]) => times >= 2).map(([n]) => n);
    if (sure.length) out.set(thing, Math.max(...sure));
  }
  return out;
}

/**
 * "5 top boards", "bottom boards: 3", "3 cross boards" next to "11 boards": when the kinds add up to the total, they are the
 * layers. The AI now and then took two together ("8 deck boards").
 */
export function kindsIn(facts: string): Map<string, number> {
  const out = new Map<string, number>();
  const as: Record<string, string> = { deck: 'top', upper: 'top', base: 'bottom', lower: 'bottom', crossed: 'cross', middle: 'cross', transverse: 'cross' };
  const num1 = (v: string) => (/\d/.test(v) ? Number(v) : NUMBER_WORDS.indexOf(v));
  const text = same(facts);
  for (const [thing, total] of countsIn(facts)) {
    const kinds = new Map<string, number>();
    // "Deck boards: 11" next to "11 boards" is the total again, not a kind.
    const set = (k: string, v: number) => v < total && kinds.set(as[k] ?? k, v);
    const n = `(\\d{1,2}|${NUMBER_WORDS.join('|')})`;
    for (const m of text.matchAll(new RegExp(`(?<![\\d.,:x×-])\\b${n} (?:\\w+ )??(top|deck|upper|bottom|base|lower|cross|crossed|middle|transverse|side|back|front|seat|long|short|inner|outer)[ -]${thing}s?\\b`, 'g'))) set(m[2], num1(m[1]));
    for (const m of text.matchAll(new RegExp(`\\b(top|deck|upper|bottom|base|lower|cross|crossed|middle|transverse|side|back|front|seat|long|short|inner|outer)[ -]${thing}s?[^\\n:\\d]{0,20}: ?${n}\\b(?! ?(?:mm|cm|kg|[.,x×]))`, 'g'))) set(m[1], num1(m[2]));
    if (kinds.size > 1 && sum([...kinds.values()]) === total) for (const [k, v] of kinds) out.set(`${k} ${thing}`, v);
  }
  return out;
}

const say = (n: number) => String(Math.round(n * 10) / 10);
const sum = (a: number[]) => a.reduce((n, v) => n + v, 0);

/** Reads the AI's sheet and does the sums: heights that end exactly at the top, rows that fit. */
export function readSheet(raw: string, facts: string, plan: readonly LayerRow[] = []): { sheet?: SizeSheet; faults: string[] } {
  const faults: string[] = [];
  let j: { object?: string; x: number; y: number; z: number; layers: SheetLayer[] };
  try {
    j = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1));
  } catch {
    return { faults };
  }
  const ok = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;
  if (![j.x, j.y, j.z].every(ok) || !Array.isArray(j.layers)) return { faults };
  // "Top board 1, Top board 2, …" is one row of five.
  const kinds: SheetLayer[] = [];
  for (const l of j.layers) {
    if (!l || ![l.x, l.y, l.z].every(ok)) continue;
    const name = String(l.name ?? 'part').replace(/^\s*\d+\s*[x×]\s*/i, '').replace(/,\s*(?:grid|single|along the .*)$/i, '').replace(/\s*(?:#|no\.?)?\s*\d+\s*(?:\([^)]*\))?$/i, '').trim() || 'part';
    const same = kinds.at(-1);
    if (same && /\d\s*(?:\(.*\))?$/.test(String(l.name)) && same.name === name && same.x === l.x && same.y === l.y && same.z === l.z) {
      if (same.x >= same.y) same.along_y += Math.max(1, l.along_y || 1);
      else same.along_x += Math.max(1, l.along_x || 1);
    } else kinds.push({ ...l, name });
  }
  // The layers were settled before the sizes: the same names, counts and order, whatever the second answer made of them.
  if (plan.length) {
    const named = (n: string) => same(n).replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/s\b/g, '').trim();
    const found = plan.map((r) => kinds.find((k) => named(k.name) === named(r.name)));
    if (found.every(Boolean)) {
      kinds.splice(0, kinds.length, ...plan.map((r, i): SheetLayer => {
        const k = found[i]!;
        const have = Math.max(1, k.along_x) * Math.max(1, k.along_y);
        return have === r.count ? { ...k, at_height: -1 } : { ...k, at_height: -1, ...(k.along_x > 1 && k.along_y <= 1 ? { along_x: r.count } : { along_x: 1, along_y: r.count }) };
      }));
    }
  }
  const size = { object: j.object ?? '', x: j.x, y: j.y, z: j.z };
  const first = measure(size, kinds, facts);
  if (!first.sheet || !first.faults.length) return first;
  // One layer in the wrong place or turned the wrong way: when a swap or a quarter turn makes everything rest and fit, that is it.
  const other = (n: number, from: number, to: number) => (Math.abs(n - from) < from * 0.02 ? to : n);
  const turned = (l: SheetLayer): SheetLayer => ({ ...l, x: other(l.y, j.y, j.x), y: other(l.x, j.x, j.y), along_x: l.along_y, along_y: l.along_x, at_height: -1 });
  let now = first;
  let at = [...kinds];
  for (let turn = 0; turn < 3 && now.faults.length; turn++) {
    const moves: SheetLayer[][] = [];
    at.forEach((l, a) => {
      if (l.x !== l.y) moves.push(at.map((k, n) => (n === a ? turned(k) : k)));
      for (let b = a + 1; b < at.length; b++) moves.push(at.map((k, n) => ({ ...(n === a ? at[b] : n === b ? at[a] : k), at_height: -1 })));
    });
    const tries = moves.map((m) => ({ m, got: measure(size, m, facts) })).filter((t) => t.got.sheet);
    const best = tries.sort((a, b) => a.got.faults.length - b.got.faults.length)[0];
    if (!best || best.got.faults.length >= now.faults.length) break;
    at = best.m;
    now = best.got;
  }
  // Only a whole repair counts: half of one would hide from the AI what it did wrong.
  if (now.sheet && !now.faults.length) return now;
  // R280: two layers turned the wrong way (top AND cross boards) never got better one at a time: all ways to turn them, the fewest turns first.
  const long = kinds.flatMap((l, i) => (Math.max(l.x, l.y) > Math.min(l.x, l.y) * 2.5 ? [i] : [])).slice(0, 6);
  const sets = Array.from({ length: 2 ** long.length }, (_, bits) => long.filter((_, n) => bits & (1 << n))).filter((v) => v.length > 1).sort((x, y) => x.length - y.length);
  for (const set of sets) {
    const got = measure(size, kinds.map((l, i) => (set.includes(i) ? turned(l) : l)), facts);
    if (got.sheet && !got.faults.length) return got;
  }
  return first;
}

/** The loose numbers of a drawing ("on the drawing: 145 mm, 100 mm"). */
const drawnIn = (facts: string) => [...new Set(facts.split('\n').filter((l) => /drawing/i.test(l)).flatMap((l) => [...l.replace(/(\d)[.,](\d{3})\b/g, '$1$2').matchAll(/(?<![\d±+-])\d+(?:\.\d+)?/g)].map((m) => Number(m[0]))))];

/**
 * "Gaps on top: 40–43 mm": the widths of that row are the ones from the drawing that leave this gap, wide and narrow in
 * turn, when only one pair does. Five boards of 100 mm left 75 mm.
 */
function gapRow(s: { layers: SheetLayer[] }, facts: string): { lo: number; hi: number; said: string; row: SheetLayer } | undefined {
  const line = facts.split('\n').map((l) => ({ l, m: /\b(?:gaps?|spac(?:e|es|ing)|openings?)\b[^\d]{0,60}(\d+(?:\.\d+)?)(?:\s*(?:mm)?\s*(?:-|–|to|and|\/)\s*(\d+(?:\.\d+)?))?\s*mm/i.exec(l) })).filter((x) => x.m && /\b(?:top|deck|boards?|planks?|slats?)\b/i.test(x.l)).sort((a, b) => Number(!!b.m![2]) - Number(!!a.m![2]))[0];
  if (!line) return undefined;
  const rows = s.layers.filter((l) => (l.along_x === 1) !== (l.along_y === 1) && l.along_x * l.along_y >= 3);
  const row = rows.find((l) => /\b(?:top|deck)\b/i.test(l.name)) ?? rows.sort((a, b) => b.along_x * b.along_y - a.along_x * a.along_y)[0];
  return row && { lo: Number(line.m![1]) * 0.97, hi: Number(line.m![2] ?? line.m![1]) * 1.03, said: line.l.trim().slice(0, 100), row };
}
const rowGap = (s: { x: number; y: number }, l: SheetLayer, w?: number[]) => {
  const n = l.along_x * l.along_y;
  const widths = w ?? (l.widths.length === n ? l.widths : Array.from({ length: n }, () => (l.along_y > 1 ? l.y : l.x)));
  return ((l.along_y > 1 ? s.y : s.x) - sum(widths)) / (n - 1);
};

export function fitGap(s: SizeSheet, facts: string): SizeSheet {
  const g = gapRow(s, facts);
  if (!g) return s;
  const { lo, hi } = g;
  const row = g.row as SizeSheet['layers'][number];
  const n = row.along_x * row.along_y;
  const side = row.along_y > 1 ? s.y : s.x;
  const gapOf = (w: number[]) => rowGap(s, row, w);
  if (rowGap(s, row) >= lo && rowGap(s, row) <= hi) return s;
  const can = drawnIn(facts).filter((w) => w > row.z * 1.5 && w < side / 2 && ![s.x, s.y, s.z].includes(w));
  const fits = can.flatMap((a) => (n % 2 ? can : [a]).map((b) => Array.from({ length: n }, (_, i) => (i % 2 ? b : a)))).filter((w) => gapOf(w) >= lo && gapOf(w) <= hi);
  if (fits.length !== 1) return s;
  const same = fits[0].every((w) => w === fits[0][0]);
  const next = { ...row, widths: same ? [] : fits[0], ...(row.along_y > 1 ? { y: fits[0][0] } : { x: fits[0][0] }), gap: Math.round(gapOf(fits[0]) * 10) / 10, known: true };
  return { ...s, layers: s.layers.map((l) => (l === row ? next : l)) };
}

function measure(j: { object: string; x: number; y: number; z: number }, kinds: SheetLayer[], facts: string): { sheet?: SizeSheet; faults: string[] } {
  const faults: string[] = [];
  const ok = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;
  const seen = facts.replace(/(\d)[.,\s](\d{3})\b/g, '$1$2');
  const has = (n: number) => [j.x, j.y, j.z].some((w) => Math.abs(w - n) < 0.05) || new RegExp(`(?<![\\d.,])${say(n).replace('.', '[.,]')}(?![\\d]|[.,]\\d)`).test(seen);
  const drawn = drawnIn(facts);
  const unsaid = [j.x, j.y, j.z].filter((n) => !new RegExp(`(?<![\\d.,])${say(n).replace('.', '[.,]')}(?![\\d]|[.,]\\d)`).test(seen));
  if (unsaid.length) faults.push(`the outside size ${unsaid.map(say).join(' and ')} mm is on no page`);
  /** The loose numbers of a drawing that can be the width of this board. */
  const widthsFor = (l: SheetLayer) => {
    const fit = drawn.filter((n) => n > l.z * 1.5 && n < Math.min(j.x, j.y) / 2 && Math.abs(n - j.z) > 0.05);
    return fit.length ? `the drawing has ${fit.map(say).join(', ')} mm: use the one that fits as its ${l.x > l.y ? 'y' : 'x'} (or as widths)` : `take a width that fits`;
  };
  const layers: SizeSheet['layers'] = [];
  let at = 0;
  for (const l of kinds.slice(0, 12)) {
    let nx = Math.min(40, Math.max(1, Math.round(l.along_x || 1)));
    let ny = Math.min(40, Math.max(1, Math.round(l.along_y || 1)));
    // A row that runs along the length of its own boards is meant across; nine in one row that does not fit is three by three.
    if (nx > 1 && ny === 1 && nx * l.x > j.x * 1.005 && nx * l.y <= j.y * 1.005) [nx, ny] = [1, nx];
    else if (ny > 1 && nx === 1 && ny * l.y > j.y * 1.005 && ny * l.x <= j.x * 1.005) [nx, ny] = [ny, 1];
    const grid = (n: number) => Array.from({ length: Math.floor(Math.sqrt(n)) }, (_, i) => i + 1).filter((a) => a > 1 && n % a === 0).at(-1);
    const a = nx === 1 || ny === 1 ? grid(nx * ny) : undefined;
    if (a && (nx * l.x > j.x * 1.005 || ny * l.y > j.y * 1.005 || (nx * ny >= 4 && l.x < j.x * 0.3 && l.y < j.y * 0.3))) [nx, ny] = [(nx * ny) / a, a];
    if (/board|plank|slat|lat\b/i.test(l.name) && !l.widths?.length && Math.min(l.x, l.y) <= l.z * 1.3 && Math.max(l.x, l.y) > l.z * 10) faults.push(`${l.name} is ${say(Math.min(l.x, l.y))} mm wide and ${say(l.z)} mm thick: a board is clearly wider than it is thick; ${widthsFor(l)}`);
    let widths = (Array.isArray(l.widths) ? l.widths : []).filter(ok);
    // The widths belong to the direction with the row in it.
    if (widths.length !== (ny > 1 ? ny : nx) || widths.every((w) => w === widths[0])) widths = [];
    const row = (n: number, one: number, side: number, letter: string) => {
      const use = widths.length === n && (letter === 'y') === ny > 1 ? sum(widths) : n * one;
      if (use > side * 1.005) faults.push(`${n} × ${l.name} of ${say(one)} mm next to each other is ${say(use)} mm, but the object is only ${say(side)} mm in ${letter}: give the width of ONE ${l.name} as ${letter} (a size from the facts or a drawing)`);
    };
    row(nx, l.x, j.x, 'x');
    row(ny, l.y, j.y, 'y');
    const beside = typeof l.at_height === 'number' && l.at_height >= 0 && layers.length > 0 && l.at_height < at - 0.5 && l.at_height + l.z <= j.z * 1.005;
    const from = beside ? l.at_height : at;
    layers.push({ ...l, along_x: nx, along_y: ny, widths, at_height: beside ? l.at_height : -1, from, known: [l.x, l.y, l.z, ...widths].every(has) });
    if (!beside) at += l.z;
  }
  if (!layers.length) return { faults };
  for (const [thing, n] of countsIn(facts)) {
    const mine = layers.filter((l) => same(l.name).includes(thing));
    const have = sum(mine.map((l) => l.along_x * l.along_y));
    if (!mine.length || have === n) continue;
    const bar = mine.length === 1 && have > 1 && n % have === 0 && (mine[0].x >= j.x * 0.95 || mine[0].y >= j.y * 0.95) ? mine[0] : undefined;
    const counted = mine.map((l) => `${l.along_x * l.along_y} ${l.name}`).join(', ');
    faults.push(
      bar
        ? `the facts say ${n} ${thing}s, not ${have} long bars: write ${bar.name} as along_x ${bar.along_y > 1 ? n / have : bar.along_x}, along_y ${bar.along_y > 1 ? bar.along_y : n / have}, and give the ${bar.along_y > 1 ? 'x' : 'y'} of ONE ${thing} (a loose number on the drawing), not the whole side`
        : `the facts say ${n} ${thing}s in total, your layers have ${have} (${counted})${have < n ? `: a layer with ${n - have} ${thing}s is missing, or its name does not say "${thing}"; look which layer in the facts you left out and put it in its place` : ''}`,
    );
  }
  // The stack must end at the real height: what is thickest gives or takes the difference (the block between the boards).
  const stack = layers.filter((l) => l.at_height < 0);
  const off = j.z - at;
  if (Math.abs(off) > 0.05 && stack.length) {
    const thick = [...stack].sort((a, b) => b.z - a.z)[0];
    if (thick.z + off >= thick.z * 0.4 && thick.z + off <= thick.z * 2.5) {
      thick.z = Math.round((thick.z + off) * 100) / 100;
      thick.fitted = true;
      let h = 0;
      for (const l of stack) {
        l.from = h;
        h += l.z;
      }
    } else faults.push(`the layers on top of each other are ${stack.map((l) => `${l.name} ${say(l.z)}`).join(' + ')} = ${say(at)} mm, but the object is ${say(j.z)} mm high`);
  }
  // "Bottom boards" are at the bottom and "top boards" at the top.
  const ends = Math.max(...layers.map((l) => l.from + l.z));
  for (const l of layers) {
    if (/\b(?:bottom|base|foot|feet|legs?)\b/i.test(l.name) && l.from > 0.05) faults.push(`${l.name} start at height ${say(l.from)}; they are the lowest layer and come first in the list`);
    if (/\btop\b/i.test(l.name) && l.from + l.z < ends - 0.5) faults.push(`${l.name} end at height ${say(l.from + l.z)}; they are the highest layer and come last in the list`);
  }
  const plank = (l: SheetLayer) => Math.min(l.x, l.y) > l.z * 1.3 && Math.max(l.x / l.y, l.y / l.x) > 2.5;
  const board = (l: SheetLayer) => same(l.name).includes('board');
  // R283: a grid of blocks between two layers of boards. "287 mm" on the drawing was the gap between them, not a block; and
  // boards that run the same way under and over the blocks hold them in one direction only (unless a page says so).
  stack.forEach((l, i) => {
    const [under, over] = [stack[i - 1], stack[i + 1]];
    if (!under || !over || !plank(under) || !plank(over) || l.along_x < 2 || l.along_y < 2) return;
    for (const d of ['x', 'y'] as const) {
      const board = Math.min(under[d], over[d]);
      // The block is as wide as the board on it (said as an estimate): then a turn of the boards can make all of it fit.
      if (l[d] > board * 1.6) Object.assign(l, { [d]: board, known: false });
    }
    const told = facts.split('\n').some((f) => /\b(?:bottom|base|lower)\b/i.test(f) && /\b(?:short|across|crosswise|width)\b/i.test(f));
    if (!told && under.x > under.y === over.x > over.y) faults.push(`${under.name} and ${over.name} run the same way under and over ${l.name}; one of them runs the other way`);
  });
  stack.forEach((l, i) => {
    const under = stack[i - 1];
    // Boards right on boards cross: in the same direction they hold nothing together.
    if (under && plank(l) && plank(under) && l.x > l.y === under.x > under.y) faults.push(`${l.name} lie on ${under.name} in the same direction; boards on boards run the other way`);
  });
  // "Deck boards, stringers, bottom boards: 22 to 24 mm thick": the first page that says it (the maker's) counts.
  const thick = facts.split('\n').find((l) => /thick/i.test(l) && /board|plank|slat|stringer/i.test(l) && /\d/.test(l));
  const range = (thick?.match(/\d+(?:\.\d+)?/g) ?? []).map(Number).filter((n) => n > 0 && n < j.z);
  if (range.length)
    for (const l of layers) if (board(l) && l.z < j.z / 2 && (l.z < Math.min(...range) * 0.95 || l.z > Math.max(...range) * 1.15)) faults.push(`${l.name} are ${say(l.z)} mm thick, but the page says: ${thick!.trim().slice(0, 100)}`);
  for (const l of layers) {
    const w = l.widths;
    if (w.length > 2 && w.some((v, i) => v !== w[w.length - 1 - i])) faults.push(`the row of ${l.name} (${w.map(say).join('/')} mm) is not the same from both sides: use one width, or wide and narrow in turn`);
    const long = l.along_y > 1 ? l.x : l.along_x > 1 ? l.y : Math.max(l.x, l.y);
    const wide = w.length ? Math.max(...w) : l.along_y > 1 ? l.y : l.along_x > 1 ? l.x : Math.min(l.x, l.y);
    const whole = l.along_y > 1 ? j.x : j.y;
    if (board(l) && l.along_x * l.along_y > 1 && (long < wide * 1.5 || (long < whole * 0.95 && [j.x, j.y].some((n) => Math.abs(n - long) < 1)))) faults.push(`${l.name} are ${say(long)} mm long and ${say(wide)} mm wide: give the length of ONE board, the whole side it runs along (${say(l.along_y > 1 ? j.x : j.y)} mm)`);
    const n = l.along_x * l.along_y;
    if (!board(l) && n >= 4 && (l.along_x === 1 || l.along_y === 1) && (l.x >= j.x * 0.95 || l.y >= j.y * 0.95)) faults.push(`${n} ${l.name} are not ${n} long bars: rows and columns (along_x and along_y both more than 1), each one small`);
  }
  // Every part has to rest on something: a board between two rows of blocks hangs in the air.
  if (!faults.length) {
    const all = layers.map((l) => sheetParts({ ...j, layers: [l] }));
    layers.forEach((l, i) => {
      if (l.from < 0.05) return;
      const under = all.flat().filter((p) => Math.abs(p.z[1] - l.from) < 0.5);
      const loose = all[i].filter((p) => !under.some((u) => Math.min(p.x[1], u.x[1]) - Math.max(p.x[0], u.x[0]) > 0.5 && Math.min(p.y[1], u.y[1]) - Math.max(p.y[0], u.y[0]) > 0.5)).length;
      if (loose) faults.push(`${loose} of the ${l.along_x * l.along_y} ${l.name} rest on nothing at height ${say(l.from)}: the layer under them has to run the other way, or a layer is in the wrong order`);
    });
  }
  for (const l of layers)
    if (plank(l) && !l.widths.length && Math.abs(Math.min(l.x, l.y) - j.z) < 0.05) faults.push(`${say(j.z)} mm is the height of the whole object, not the width of ${l.name}; ${widthsFor(l)}`);
    else if (plank(l) && !l.widths.length && !has(Math.min(l.x, l.y)) && !widthsFor(l).startsWith('take')) faults.push(`the width ${say(Math.min(l.x, l.y))} mm of ${l.name} is not in the facts; ${widthsFor(l)}`);
  for (const l of layers) if (l.from + l.z > j.z * 1.005) faults.push(`${l.name} ends at height ${say(l.from + l.z)}, above the object (${say(j.z)})`);
  if (faults.length) return { sheet: { ...j, layers }, faults };
  const sheet = fitGap({ ...j, layers }, facts);
  const g = gapRow(sheet, facts);
  const gap = g && rowGap(sheet, g.row);
  if (g && (gap! < g.lo * 0.9 || gap! > g.hi * 1.1)) faults.push(`the gaps between the ${g.row.name} are ${say(gap!)} mm, but the page says: ${g.said}; choose the widths and the direction so that it fits`);
  // The same check the 3D tool does before it builds, now instead of after.
  if (!faults.length) {
    const b = blocksToScript({ parts: sheetParts(sheet).map((p) => ({ ...p, shape: 'box' })) }, { name: 'check' });
    if (!b.ok) faults.push(`as a 3D model: ${b.text.replace(/\s+/g, ' ').slice(0, 300)}`);
  }
  return { sheet, faults };
}

/** "The width of each block is 95 mm" stood on no page: a fact with a number that is not in the text it came from is dropped. */
export function onPage(facts: string, page: string): string {
  const flat = (t: string) => t.replace(/(\d)[.,\s\u00a0](\d{3})(?!\d)/g, '$1$2').replace(/(\d),(\d)/g, '$1.$2');
  const there = new Set((flat(page).match(/\d+(?:\.\d+)?/g) ?? []).map(Number));
  // "120 x 80 cm" is 1200 x 800 mm.
  for (const n of [...there]) there.add(Math.round(n * 1000) / 100).add(Math.round(n * 100_000) / 100);
  return facts
    .split('\n')
    .filter((l) => (flat(l).match(/\d+(?:\.\d+)?/g) ?? []).every((n) => there.has(Number(n)) || Number(n) <= 12))
    .join('\n');
}

/** Asked again: only the faults (its own wrong sheet in front of it was simply copied), with a little freedom. */
export const sheetAgain = (faults: string[], sheet?: SizeSheet): string =>
  sheet && faults.length <= 3
    ? `\n\nTHIS SHEET IS ALMOST RIGHT:\n${JSON.stringify(sheet.layers.map((l) => ({ name: l.name, along_x: l.along_x, along_y: l.along_y, x: l.x, y: l.y, z: l.z, at_height: l.at_height, widths: l.widths })))}\nOnly this is wrong:\n${faults.map((f) => `- ${f}`).join('\n')}\nWrite it again: keep the layers that are right with their sizes, add the missing layer where it belongs (between which two layers?), and put the wrong count right. The heights are worked out by code.`
    : `\n\nAN EARLIER SHEET WAS WRONG:\n${faults.slice(0, 5).map((f) => `- ${f}`).join('\n')}\nWrite a new sheet without these faults.`;

/** Every part with its place: rows spread evenly from edge to edge, the middle of the object at 0, times the scale. */
export function sheetParts(s: SizeSheet, scale = 1): SheetPart[] {
  const out: SheetPart[] = [];
  const spread = (n: number, one: number, side: number, widths: number[]): [number, number][] => {
    const ws = widths.length === n ? widths : Array.from({ length: n }, () => one);
    if (n === 1) return [[-ws[0] / 2, ws[0] / 2]];
    const gap = (side - sum(ws)) / (n - 1);
    let at = -side / 2;
    return ws.map((w) => {
      const r: [number, number] = [at, at + w];
      at += w + gap;
      return r;
    });
  };
  const r = ([a, b]: [number, number]): [number, number] => [Math.round(a * scale * 100) / 100, Math.round(b * scale * 100) / 100];
  for (const l of s.layers) {
    const inY = l.along_y > 1;
    const xs = spread(l.along_x, l.x, s.x, inY ? [] : l.widths);
    const ys = spread(l.along_y, l.y, s.y, inY ? l.widths : []);
    const name = l.name.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '_').replace(/s?_?$/, '') || 'part';
    let i = 0;
    for (const x of xs) for (const y of ys) out.push({ name: xs.length * ys.length > 1 ? `${name}_${++i}` : name, x: r(x), y: r(y), z: r([l.from, l.from + l.z]), ...(/^#[0-9a-f]{6}$/i.test(l.color ?? '') && { color: l.color }) });
  }
  return out;
}

export const sheetText = (s: SizeSheet): string =>
  [
    `Size sheet — ${s.object}: ${say(s.x)} × ${say(s.y)} × ${say(s.z)} mm`,
    ...s.layers.map((l) => `- ${l.along_x * l.along_y} × ${l.name}: ${l.widths.length && l.along_y <= 1 ? l.widths.map(say).join('/') : say(l.x)} × ${l.widths.length && l.along_y > 1 ? l.widths.map(say).join('/') : say(l.y)} × ${say(l.z)} mm,${l.gap ? ` gaps ${say(l.gap)} mm,` : ''} height ${say(l.from)} to ${say(l.from + l.z)}${l.fitted ? ' (worked out: what is left between the other layers)' : l.known ? '' : ' (estimate)'}`),
  ].join('\n');

/** "at scale 1:10" → 0.1 */
export function scaleOf(asked: string): number {
  const m = /\b1\s*[:/]\s*(\d{1,4}(?:[.,]\d+)?)\b/.exec(asked);
  const n = m ? Number(m[1].replace(',', '.')) : 1;
  return n >= 1 ? 1 / n : 1;
}

export function sheetCall(s: SizeSheet, faults: string[], scale: number): string {
  const parts = sheetParts(s, scale);
  return `Not run yet: first the real sizes.\n${sheetText(s)}${faults.length ? `\nDoes not add up yet, solve it while you draw: ${faults.join('; ')}.` : ''}
Worked out by code from this sheet, ${scale === 1 ? 'full size' : `already at the scale that was asked (× ${say(scale * 1000) === '100' ? '0.1' : Math.round(scale * 10000) / 10000})`}, in mm:
${JSON.stringify(parts.map((p) => ({ ...p, shape: 'box' })))}
Call make_3d_model again NOW with exactly these parts (same places, same heights; add a color to each). They are joined: no "separate". Change a shape or add small details only when the facts name them (a cut corner, a round leg). No other sizes.`;
}

/** For the user: what no page gave. */
export function estimates(s: SizeSheet, dutch: boolean): string {
  const own = s.layers.filter((l) => !l.known && !l.fitted).map((l) => `${l.name} ${say(l.x)} × ${say(l.y)} × ${say(l.z)} mm`);
  if (!own.length) return '';
  return dutch ? `**Geschat (niet elke maat hiervan stond op een pagina):** ${own.join(', ')}.` : `**Estimated (not every size of these was on a page):** ${own.join(', ')}.`;
}

export const LAYERS_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: { layers: { type: 'array', maxItems: 12, items: { type: 'object', properties: { name: txt, count: num, runs: { type: 'string', enum: ['along the long side', 'along the short side', 'grid', 'single'] } }, required: ['name', 'count', 'runs'] } } },
  required: ['layers'],
};
export const LAYERS_SYSTEM = `From the facts: which layers is this object built from, from the BOTTOM up? One entry per layer: its name, how many parts lie next to each other in it, and which way they run (blocks or legs in rows and columns: grid; one part: single). No sizes.
Use every kind of part in the facts, each with its own count; the counts of the layers together are the totals in the facts ("11 boards" can be 3 + 3 + 5). Parts that others rest on come right below them; boards that lie on boards run the other way. "Stringer" and "cross board" are boards, not blocks.`;

interface LayerRow {
  name: string;
  count: number;
  runs: string;
}
/** The totals that do not come out, and the order that code can put right by the names. */
export function readLayers(raw: string, facts: string): { rows: LayerRow[]; faults: string[] } {
  let rows: LayerRow[] = [];
  try {
    rows = (JSON.parse(raw) as { layers: LayerRow[] }).layers.filter((r) => r?.name && r.count >= 1).map((r) => ({ ...r, count: Math.round(r.count) }));
  } catch {
    return { rows, faults: ['not readable'] };
  }
  const low = (r: LayerRow) => (/\bbottom\b/i.test(r.name) ? 0 : /\b(?:top|deck)\b/i.test(r.name) ? 3 : /\bcross|stringer/i.test(r.name) ? 2 : 1);
  rows = [0, 1, 2, 3].flatMap((k) => rows.filter((r) => low(r) === k));
  const faults: string[] = [];
  for (const [kind, n] of kindsIn(facts)) {
    const [which, thing] = kind.split(' ');
    const names = which === 'top' ? /\b(?:top|deck|upper)\b/ : which === 'bottom' ? /\b(?:bottom|base|lower)\b/ : which === 'cross' ? /\b(?:cross|middle|transverse)|stringer/ : new RegExp(`\\b${which}\\b`);
    if (!rows.some((r) => r.count === n && (names.test(r.name.toLowerCase()) || names.test(same(r.name))) && same(r.name).includes(thing))) faults.push(`the facts name ${n} ${kind}s: its own layer, with that count`);
  }
  for (const [thing, n] of countsIn(facts)) {
    const mine = rows.filter((r) => same(r.name).includes(thing));
    const have = sum(mine.map((r) => r.count));
    if (mine.length && have !== n) faults.push(`the facts say ${n} ${thing}s in total, you have ${have} (${mine.map((r) => `${r.count} ${r.name}`).join(' + ')})${have < n ? `: ${n - have} ${thing}s are missing; which kind of ${thing} in the facts did you leave out?` : ''}`);
  }
  return { rows, faults };
}

export type AskModel = (o: { system: string; user: string; json?: Record<string, unknown>; temperature: number; maxTokens: number }) => Promise<string>;

/** Parts that are missing weigh more than a size that is off. */
const weight = (faults: string[]) => sum(faults.map((f) => (/in total, your layers have/.test(f) ? 3 : /on no page$/.test(f) ? 5 : /^the gaps/.test(f) ? 0.7 : /not in the facts/.test(f) ? 0.5 : 1)));

export const NAME_SYSTEM = 'Which real object is asked for? Only the name (maker, model, size) as a shop would write it, at most 6 words, English. Never the words 3D, model of, print or scale.';
/** "LG C4 55 inch TV": the thing to look up, without the words of the job (3D, scale). */
export async function objectName(ask: AskModel, asked: string): Promise<string> {
  return (await ask({ system: NAME_SYSTEM, user: asked, temperature: 0, maxTokens: 30 })).split('\n')[0].replace(/["'.]/g, '').replace(/\b\d+\s?[:/]\s?\d+\b/g, '').replace(/\b(?:3d(?:[- ]?model)?|scale|print(?:ing|able)?)\b/gi, '').replace(/\s+/g, ' ').trim().slice(0, 80);
}

/** The backup search looks mostly at the first words: "EPAL 1 Euro pallet" brings the maker, "Euro pallet EPAL 1" shops. */
export const makerFirst = (name: string): string => {
  const w = name.split(/\s+/);
  const own = (x: string) => /^[A-Z][A-Z0-9-]+$|\d/.test(x);
  return [...w.filter(own), ...w.filter((x) => !own(x))].join(' ');
};

/** The tries are used up and only board widths are off: a board is as wide as the block it rests on, told as an estimate. */
export function settle(got: { sheet?: SizeSheet; faults: string[] }, facts: string): { sheet?: SizeSheet; faults: string[] } {
  const s = got.sheet;
  if (!s || !got.faults.length) return got;
  const block = s.layers.find((l) => l.along_x > 1 && l.along_y > 1);
  if (!block) return got;
  const layers = s.layers.map((l): SheetLayer => {
    if (!same(l.name).includes('board') || l.along_x * l.along_y < 2) return l;
    const w = l.widths;
    const wide = l.along_y > 1 ? l.y : l.x;
    const odd = w.length ? w.some((v, i) => v !== w[w.length - 1 - i]) : wide <= l.z * 1.3 || got.faults.some((f) => f.includes(l.name) && /mm wide|width/.test(f));
    const long = l.along_y > 1 ? { x: s.x } : { y: s.y };
    return odd ? { ...l, ...long, widths: [], ...(l.along_y > 1 ? { y: block.y } : { x: block.x }) } : { ...l, ...long };
  });
  const next = readSheet(JSON.stringify({ ...s, layers }), facts);
  if (!next.sheet || next.faults.length) return got;
  next.sheet.layers = next.sheet.layers.map((l, i) => (layers[i] && layers[i] !== s.layers[i] && !l.gap && same(l.name).includes('board') ? { ...l, known: false } : l));
  return next;
}

type Made = { sheet?: SizeSheet; faults: string[]; facts: string ; outside?: Outside };

export const SHAPE_SYSTEM = `From the facts about the ASKED object:
- stacked: true only when it is built from flat layers of counted parts lying on each other (a pallet, a crate, a rack). A device, a vehicle, a building, a cup, furniture with a curved or upright body: false.
- width, depth, height: its outside size in mm, decimals too (7.8 mm stays 7.8), as it STANDS in use (a TV or phone stands upright: height is the tall side, depth is the thin one). With or without stand, lid or handle: take the one the user asked for. Convert cm (x 10) and inch (x 25.4). A size that no fact gives: 0.`;
const SHAPE_SCHEMA = { type: 'object', properties: { stacked: { type: 'boolean' }, width: num, depth: num, height: num }, required: ['stacked', 'width', 'depth', 'height'] };

export interface Outside {
  width: number;
  depth: number;
  height: number;
}
const TO_MM: Record<string, number> = { mm: 1, cm: 10, m: 1000, in: 25.4, inch: 25.4, inches: 25.4, '"': 25.4, '″': 25.4 };
/** Every number with the unit that belongs to it, in mm: "147.6 × 71.6 × 7.8 mm" gives the first two the unit of the last. */
export function sizesIn(facts: string): number[] {
  const flat = facts.replace(/(\d)[.,\s\u00a0](\d{3})(?!\d)/g, '$1$2').replace(/(\d),(\d)/g, '$1.$2');
  const out: number[] = [];
  for (const m of flat.matchAll(/((?:\d+(?:\.\d+)?\s*(?:mm|cm|m|inch(?:es)?|in|["″])?\s*(?:\([^)]*\)\s*)?(?:x|×|by|-|–)\s*)*)(\d+(?:\.\d+)?)\s*(mm|cm|m|inch(?:es)?|in|["″])(?![a-z])/gi)) {
    const last = TO_MM[m[3].toLowerCase()];
    out.push(Number(m[2]) * last);
    for (const n of m[1].matchAll(/(\d+(?:\.\d+)?)\s*(mm|cm|m|inch(?:es)?|in|["″])?/gi)) out.push(Number(n[1]) * (n[2] ? TO_MM[n[2].toLowerCase()] : last));
  }
  return out;
}
/** R269: the sizes a page really gives, with the page's own number (71.6, not 72); one that no page gives is 0, never a guess. */
export function readShape(raw: string, facts: string): { stacked: boolean; outside: Outside } {
  const said = sizesIn(facts);
  const ok = (v: unknown) => {
    if (typeof v !== 'number' || v <= 0) return 0;
    const near = said.map((n) => ({ n, off: Math.abs(n - v) })).filter((x) => x.off <= Math.max(0.6, v * 0.005)).sort((a, b) => a.off - b.off)[0];
    return near ? Math.round(near.n * 100) / 100 : 0;
  };
  try {
    const j = JSON.parse(raw) as Record<string, unknown>;
    return { stacked: j.stacked === true, outside: { width: ok(j.width), depth: ok(j.depth), height: ok(j.height) } };
  } catch {
    return { stacked: true, outside: { width: 0, depth: 0, height: 0 } };
  }
}
/** The looked-up outside size at the asked scale, as sizes that code measures on the finished model. */
export const outsideMeasures = (o: Outside, scale: number) => {
  const thin = Math.min(...[o.height, o.width, o.depth].filter((n) => n > 0));
  return (['height', 'width', 'depth'] as const)
    .filter((k) => o[k] > 0)
    .map((kind) => {
      const mm = Math.round(o[kind] * scale * 100) / 100;
      // A phone of 7.8 mm is 12 mm at its camera; its buttons stick out a hair at the sides.
      const upTo = Math.round((o[kind] === thin && kind !== 'height' ? o[kind] + Math.min(5, o[kind] * 0.6) : o[kind] * 1.03) * scale * 100) / 100;
      return { kind, mm, upTo, overall: true, said: `${kind} ${Math.round(o[kind] * 10) / 10} mm on the page${scale === 1 ? '' : `, at scale 1:${Math.round(1 / scale)}`}` };
    });
};

async function sheetFrom(ask: AskModel, asked: string, all: string, onStep: (note: string) => void): Promise<Made> {
  const kinds = [...kindsIn(all)].map(([t, n]) => `${n} ${t}s`).join(', ');
  const totals = [...countsIn(all)].map(([t, n]) => `${n} ${t}s`).join(', ') + (kinds ? `, of which ${kinds}, each its own layer` : '');
  let plan: { rows: LayerRow[]; faults: string[] } = { rows: [], faults: [] };
  for (let i = 0; i < 4; i++) {
    const raw = await ask({ system: LAYERS_SYSTEM, user: `ASKED: ${asked}\n\nFACTS FROM THE PAGES:\n${all}${totals ? `\n\nTOTALS that two facts agree on: ${totals} (planks, slats and stringers are boards; the same layer is often named twice with another word: list it once).` : ''}${i && plan.rows.length ? `\n\nAN EARLIER LIST WAS WRONG: ${JSON.stringify(plan.rows)}\n${plan.faults.join('; ')}.` : ''}`, json: LAYERS_SCHEMA, temperature: i * 0.2, maxTokens: 500 });
    const got = readLayers(raw, all);
    if (got.rows.length && (!plan.rows.length || got.faults.length <= plan.faults.length)) plan = got;
    onStep(`layers: ${got.rows.map((r) => `${r.count} ${r.name} (${r.runs})`).join(' / ')}\n${got.faults.join(' | ')}`);
    if (plan.rows.length && !plan.faults.length) break;
  }
  const fixed = plan.rows.length ? `\n\nTHE LAYERS, from the bottom up (keep these names, counts and this order):\n${plan.rows.map((r) => `- ${r.count} × ${r.name}, ${r.runs}`).join('\n')}` : '';
  let best: { sheet?: SizeSheet; faults: string[] } = { faults: [] };
  for (let i = 0; i < 4; i++) {
    const raw = await ask({ system: SHEET_SYSTEM, user: `ASKED: ${asked}\n\nFACTS FROM THE PAGES:\n${all}${fixed}${i ? sheetAgain(best.faults, best.sheet) : ''}`, json: SHEET_SCHEMA, temperature: i * 0.2, maxTokens: 1500 });
    const got = readSheet(raw, all, plan.faults.length ? [] : plan.rows);
    if (got.sheet && (!best.sheet || weight(got.faults) <= weight(best.faults))) best = got;
    onStep(got.sheet ? `${sheetText(got.sheet)}\n${got.faults.join(' | ')}` : 'not readable');
    if (best.sheet && !best.faults.length) break;
  }
  return { ...settle(best, all), facts: all };
}

/**
 * Pages → facts → layers → sizes, each step checked; the best one is what the next try builds on. The maker's product sheet is
 * always looked up too: which pages a search happens to bring decided between 22 mm (the maker) and 8 mm (a general page).
 */
export async function makeSheet(ask: AskModel, asked: string, pages: string, onStep: (note: string) => void = () => undefined, lookAgain?: (query: string) => Promise<string>, /** R289: only its outside size: it goes IN the model, so its layers are nobody's business. */ outsideOnly = false): Promise<Made> {
  const factsOf = async (text: string): Promise<string> => {
    const out: string[] = [];
    for (const p of pagePortions(text)) out.push(onPage(await ask({ system: PARTS_SYSTEM, user: `ASKED: ${asked}\n\nPAGES:\n${p}\n\nWrite the facts in ENGLISH, also from a page in another language ("5 top boards", "3 cross boards").`, temperature: 0, maxTokens: 700 }), p));
    // "The provided pages do not contain the exact size" is no fact.
    return out.filter((f) => !/^\W*NONE\W*$/i.test(f)).join('\n').split('\n').filter((l) => !/\b(?:do(?:es)? not|don't|no facts|not) (?:contain|state|give|provide|mention|about|specified)/i.test(l) && !/^No facts/i.test(l.trim())).join('\n');
  };
  let all = await factsOf(pages);
  if (lookAgain) {
    const name = await objectName(ask, asked);
    if (name) {
      onStep(`the maker's product sheet: ${name}`);
      const more = await factsOf(await lookAgain(`${makerFirst(name)} dimensions specifications`));
      if (more.trim()) all = `FROM THE MAKER'S PRODUCT SHEET SEARCH (these win when facts differ):\n${more}\nFROM THE OTHER PAGES:\n${all}`;
    }
  }
  // R284: "11 boards" and not which ones: without 5 top, 3 cross and 3 bottom the layers are a guess. One more look for that.
  const total = [...countsIn(all)].find(([, n]) => n > 3);
  if (lookAgain && total && !kindsIn(all).size && !outsideOnly) {
    const name = await objectName(ask, asked);
    onStep(`how it is built up: ${name}`);
    const more = name ? await factsOf(await lookAgain(`${name} construction how many top ${total[0]}s, cross ${total[0]}s and bottom ${total[0]}s`)) : '';
    if (more.trim()) all = `${all}\nHOW IT IS BUILT UP:\n${more}`;
  }
  // No facts, no sheet: it once made one up from nothing.
  if (!/\d/.test(all)) return { faults: ['no page gave a size'], facts: all, outside: { width: 0, depth: 0, height: 0 } };
  // R269: a TV was laid flat as a pile of layers. Only a thing of counted layers gets the layer sheet.
  const shape = readShape(await ask({ system: SHAPE_SYSTEM, user: `ASKED: ${asked}\n\nFACTS FROM THE PAGES:\n${all}`, json: SHAPE_SCHEMA, temperature: 0, maxTokens: 200 }), all);
  onStep(`shape: ${JSON.stringify(shape)}`);
  if (outsideOnly || (!shape.stacked && !kindsIn(all).size)) return { faults: [], facts: all, outside: shape.outside };
  return sheetFrom(ask, asked, all, onStep);
}

/**
 * The call the AI wrote, with the parts of the sheet in it: retyping twenty calculated places went wrong ("3 bottom planks,
 * 5 top planks, the blocks between them float"). The AI's name, colours and other wishes stay.
 */
export function placeParts(args: Record<string, unknown>, s: SizeSheet, scale: number): Record<string, unknown> {
  const mine = (Array.isArray(args.parts) ? args.parts : []).filter((p): p is { name?: unknown; color?: unknown } => !!p && typeof p === 'object');
  const words = (n: unknown) => same(String(n ?? '').replace(/[_\d]+/g, ' ')).split(/\s+/).map((w) => w.replace(/s$/, '')).filter((w) => w.length > 2);
  const colour = (name: string) => {
    const w = words(name);
    const best = mine.map((p) => ({ c: p.color, n: words(p.name).filter((x) => w.includes(x)).length })).filter((p) => typeof p.c === 'string').sort((a, b) => b.n - a.n)[0];
    return best?.c;
  };
  if (!mine.length) return { ...args, name: args.name ?? s.object, script: undefined, parts: sheetParts(s, scale).map((p) => ({ ...p, shape: 'box' })) };
  const { script: _s, holes: _h, cuts: _c, mirror: _m, change_of: _o, ...rest } = args;
  return { ...rest, parts: sheetParts(s, scale).map((p) => { const c = colour(p.name); return { ...p, shape: 'box', ...(c !== undefined && { color: c }) }; }) };
}

export const placedNote = (s: SizeSheet) => `\n\nCode put the parts in from the size sheet (looked up, checked and at the right scale), instead of the ones you wrote:\n${sheetText(s)}\nTell the user these sizes and counts, not other ones.`;
