// R289: "look up the size of an iPhone 16 and make a stand it fits in": the phone's 147.6 x 71.6 x 7.8 mm became the size the
// STAND had to have, and eight versions chased it. A size belongs to the thing that is made, to a thing it has to hold, or
// to something else (the cupboard a box goes into). The AI says which, in a small JSON answer; code checks that answer
// against the request, and only sizes of the made thing are ever compared with the outside of the model.
import { toMm } from './blocks3d.js';
import type { Model3dFit } from '@hivemind/shared';
import { type FitAsk, PLAY, PLUG } from './fit3d.js';
import type { Measure } from './measurements.js';
import type { AskModel, Outside } from './sizeSheet3d.js';

type V3 = [number, number, number];
export type SizeOf = 'made' | 'held' | 'other';
export interface Roles3d {
  made: string;
  /** What it has to hold, in the user's words ('' = nothing). */
  held: string;
  round: boolean;
  count: number;
  /** Screwed, glued or clamped to something. */
  fixed: boolean;
  /** Per group of sizeGroups(). */
  sizes: SizeOf[];
  /** Whose size is looked up. */
  lookedUp: SizeOf;
  /** R304: a cable has to go into its underside while it sits there. */
  plug?: boolean;
  /** R304: it stands in it (leaning back or not), it does not lie flat. */
  upright?: boolean;
}
/** The thing the model has to hold, with what is known of its size. */
export interface Held3d {
  name: string;
  made: string;
  round: boolean;
  count: number;
  fixed: boolean;
  plug?: boolean;
  upright?: boolean;
  /** As it stands in use (x, y, z; 0 = it runs on), when all of it is known. */
  size?: V3;
  /** Every number that is known of it, in mm. */
  known: number[];
  /** How an earlier version held it. */
  sits?: HoldsArg;
}

/** The sizes as the user wrote them, one group per set ("80 x 40 x 12 mm" is one). */
export function sizeGroups(ms: readonly Measure[]): { said: string; ms: Measure[] }[] {
  const out = new Map<string, Measure[]>();
  for (const m of ms) if (!m.relative) out.set(m.said, [...(out.get(m.said) ?? []), m]);
  return [...out].slice(0, 12).map(([said, list]) => ({ said, ms: list }));
}

const role = { type: 'string', enum: ['made', 'held', 'other'] } as const;
export const ROLES_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: { made: { type: 'string' }, held: { type: 'string' }, round: { type: 'boolean' }, count: { type: 'number' }, fixed: { type: 'boolean' }, plug: { type: 'boolean' }, upright: { type: 'boolean' }, sizes: { type: 'array', maxItems: 12, items: role }, looked_up: role },
  required: ['made', 'held', 'round', 'count', 'fixed', 'plug', 'upright', 'sizes', 'looked_up'],
};
export const ROLES_SYSTEM = `A user wants ONE thing made as a 3D model. Say which thing that is, and whose sizes the sizes are. Only JSON.
- made: the thing that is made and printed ("phone stand", "battery box", "bottle holder", "mug").
- held: the real thing that will be put IN or ON it and that it has to fit (the phone, the batteries, the bottle, the cable, the book), in the user's own words. "" when the request names no such thing: a mug, a figure or a copy of a real thing holds nothing.
- round: the held thing is round (a bottle, a battery, a pipe, a cable). count: how many of them it holds at once (1 when not said). fixed: the made thing is screwed, glued or clamped to a wall, a desk or something else, so it does not stand loose. plug: true only when the user wants a cable plugged into the held thing while it is in there (charging it in the stand). upright: the held thing STANDS in it, straight up or leaning back (a phone in a stand, a book on its edge, a bottle); false when it lies flat (a phone in a tray, a laptop on a sloping stand).
- sizes: for each numbered SIZE, in that order, whose size it is: "made" (the outside or a detail of the thing that is made), "held" (of the thing that goes in it), "other" (of something else, like the drawer it has to go into).
- looked_up: whose size is looked up online, "made", "held" or "other". "Look up the size of X and make a stand for it": X is held. "Look up the size of X and make a 3D model of X": X is made.
A holder never has the size of what it holds.`;

