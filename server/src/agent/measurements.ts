// R158: the sizes a user asks for in a 3D turn are data, read and checked by code (never by a model's guess). English
// and Dutch: "9 cm high", "9 cm hoog", "80x40x12 mm", "8 by 4 cm", "wall 2 mm", "wanddikte 2 mm", "hole 5 mm", "M4",
// "diameter 6 cm", "Ø60", "2 inch", "1,5 cm". Everything becomes millimetres. Overall sizes (height / width / depth /
// length) are compared with the model's real bounding box after each run; details (wall, hole, diameter, thickness,
// anything else) are passed on but never claimed as checked. A number without a unit is no size ("3D", "version 2",
// "make 2 of them"); a size whose meaning is unclear stays a detail.

export type SizeKind = 'height' | 'width' | 'depth' | 'length' | 'diameter' | 'radius' | 'wall' | 'thickness' | 'hole' | 'other';

export interface Measure {
  kind: SizeKind;
  /** The size in millimetres. */
  mm: number;
  /** A size of the whole object (checked against the bounding box). False: a detail or the size of a part. */
  overall: boolean;
  /** The part it belongs to ("handle"), when the words put it on a part. */
  part?: string;
  /** The user's own words for it ("9 cm high"). */
  said: string;
  /** "2 cm higher": a change relative to before, not a size (it replaces an earlier size of that kind). */
  relative?: SizeKind | 'all';
  /** R270: a maker's size leaves out what sticks out (camera bump, buttons): the finished model may be up to this big. */
  upTo?: number;
  /** R289: whose size it is, when it is not the model's own ("iPhone 16"): never compared with the outside of the model. */
  of?: string;
  /** R289: of the thing the model has to hold (fit3d.ts measures whether it fits). */
  held?: boolean;
}

export const OVERALL: readonly SizeKind[] = ['height', 'width', 'depth', 'length'];

const UNIT_MM: Record<string, number> = { mm: 1, cm: 10, m: 1000, in: 25.4 };

const NUM = String.raw`(\d+(?:[.,]\d+)?)`;
// No plain " for inches: 'call it "version 2"' must not become 2 inch.
const UNIT = String.raw`(mm|millimet(?:er|re)s?|cm|centimet(?:er|re)s?|met(?:er|re)s?|m|inch(?:es)?|in|duim|″)`;
/** After "in" (inch) a size word or the end must follow: "2 in high", "2in", never "put 2 in the box". */
const IN_OK = /^\s*(?:$|[,.;:)!?]|x\b|×|by\b|high|tall|wide|long|deep|thick|diameter|across)/i;

function unitOf(u: string): keyof typeof UNIT_MM {
  const x = u.toLowerCase();
  if (x === 'mm' || x.startsWith('milli')) return 'mm';
  if (x === 'cm' || x.startsWith('centi')) return 'cm';
  if (x === 'm' || x.startsWith('met')) return 'm';
  return 'in';
}
const num = (s: string) => Number(s.replace(',', '.'));
const round = (x: number) => Math.round(x * 1000) / 1000;

/** The size words, longest first (wall thickness before thickness). */
const WORDS: [RegExp, SizeKind][] = [
  [/^(?:wall[- ]?thickness|wanddikte|wand[- ]?dikte)$/i, 'wall'],
  [/^(?:walls?|wand|wanden)$/i, 'wall'],
  [/^(?:high|tall|height|hoog|hoge|hoogte)$/i, 'height'],
  [/^(?:wide|width|breed|brede|breedte)$/i, 'width'],
  [/^(?:deep|depth|diep|diepe|diepte)$/i, 'depth'],
  [/^(?:long|length|lang|lange|lengte)$/i, 'length'],
  [/^(?:diameter|diam|across|doorsnee|doorsnede|ø|⌀)$/i, 'diameter'],
  [/^(?:radius|straal)$/i, 'radius'],
  [/^(?:thick|thickness|dik|dikke|dikte)$/i, 'thickness'],
  [/^(?:holes?|gat|gaten|gaatjes?|bore|boring|opening)$/i, 'hole'],
];
const WORD_ALT = 'wall[- ]?thickness|wanddikte|wand[- ]?dikte|walls?|wanden|wand|height|high|tall|hoogte|hoog|hoge|width|wide|breedte|breed|brede|depth|deep|diepte|diep|diepe|length|long|lengte|lang|lange|diameter|diam|across|doorsnee|doorsnede|radius|straal|thickness|thick|dikte|dikke|dik|holes?|gaten|gaatjes?|gat|bore|boring|opening';
const kindOf = (w: string): SizeKind | undefined => WORDS.find(([rx]) => rx.test(w.trim()))?.[1];

