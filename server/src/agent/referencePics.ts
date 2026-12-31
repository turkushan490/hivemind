// R199: the reference pictures find_references saves are SHOWN (a numbered card with ticks) and used for 3D models.
// Before, they were saved silently and only their tags reached the model: right colours, no details.
import type { ChatEvent } from '@hivemind/shared';

export interface ReferenceSet {
  subject: string;
  paths: string[];
  /** The website each came from. */
  from?: string[];
  /** R301: the numbers of the pictures the user sent. */
  own?: number[];
}

/** R301: the pictures the user sent get the next numbers: "number 7" on a card they have seen stays number 7. */
export function withOwn(set: ReferenceSet | undefined, sent: readonly string[]): ReferenceSet & { own: number[] } {
  const paths = [...(set?.paths ?? [])];
  for (const p of sent) if (!paths.includes(p)) paths.push(p);
  return { subject: set?.subject ?? 'what you sent', paths, ...(set?.from && { from: set.from }), own: sent.map((p) => paths.indexOf(p) + 1) };
}

/** R295: "picture 7" when the chat made no picture 7: number 7 on the card with the found ones the user sees. */
export function referenceAt(set: ReferenceSet | undefined, n: unknown): { n: number; path: string; subject: string } | undefined {
  const k = Number(n);
  const path = Number.isInteger(k) && k >= 1 ? set?.paths[k - 1] : undefined;
  return path ? { n: k, path, subject: set!.subject } : undefined;
}

interface Turn {
  role: string;
  text?: string;
  events?: unknown;
}