const words = (t: string) => (t.toLowerCase().normalize('NFKD').match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => w.length > 1 || /\d/.test(w)).map((w) => w.replace(/(?:en|s)$/, ''));

/** The answer, held against the request: what is wrong with it goes back to the AI once. */
export function readRoles(raw: string, asked: string, groups: number, lookUp: boolean): { roles?: Roles3d; faults: string[] } {
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1)) as Record<string, unknown>;
  } catch {
    return { faults: ['it was no JSON'] };
  }
  if (typeof j.made !== 'string' || !j.made.trim() || typeof j.held !== 'string') return { faults: ['"made" and "held" must both be there'] };
  const faults: string[] = [];
  const text = (v: string) => v.replace(/\s+/g, ' ').trim().slice(0, 60);
  const made = text(j.made);
  let held = /^(?:none|nothing|no|n\/a|-|niets|geen)$/i.test(j.held.trim()) ? '' : text(j.held);
  const said = new Set(words(asked));
  if (held && !words(held).some((w) => said.has(w))) {
    faults.push(`the request does not name "${held}": use the user's own words, or "" when it holds nothing`);
    held = '';
  }
  if (held && words(held).join(' ') === words(made).join(' ')) {
    faults.push(`"${held}" cannot be both the thing that is made and the thing that goes in it`);
    held = '';
  }
  const is = (v: unknown): v is SizeOf => v === 'made' || v === 'held' || v === 'other';
  const list = Array.isArray(j.sizes) ? j.sizes : [];
  if (list.length < groups || !list.slice(0, groups).every(is)) faults.push(`"sizes" needs ${groups} answer${groups === 1 ? '' : 's'}, one for every numbered size`);
  let sizes = Array.from({ length: groups }, (_, i): SizeOf => (is(list[i]) ? list[i] : 'made'));
  let lookedUp: SizeOf = is(j.looked_up) ? j.looked_up : 'made';
  if (!held && (sizes.includes('held') || (lookUp && lookedUp === 'held'))) {
    faults.push('a size is "held", but "held" names nothing');
    sizes = sizes.map((s) => (s === 'held' ? 'other' : s));
    if (lookedUp === 'held') lookedUp = 'other';
  }
  // The very mistake of the phone stand: it holds something, that something is looked up, and the size goes to the holder.
  if (held && lookUp && lookedUp === 'made') faults.push(`it holds "${held}", and still the looked-up size would be that of the "${made}": whose size does the user want looked up? "${held}" is "held"`);
  // R312: a small model leaves it out; then nobody measures the room for the plug.
  if (held && j.plug !== true && /\bcharg(?:e|es|ing|er)\b|\b(?:op)?la(?:ad|den)\b|\bopgeladen\b|\b(?:oplaad|laad)\w*/i.test(asked)) faults.push(`the request speaks of charging: "plug" is true when the "${held}" gets its cable while it is in there`);
  const count = typeof j.count === 'number' && j.count >= 1 ? Math.min(100, Math.round(j.count)) : 1;
  return { roles: { made, held, round: j.round === true, count, fixed: j.fixed === true, sizes, lookedUp, ...(held && j.plug === true && { plug: true }), ...(held && j.upright === true && { upright: true }) }, faults };
}

/** Asked at most twice; undefined when neither answer can be read (then nothing changes). */
export async function askRoles(ask: AskModel, asked: string, ms: readonly Measure[], lookUp: boolean): Promise<Roles3d | undefined> {
  const groups = sizeGroups(ms);
  const base = `REQUEST: ${asked}\n\nSIZES:\n${groups.map((g, i) => `${i + 1}. ${g.said}`).join('\n') || '(none in the request)'}\nLOOKED UP ONLINE: ${lookUp ? 'yes' : 'no'}`;
  let last: Roles3d | undefined;
  let wrong: string[] = [];
  for (let i = 0; i < 2; i++) {
    const got = readRoles(await ask({ system: ROLES_SYSTEM, user: `${base}${wrong.length ? `\n\nYOUR EARLIER ANSWER WAS WRONG: ${wrong.join('; ')}.` : ''}`, json: ROLES_SCHEMA, temperature: i * 0.2, maxTokens: 300 }), asked, groups.length, lookUp);
    last = got.roles ?? last;
    if (got.roles && !got.faults.length) return got.roles;
    wrong = got.faults;
  }
  return last;
}

