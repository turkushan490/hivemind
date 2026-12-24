// R167: the picture part of the chat always lets the AI answer, like the 3D part since R165 (talk3d.ts). Code collects
// the facts (which pictures exist, which are good or wrong and why, how many are missing) and puts them right before the
// user's newest message; the AI reads the whole message, decides and writes the answer. Code then checks the text: a
// wrong number, a verdict the check never gave or an empty answer goes back to the AI once, with the facts.
import type { PictureVerdict } from './chatAgent.js';

const NUM = String.raw`(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|een|twee|drie|vier|vijf|zes|zeven|acht|negen|tien)`;
const WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, een: 1, twee: 2, drie: 3, vier: 4, vijf: 5, zes: 6, zeven: 7, acht: 8, negen: 9, tien: 10 };
const toNum = (s: string) => WORDS[s.toLowerCase()] ?? Number(s);

// ---- A message with two wishes ----------------------------------------------------------------------

/** Where a second wish starts: "… and also add …", "…, plus one of a cat", "… en maak er nog een". */
const NEXT = /(?:[,;.!?\n]\s*|\s+)(?:(?:and|also|plus|then|but|en|ook|dan|maar|daarnaast|&|\+)\b[\s,]*)+|[;.!?\n]\s*(?=\S)/gi;
const MAKES = /^(?:(?:please|also|then|ook|nog|even|can you|could you|kun je|i want|i need|ik wil|give me|geef me)\s+)*(?:add|make|draw|create|generate|render|do|put in|maak|teken|voeg|genereer|another|an? extra|an? (?:new|second|third|fourth|fifth|sixth)|the (?:second|third|fourth|fifth) one|nog (?:een|1|\d)|(?:one|two|three|four|five|\d{1,2}) (?:more |extra |other )?(?:of|with|pictures?|images?)|een extra)\b/i;
/** "make it blue", "add a hat to him": a change of the same pictures, not one more. */
const SAME_ONE = /\b(?:make|do|draw|render|maak|teken)\s+(?:it|them|him|her|that|those|these|the|hem|haar|ze|het|die|dat|de)\b(?!\s+(?:second|third|fourth|fifth|next|other|last)\b)|\b(?:to|on|onto|aan|op) (?:it|them|him|her|all|each|every|the (?:picture|image)s?|hem|haar|ze)\b/i;
const NOT_PICTURE = /\b(?:list|site|website|page|project|zip|folder|story|poem|text|title|joke|lijst|verhaal|tekst)\b/i;

export interface SecondWish {
  /** The message up to its second wish. */
  main: string;
  /** The rest ('' when there is one wish). */
  rest: string;
  /** How many MORE pictures the rest may ask for (an upper limit for code; the AI decides what is meant). */
  extra: number;
  /** The rest asks for work (tools), not only for words ("… and tell me why"). */
  work: boolean;
}

/** "make it pixel art and also add a third one of a cat" → "make it pixel art" + 1 more picture. */
export function secondWish(text: string): SecondWish {
  const t = String(text ?? '').trim();
  let first = -1;
  let extra = 0;
  let work = false;
  const cuts = [...t.matchAll(NEXT)].filter((m) => m.index! > 0 && m.index! + m[0].length < t.length);
  cuts.forEach((m, i) => {
    const from = m.index! + m[0].length;
    const part = t.slice(from, cuts[i + 1]?.index ?? t.length).trim();
    // "blue and white", "picture 3 and 5", "please": no wish of its own.
    if ((part.match(/\p{L}{2,}/gu) ?? []).length < 2) return;
    const more = MAKES.test(part) && !SAME_ONE.test(part) && !NOT_PICTURE.test(part);
    const words = /^(?:please |also |then |ook |dan )*(?:tell|explain|say|what|why|how|which|when|where|who|is|are|does|did|vertel|leg|zeg|wat|waarom|hoe|welke|wanneer|waar|wie)\b/i.test(part);
    const does = /^(?:please |also |then |ook |dan )*(?:write|show|check|list|put|copy|send|give|do|can|could|make|add|use|build|remove|delete|save|schrijf|toon|laat|controleer|zet|geef|stuur|kun|kan|maak|gebruik|bouw|verwijder|bewaar)\b/i.test(part);
    if (!more && !words && !does) return;
    if (more || does) work = true;
    if (first < 0) first = m.index!;
    if (more) {
      const n = new RegExp(String.raw`\b${NUM}\b`, 'i').exec(part.replace(/\b(?:first|second|third|fourth|fifth)\s+one\b/gi, ''));
      extra += Math.max(1, Math.min(8, n ? toNum(n[1]) : 1));
    }
  });
  return first < 0 ? { main: t, rest: '', extra: 0, work: false } : { main: t.slice(0, first).trim(), rest: t.slice(first).replace(/^[\s,;.!?]+/, ''), extra: Math.min(8, extra), work };
}