const COMPARATIVE: [RegExp, SizeKind | 'all'][] = [
  [/^(?:higher|taller|lower|shorter|hoger|lager)$/i, 'height'],
  [/^(?:wider|narrower|breder)$/i, 'width'],
  [/^(?:longer|langer|korter)$/i, 'length'],
  [/^(?:deeper|dieper|ondieper)$/i, 'depth'],
  [/^(?:thicker|thinner|dikker|dunner)$/i, 'thickness'],
  [/^(?:bigger|larger|smaller|groter|kleiner|more|less|meer|minder|extra)$/i, 'all'],
];

/** Parts of an object a size can belong to ("a handle 3 cm high" is no size of the mug). */
const PART =
  'handles?|lids?|base|bases|feet|foot|legs?|arms?|heads?|spouts?|knobs?|rims?|stands?|slots?|tabs?|pegs?|pins?|hooks?|ears?|tails?|wings?|wheels?|roof|doors?|windows?|buttons?|screens?|stems?|caps?|necks?|bottom|top|shafts?|blades?|tips?|nozzles?|clips?|mounts?|posts?|pillars?|columns?|flanges?|ribs?|bosses|boss|logo|text|letters?|handvat|handvatten|oortje|oor|deksel|voetjes?|voet|poten|poot|benen|been|kop|hoofd|tuit|knop|knoppen|rand|standaard|sleuf|haak|haakjes?|wiel|wielen|dak|deur|raam|steel|dop|nek|bodem|bovenkant|punt|staaf|tekst|letters';