/** The numbers of a pick: the card's own button text, or a message that is nothing but the numbers ("7", "2 and 4"). */
const PIC1 = String.raw`(?:pictures?|pics?|images?|photos?|plaatjes?|foto(?:'?s)?|afbeelding(?:en)?)`;
const REF1 = String.raw`(?:references?|referenties?|voorbeeld(?:en)?)`;
const NR1 = String.raw`(?:numbers?|nummers?|nr\.?|#)\s*`;
const LIST1 = String.raw`(\d{1,2}(?:\s*(?:,|&|\+|and|en)\s*\d{1,2})*)(?![\d.]*\s*(?:mm|cm|%|x\b)|[\d]|[.,]\d)`;
/** Clear in any sentence: "the number 7 image", "image number 7", "reference 7", "the 7th picture". */
const SAID = new RegExp(String.raw`\b${NR1}${LIST1}\s+(?:${REF1}\s+)?(?:${PIC1}|${REF1})\b|\b(?:${PIC1}|${REF1})\s+${NR1}${LIST1}|\b${REF1}\s+(?:${PIC1}\s+)?${LIST1}|\b(\d{1,2})(?:st|nd|rd|th|e|ste|de)\s+(?:${REF1}\s+)?(?:${PIC1}|${REF1})\b`, 'gi');
/** "picture 7" can also be one the chat made: only next to a word of using it. */
const USED = new RegExp(String.raw`\b(?:use|using|base[ds]?|like|pick|choose|copy|take|gebruik\w*|neem|kies|zoals|basis|gebaseerd|lijkt?)\b[^.!?\n]{0,40}\b${PIC1}\s+${LIST1}`, 'gi');
const NOT_IT = /\b(?:not|never|isn'?t|wrong|bad|without|niet|geen|zonder|fout|verkeerd\w*)\b/i;
/** R301: the numbers named inside a longer message. */
function namedNumbers(text: string): number[] {
  const out: number[] = [];
  for (const s of text.split(/(?<=[.!?])\s+|\n|,\s*(?=(?:not|but|niet|maar)\b)/)) {
    if (NOT_IT.test(s)) continue;
    for (const m of [...s.matchAll(SAID), ...s.matchAll(USED)]) out.push(...(m.slice(1).find(Boolean)?.match(/\d+/g) ?? []).map(Number));
  }
  return [...new Set(out)];
}

export function pickedNumbers(text: string): number[] {
  const button = /^Use reference pictures? ([\d, ]+)\./.exec(text)?.[1];
  if (button) return button.split(',').map(Number);
  const bare = text.trim().toLowerCase().replace(/\b(?:please|use|take|pick|i|want|the|only|just|numbers?|nr|no|references?|pictures?|images?|ones?|and|graag|neem|pak|gebruik|nummers?|foto'?s?|plaatjes?|en|alleen)\b/g, ' ');
  return /^[\s\d,.&+#!]*\d[\s\d,.&+#!]*$/.test(bare) ? (bare.match(/\d+/g) ?? []).map(Number) : namedNumbers(text);
}

/** The newest reference card of the chat, and the numbers the user ticked on it (the card's own button text). */
export function referencesIn(history: readonly Turn[]): { set?: ReferenceSet; chosen: number[] } {
  let set: ReferenceSet | undefined;
  let chosen: number[] = [];
  for (const m of history) {
    if (m.role === 'assistant') {
      for (const e of (Array.isArray(m.events) ? m.events : []) as ChatEvent[]) {
        if (e.type !== 'references' || !Array.isArray(e.paths) || !e.paths.length) continue;
        set = { subject: e.subject, paths: e.paths, ...(e.from && { from: e.from }), ...(e.own?.length && { own: e.own }) };
        // The card that shows the user's own pictures keeps the numbers, so also what they picked before.
        chosen = e.own?.length ? [...e.own, ...chosen.filter((n) => !e.own!.includes(n) && n <= e.paths.length)] : [];
      }
    } else if (m.role === 'user' && set) {
      const nums = pickedNumbers(m.text ?? '');
      const valid = nums.length ? validNumbers(nums, set) : [];
      if (valid.length) chosen = valid;
    }
  }
  return { ...(set && { set }), chosen };
}

export const validNumbers = (list: unknown, set: ReferenceSet): number[] =>
  [...new Set((Array.isArray(list) ? list : [list]).map(Number))].filter((n) => Number.isInteger(n) && n >= 1 && n <= set.paths.length);

const PICS = String.raw`(?:pictures?|images?|photos?|references?|plaatjes?|foto'?s?|afbeeldingen?|voorbeelden?|referenties?)`;
const WITHOUT = new RegExp(String.raw`\b(?:without|no|skip|zonder|geen)\b(?:\s+(?:the|any|reference|online|de|die|enige))*\s+${PICS}`, 'i');
/** R207: "Do it without pictures": the found pictures are left alone too. */
export const withoutRefs = (text: string): boolean => WITHOUT.test(text);
const SHOW_FIRST = [
  new RegExp(String.raw`\b(?:show|search|find|look\s+(?:up|for)|toon|zoek|laat)\b[^.!?\n]{0,80}\b${PICS}`, 'i'),
  /\b(?:wait|until|till|first|before|(?:i|me|let me)\s+(?:can\s+|will\s+)?(?:pick|choose|select)|picked|wacht|eerst|totdat|voordat|kies|uitkies)\b/i,
];
/** R207: the user wants to see found pictures and choose before anything is built. The newest message that says something about it wins. */
export function wantsRefsFirst(asks: readonly string[]): boolean {
  for (const t of [...asks].reverse()) {
    if (WITHOUT.test(t)) return false;
    if (SHOW_FIRST.every((re) => re.test(t))) return true;
  }
  return false;
}
/** R207: "in Blender" means built in Blender: no picture maker, unless a newer message names ComfyUI. */
export function blenderOnly(asks: readonly string[]): boolean {
  for (const t of [...asks].reverse()) {
    if (/\bcomfy\s?ui\b/i.test(t)) return false;
    if (/\bblender\b/i.test(t)) return true;
  }
  return false;
}
/** R301: Blender builds; a model made straight from a picture only when the user asks for that way. The newest word counts. */
const PICTURE_WAY =
  /\b(?:comfy\s?ui|trellis|pixal\s?3d|hunyuan\s?3d)\b|\b(?:picture|image|photo|foto|plaatje|afbeelding)[\s-]*(?:to|into|naar|2)[\s-]*(?:a\s+)?3\s?d\b|\b(?:straight|directly|automatically|direct|rechtstreeks|automatisch)\s+(?:from|out\s+of|van|uit)\s+(?:\w+\s+){0,2}(?:pictures?|images?|photos?|foto'?s?|plaatjes?|afbeelding(?:en)?)\b|\b(?:from|out\s+of|van|uit)\s+(?:\w+\s+){0,2}(?:pictures?|images?|photos?|foto'?s?|plaatjes?|afbeelding(?:en)?)\s+(?:directly|automatically|instead|direct|rechtstreeks)\b/i;
export function wantsPictureWay(asks: readonly string[]): boolean {
  for (const t of [...asks].reverse()) {
    const way = t.search(PICTURE_WAY);
    const blender = t.search(/\bblender\b/i);
    if (way >= 0 && !/\b(?:no|not|without|never|geen|niet|zonder)\b[^.!?\n]{0,20}$/i.test(t.slice(0, way))) return blender < 0 || /\bcomfy\s?ui\b/i.test(t);
    if (blender >= 0) return false;
  }
  return false;
}
export type RefGate = 'find' | 'pick' | undefined;
/** What still has to happen before a build: find and show pictures, or let the user pick (a card shown in an earlier turn was answered). */
export const refGate = (o: { wanted: boolean; shownBefore: boolean; shownNow: boolean; tried: boolean }): RefGate =>
  !o.wanted ? undefined : o.shownNow ? 'pick' : o.shownBefore || o.tried ? undefined : 'find';
export const GATE_TEXT = {
  find: 'NOT DONE: the user wants to see reference pictures and choose before anything is built, and no picture is on their screen yet (search_web and fetch_page show them nothing). Call find_references with the name of the subject now.',
  pick: 'NOT BUILT: the pictures are on the user\'s screen and they have not chosen yet. Do not build and do not make pictures. End your answer now with one short question: which numbers are right?',
} as const;
export const PICK_BUTTONS = ['Pick the best ones for me', 'Find other pictures', 'Do it without pictures'];

/**
 * R207: the user answers a question of a 3D request that has not been built yet ("Use reference pictures 1, 3.", a
 * button, "yes, go ahead", "2 and 4"): still a 3D turn, though the words do not say 3D.
 */
export function answers3dAsk(history: readonly Turn[], text: string, asks: (t: string) => boolean, asked: boolean): boolean {
  const last = [...history].reverse().find((m) => m.role === 'assistant');
  const card = (Array.isArray(last?.events) ? (last.events as ChatEvent[]) : []).some((e) => e.type === 'references');
  if (!last || (!card && !asked)) return false;
  if (!/^Use reference pictures? [\d, ]+\./.test(text) && text.trim().length > 200) return false;
  // Back over the short answers to the request itself; one that is not about 3D ends it.
  const users = history.filter((m) => m.role === 'user').map((m) => m.text ?? '').reverse().slice(0, 5);
  for (const u of users) {
    if (asks(u)) return true;
    if (u.trim().length > 200) return false;
  }
  return false;
}

/** What the AI is told right after the pictures were found. */
export const SHOWN_NOTE = (n: number, for3d: boolean) =>
  `\nTHE USER SEES these ${n} pictures now as a card, numbered 1-${n}, with ticks for the right ones.${
    for3d
      ? ' This is for a 3D model, which copies the references: when the user asked for pictures or references first, or did not say to go on without asking, STOP here: end your answer with one short question which numbers are right. Build after their answer.'
      : ' When the user asked to see or choose references, stop here and ask which numbers are right.'
  }`;

/** For the system prompt of a 3D turn: the references that exist and how to use them. */
export function referencesNote(set: ReferenceSet | undefined, chosen: readonly number[], pictureWay: boolean): string {
  if (!set) return '';
  return `\nREFERENCE PICTURES IN THIS CHAT: ${set.paths.length} of ${set.subject.slice(0, 80)}, numbered 1-${set.paths.length} on the card the user sees.${
    set.own?.length ? ` THE USER SENT ${set.own.map((n) => `picture ${n}`).join(', ')} THEMSELVES: those come first; the model must look like them. Never draw or look for other pictures instead, and say in your answer what you used (their pictures by number, their file by name).` : ''
  }${
    chosen.length
      ? `\nThe user ticked: ${chosen.join(', ')}. THE USER PICKED ${chosen.map((n) => `reference ${n} (${set.paths[n - 1]})`).join(', ')}. That is settled for this whole chat, also for later changes and versions ("add more details"), until they pick other ones: every version must look like THAT picture: the same character or thing, the same shape, colours and style. Never go over to another picture and never make up one of your own. look_at with the path shows it to you.`
      : ' The user may name the right ones in their message.'
  } They are the example for the 3D model: make_3d_model takes them as "references": [numbers]${
    pictureWay ? '; make_3d_from_picture takes ONE as "reference": number (with figure: true for a character: its sides are made from it). A character or animal that must look like its references: make_3d_from_picture, unless the user wants it built in Blender by hand' : ''
  }.`;
}

/** What the vision model lists from the references before anything is built. */
export const DETAILS_QUESTION = (subject: string) =>
  `These pictures all show: "${subject.slice(0, 200)}". Someone will build it as a 3D model and forgets details. First write one line "VIEWS:" with the side every picture shows it from, in order, each one of: front, back, left, right, angle. Then list every visible feature that makes it recognisable, most important first, at most 14 lines, each starting with "- " and with six fields divided by "|":
- part | how many on the whole figure | where it sits | how long or high it is, as a share of the whole height (0.30) | colour | shape
Example: - ears | 2 | on top of the head, pointing out | 0.12 | brown | round, flat
Always give the proportions first: head, body, legs, arms and tail (when it has one). Then the small parts: horns, ears, spikes, plates, claws, teeth, eyes, belly pattern, clothing, markings. Count both sides. Only what you can see in the pictures. No intro.`;

/** R319: the side each reference shows, as the viewer said it: the model is drawn from the same one. */
export const viewsOf = (said: string): string[] =>
  (/^[\s*#-]*VIEWS?\b[\s*:]*([^\n]*)/im.exec(said)?.[1] ?? '').toLowerCase().match(/\b(?:front|back|left|right|angle)\b/g)?.slice(0, 4) ?? [];

export const detailLines = (said: string): string[] =>
  said
    .replace(/<think>[\s\S]*?<\/think>/g, '')
    .split('\n')
    .map((l) => /^\s*(?:[-*•]|\d+[.)])\s+(.{3,})$/.exec(l)?.[1]?.trim().slice(0, 180))
    .filter((x): x is string => !!x)
    .slice(0, 14);

/** The look at a figure next to a reference: which details are missing. */
export const detailQuestion = (want: string, parts: readonly string[], details: readonly string[]) =>
  `Picture 1 is a 3D model from the front, picture 2 the same model from a three-quarter angle. Picture 3 is a reference picture of what it must be: "${want.slice(0, 300)}". The pose may differ. Go through the features of the reference${
    details.length ? `:\n${details.map((d) => `- ${d}`).join('\n')}\n` : ' '
  }and name every one that is missing, far too plain or in the wrong place on the model. Start with "yes" only when all of them are clearly there. Otherwise at most 8 lines, the most important first, each starting with "- ", naming the part${parts.length ? ` (parts of the model: ${parts.join(', ').slice(0, 400)})` : ''} and what to add or change. Do not judge the background or the render style.`;
