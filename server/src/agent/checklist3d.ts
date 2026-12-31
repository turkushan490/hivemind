// R319: what a figure must have, as a list: made by the AI from the pictures (or given by the builder), the numbers the user
// said put in by code, and after every build counted and measured by code on the finished shape. Only what code cannot
// measure (shape, place) is asked of the viewer, as yes or no per line.
import type { ShownPart } from '../services/blender.js';
import { namedSubjects } from './picturePlan.js';

export interface CheckItem {
  /** One word or two, as said: "horns", "belly plates". */
  part: string;
  count?: number;
  /** The user said this number themselves. */
  asked?: boolean;
  /** Share of the whole height (0.15). */
  size?: number;
  color?: string;
  /** The whole line, for the reader. */
  text: string;
  /** There is more in the line than a number, a size and a colour: somebody has to look. */
  look: boolean;
}
export interface ItemState {
  item: CheckItem;
  /** undefined: not checked. */
  ok?: boolean;
  /** What differs, for the user. */
  wrong?: string;
  /** Code counted it and the number is right: a viewer who counts otherwise is wrong. */
  counted?: boolean;
}
export interface ListFault {
  part: string;
  /** For the user: what differs. */
  wrong: string;
  /** For the builder: the same with the option and value to change. */
  text: string;
  /** 0 = worst. */
  rank: number;
  asked: boolean;
  set?: Record<string, number | string>;
}

const one = (w: string) => w.toLowerCase().replace(/^teeth$/, 'tooth').replace(/^feet$/, 'foot').replace(/ies$/, 'y').replace(/(?<=[^s])s$/, '');
const NL: Record<string, string> = { hoorn: 'horn', hoorntje: 'horn', oor: 'ear', oren: 'ear', klauw: 'claw', klauwen: 'claw', teen: 'toe', tenen: 'toe', oog: 'eye', ogen: 'eye', staart: 'tail', staarten: 'tail', tand: 'tooth', tanden: 'tooth', stekel: 'spike', poot: 'leg', poten: 'leg', been: 'leg', benen: 'leg', arm: 'arm', armen: 'arm', hoofd: 'head', kop: 'head', hoofden: 'head', koppen: 'head', vleugel: 'wing', snuit: 'snout' };
const SAME: Record<string, string> = { fang: 'tooth', muzzle: 'snout', skull: 'head', spine: 'spike', body: 'torso', chest: 'torso', talon: 'claw', nail: 'claw' };
/** The part a word means, as the parts of a figure are named: "Hoorns" → horn. */
export const partWord = (w: string): string => {
  const s = one(w);
  const t = NL[w.toLowerCase()] ?? NL[s] ?? s;
  return SAME[t] ?? t;
};
/** The options of creature() that make a part: how long or big it is, and how many. `def`: the option's value when it is not given. */
const OPTIONS: Record<string, { size?: string; def: number; count?: string; make: number }> = {
  head: { size: 'head', def: 0.28, make: 0.28 },
  snout: { size: 'snout', def: 0, make: 0.12 },
  leg: { size: 'legs', def: 0.24, make: 0.24 },
  arm: { size: 'arms', def: 0.34, make: 0.34 },
  tail: { size: 'tail', def: 0, make: 0.5 },
  ear: { size: 'ears', def: 0, make: 0.12 },
  horn: { size: 'horns', def: 0, make: 0.15 },
  claw: { size: 'claw_size', def: 0.05, count: 'claws', make: 3 },
  toe: { count: 'toes', def: 0, make: 3 },
  tooth: { count: 'teeth', def: 0, make: 4 },
  spike: { size: 'spike_size', def: 0.08, count: 'spikes', make: 6 },
  eye: { size: 'eyes', def: 0.045, make: 0.045 },
  belly: { count: 'belly_plates', def: 0, make: 5 },
};
const COLOUR_OPTION: Record<string, string> = { torso: 'color', head: 'color', leg: 'color', arm: 'color', tail: 'color', belly: 'belly_color', horn: 'horn_color', spike: 'spike_color', claw: 'claw_color', toe: 'claw_color', eye: 'eye_color' };
/** Comes once per finger or foot: "three claws" is right with three on every hand and foot. */
const PER_LIMB = /^(?:claw|toe|finger)$/;
/** In a picture from one side only one of them may be seen. */
const PAIRS = /^(?:eye|ear|arm|leg|wing|foot|hand)$/;
const SIDE = /^(?:left|right|l|r|front|back|top|upper|lower|big|small|\d+)$/;