const PART_AFTER_ARTICLE = new RegExp(String.raw`\b(?:the|its|his|her|de|het|zijn|haar|z'n)\s+(?:[a-z]+\s+)?(${PART})\b`, 'i');
const PART_ANY = new RegExp(String.raw`\b(${PART})\b`, 'i');
/** A clause that starts a part: "with a handle …", "met een deksel …"; in "with walls of 3 mm" that is "walls", not "of" (R316). */
const WITH_START = /^(?:with|met|plus|including|inclusief)\s+(?:a|an|the|een|de|het|two|three|four|twee|drie|vier|\d+)?\s*(?:[a-z]+\s+(?!(?:of|van|is|are|at|about|around|from)\b))?([a-z]+)/i;
const SPLIT = /[.;!?\n,:(]|\b(?:with|met|plus|including|inclusief|and|en|but|maar)\b/gi;

/** The clause a size stands in: from the last comma, full stop or "with"/"and" before it. */
function clauseBefore(text: string, at: number): string {
  const head = text.slice(Math.max(0, at - 160), at);
  let start = 0;
  for (const m of head.matchAll(SPLIT)) start = /^[a-z]/i.test(m[0]) ? m.index! : m.index! + m[0].length;
  return head.slice(start).trim();
}

/** The part a size is put on, from the words before it in its clause ("with a handle 3 cm high" → handle). */
function partOf(text: string, at: number): string | undefined {
  const c = clauseBefore(text, at);
  const w = WITH_START.exec(c);
  if (w) {
    // "with a wall of 2 mm" / "with a hole 5 mm": a size word is no part.
    const p = PART_ANY.exec(c)?.[1] ?? w[1];
    return kindOf(p) ? undefined : p.toLowerCase();
  }
  const p = PART_AFTER_ARTICLE.exec(c);
  return p ? p[1].toLowerCase() : undefined;
}

const make = (kind: SizeKind, mm: number, said: string, part: string | undefined): Measure => ({
  kind,
  mm: round(mm),
  overall: !part && (OVERALL as readonly string[]).includes(kind),
  ...(part && { part }),
  said: said.replace(/\s+/g, ' ').trim(),
});

/** The sizes in one message, in the order they are written (a later one of the same kind and part wins later on). */
export function readMeasurements(input: string): Measure[] {
  const text = String(input ?? '').slice(0, 6000);
  const out: { at: number; m: Measure }[] = [];
  const taken: [number, number][] = [];
  const free = (a: number, b: number) => taken.every(([x, y]) => b <= x || a >= y);
  const take = (a: number, b: number) => taken.push([a, b]);

  // 1. Sets: "80x40x12 mm" (width × depth × height), "8 by 4 cm" (length × width), "80 mm x 40 mm".
  const SEP = String.raw`\s*(?:x|×|\*|by|bij|op)\s*`;
  // A unit inside the set must be whole ("80 mm x 40 mm": not the first "m" of the second "mm").
  const U = String.raw`(?:${UNIT}(?![a-z]))`;
  const SET = new RegExp(String.raw`(?<![\w.,])${NUM}\s*${U}?${SEP}${NUM}\s*${U}?(?:${SEP}${NUM})?\s*${UNIT}(?![a-z0-9])`, 'gi');
  for (const m of text.matchAll(SET)) {
    const end = m.index! + m[0].length;
    if (m[6].toLowerCase() === 'in' && !IN_OK.test(text.slice(end))) continue;
    const vals = [m[1], m[3], m[5]].filter((v): v is string => !!v);
    // Each number in its own unit when it has one, else in the unit at the end.
    const units = [m[2], m[4], undefined].slice(0, vals.length).map((u) => unitOf(u ?? m[6]));
    const mm = vals.map((v, i) => num(v) * UNIT_MM[units[i]]);
    const part = partOf(text, m.index!);
    const kinds: SizeKind[] = mm.length === 3 ? ['width', 'depth', 'height'] : ['length', 'width'];
    mm.forEach((v, i) => out.push({ at: m.index! + i, m: make(kinds[i], v, m[0], part) }));
    take(m.index!, end);
  }

  // 2. Ø60 / ⌀ 60 mm: a diameter (millimetres when no unit is written: that is how Ø is used).
  for (const m of text.matchAll(new RegExp(String.raw`[Ø⌀]\s?${NUM}\s*${UNIT}?(?![a-z0-9])`, 'gi'))) {
    if (!free(m.index!, m.index! + m[0].length)) continue;
    out.push({ at: m.index!, m: make('diameter', num(m[1]) * UNIT_MM[unitOf(m[2] ?? 'mm')], m[0], partOf(text, m.index!)) });
    take(m.index!, m.index! + m[0].length);
  }

  // 3. M4 / M3: a metric screw, so a hole of that size (a detail).
  for (const m of text.matchAll(/(?<![\w.])M(\d{1,2}(?:[.,]\d)?)(?!\w|[.,]\d)/g)) {
    if (!free(m.index!, m.index! + m[0].length)) continue;
    out.push({ at: m.index!, m: { kind: 'hole', mm: num(m[1]), overall: false, said: `${m[0]} (screw hole)` } });
    take(m.index!, m.index! + m[0].length);
  }

  // 4. One size: "9 cm high", "height 9 cm", "wall thickness of 2 mm", "2 cm higher", "9 cm".
  const ONE = new RegExp(String.raw`(?<![\w.,])${NUM}\s*${UNIT}(?![a-z0-9])`, 'gi');
  for (const m of text.matchAll(ONE)) {
    const a = m.index!;
    const b = a + m[0].length;
    if (!free(a, b)) continue;
    const after = text.slice(b);
    if (m[2].toLowerCase() === 'in' && !IN_OK.test(after)) continue;
    // A range ("8-10 cm") is not one size.
    if (/\d\s*[-–]\s*$/.test(text.slice(Math.max(0, a - 6), a))) continue;
    const mm = num(m[1]) * UNIT_MM[unitOf(m[2])];
    const word = new RegExp(String.raw`^\s*(?:in\s+)?(${WORD_ALT})\b`, 'i').exec(after);
    const cmp = /^\s*([a-z]+)\b/i.exec(after)?.[1];
    const rel = cmp ? COMPARATIVE.find(([rx]) => rx.test(cmp))?.[1] : undefined;
    const before = new RegExp(String.raw`(?:^|[^a-z])(${WORD_ALT}|ø|⌀)\s*(?:of|is|=|:|van|ca\.?|about|approx\.?|around|ongeveer|±|~|\s)*\s*$`, 'i').exec(text.slice(Math.max(0, a - 40), a));
    const part = partOf(text, a);
    if (word) {
      out.push({ at: a, m: make(kindOf(word[1]) ?? 'other', mm, m[0] + after.slice(0, word.index + word[0].length), part) });
      take(a, b + word.index + word[0].length);
    } else if (rel) {
      out.push({ at: a, m: { kind: 'other', mm: round(mm), overall: false, ...(part && { part }), said: `${m[0]} ${cmp}`, relative: rel } });
      take(a, b);
    } else if (before) {
      out.push({ at: a, m: make(kindOf(before[1]) ?? 'other', mm, `${before[1]} ${m[0]}`, part) });
      take(a, b);
    } else {
      // A size without a word for it: kept as a detail, never guessed into a height or width.
      out.push({ at: a, m: { kind: 'other', mm: round(mm), overall: false, ...(part && { part }), said: m[0] } });
      take(a, b);
    }
  }
  return out.sort((x, y) => x.at - y.at).map((x) => x.m);
}

const keyOf = (m: Measure) => (m.kind === 'other' ? `other|${m.part ?? ''}|${m.said.toLowerCase()}` : `${m.kind}|${m.part ?? ''}`);

/**
 * The sizes of the model this conversation is about: the user's messages oldest first (the current one last). A newer
 * value of the same thing wins; "2 cm higher" drops the earlier height (it is a change, not a size).
 */
export function measurementsOf(messages: readonly string[]): Measure[] {
  const kept = new Map<string, Measure>();
  for (const text of messages)
    for (const m of readMeasurements(text)) {
      if (m.relative)
        for (const [k, old] of [...kept])
          if (old.overall && !old.part && (m.relative === 'all' || old.kind === m.relative)) kept.delete(k);
      const k = keyOf(m);
      kept.delete(k);
      kept.set(k, m);
    }
  return [...kept.values()];
}

const fmt = (mm: number) => `${Math.round(mm * 10) / 10} mm`;
const AXIS_WORD: Partial<Record<SizeKind, string>> = { height: 'high', width: 'wide', depth: 'deep', length: 'long' };
/** "90 mm high", "handle: 30 mm high", "wall 2 mm". */
export function measureLabel(m: Measure): string {
  const base = AXIS_WORD[m.kind] ? `${fmt(m.mm)} ${AXIS_WORD[m.kind]}` : m.kind === 'other' ? `${fmt(m.mm)} ("${m.said}")` : `${m.kind} ${fmt(m.mm)}`;
  return m.part ? `${m.part}: ${base}` : m.of ? `${m.of}: ${base}` : base;
}

/** The MEASUREMENTS block for a 3D turn's instructions ('' when the user gave no size). */
export function measurementsBlock(ms: readonly Measure[]): string {
  if (!ms.length) return '';
  const overall = ms.filter((m) => m.overall);
  const rest = ms.filter((m) => !m.overall && !m.of);
  const others = ms.filter((m) => m.of);
  return [
    ...(overall.length || rest.length ? ["MEASUREMENTS (read by code from the user's words, in mm; build to them exactly, in units(\"mm\")):"] : []),
    ...overall.map((m) => `- overall ${m.kind}${m.kind === 'height' ? ' (Z)' : ''}: ${fmt(m.mm)} — "${m.said}"`),
    ...rest.map((m) => `- ${m.part ? `${m.part} ` : ''}${m.kind === 'other' ? 'size' : m.kind}: ${fmt(m.mm)} — "${m.said}"${m.relative ? ' (a change relative to before)' : ''}`),
    overall.length ? 'After each run code compares the overall sizes with the real bounding box (height = Z, width/depth/length = X or Y).' : '',
    ...(others.length ? ['SIZES OF OTHER THINGS (in mm; NOT the size of the model, which you choose yourself so that it does its job):', ...others.map((m) => `- ${m.held ? `the ${m.of}, which it has to hold` : m.of}: ${m.kind === 'other' ? 'size' : m.kind} ${fmt(m.mm)} — "${m.said}"`)] : []),
  ]
    .filter(Boolean)
    .join('\n');
}

export interface SizeCheck {
  measure: Measure;
  axis: 'X' | 'Y' | 'Z';
  made: number;
  ok: boolean;
}

export const sizeTolerance = (asked: number) => Math.max(0.5, asked * 0.01);

/**
 * The overall sizes against the model's bounding box (mm, X × Y × Z): height is Z; width, depth and length may be X or
 * Y in either order (the best fit is used). Details are returned as unchecked.
 */
export function checkSizes(ms: readonly Measure[], sizeMm: readonly [number, number, number]): { checks: SizeCheck[]; unchecked: Measure[] } {
  const checks: SizeCheck[] = [];
  const err = (asked: number, made: number) => Math.abs(asked - made) / Math.max(asked, 1e-9);
  const check = (m: Measure, axis: 'X' | 'Y' | 'Z'): SizeCheck => {
    const made = sizeMm[axis === 'X' ? 0 : axis === 'Y' ? 1 : 2];
    return { measure: m, axis, made: round(made), ok: Math.abs(m.mm - made) <= sizeTolerance(m.mm) || (m.upTo !== undefined && made > m.mm && made <= m.upTo) };
  };
  const overall = ms.filter((m) => m.overall);
  for (const m of overall.filter((x) => x.kind === 'height')) checks.push(check(m, 'Z'));
  const flat = overall.filter((x) => x.kind !== 'height');
  if (flat.length >= 2) {
    const [a, b] = flat;
    const xy = err(a.mm, sizeMm[0]) + err(b.mm, sizeMm[1]);
    const yx = err(a.mm, sizeMm[1]) + err(b.mm, sizeMm[0]);
    checks.push(...(xy <= yx ? [check(a, 'X'), check(b, 'Y')] : [check(a, 'Y'), check(b, 'X')]));
  }
  for (const m of flat.slice(flat.length >= 2 ? 2 : 0)) checks.push(err(m.mm, sizeMm[0]) <= err(m.mm, sizeMm[1]) ? check(m, 'X') : check(m, 'Y'));
  return { checks, unchecked: ms.filter((m) => !m.overall && !m.relative && !m.held) };
}

/** The lines for the tool result: what was asked against what was made, and what code could not check. */
export function sizeReport(r: ReturnType<typeof checkSizes>): string[] {
  const lines: string[] = [];
  if (r.checks.length)
    lines.push(
      `Sizes asked vs made (checked by code against the bounding box): ${r.checks
        .map((c) => (c.ok ? `${measureLabel(c.measure)} → ${fmt(c.made)} (${c.axis}) ✓` : `✕ asked: ${measureLabel(c.measure)}, made: ${fmt(c.made)} (${c.axis}): fix it`))
        .join('; ')}.`,
    );
  if (r.unchecked.length) lines.push(`Not checked by code (do not say they were checked): ${r.unchecked.map(measureLabel).join('; ')}.`);
  return lines;
}