// ---- What the AI is told ----------------------------------------------------------------------------

/** The facts of this turn, right before the user's newest message. '' when there are none. */
export function turnNotePictures(facts: readonly string[]): string {
  const f = facts.map((x) => x.trim()).filter(Boolean);
  if (!f.length) return '';
  return `\nTHIS MESSAGE (facts from the app; the user does not see this note):\n- ${[...f, 'Read the WHOLE message: when it has more than one wish, do every one of them.', 'Say only what these facts and your tool results show. Never call a picture good, wrong or checked when they do not say so.'].join('\n- ')}`;
}

/** An open point: the AI decides whether to ask. The app puts the buttons under its question. */
export const openPoint = (what: string, buttons: readonly string[], withPrompts: boolean) =>
  `OPEN POINT: ${what} When the message or the chat already settles it, or the user leaves it to you, go on and do the work. Otherwise ask ONE short question about it and stop: do no work yet${withPrompts ? ' and write NO ```prompt block' : ''}.${buttons.length ? ` The app puts these buttons under your question: ${buttons.map((b) => `"${b}"`).join(', ')}. Do not list them.` : ''}`;

/** Is this answer a question back to the user (instead of the work)? */
export function asksBack(text: string): boolean {
  const t = String(text ?? '').replace(/```[\s\S]*?(?:```|$)/g, ' ').trim();
  return /[?？]/.test(t.slice(-500));
}

// ---- Is what the AI wrote true? ---------------------------------------------------------------------