/** R304: "147.6 x 71.6 x 7.8" taken as x, y, z is a phone on its back, 71.6 deep: what stands has its thinnest side front to back. */
const standing = (s: V3): V3 => {
  const [a, b, c] = [...s].sort((x, y) => x - y);
  return a > 0 && s[2] === a && s[2] < b ? [b, a, c] : s;
};

/** The numbers of a held thing → how it stands. A set of two for something round is its diameter and its length. */
export function heldSize(ms: readonly Measure[], round: boolean): V3 | undefined {
  const of = (...kinds: Measure['kind'][]) => ms.find((m) => kinds.includes(m.kind))?.mm;
  const radius = of('radius');
  const across = of('diameter') ?? (radius && radius * 2);
  if (across) return [across, across, of('height', 'length') ?? 0];
  if (round) {
    const n = [...new Set(ms.map((m) => m.mm))].sort((a, b) => a - b);
    return n.length ? [n[0], n[0], n.length > 1 ? n[n.length - 1] : 0] : undefined;
  }
  const w = of('width');
  const h = of('height', 'length');
  const d = of('depth', 'thickness');
  return w && h && d ? [w, d, h] : undefined;
}

/** Marks every size with whose it is (in place: the tool and the instructions read the same list). */
export function applyRoles(r: Roles3d | undefined, ms: Measure[]): Held3d | undefined {
  if (!r) return undefined;
  sizeGroups(ms).forEach((g, i) => {
    const whose = r.sizes[i];
    if (whose !== 'held' && whose !== 'other') return;
    for (const m of g.ms) Object.assign(m, { overall: false, of: whose === 'held' ? r.held : 'something else', ...(whose === 'held' && { held: true }) });
  });
  if (!r.held) return undefined;
  const mine = ms.filter((m) => m.held);
  const known = [...new Set(mine.map((m) => m.mm))];
  const said = heldSize(mine, r.round) ?? (r.upright && !r.round && known.length === 3 ? ([...known].sort((a, b) => b - a) as V3) : undefined);
  const size = said && r.upright ? standing(said) : said;
  return { name: r.held, made: r.made, round: r.round, count: r.count, fixed: r.fixed, ...(r.plug && { plug: true }), ...(r.upright && { upright: true }), known, ...(size && { size }) };
}

/** What the model on the table holds, from its card: "make the slot wider" is still about the same phone. */
export function heldOfCard(f: Model3dFit | undefined, made: string): Held3d | undefined {
  if (!f?.name || !Array.isArray(f.size)) return undefined;
  return { name: f.name, made, round: !!f.round, count: f.count ?? 1, fixed: !!f.fixed, ...(f.plug && { plug: true }), ...(f.size[2] > Math.min(...f.size) && { upright: true }), size: [...f.size], known: f.size.filter((v) => v > 0), ...(f.at?.length && { sits: { at: f.at, size: [...f.size], ...(f.tilt !== undefined && { tilt: f.tilt }) } }) };
}

/** The looked-up size (as it stands), already at the scale of the model. */
export function heldFrom(h: Held3d, o: Outside, scale = 1): void {
  const r = (n: number) => Math.round(n * scale * 100) / 100;
  let [w, d, z] = [r(o.width), r(o.depth), r(o.height)];
  if (h.round) [w, d] = [w || d, d || w];
  h.known = [...new Set([...h.known, w, d, z].filter((n) => n > 0))];
  if (w && d && z) h.size = h.upright ? standing([w, d, z]) : [w, d, z];
}

const n = (x: number) => String(Math.round(x * 10) / 10);
export const sizeWords = (s: readonly number[]) => s.filter((v) => v > 0).sort((a, b) => b - a).map(n).join(' x ');

// ---- What the call says ----------------------------------------------------------------------------------------------