const words = (name: string) => name.toLowerCase().split(/[_.\s-]+/).filter((w) => w && !SIDE.test(w));

/** The parts of that name on the finished model together: how many, how long one is, its colour. */
export function madeOf(part: string, shown: readonly ShownPart[]): { n: number; long: number; tall?: number; color?: string } | undefined {
  const want = partWord(part.trim().split(/\s+/).at(-1)!);
  const first = partWord(part.trim().split(/\s+/)[0]);
  const hits = shown.filter((s) => {
    const last = words(s.name).at(-1);
    if (!last) return false;
    const w = partWord(last);
    return w === want || w === first || (want.length > 3 && w.endsWith(want));
  });
  if (!hits.length || hits.some((h) => h.n === undefined)) return undefined;
  const big = hits.reduce((a, b) => ((b.long ?? 0) > (a.long ?? 0) ? b : a));
  return { n: hits.reduce((s, h) => s + h.n!, 0), long: big.long ?? 0, ...(big.min && big.max && { tall: big.max[2] - big.min[2] }), ...(big.color && { color: big.color }) };
}

const NUMBER: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, een: 1, één: 1, twee: 2, drie: 3, vier: 4, vijf: 5, zes: 6 };
/** The numbers of parts in the user's own words: "two horns", "3 klauwen". Only parts of a figure, never "3 versions". */
export function askedParts(want: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const m of want.toLowerCase().matchAll(/(?<![\p{L}\d.,])(\d{1,2}|one|two|three|four|five|six|een|één|twee|drie|vier|vijf|zes)\s+(?=([\p{L}-]+(?:\s+[\p{L}-]+){0,2}))/gu)) {
    const n = Number(m[1]) || NUMBER[m[1]];
    // "one tail with four spikes": the words up to the first part belong to the number.
    const near = m[2].split(/\s+/);
    const end = near.findIndex((x) => x in NUMBER || /^(?:and|with|or|on|en|met|of|op|per)$/.test(x));
    const w = near.slice(0, end < 0 ? 3 : end).map(partWord).find((x) => x in OPTIONS || x === 'wing');
    if (n && w && !out.has(w)) out.set(w, n);
  }
  return out;
}