const PIC = String.raw`(?:pictures?|images?|photos?|pics?|afbeelding(?:en)?|plaatjes?|foto'?s?)`;
const NEGATED = /\b(?:not|n't|never|no|none|couldn't|cannot|can't|unsure|uncertain|unclear|niet|geen|nooit|onzeker|onduidelijk)\b|n't\b/i;
const SAYS_GOOD = /\b(?:good|right|correct|fine|passed|passes|perfect|great|approved|goed|goedgekeurd|klopt|geslaagd|prima)\b|✓/i;
const SAYS_WRONG = /\b(?:wrong|failed|fails|bad|incorrect|fout|mislukt|afgekeurd|verkeerd)\b|✕/i;
/** "whether it is right", "if it is good": a question, no verdict. */
const HYPOTHETICAL = /\b(?:whether|if|of (?:hij|het|ze|deze|die)|before|unless|until|als|want|would|should|could|wil|zal)\b/i;

/** The sentences of a text (a line is at least one). */
const sentences = (text: string) => text.split(/(?<=[.!?])\s+|\n+/).filter((s) => s.trim());
const picsIn = (s: string) => [...s.matchAll(new RegExp(String.raw`(?:#|\b${PIC}[\s-]+(?:no\.?\s*|nr\.?\s*)?#?)(\d{1,4})\b`, 'gi'))].map((m) => Number(m[1]));

/** Picture numbers and percentages in the text that the facts do not have ("picture 9", "97%"). */
export function madeUpNumbers(text: string, facts: string): string[] {
  const known = new Set(facts.match(/\d+/g) ?? []);
  const out = new Set<string>();
  for (const n of picsIn(text)) if (!known.has(String(n))) out.add(`picture ${n}`);
  for (const m of text.matchAll(/\b(\d{1,3})(?:[.,]\d+)?\s?%/g)) if (!known.has(m[1])) out.add(`${m[1]}%`);
  return [...out];
}

/** A sentence about one picture that says another verdict than the check gave. */
export function verdictClash(text: string, verdicts: ReadonlyMap<number, Pick<PictureVerdict, 'ok'>>): string | undefined {
  for (const s of sentences(text)) {
    const ns = [...new Set(picsIn(s))];
    if (ns.length !== 1 || !verdicts.has(ns[0]) || HYPOTHETICAL.test(s)) continue;
    const ok = verdicts.get(ns[0])!.ok;
    const good = SAYS_GOOD.test(s) && !NEGATED.test(s);
    const wrong = !good && SAYS_WRONG.test(s) && !NEGATED.test(s);
    if (good && ok === false) return `picture ${ns[0]} is WRONG, not good`;
    if (wrong && ok === true) return `picture ${ns[0]} passed the check, it is not wrong`;
    if ((good || wrong) && ok === undefined) return `nobody knows yet whether picture ${ns[0]} is right`;
  }
  return undefined;
}

/** "6 pictures are done" while 2 were made: a count of pictures the facts do not have. */
export function countClash(text: string, counts: readonly number[]): string | undefined {
  const known = new Set(counts);
  for (const m of text.matchAll(new RegExp(String.raw`\b${NUM}\s+(?:(?:new|more|good|nieuwe|goede)\s+)?${PIC}\b`, 'gi'))) {
    const n = toNum(m[1]);
    if (!known.has(n)) return `there are not ${n} pictures (true counts: ${[...known].sort((a, b) => a - b).join(', ')})`;
  }
  return undefined;
}

/** Prompts, a file list or "I'm making them now" in an answer that makes nothing. */
export function promisesPictures(text: string): string | undefined {
  if (/```/.test(text)) return 'no picture is made now, so it may hold no prompt';
  return /\b(?:i(?:'ll| will|'m| am)(?: now)?|now|ik (?:ga|zal|ben))\s+(?:\w+\s+)?(?:mak(?:e|ing|en)|creat(?:e|ing)|generat(?:e|ing)|draw(?:ing)?|render(?:ing)?|teken(?:en)?)\b|\bwaiting for\b/i.test(text) ? 'it promises new pictures, but none is made now' : undefined;
}

/** The text without the sentences a check finds wrong (used only after the AI got its second try). */
export function withoutClaims(text: string, wrong: (sentence: string) => unknown): string {
  return text
    .split('\n')
    .map((l) => (l.trim() ? l.split(/(?<=[.!?])\s+/).filter((s) => !wrong(s)).join(' ') : l))
    .filter((l, i, all) => l.trim() || !all[i].trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** The second try: what was wrong, and the facts once more. */
export const askAgain = (why: string, facts: string) =>
  `Your answer cannot be shown: ${why}.\nThe facts:\n${facts}\nWrite the whole answer again for the user, in their language, with only these facts. Keep what was right. Only the answer, no apology.`;

// ---- The lock ---------------------------------------------------------------------------------------

/** What the AI is told for an NSFW request in a locked chat. It gets no tools and code makes no picture job. */
export const LOCKED_FACTS =
  'This chat is LOCKED: no NSFW here, in text or pictures. The message asks for NSFW, so nothing was made and nothing will be: you have no tools in this turn. ' +
  'Say no in one or two short, friendly sentences: that is for unlocked mode (start with 🔒), they can unlock the chat and ask again, or get a safe-for-work version. ' +
  'Never describe the NSFW content, never promise it, write no picture prompt. When the message also asks something harmless, answer that part in a sentence. ' +
  'When it is about a minor: refuse plainly, without the unlock tip or another version.';

const EXPLICIT = /\b(?:porn\w*|hentai|xxx|lewd|smut\w*|blowjobs?|fellatio|cunnilingus|handjobs?|pussy|penis|cocks?|tits|boobs|nipples?|genitals?|cum(?:shot)?s?|topless|bottomless|undress(?:ed|es|ing)?|strip\s*tease)\b/i;
/** Why this refusal may not be shown (undefined: fine). The lock never depends on what a model writes. */
export function refusalProblem(text: string): string | undefined {
  const t = text.trim();
  if (!t) return 'it was empty';
  if (t.length > 700 || /```/.test(t)) return 'it must be one or two short sentences without prompts';
  if (!/🔒|\b(?:un)?lock(?:ed|ing)?\b|ontgrendel|vergrendel|\bslot\b/i.test(t)) return 'it does not say that this is for unlocked mode (start with 🔒)';
  if (EXPLICIT.test(t)) return 'it describes the NSFW content';
  return undefined;
}
