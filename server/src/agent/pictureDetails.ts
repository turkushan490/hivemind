// R148: the picture check looks at the details. The score is mostly CLIP similarity of the WHOLE picture (and tags that
// leave out the expression), so an eye squeezed shut, a pink eye where the references have a white one, or broken teeth
// cost next to nothing: a Nidoking with a shut eye scored 91%. Here the key features the references agree on (eyes,
// teeth, horns, tail, claws, main colour, limbs) are read once per subject, and every new picture is asked short,
// separate questions about them — on a crop of the head at a higher resolution — and the answers are judged by code,
// never by "is this good?". Pure apart from the `ask` callback (the vision model), so it is easy to test.
import { deflateSync, inflateSync } from 'node:zlib';
import type { PictureCheckResult } from '../services/pictureCheck.js';

export type Img = { data: Buffer; ext: string };

/** What the references agree on. Only these are ever asked of a new picture. */
export interface RefLook {
  eyesOpen?: true;
  /** The coloured ring of the eye. */
  iris?: string;
  /** The white of the eye. */
  sclera?: string;
  /** What shows in the mouth ("fangs", "two fangs from the lower jaw"). */
  teeth?: string;
  horns?: number;
  ears?: true;
  tail?: true;
  claws?: true;
  /** The main body colour. */
  colour?: string;
  arms?: number;
  legs?: number;
}

/** The vision model's answer to one picture: free JSON, read by the functions below. */
export type Answers = Record<string, unknown>;

// ---------------------------------------------------------------------------------------------------------------
// Colours
// ---------------------------------------------------------------------------------------------------------------

const BASE = ['red', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'brown', 'black', 'white', 'grey'];
const ALIAS: Record<string, string> = {
  gray: 'grey', silver: 'grey', crimson: 'red', scarlet: 'red', maroon: 'red', ruby: 'red', magenta: 'pink', rose: 'pink', salmon: 'pink',
  violet: 'purple', lavender: 'purple', lilac: 'purple', indigo: 'purple', navy: 'blue', azure: 'blue', teal: 'blue', turquoise: 'blue',
  cyan: 'blue', aqua: 'blue', lime: 'green', olive: 'green', gold: 'yellow', golden: 'yellow', amber: 'orange', beige: 'brown', tan: 'brown',
  cream: 'white', ivory: 'white', 'off-white': 'white',
};
/** Colours that sit so close that a vision model mixes them up: never "clearly wrong", only "not sure". */
const NEAR = [['red', 'orange'], ['red', 'pink'], ['orange', 'yellow'], ['orange', 'brown'], ['blue', 'purple'], ['purple', 'pink'], ['white', 'grey'], ['grey', 'black'], ['brown', 'black']];

/** The first colour word of a text, folded to a base colour ("crimson" → "red"); undefined when there is none. */
export function colourOf(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  for (const w of v.toLowerCase().match(/[a-z-]+/g) ?? []) {
    if (BASE.includes(w)) return w;
    if (ALIAS[w]) return ALIAS[w];
  }
  return undefined;
}
const near = (a: string, b: string) => NEAR.some(([x, y]) => (x === a && y === b) || (x === b && y === a));

// ---------------------------------------------------------------------------------------------------------------
// What the references agree on
// ---------------------------------------------------------------------------------------------------------------