const list3 = (v: unknown): number[] | undefined => {
  let x = v;
  if (typeof x === 'string') {
    try {
      x = JSON.parse(x);
    } catch {
      x = String(x).replace(/mm\b/gi, '').split(/\s*(?:x|×|,|\*)\s*/i);
    }
  }
  if (x && typeof x === 'object' && !Array.isArray(x)) {
    const o = x as Record<string, unknown>;
    x = [o.x ?? o.width ?? o.diameter, o.y ?? o.depth ?? o.thickness ?? o.diameter, o.z ?? o.height ?? o.length ?? 0];
  }
  if (!Array.isArray(x)) return undefined;
  const out = x.map((q) => toMm(q));
  return out.length >= 2 && out.every((q): q is number => q !== undefined) ? out : undefined;
};
export interface HoldsArg {
  name?: string;
  size?: V3;
  at: V3[];
  tilt?: number;
  round?: boolean;
  fixed?: boolean;
  plug?: boolean;
}
/** The "holds" of a call, however a small model wrote it. */
export function readHolds(v: unknown): HoldsArg | undefined {
  let o = v;
  if (typeof o === 'string') {
    try {
      o = JSON.parse(o);
    } catch {
      return undefined;
    }
  }
  // A list of things: the first one, with the places of all.
  let more: unknown[] = [];
  if (Array.isArray(o)) {
    more = o.slice(1).map((x) => (x as { at?: unknown } | null)?.at);
    o = o[0];
  }
  if (!o || typeof o !== 'object') return undefined;
  const h = o as Record<string, unknown>;
  const size = list3(h.size);
  const one = (x: unknown): V3[] => {
    const p = list3(x);
    return p && p.length >= 3 ? [p.slice(0, 3) as V3] : [];
  };
  const at = [...(Array.isArray(h.places) ? h.places.flatMap(one) : []), ...(Array.isArray(h.at) && h.at.some((x) => x && typeof x === 'object') ? h.at.flatMap(one) : one(h.at)), ...more.flatMap(one)];
  const tilt = h.tilt === undefined || h.tilt === null || h.tilt === '' ? NaN : Number(h.tilt);
  return {
    ...(typeof h.name === 'string' && h.name.trim() && { name: h.name.trim().slice(0, 60) }),
    ...(size && { size: size.length === 2 ? ([size[0], size[0], size[1]] as V3) : (size.slice(0, 3).map(Math.abs) as V3) }),
    at,
    ...(Number.isFinite(tilt) && { tilt: Math.min(60, Math.abs(tilt)) }),
    ...(typeof h.round === 'boolean' && { round: h.round }),
    ...(typeof h.fixed === 'boolean' && { fixed: h.fixed }),
    ...(h.plug === true && { plug: true }),
  };
}

/** The AI's own numbers never replace the known ones: only which side goes where is its choice. */
function trueSize(said: V3 | undefined, h: Held3d | undefined): V3 | undefined {
  if (!said) return h?.size;
  if (!h) return said;
  const given = h.upright ? standing(said) : said;
  const rank = (s: readonly number[]) => [0, 1, 2].sort((a, b) => s[a] - s[b]);
  if (h.size && h.size.every((v) => v > 0) && given.every((v) => v > 0)) {
    const [g, k] = [rank(given), rank(h.size)];
    const out: V3 = [...given];
    g.forEach((at, i) => (out[at] = h.size![k[i]]));
    return out;
  }
  return given.map((v) => (v > 0 ? (h.known.find((k) => Math.abs(k - v) <= Math.max(1, v * 0.1)) ?? v) : v)) as V3;
}

/** What code puts in the model (undefined: no size is known, so nothing can be measured). */
export function fitAsk(arg: HoldsArg | undefined, h: Held3d | undefined): FitAsk | undefined {
  const size = trueSize(arg?.size, h);
  if (!size) return undefined;
  const fixed = h?.fixed || arg?.fixed;
  return {
    name: h?.name ?? arg?.name ?? 'thing',
    size,
    ...((h?.round || arg?.round) && { round: true }),
    ...(arg?.at.length && { at: arg.at }),
    ...(arg?.tilt !== undefined && { tilt: arg.tilt }),
    ...(fixed && { fixed: true }),
    ...((h?.plug || arg?.plug) && { plug: true }),
  };
}