const share = (s: string): number | undefined => {
  const m = /(?<![\d.])(0?\.\d+|1\.0+)(?!\d)|(\d{1,3})\s?%/.exec(s);
  const v = m ? (m[1] ? Number(m[1]) : Number(m[2]) / 100) : 0;
  return v > 0.005 && v <= 1.5 ? v : undefined;
};
/** "horns | 2 | top of the head | 0.15 | cream | curved back"; a free line ("horn: cone on the head") is an item to look at. */
export function itemOf(line: string): CheckItem | undefined {
  const text = line.replace(/\*\*/g, '').trim();
  const f = text.split('|').map((x) => x.trim());
  const part = (f.length > 1 ? f[0] : (/^([^:,(]{2,40})/.exec(text)?.[1] ?? '')).replace(/^\d+\s+/, '').toLowerCase().trim();
  if (!part || part.split(/\s+/).length > 4) return undefined;
  if (f.length < 4) return { part, text, look: true };
  const count = /^\D{0,8}(\d{1,2})\b/.exec(f[1])?.[1];
  const color = f[4] && !/^(?:-|none|n\/a|\?)?$/i.test(f[4]) ? f[4].toLowerCase() : undefined;
  return { part, ...(count && Number(count) > 0 && { count: Number(count) }), ...(share(f[3]) && { size: share(f[3])! }), ...(color && { color }), text: f.filter((x) => x && x !== '-').join(', '), look: true };
}

/** The list of the AI with the user's own numbers in it: what the user said counts more than what a picture seems to show. */
export function checklist(lines: readonly string[], want: string): CheckItem[] {
  const items = lines.flatMap((l) => itemOf(l) ?? []);
  for (const [part, n] of askedParts(want)) {
    const at = items.findIndex((i) => i.part.split(/\s+/).some((w) => partWord(w) === part));
    if (at >= 0) items[at] = { ...items[at], count: n, asked: true };
    else items.push({ part, count: n, asked: true, text: `${part}: ${n}`, look: false });
  }
  return items.slice(0, 18);
}

/** The basic colours a #rrggbb can be called. */
export function colourNames(hex: string): string[] {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const hi = Math.max(r, g, b);
  const lo = Math.min(r, g, b);
  const l = (hi + lo) / 2;
  const c = hi - lo;
  const s = hi ? c / hi : 0;
  if (hi < 0.2) return ['black', 'grey'];
  if (s < 0.14) return l > 0.85 ? ['white', 'cream', 'grey'] : l < 0.35 ? ['grey', 'black'] : ['grey', 'white'];
  const h = ((hi === r ? (g - b) / c + 6 : hi === g ? (b - r) / c + 2 : (r - g) / c + 4) * 60) % 360;
  const out: string[] = [];
  if (h < 20 || h > 340) out.push('red');
  if (h < 48 && h > 8) out.push('orange');
  if (h < 55 && h > 8 && (hi < 0.8 || s < 0.6)) out.push('brown');
  if (h > 38 && h < 72) out.push('yellow');
  if (h > 20 && h < 75 && s < 0.5 && l > 0.6) out.push('cream');
  if (h > 65 && h < 175) out.push('green');
  if (h > 155 && h < 205) out.push('cyan', 'green');
  if (h > 180 && h < 260) out.push('blue');
  if (h > 235 && h < 320) out.push('purple');
  if (h > 290 || (h < 20 && l > 0.6)) out.push('pink');
  if (s < 0.25) out.push('grey');
  return out;
}
const COLOUR_WORD: Record<string, string> = { white: 'white', ivory: 'cream', cream: 'cream', beige: 'cream', tan: 'cream', bone: 'cream', grey: 'grey', gray: 'grey', silver: 'grey', black: 'black', red: 'red', crimson: 'red', maroon: 'red', orange: 'orange', brown: 'brown', yellow: 'yellow', gold: 'yellow', golden: 'yellow', green: 'green', lime: 'green', olive: 'green', teal: 'cyan', turquoise: 'cyan', cyan: 'cyan', blue: 'blue', navy: 'blue', purple: 'purple', violet: 'purple', lavender: 'purple', magenta: 'pink', pink: 'pink' };
const saidColours = (s: string) => [...new Set((s.toLowerCase().match(/[a-z]+/g) ?? []).flatMap((w) => COLOUR_WORD[w] ?? COLOUR_WORD[w.replace(/ish$/, '')] ?? []))];

/** The value an option of creature() has in this script now. */
export function optionNow(script: string, name: string): string | undefined {
  const at = /\bcreature\s*\(/.exec(script);
  if (!at) return undefined;
  const call = script.slice(at.index, closeOf(script, at.index + at[0].length - 1) + 1);
  return argsOf(call).find((a) => a.name === name)?.value;
}
const round = (v: number) => Math.round(v * 100) / 100;

/** Every line of the list against the finished shape. Nothing known about a part: not checked, never "right". */
export function measureList(items: readonly CheckItem[], shown: readonly ShownPart[], script: string, height: number): { states: ItemState[]; faults: ListFault[] } {
  const faults: ListFault[] = [];
  const body = /\bcreature\s*\(/.test(script);
  // A result without counts (an opened file, plain Blender code) says nothing about what is missing.
  const known = shown.some((s) => s.n !== undefined);
  const states = items.map((item): ItemState => {
    if (!known || !(height > 0)) return { item };
    const word = item.part.split(/\s+/).map(partWord).find((w) => w in OPTIONS) ?? partWord(item.part.split(/\s+/).at(-1)!);
    const opt = OPTIONS[word];
    // Claws only on the feet are claws too.
    const made = madeOf(word, shown) ?? (word === 'claw' ? madeOf('toe', shown) : undefined);
    // Parts the script made with lines of their own are not changed by an option of creature().
    const on = (name?: string) => !!name && !/^(?:0(?:\.0*)?|None|False)$/.test(optionNow(script, name) ?? '0');
    const byOption = !made || !opt || opt.def > 0 || on(opt.size) || on(opt.count) || (word === 'horn' && on('horn')) || (word === 'claw' && on('toes'));
    const own: ListFault[] = [];
    const add = (rank: number, wrong: string, how: string, set?: ListFault['set']) => own.push({ part: word, wrong, text: `${wrong}${how ? `: ${how}` : ''}`, rank, asked: !!item.asked && rank < 2, ...(set && body && byOption && { set }) });
    const say = (set: ListFault['set']) => (body && set && byOption ? `set ${Object.entries(set).map(([k, v]) => `${k}=${typeof v === 'string' ? `"${v}"` : v}`).join(' and ')} in creature()` : '');
    const n = made?.n ?? 0;
    // One eye or ear in a picture is the side it was taken from.
    const count = item.count && !(PAIRS.test(word) && item.count === 1 && !item.asked) ? item.count : undefined;
    const right = count === undefined ? n > 0 : PER_LIMB.test(word) ? n > 0 && [1, 2, 4].includes(n / count) : !item.asked && count > 6 ? n >= count / 2 : n === count;
    // A body made by hand names its parts as it likes: nothing found under this name says nothing.
    if (!right && (n || body) && (opt || item.asked)) {
      const need = count ?? 1;
      const now = Number(optionNow(script, 'horns') ?? optionNow(script, 'horn'));
      const set: ListFault['set'] =
        word === 'horn' ? (need === 1 ? { horn: now > 0 && now < 1 ? now : 0.15, horns: 0 } : need === 2 ? { horns: now > 0 && now < 1 ? now : 0.15, horn: 0 } : undefined)
        : word === 'claw' ? { claws: count ?? 3, toes: count ?? 3 }
        : opt?.count ? { [opt.count]: count ?? opt.make }
        : opt?.size && !n && need <= 2 ? { [opt.size]: item.size ? round(item.size) : opt.make }
        : undefined;
      const wrong = n ? `${n < need ? 'only ' : ''}${n} ${n === 1 ? one(item.part) : item.part} made, ${need} ${item.asked ? 'asked' : 'in the picture'}` : `${item.part}: missing${count ? ` (${count} ${item.asked ? 'asked' : 'in the picture'})` : ''}`;
      add(item.asked ? 0 : n ? 2 : 1, wrong, say(set) || (n < need ? 'make one more with its own line and mirror() it' : 'take the extra one out'), set);
    }
    // Sizes a viewer reads from a picture are rough: only a clear difference counts.
    if (n && item.size && opt?.size && made) {
      const now = (word === 'head' || word === 'eye' ? (made.tall ?? made.long) : made.long) / height;
      const k = item.size / now;
      if (now > 0 && (k > 1.6 || k < 0.6)) {
        const size = word === 'horn' && Number(optionNow(script, 'horn')) > 0 ? 'horn' : opt.size;
        const set = { [size]: Math.max(0.02, Math.min(word === 'tail' ? 1.2 : 0.6, round((Number(optionNow(script, size)) || opt.def || now) * k))) };
        add(3, `${item.part} too ${k > 1 ? 'small' : 'big'}: ${Math.round(now * 100)}% of the height, about ${Math.round(item.size * 100)}% in the picture`, say(set) || `make it about ${Math.round(item.size * height)} mm`, set);
      }
    }
    const said = item.color ? saidColours(item.color) : [];
    if (n && said.length && made?.color && !said.some((c) => colourNames(made.color!).includes(c))) {
      const key = COLOUR_OPTION[word];
      const set = key ? { [key]: said[0] } : undefined;
      add(4, `${item.part} is ${colourNames(made.color)[0]}, not ${item.color}`, say(set) || `give it color="${said[0]}"`, set);
    }
    faults.push(...own);
    if (own.length) return { item, ok: false, wrong: own.map((f) => f.wrong).join('; ') };
    return { item, ...(n > 0 && count !== undefined && { counted: true }), ...(n > 0 && !item.look && { ok: true }) };
  });
  return { states, faults: faults.sort((a, b) => a.rank - b.rank) };
}

/** The place of the bracket that closes the one at `from` (text and comments do not count). */
export function closeOf(s: string, from: number): number {
  let depth = 0;
  for (let i = from; i < s.length; i++) {
    const c = s[i];
    if (c === '"' || c === "'") {
      for (i++; i < s.length && s[i] !== c; i++) if (s[i] === '\\') i++;
    } else if (c === '#') while (i + 1 < s.length && s[i + 1] !== '\n') i++;
    else if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c) && --depth === 0) return i;
  }
  return s.length - 1;
}
/** The named options of a call, with where each stands. */
function argsOf(call: string): { name: string; value: string; from: number; to: number }[] {
  const open = call.indexOf('(');
  const close = closeOf(call, open);
  const out: { name: string; value: string; from: number; to: number }[] = [];
  for (let i = open + 1, from = i; i <= close; i++) {
    const c = call[i];
    if (i === close || c === ',') {
      const m = /^(?:\s|#[^\n]*\n)*([A-Za-z_]\w*)\s*=(?!=)\s*([\s\S]*?)\s*$/.exec(call.slice(from, i));
      if (m) out.push({ name: m[1], value: m[2], from, to: i });
      from = i + 1;
    } else if (c === '"' || c === "'") {
      for (i++; i < close && call[i] !== c; i++) if (call[i] === '\\') i++;
    } else if (c === '#') while (i + 1 < close && call[i + 1] !== '\n') i++;
    else if ('([{'.includes(c)) i = closeOf(call, i);
  }
  return out;
}
const python = (v: unknown): string | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? String(v) : typeof v === 'boolean' ? (v ? 'True' : 'False') : typeof v === 'string' ? JSON.stringify(v) : Array.isArray(v) ? `(${v.map((x) => python(x) ?? '0').join(', ')}${v.length === 1 ? ',' : ''})` : undefined;
/** One statement with only these options changed: every other option of its first call stays as it is. null takes one out. */
export function setOptions(code: string, set: Record<string, unknown>): string | undefined {
  const at = /^[^#"'(]*?\b[A-Za-z_]\w*\s*\(/.exec(code);
  if (!at) return undefined;
  let out = code;
  for (const [name, v] of Object.entries(set)) {
    if (!/^[A-Za-z_]\w{0,40}$/.test(name)) return undefined;
    const value = v === null ? '' : python(v);
    if (value === undefined) return undefined;
    const old = argsOf(out).find((a) => a.name === name);
    if (old) {
      const lead = /^(?:\s|#[^\n]*\n)*/.exec(out.slice(old.from, old.to))![0];
      out = value ? `${out.slice(0, old.from)}${lead}${name}=${value}${out.slice(old.to)}` : `${out.slice(0, old.from).replace(/,\s*$/, '')}${out.slice(old.to)}`;
    } else if (value) {
      const close = closeOf(out, out.indexOf('('));
      const before = out.slice(0, close).replace(/[\s,]+$/, '');
      out = `${before}${before.endsWith('(') ? '' : ', '}${name}=${value}${out.slice(close)}`;
    }
  }
  return out;
}

/** The line to change and the ready call for it: a small model copies it instead of writing the whole script again. */
export function editHelp(script: string, slug: string, faults: readonly ListFault[], seen = false): string[] {
  const line = /^([A-Za-z]\w*)\s*=\s*creature\s*\(/m.exec(script);
  const set = Object.assign({}, ...[...faults].reverse().map((f) => f.set ?? {})) as Record<string, number | string>;
  if (!line || (!seen && !Object.keys(set).length)) return [];
  const whole = script.slice(line.index, closeOf(script, line.index + line[0].length - 1) + 1);
  return [`The line to change is now:\n${whole.slice(0, 900)}\nSend only this (every option you do not name stays as it is): make_3d_model with change_of "${slug}" and edit: ${Object.keys(set).length ? JSON.stringify([{ part: line[1], set }]) : `[{"part":"${line[1]}","set":{only the options that are wrong, with their new values}}]`}${seen && Object.keys(set).length ? ' (add to "set" what the viewer named, when an option does it)' : ''}`];
}

/** What a repair changed that nobody named: the options of creature(), with the old and the new value. */
export function optionsChanged(was: string, now: string): { name: string; from: string; to: string }[] {
  const read = (s: string) => {
    const at = /\bcreature\s*\(/.exec(s);
    return at ? new Map(argsOf(s.slice(at.index, closeOf(s, at.index + at[0].length - 1) + 1)).map((a) => [a.name, a.value])) : undefined;
  };
  const a = read(was);
  const b = read(now);
  if (!a || !b) return [];
  return [...a].flatMap(([name, from]) => (b.get(name) === from ? [] : [{ name, from, to: b.get(name) ?? 'left out' }]));
}

const GROUPS: [string, RegExp][] = [
  ['HEAD', /head|horn|ear|eye|snout|tooth|mouth|nose|hair|brow|face|cheek|hat|jaw|beak|whisker/],
  ['BODY', /torso|belly|chest|back|spike|plate|wing|shell|cape|neck|shirt|cloth/],
  ['ARMS AND LEGS', /arm|leg|claw|toe|hand|foot|finger|knee|shoe|glove|shoulder/],
  ['TAIL', /tail/],
];
/** The look: numbered lines, one part of the figure at a time, each answered with yes or no. */
export function listQuestion(want: string, pictures: readonly string[], items: readonly CheckItem[], reference = true): string {
  const left = items.map((i, k) => ({ k: k + 1, i, w: i.part.split(/\s+/).map(partWord).join(' ') }));
  const lines: string[] = [];
  for (const [name, re] of [...GROUPS, ['THE REST', /./] as [string, RegExp]]) {
    const own = left.filter((x) => re.test(x.w) && !lines.some((l) => l.startsWith(`${x.k}. `)));
    if (own.length) lines.push(`${name}:`, ...own.map((x) => `${x.k}. ${x.i.text}`));
  }
  return `${pictures.map((p, i) => `Picture ${i + 1}: ${p}.`).join(' ')} The model must be: "${want.slice(0, 300)}". ${reference ? 'Compare the model with the reference, one part at a time. The pose, the background and the render style may differ.' : 'Go through it one part at a time.'} For every numbered line: does the MODEL have it, in the right number, place, shape, size and colour?\n${lines.join('\n')}\nAnswer with exactly one line per number and nothing else: "1: yes", or "1: no, " and in a few words what differs, or "1: unsure" when these pictures do not show it.`;
}
/** The answers by number; a number that was not answered is not checked. */
export function listAnswers(said: string, n: number): Map<number, { ok?: boolean; why?: string }> {
  const out = new Map<number, { ok?: boolean; why?: string }>();
  for (const m of said.replace(/<think>[\s\S]*?<\/think>/g, '').matchAll(/^[\s*#-]*(\d{1,2})[ \t]*[.:)\]-]+[ \t]*\**[ \t]*(yes|no|unsure)\b\**[ \t,.:;–-]*(.*)$/gim)) {
    const k = Number(m[1]);
    if (k < 1 || k > n || out.has(k)) continue;
    const a = m[2].toLowerCase();
    out.set(k, a === 'unsure' ? {} : { ok: a === 'yes', ...(a === 'no' && m[3].trim() && { why: m[3].trim().slice(0, 160) }) });
  }
  return out;
}

/** The end of the answer: every line of the list with ✓, or what differs, or that nobody could check it. */
export function listReport(name: string, version: number, states: readonly ItemState[], more: readonly string[], dutch: boolean): string {
  const open = states.filter((s) => s.ok === undefined).length;
  const line = (s: ItemState) => `- ${s.ok ? '✓' : s.ok === false ? '✕' : '?'} ${s.item.text}${s.ok === false ? ` — ${s.wrong}` : s.ok === undefined ? (dutch ? ' — niet gecontroleerd' : ' — not checked') : ''}`;
  const head = dutch ? `**Lijst van ${name} versie ${version}** (✓ klopt, ✕ wijkt af, ? niet gecontroleerd)` : `**Checklist of ${name} version ${version}** (✓ right, ✕ differs, ? not checked)`;
  const extra = more.slice(0, 5).map((f) => `- ✕ ${f}`);
  return [head, ...states.map(line), ...extra, ...(open ? [dutch ? `- ${open} van de ${states.length} punten zijn niet gecontroleerd.` : `- ${open} of ${states.length} points were not checked.`] : [])].join('\n');
}
/** R325: "only 2 claws visible" while code counted the 3 on the shape itself: that viewer did not see all sides. */
export const notMiscounted = (faults: readonly string[], states: readonly ItemState[] = []): string[] =>
  faults.filter(
    (f) =>
      !/\b(?:only|just)\s+(?:\d+|one|two|three|four)\b/i.test(f) ||
      !states.some((s) => s.counted && s.ok !== false && s.item.part.split(/\s+/).some((p) => (f.match(/[\p{L}]+/gu) ?? []).some((w) => partWord(w) === partWord(p)))),
  );

/** The viewer went through the whole list and all of it is right: no other look from every side is needed. */
export const listDone3d = (states: readonly ItemState[] | undefined): boolean => !!states?.some((s) => s.item.look) && states.every((s) => s.ok);
/** "a perfect match" is not said while something differs or was not checked. */
export function withoutPerfect(text: string): string {
  const kept = text
    .split('\n')
    .map((l) => l.split(/(?<=[.!?])\s+/).filter((s) => !/\b(?:perfect(?:ly)?|flawless|100\s?%|exact(?:ly)? (?:like|match|copy|as)|precies zoals|perfecte?|identiek|identical)\b/i.test(s) || /\b(?:not|no|never|niet|geen)\b/i.test(s)).join(' '))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return kept || text;
}

/** Programs, file kinds and places with a capital are no character. */
const NO_CHARACTER = /^(?:blender|sculta|comfyui|stl|glb|step|cad|obj|3mf|pla|petg|abs|tpu|resin|bambu\w*|prusa\w*|ender|creality|cura|orca\w*|godot|unity|unreal|roblox|minecraft|usb\w*|iphone|ipad|samsung|lego|ikea|led|hivemind)\b/i;
/** "a 3D model of the pokemon Nidoking", "make Nidoking in 3D"; never the Anna of "a stand for Anna": that name goes nowhere. */
const IS_SUBJECT = /\b(?:of|van|like|zoals|make|build|create|maak|bouw|model|sculpt)\s+(?:(?!for\b|voor\b|by\b|door\b|with\b|met\b|in\b|as\b|and\b|en\b)[\p{Ll}\d-]+\s+){0,3}$/iu;
/** The character the request names, when it asks for one. An own creature has no name to look up. */
export const character3d = (want: string): string | undefined =>
  namedSubjects(want).find((n) => !NO_CHARACTER.test(n) && !partIsPlain(n) && IS_SUBJECT.test(want.slice(0, want.indexOf(n))));
const partIsPlain = (n: string) => n.split(/\s+/).every((w) => partWord(w) in OPTIONS);
export const FROM_MEMORY = (who: string) => `No reference picture of ${who} was found: this is built from memory. Say that plainly in your answer, and ask the user for a picture to make it look right.`;
export const memoryLine = (who: string, dutch: boolean) =>
  dutch ? `Let op: ik vond geen voorbeeldplaatje van ${who}, dus dit is uit het hoofd gemaakt. Stuur een plaatje, dan maak ik het daarnaar.` : `Note: no reference picture of ${who} was found, so this was made from memory. Send a picture and I will match it to that.`;