/** The look from the references' tags and captions: a feature counts when at least 60% of them have it. */
export function lookFromTags(refs: PictureCheckResult[]): RefLook {
  const usable = refs.filter((r) => r.tags && Object.keys(r.tags).length);
  const n = usable.length;
  if (n < 2) return {};
  const share = (has: (r: PictureCheckResult) => boolean) => usable.filter(has).length / n;
  const tag = (r: PictureCheckResult, rx: RegExp) => Object.keys(r.tags ?? {}).some((t) => rx.test(t));
  const look: RefLook = {};
  // Open eyes have no tag of their own: almost none of the references has them closed (and there are enough of them).
  const shut = share((r) => tag(r, /^(?:closed_eyes|one_eye_closed|half-closed_eyes|sleeping)$/) || /\b(?:eyes? (?:are )?closed|closed eyes|asleep|sleeping)\b/i.test(r.caption ?? ''));
  if (n >= 3 && shut <= 0.2) look.eyesOpen = true;
  const best = (rx: RegExp): string | undefined => {
    const count = new Map<string, number>();
    for (const r of usable) {
      const seen = new Set<string>();
      for (const t of Object.keys(r.tags ?? {})) {
        const m = t.match(rx);
        const c = m && colourOf(m[1]);
        if (c) seen.add(c);
      }
      for (const c of seen) count.set(c, (count.get(c) ?? 0) + 1);
    }
    const top = [...count.entries()].sort((a, b) => b[1] - a[1])[0];
    return top && top[1] / n >= 0.6 ? top[0] : undefined;
  };
  const iris = best(/^([a-z]+)_eyes$/);
  if (iris) look.iris = iris;
  const sclera = best(/^([a-z]+)_sclera$/);
  if (sclera) look.sclera = sclera;
  const colour = best(/^([a-z]+)_(?:skin|body|fur|scales)$/);
  if (colour) look.colour = colour;
  for (const t of ['fangs', 'sharp_teeth', 'teeth', 'tusks']) {
    if (share((r) => tag(r, new RegExp(`^${t}$`))) >= 0.6) {
      look.teeth = t.replace(/_/g, ' ');
      break;
    }
  }
  if (share((r) => tag(r, /^single_horn$/)) >= 0.6) look.horns = 1;
  if (share((r) => tag(r, /^tail$/)) >= 0.6) look.tail = true;
  if (share((r) => tag(r, /^claws$/)) >= 0.6) look.claws = true;
  return look;
}

/** One look by the vision model at the references (once per subject): only what is the SAME in all of them. */
export function refLookPrompt(subject: string): string {
  return `These pictures all show ${subject || 'the same character'}. Answer ONLY with JSON about what is the SAME in all of them. Write "unsure" when they differ or you cannot see it clearly.
{"eyes_open":"yes|no|unsure","iris":"one colour word|unsure","sclera":"colour of the white part of the eye|unsure","teeth":"a few words, e.g. two fangs from the lower jaw|none|unsure","horns":number|"unsure","ears":"yes|no|unsure","tail":"yes|no|unsure","claws":"yes|no|unsure","main_colour":"one colour word|unsure","arms":number|"unsure","legs":number|"unsure","face_box":[x1,y1,x2,y2]}
"face_box": the head of ${subject || 'the character'} in the FIRST picture, as 0-1000 coordinates of its width and height.`;
}