// ---- What the AI hears -----------------------------------------------------------------------------------------------

/** How to make it fit, with the numbers of this thing. */
export function holdHow(h: Held3d): string {
  const s = h.size;
  const room = (v: number) => `${n(v + 2 * PLAY)} to ${n(v + 4 * PLAY)}`;
  const example = `"holds": {"name": ${JSON.stringify(h.name)}, "size": ${s ? JSON.stringify(s) : '[x, y, z]'}, ${h.count > 1 ? '"places": [[x, y, z], [x, y, z], …]' : '"at": [x, y, z]'}, "tilt": 0${h.round ? ', "round": true' : ''}${h.fixed ? ', "fixed": true' : ''}}`;
  return [
    s
      ? `Room for it, with play: ${h.round ? `an opening of ${room(s[0])} across` : `a slot of ${room(s[1])} deep (front to back) and ${n(s[0] + 2 * PLAY)} or wider`}, a bottom or ledge under it, and ${s[2] > 3 * Math.min(s[0], s[1]) ? 'either walls around it over a good part of its height, or a plate behind it that leans back and reaches 40 % of its height or more, with a lip of 5 mm or higher in front' : 'walls around it'}.`
      : `Its size was not found: use what you know of it, and tell the user that it is your estimate.`,
    `Give the call ${example}: size = the ${h.name} as it sits in the model (x, y, z; 0 = it runs on, like a cable), ${h.count > 1 ? `places = the middle of the underside of each of the ${h.count}` : 'at = the middle of its underside'}, tilt = how many degrees it leans back (0 = upright).`,
    ...(h.plug ? [`It is charged in there: the plug (${PLUG.wide} x ${PLUG.thick} mm, ${PLUG.long} mm straight) goes into the middle of its SHORT end. Standing upright that is its underside: an opening of ${PLUG.wide + 2} wide and ${PLUG.thick + 2} deep or larger through the ledge and all under it, its foot ${PLUG.long + 5} or more above the ground, open to the front or the back for the cable, and the ledge carries it left and right of that. On its long side it is the left or right end: the same opening through that wall.`] : []),
    'Code puts it in the finished model and measures whether it goes in, rests on something, is held and does not fall over.',
    'A part that leans back: "lean_back": degrees on that part (script: lean_back(part, degrees)); it turns about its own foot, the top to the back. Never a slant for that.',
  ].join(' ');
}

/** Asked for once, when the call leaves it out. */
export const askHolds = (h: Held3d) =>
  `NOT BUILT YET (this costs no try). The ${h.made} has to hold ${h.count > 1 ? `${h.count} x ` : ''}the ${h.name}${h.size ? ` (${sizeWords(h.size)} mm)` : ''}, and the call does not say where it sits. That is the size of the ${h.name}, never the outside size of the ${h.made}. ${holdHow(h)} Send the WHOLE call again with "holds" in it, and change the parts where they do not fit yet.`;

/** Instead of "the finished model must measure 147.6 x 71.6 x 7.8". */
export const heldSays = (h: Held3d, facts: string) =>
  `Not run yet. You make the ${h.made}; the ${h.name} only goes in it. ${h.size ? `Looked up: the ${h.name} is ${sizeWords(h.size)} mm (standing: x ${n(h.size[0])}, y ${n(h.size[1])}, z ${n(h.size[2])}).` : `NO page gave the whole size of the ${h.name}.`} That is NOT the size of the ${h.made}: choose its outside yourself, as big as it needs to be. x is the width, y the depth (front to back), z the height. ${holdHow(h)} Now write the whole make_3d_model call.\nFACTS from the pages about the ${h.name}:\n${facts.slice(0, 2500)}`;

/** Whose size is asked from the pages. */
export const heldAsked = (h: Held3d) => `the exact outside size of the ${h.name} itself (not of a ${h.made} for it)`;