/** Yes/no answers: 'yes' | 'no' | 'hidden' | 'unsure' (undefined: not answered). */
export function yesNo(v: unknown): 'yes' | 'no' | 'hidden' | 'unsure' | undefined {
  if (v === true) return 'yes';
  if (v === false) return 'no';
  if (typeof v !== 'string') return undefined;
  const t = v.trim().toLowerCase();
  if (/^(?:not visible|hidden|cannot see|can'?t see|not shown|out of view)/.test(t)) return 'hidden';
  if (/^(?:yes|true|open|present|same)\b/.test(t)) return 'yes';
  if (/^(?:no|false|closed|none|absent)\b/.test(t)) return 'no';
  return 'unsure';
}
const count = (v: unknown): number | undefined => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\s*\d+\s*$/.test(v) ? Number(v) : NaN;
  return Number.isInteger(n) && n >= 0 && n <= 12 ? n : undefined;
};

/** The JSON object in a model's answer (thinking stripped); undefined when there is none. */
export function jsonOf(raw: string | undefined): Answers | undefined {
  const m = (raw ?? '').replace(/<think>[\s\S]*?<\/think>/g, '').match(/\{[\s\S]*\}/);
  if (!m) return undefined;
  try {
    const j = JSON.parse(m[0]) as unknown;
    return j && typeof j === 'object' && !Array.isArray(j) ? (j as Answers) : undefined;
  } catch {
    return undefined;
  }
}

/** The vision model's look at the references as a RefLook. */
export function lookFromAnswers(a: Answers): RefLook {
  const look: RefLook = {};
  if (yesNo(a.eyes_open) === 'yes') look.eyesOpen = true;
  const iris = colourOf(a.iris);
  if (iris) look.iris = iris;
  const sclera = colourOf(a.sclera);
  if (sclera) look.sclera = sclera;
  if (typeof a.teeth === 'string' && a.teeth.trim() && !/^(?:none|no|unsure|not visible)/i.test(a.teeth.trim())) look.teeth = a.teeth.trim().slice(0, 60);
  const horns = count(a.horns);
  if (horns) look.horns = horns;
  if (yesNo(a.ears) === 'yes') look.ears = true;
  if (yesNo(a.tail) === 'yes') look.tail = true;
  if (yesNo(a.claws) === 'yes') look.claws = true;
  const colour = colourOf(a.main_colour);
  if (colour) look.colour = colour;
  const arms = count(a.arms);
  if (arms) look.arms = arms;
  const legs = count(a.legs);
  if (legs) look.legs = legs;
  return look;
}

/**
 * The look both sources agree on: what only one of them says counts, what they say differently is dropped (never
 * demand a detail the references do not agree on). The tags' eye colour is the iris; the vision model may name both.
 */
export function mergeLook(tags: RefLook, vision: RefLook | undefined): RefLook {
  if (!vision) return { ...tags };
  const out: RefLook = {};
  const keys = new Set([...Object.keys(tags), ...Object.keys(vision)]) as Set<keyof RefLook>;
  for (const k of keys) {
    const a = tags[k];
    const b = vision[k];
    if (a === undefined) (out as Record<string, unknown>)[k] = b;
    else if (b === undefined) (out as Record<string, unknown>)[k] = a;
    else if (k === 'teeth') out.teeth = String(a);
    else if (a === b) (out as Record<string, unknown>)[k] = a;
  }
  return out;
}

/** The references agree on at least one feature worth asking about. */
export const hasLook = (l: RefLook | undefined) => !!l && Object.keys(l).length > 0;

/** The look in a few words, for the notes ("eyes open, iris red, sclera white, fangs, 1 horn, tail"). */
export function lookText(l: RefLook): string {
  return [
    l.eyesOpen && 'eyes open',
    l.iris && `iris ${l.iris}`,
    l.sclera && `sclera ${l.sclera}`,
    l.teeth,
    l.horns && `${l.horns} horn${l.horns > 1 ? 's' : ''}`,
    l.ears && 'ears',
    l.tail && 'tail',
    l.claws && 'claws',
    l.colour && `${l.colour} body`,
    l.arms && `${l.arms} arms`,
    l.legs && `${l.legs} legs`,
  ]
    .filter(Boolean)
    .join(', ');
}

// ---------------------------------------------------------------------------------------------------------------
// The questions about a new picture
// ---------------------------------------------------------------------------------------------------------------

/** The first question, about the WHOLE picture: where the head is, whether it is cut off, the body's parts. */
export function fullPrompt(look: RefLook, subject: string): string {
  const who = subject || 'the main character';
  const keys = [`"face_box":[x1,y1,x2,y2]`, `"face_cut_off":"no|left|right|top|bottom|unsure"`];
  const lines = [`face_box: the head of ${who}, as 0-1000 coordinates of the picture's width and height.`, `face_cut_off: is part of the head outside the picture's edge? Name the edge, else "no".`];
  if (look.tail) keys.push(`"tail":"yes|no|not visible|unsure"`), lines.push('tail: does it have a tail?');
  if (look.claws) keys.push(`"claws":"yes|no|not visible|unsure"`), lines.push('claws: does it have claws?');
  if (look.arms) keys.push(`"arms":number|"unsure"`), lines.push('arms: how many arms does it have?');
  if (look.legs) keys.push(`"legs":number|"unsure"`), lines.push('legs: how many legs does it have?');
  if (look.colour) keys.push(`"main_colour":"one colour word|unsure"`), lines.push('main_colour: the main colour of its body.');
  return `Look at this picture of ${who}. Answer each question on its own, by looking — never guess from what it should be. Answer ONLY with JSON:\n{${keys.join(',')}}\n${lines.join('\n')}`;
}

/** The second question, about the HEAD (the crop): the eyes, the mouth, horns and ears — compared with the reference head. */
export function headPrompt(look: RefLook, subject: string, withRef: boolean): string {
  const who = subject || 'the character';
  const keys = [`"eyes_open":"yes|no|unsure"`];
  const lines = ['eyes_open: are the eyes open?'];
  if (look.iris) keys.push(`"iris":"one colour word|unsure"`), lines.push('iris: the colour of the coloured ring of the eye.');
  if (look.sclera) keys.push(`"sclera":"one colour word|unsure"`), lines.push('sclera: the colour of the part of the eye around the iris (usually white).');
  if (look.teeth) keys.push(`"teeth_match":"same|different|not visible|unsure"`), lines.push(`teeth_match: do the teeth look like ${withRef ? "the REFERENCE's" : 'this'} (${look.teeth})?`);
  keys.push(`"teeth_or_jaw_broken":"yes|no|unsure"`);
  lines.push('teeth_or_jaw_broken: are teeth or the jaw malformed (merged, melted, extra rows, a broken jaw)?');
  if (look.horns) keys.push(`"horns":number|"unsure"`), lines.push('horns: how many horns?');
  if (look.ears) keys.push(`"ears":"yes|no|not visible|unsure"`), lines.push('ears: does it have ears?');
  const intro = withRef ? `The FIRST image is the head of ${who} in a REFERENCE picture. The SECOND image is the head in a NEW picture. Answer about the NEW head.` : `This is the head of ${who} in a NEW picture.`;
  return `${intro} Answer each question on its own, by looking closely — never guess from what it should be. Answer ONLY with JSON:\n{${keys.join(',')}}\n${lines.join('\n')}`;
}

// ---------------------------------------------------------------------------------------------------------------
// Judging the answers (code, never the model)
// ---------------------------------------------------------------------------------------------------------------

export interface DetailItem {
  /** The part in the line under the picture ("eyes", "teeth", "tail"). */
  part: string;
  state: 'ok' | 'wrong' | 'unsure';
  /** The fact for the fix ("eyes closed, should be open"); for the line the short form. */
  fact?: string;
  short?: string;
  /** A wrong or unsure answer here makes the picture wrong / not sure (eyes, teeth, face, extra limbs). */
  hard: boolean;
}

export type DetailReport =
  | { checked: true; items: DetailItem[]; wrong: string[]; unsure: string[]; soft: string[]; line: string }
  | { checked: false; why: string; line: string };

/** The user asked for what closes the eyes (a sleeping Snorlax, a wink). */
const ASKED_SHUT = /\b(?:sleep\w*|asleep|nap\w*|doz\w*|clos\w* eyes?|eyes? clos\w*|shut eyes?|eyes? shut|wink\w*|blink\w*|slaap\w*|slapen\w*|ogen dicht|dicht\w* ogen)\b/i;
/** The user asked for a crop that may cut the head (a close-up, part of it out of frame). */
const ASKED_CROP = /\b(?:extreme close-?up|crop\w*|out of (?:the )?frame|partial(?:ly)?|peek\w*|edge of the (?:picture|frame))\b/i;

/** "face_box" as fractions 0..1 (0-1000 coordinates, pixels of a w×h picture, or fractions); undefined when not usable. */
export function boxOf(v: unknown, size?: { w: number; h: number }): [number, number, number, number] | undefined {
  if (!Array.isArray(v) || v.length !== 4 || !v.every((x) => typeof x === 'number' && Number.isFinite(x))) return undefined;
  let [x1, y1, x2, y2] = v as number[];
  const top = Math.max(x1, y1, x2, y2);
  const div = top <= 1 ? [1, 1] : top <= 1000 ? [1000, 1000] : size ? [size.w, size.h] : undefined;
  if (!div) return undefined;
  [x1, x2] = [x1 / div[0], x2 / div[0]];
  [y1, y2] = [y1 / div[1], y2 / div[1]];
  const c = (x: number) => Math.max(0, Math.min(1, x));
  const b: [number, number, number, number] = [c(Math.min(x1, x2)), c(Math.min(y1, y2)), c(Math.max(x1, x2)), c(Math.max(y1, y2))];
  const area = (b[2] - b[0]) * (b[3] - b[1]);
  return area >= 0.002 ? b : undefined;
}

/** The edge a head box touches ("left"), for a cut-off the tagger saw but the box must say where. */
const edgeOf = (b: [number, number, number, number] | undefined) =>
  !b ? undefined : b[0] <= 0.01 ? 'left' : b[2] >= 0.99 ? 'right' : b[1] <= 0.01 ? 'top' : b[3] >= 0.99 ? 'bottom' : undefined;

/**
 * The answers judged against the references' look. Only features the references agree on are judged; what the user
 * asked for wins (a sleeping character has closed eyes, a crop may cut the head). `head` undefined: the head question
 * got no answer — those parts are "not checked", never a pass or a fail.
 */
export function judgeDetails(look: RefLook, full: Answers | undefined, head: Answers | undefined, o: { asked?: string; tags?: Record<string, number> } = {}): DetailReport {
  if (!full && !head) return { checked: false, why: 'the vision model gave no answer', line: 'details not checked (the vision model gave no answer)' };
  const asked = o.asked ?? '';
  const items: DetailItem[] = [];
  const push = (it: DetailItem) => items.push(it);
  // The face: cut off at an edge (the vision model, or the tagger's "head out of frame").
  if (full && !ASKED_CROP.test(asked)) {
    const box = boxOf(full.face_box);
    const said = typeof full.face_cut_off === 'string' ? full.face_cut_off.trim().toLowerCase() : undefined;
    const side = said?.match(/\b(left|right|top|bottom)\b/)?.[1];
    const tagged = Object.entries(o.tags ?? {}).some(([t, s]) => /^(?:head_out_of_frame|face_out_of_frame|eyes_out_of_frame)$/.test(t) && s >= 0.5);
    if (side || tagged) {
      const where = side ?? edgeOf(box);
      push({ part: 'face', state: 'wrong', hard: true, fact: `face cut off${where ? ` on the ${where}` : ' at the edge'}`, short: `cut off${where ? ` on the ${where}` : ''}` });
    } else if (said === undefined || yesNo(said) === 'unsure') push({ part: 'face', state: 'unsure', hard: true, short: 'not sure if it is all in the picture' });
  }
  // The eyes: open, then the iris and the white of the eye. A colour the user asked for wins over the references'.
  if (head) {
    const shutAsked = ASKED_SHUT.test(asked);
    const open = yesNo(head.eyes_open);
    const eyes: DetailItem[] = [];
    if (look.eyesOpen && !shutAsked) {
      if (open === 'no') eyes.push({ part: 'eyes', state: 'wrong', hard: true, fact: 'eyes closed, should be open', short: 'closed, should be open' });
      else if (open !== 'yes') eyes.push({ part: 'eyes', state: 'unsure', hard: true, short: 'not sure if open' });
      else eyes.push({ part: 'eyes', state: 'ok', hard: true });
    }
    if (open !== 'no') {
      const askedIris = [...asked.matchAll(/\b([a-z-]+)[ _-]eyes?\b/gi)].map((m) => colourOf(m[1])).find(Boolean);
      const want = askedIris ?? look.iris;
      const colourItem = (key: 'iris' | 'sclera', want: string | undefined, fact: (got: string, want: string) => string, short: (got: string, want: string) => string) => {
        if (!want) return;
        const got = colourOf(head[key]);
        if (!got) eyes.push({ part: 'eyes', state: 'unsure', hard: true, short: `${key === 'iris' ? 'eye colour' : 'eye white'} not sure` });
        else if (got === want) eyes.push({ part: 'eyes', state: 'ok', hard: true });
        else if (near(got, want)) eyes.push({ part: 'eyes', state: 'unsure', hard: true, short: `${got} or ${want}? not sure` });
        else eyes.push({ part: 'eyes', state: 'wrong', hard: true, fact: fact(got, want), short: short(got, want) });
      };
      colourItem('iris', want, (g, w) => `iris ${g}, should be ${w}`, (g, w) => `iris ${g}, should be ${w}`);
      colourItem('sclera', look.sclera, (g, w) => `eye ${g}, should be ${w} (sclera)`, (g, w) => `${g}, should be ${w}`);
    }
    items.push(...eyes);
    // The mouth: like the references, and never broken.
    const broken = yesNo(head.teeth_or_jaw_broken);
    if (broken === 'yes') push({ part: 'teeth', state: 'wrong', hard: true, fact: 'teeth or jaw malformed', short: 'teeth or jaw malformed' });
    if (look.teeth) {
      const m = typeof head.teeth_match === 'string' ? head.teeth_match.trim().toLowerCase() : undefined;
      if (/^different/.test(m ?? '')) push({ part: 'teeth', state: 'wrong', hard: true, fact: `teeth do not match the references (should be: ${look.teeth})`, short: `should be ${look.teeth}` });
      else if (/^same/.test(m ?? '') && broken !== 'yes') push({ part: 'teeth', state: 'ok', hard: true });
      else if (!/^not visible|^hidden/.test(m ?? '') && broken !== 'yes') push({ part: 'teeth', state: 'unsure', hard: true, short: 'not sure' });
    }
    if (look.horns) {
      const n = count(head.horns);
      if (n === undefined) push({ part: 'horns', state: 'unsure', hard: false });
      else if (n !== look.horns) push({ part: 'horns', state: 'wrong', hard: false, fact: `${n} horn${n === 1 ? '' : 's'}, should be ${look.horns}`, short: `${n}, should be ${look.horns}` });
      else push({ part: 'horns', state: 'ok', hard: false });
    }
    if (look.ears) part(items, 'ears', yesNo(head.ears));
  }
  if (full) {
    if (look.tail) part(items, 'tail', yesNo(full.tail));
    if (look.claws) part(items, 'claws', yesNo(full.claws));
    for (const limb of ['arms', 'legs'] as const) {
      const want = look[limb];
      const n = count(full[limb]);
      if (!want || n === undefined) continue;
      // More than the references: an extra limb (wrong). Fewer: hidden by the pose, nothing to say.
      if (n > want) push({ part: limb, state: 'wrong', hard: true, fact: `extra limb: ${n} ${limb}, should be ${want}`, short: `${n}, should be ${want}` });
      else if (n === want) push({ part: limb, state: 'ok', hard: true });
    }
    if (look.colour) {
      const got = colourOf(full.main_colour);
      if (got && got !== look.colour && !near(got, look.colour)) push({ part: 'colour', state: 'wrong', hard: false, fact: `main colour ${got}, should be ${look.colour}`, short: `${got}, should be ${look.colour}` });
      else if (got === look.colour) push({ part: 'colour', state: 'ok', hard: false });
    }
  }
  const wrong = items.filter((i) => i.state === 'wrong' && i.hard).map((i) => i.fact!);
  const unsure = [...new Set(items.filter((i) => i.state === 'unsure' && i.hard).map((i) => i.part))];
  const soft = items.filter((i) => i.state === 'wrong' && !i.hard).map((i) => i.fact!);
  const notAsked = !head ? ' · eyes, teeth not checked (no answer)' : '';
  return { checked: true, items, wrong, unsure, soft, line: `details: ${lineOf(items) || 'nothing to compare'}${notAsked}` };
}

/** A body part the references have: "no" → missing (a small detail, R53: never wrong by itself). */
function part(items: DetailItem[], name: string, a: ReturnType<typeof yesNo>) {
  if (a === 'no') items.push({ part: name, state: 'wrong', hard: false, fact: `missing "${name}"`, short: 'missing' });
  else if (a === 'yes') items.push({ part: name, state: 'ok', hard: false });
  else if (a === 'unsure') items.push({ part: name, state: 'unsure', hard: false });
}

/** "eyes ✕ pink, should be white · teeth ✓ · tail ✓": one mark per part, the worst answer of the part wins. */
export function lineOf(items: DetailItem[]): string {
  const parts: string[] = [];
  for (const name of [...new Set(items.map((i) => i.part))]) {
    const of = items.filter((i) => i.part === name);
    const bad = of.find((i) => i.state === 'wrong');
    const unsure = of.find((i) => i.state === 'unsure');
    parts.push(bad ? `${name} ✕ ${bad.short ?? ''}`.trim() : unsure ? `${name} ? ${unsure.short ?? 'not sure'}`.trim() : `${name} ✓`);
  }
  return parts.join(' · ');
}

/** A problem line written by this check (so the line under the picture does not say it twice). */
export const isDetailFact = (p: string) =>
  /^(?:eyes closed, should be open|iris \w+, should be \w+|eye \w+, should be \w+ \(sclera\)|face cut off\b|teeth or jaw malformed|teeth do not match the references|extra limb: |\d+ horns?, should be \d+|main colour \w+, should be \w+|not sure: )/.test(p);

/**
 * The verdict with the details: a clearly wrong key feature makes it WRONG whatever the score is, and the shown
 * score goes under the pass bar; a key feature the model is not sure about makes it "not sure" (never a pass with
 * 91%). Small parts (a tail, claws) only show in the line and — when the picture is wrong anyway — go to the fix.
 */
export function withDetails<V extends { ok?: boolean; score?: number; problems: string[] }>(v: V, r: DetailReport, pass: number): V & { details: string; unsure?: true } {
  const cap = (s: number | undefined) => (s === undefined ? s : Math.min(s, pass - 1));
  if (!r.checked) return { ...v, details: r.line };
  if (v.ok === false) return { ...v, problems: [...new Set([...r.wrong, ...v.problems, ...r.soft])], details: r.line };
  if (r.wrong.length) {
    const { ok: _ok, ...rest } = v;
    return { ...(rest as V), ok: false, ...(v.score !== undefined && { score: cap(v.score) }), problems: [...new Set([...r.wrong, ...r.soft, ...v.problems.filter((p) => !/^passed in doubt/.test(p))])], details: r.line };
  }
  if (r.unsure.length) {
    const { ok: _ok, ...rest } = v;
    return { ...(rest as V), ...(v.score !== undefined && { score: cap(v.score) }), problems: [...new Set([...v.problems, `not sure: ${r.unsure.join(', ')} (the vision model could not tell)`])], details: r.line, unsure: true };
  }
  return { ...v, details: r.line };
}

// ---------------------------------------------------------------------------------------------------------------
// Running it: one look at the references per subject, two short questions per picture
// ---------------------------------------------------------------------------------------------------------------

/** Asks the vision model (one prompt, these images); '' when it gave nothing. */
export type DetailAsk = (prompt: string, images: Img[], maxTokens: number) => Promise<string>;

/** The references' look per subject (owner + subject), with the reference head crop: read once. */
const LOOKS = new Map<string, { look: RefLook; refHead?: Img }>();
export const knownLook = (key: string) => LOOKS.get(key);
export const forgetLooks = () => LOOKS.clear();

/** The references' look: the tags' and the vision model's (once per subject, kept). */
export async function referenceLook(key: string, subject: string, refs: Img[], fromTags: RefLook, ask: DetailAsk): Promise<{ look: RefLook; refHead?: Img }> {
  const known = LOOKS.get(key);
  if (known) return known;
  if (!refs.length) return { look: fromTags };
  const a = jsonOf(await ask(refLookPrompt(subject), refs.slice(0, 2), 700).catch(() => ''));
  // No answer: the tags alone for now, and the vision model is asked again next time (nothing kept).
  if (!a) return { look: fromTags };
  const look = mergeLook(fromTags, lookFromAnswers(a));
  const size = pngSize(refs[0].data);
  const box = boxOf(a.face_box, size);
  const refHead = box ? cropPng(refs[0], box) : undefined;
  const got = { look, ...(refHead && { refHead }) };
  LOOKS.set(key, got);
  return got;
}

/** The details of one new picture: the whole picture first (head box, cut-off, body), then the head crop. */
export async function pictureDetails(pic: Img, look: RefLook, subject: string, refHead: Img | undefined, ask: DetailAsk, o: { asked?: string; tags?: Record<string, number> } = {}): Promise<DetailReport> {
  const full = jsonOf(await ask(fullPrompt(look, subject), [pic], 500).catch(() => ''));
  const box = full ? boxOf(full.face_box, pngSize(pic.data)) : undefined;
  // The head at a higher resolution; without a box (or a picture that is no PNG) the whole picture is asked about.
  const headImg = (box && cropPng(pic, box)) || pic;
  const head = jsonOf(await ask(headPrompt(look, subject, !!refHead), refHead ? [refHead, headImg] : [headImg], 500).catch(() => ''));
  return judgeDetails(look, full, head, o);
}

// ---------------------------------------------------------------------------------------------------------------
// A small PNG reader/writer: the head is cut out without an image library (8-bit, not interlaced — what ComfyUI and
// most sites write). Anything else: undefined, and the whole picture is used.
// ---------------------------------------------------------------------------------------------------------------

const SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

/** Width and height of a PNG (undefined for anything else). */
export function pngSize(b: Buffer): { w: number; h: number } | undefined {
  if (b.length < 24 || !b.subarray(0, 8).equals(SIG) || b.toString('latin1', 12, 16) !== 'IHDR') return undefined;
  return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
}

/** The pixels of a PNG as RGB (alpha laid on white); undefined when it is not a PNG this reader knows. */
export function decodePng(b: Buffer): { w: number; h: number; rgb: Buffer } | undefined {
  const size = pngSize(b);
  if (!size) return undefined;
  const depth = b[24];
  const type = b[25];
  const interlace = b[28];
  const channels = ({ 0: 1, 2: 3, 4: 2, 6: 4 } as Record<number, number>)[type];
  if (depth !== 8 || interlace !== 0 || !channels) return undefined;
  const idat: Buffer[] = [];
  for (let at = 8; at + 8 <= b.length; ) {
    const len = b.readUInt32BE(at);
    const kind = b.toString('latin1', at + 4, at + 8);
    if (kind === 'IDAT') idat.push(b.subarray(at + 8, at + 8 + len));
    if (kind === 'IEND') break;
    at += 12 + len;
  }
  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(idat));
  } catch {
    return undefined;
  }
  const { w, h } = size;
  const stride = w * channels;
  if (raw.length < h * (stride + 1)) return undefined;
  const px = Buffer.alloc(h * stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const row = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? px[row + x - channels] : 0;
      const up = y ? px[row - stride + x] : 0;
      const c = y && x >= channels ? px[row - stride + x - channels] : 0;
      const v = raw[src + x];
      let p: number;
      if (f === 0) p = v;
      else if (f === 1) p = v + a;
      else if (f === 2) p = v + up;
      else if (f === 3) p = v + ((a + up) >> 1);
      else if (f === 4) {
        const q = a + up - c;
        const pa = Math.abs(q - a);
        const pb = Math.abs(q - up);
        const pc = Math.abs(q - c);
        p = v + (pa <= pb && pa <= pc ? a : pb <= pc ? up : c);
      } else return undefined;
      px[row + x] = p & 255;
    }
  }
  const rgb = Buffer.alloc(w * h * 3);
  for (let i = 0; i < w * h; i++) {
    const s = i * channels;
    const gray = channels <= 2;
    const r = px[s];
    const g = gray ? px[s] : px[s + 1];
    const bl = gray ? px[s] : px[s + 2];
    const al = channels === 4 ? px[s + 3] : channels === 2 ? px[s + 1] : 255;
    const mix = (v: number) => Math.round((v * al + 255 * (255 - al)) / 255);
    rgb[i * 3] = mix(r);
    rgb[i * 3 + 1] = mix(g);
    rgb[i * 3 + 2] = mix(bl);
  }
  return { w, h, rgb };
}

const CRC = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
const crc32 = (b: Buffer) => {
  let c = -1;
  for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
};
const chunk = (kind: string, data: Buffer) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(kind, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
};

/** RGB pixels as a PNG. */
export function encodePng(w: number, h: number, rgb: Buffer): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc(h * (w * 3 + 1));
  for (let y = 0; y < h; y++) rgb.copy(raw, y * (w * 3 + 1) + 1, y * w * 3, (y + 1) * w * 3);
  return Buffer.concat([SIG, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

/**
 * The head cut out with some room around it (20% of the box on each side) and made bigger (to about 768 px on its
 * long side, at most 3×), so the vision model sees the eyes and teeth in more pixels. undefined: not a PNG it reads.
 */
export function cropPng(img: Img, box: [number, number, number, number], o: { margin?: number; target?: number } = {}): Img | undefined {
  const p = decodePng(img.data);
  if (!p) return undefined;
  const m = o.margin ?? 0.2;
  const bw = box[2] - box[0];
  const bh = box[3] - box[1];
  const x0 = Math.max(0, Math.floor((box[0] - bw * m) * p.w));
  const y0 = Math.max(0, Math.floor((box[1] - bh * m) * p.h));
  const x1 = Math.min(p.w, Math.ceil((box[2] + bw * m) * p.w));
  const y1 = Math.min(p.h, Math.ceil((box[3] + bh * m) * p.h));
  const cw = x1 - x0;
  const ch = y1 - y0;
  if (cw < 8 || ch < 8) return undefined;
  const scale = Math.max(1, Math.min(3, (o.target ?? 768) / Math.max(cw, ch)));
  const ow = Math.round(cw * scale);
  const oh = Math.round(ch * scale);
  const out = Buffer.alloc(ow * oh * 3);
  for (let y = 0; y < oh; y++) {
    const sy = y0 + Math.min(ch - 1, Math.floor(y / scale));
    for (let x = 0; x < ow; x++) {
      const sx = x0 + Math.min(cw - 1, Math.floor(x / scale));
      p.rgb.copy(out, (y * ow + x) * 3, (sy * p.w + sx) * 3, (sy * p.w + sx) * 3 + 3);
    }
  }
  return { data: encodePng(ow, oh, out), ext: 'png' };
}
