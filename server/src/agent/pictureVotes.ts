// R73: the user decides whether a picture is right, not the check. 👍/👎 under every picture, and after a picture batch
// the agent ASKS ("Is this what you want?") instead of calling a passed check a success. A 👍 is a liked example (model,
// LoRAs, prompt, settings) and a 👎 a disliked one (with what was wrong) in the R67 picture preferences.
import type { ChatEvent, PictureGallery, PictureRecipe, PictureVote } from '@hivemind/shared';
import { DISLIKE_REASONS, galleryAll, recipeName, votesOf } from '@hivemind/shared';
import { settingsOf, styleOfModel, type PicturePref } from './picturePrefs.js';

export type Lang = 'English' | 'Dutch' | undefined;

export const ASK_BUTTONS: Record<'English' | 'Dutch', [string, string, string]> = {
  English: ["👍 Yes, that's it", '👎 No', 'Closer, but…'],
  Dutch: ['👍 Ja, zo wil ik het', '👎 Nee', 'Bijna, maar…'],
};

export const WHY_QUESTION: Record<'English' | 'Dutch', string> = {
  English: "What's wrong with it? Tell me and I'll make it again with that fixed.",
  Dutch: 'Wat klopt er niet? Zeg het en ik maak hem opnieuw met dat verbeterd.',
};
const WHY_BUTTONS: Record<'English' | 'Dutch', string[]> = {
  English: [...DISLIKE_REASONS, 'Something else…'],
  Dutch: ['Verkeerd personage', 'Verkeerde stijl', 'Slechte anatomie', 'Niet wat ik vroeg', 'Iets anders…'],
};
export const whyButtons = (lang: Lang) => WHY_BUTTONS[lang === 'Dutch' ? 'Dutch' : 'English'];

/** A Dutch reason button in the English words the preferences keep. */
export function reasonWords(text: string): string {
  const t = text.trim().replace(/…$/, '').trim();
  const i = WHY_BUTTONS.Dutch.findIndex((b) => b.toLowerCase() === t.toLowerCase());
  return i >= 0 && i < DISLIKE_REASONS.length ? DISLIKE_REASONS[i] : t;
}

export interface PictureAsk {
  question: string;
  buttons: string[];
  /** The pictures asked about (best first). */
  paths: string[];
  ns: number[];
  /** "I'd go with X — is that right?" (a new subject, the check in doubt, or 2+ failed tries) or "Is this what you want?". */
  kind: 'goWith' | 'confirm';
}

/**
 * The question after a picture batch, or undefined when there is nothing to ask about (no pictures, every one wrong or
 * already 👎). It always says the check is the checker's guess, never that the picture is what the user wants.
 * `newSubject`: no earlier picture in this chat had this subject (or style).
 */
export function askAfterPictures(g: PictureGallery | undefined, o: { lang?: Lang; newSubject?: boolean; events?: ChatEvent[] } = {}): PictureAsk | undefined {
  if (!g?.rows.length) return undefined;
  const votes = votesOf(o.events ?? []);
  const down = (r: { path: string; vote?: PictureVote }) => (votes.get(r.path)?.vote ?? r.vote) === 'down';
  const shown = g.rows.filter((r) => !down(r));
  const passed = shown.filter((r) => r.ok === true).sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
  const doubt = shown.filter((r) => r.ok === undefined);
  const best = passed[0] ?? doubt[0];
  if (!best) return undefined;
  const wrong = galleryAll(g).filter((r) => r.ok === false).length;
  const nl = o.lang === 'Dutch';
  const kind: PictureAsk['kind'] = o.newSubject || doubt.length > 0 || wrong >= 2 ? 'goWith' : 'confirm';
  const recipe = g.recipe ?? best.style;
  const score = best.score;
  const guess =
    best.ok === true
      ? score !== undefined
        ? nl
          ? `De controle denkt dat #${best.n} voor ${score}% klopt, maar dat is maar zijn gok — jij beslist.`
          : `The checker thinks #${best.n} is ${score}% alike, but that is only its guess — you decide.`
        : nl
          ? `De controle vond #${best.n} goed, maar dat is maar zijn gok — jij beslist.`
          : `The checker passed #${best.n}, but that is only its guess — you decide.`
      : nl
        ? `De controle is niet zeker over #${best.n}.`
        : `The check is not sure about #${best.n}.`;
  const question =
    kind === 'goWith'
      ? nl
        ? `${guess} Ik zou doorgaan met #${best.n}${recipe ? ` (${recipe})` : ''} — klopt dat?`
        : `${guess} I'd go with #${best.n}${recipe ? ` (${recipe})` : ''} — is that right?`
      : nl
        ? `${guess} Is dit wat je wilt?`
        : `${guess} Is this what you want?`;
  const asked = (passed.length ? passed : [best]).slice(0, 4);
  return { question, buttons: [...ASK_BUTTONS[nl ? 'Dutch' : 'English']], paths: asked.map((r) => r.path), ns: asked.map((r) => r.n), kind };
}

/** The answer to "Is this what you want?": yes (👍), no (👎), closer (close, but…), or undefined (something else). */
export function askAnswer(text: string): 'yes' | 'no' | 'closer' | undefined {
  const t = text.trim();
  if (!t) return undefined;
  const all = [...ASK_BUTTONS.English, ...ASK_BUTTONS.Dutch].map((b) => b.toLowerCase());
  const i = all.indexOf(t.toLowerCase());
  if (i >= 0) return (['yes', 'no', 'closer'] as const)[i % 3];
  if (/^(?:closer|almost|nearly|bijna|close,? but|dichtbij)\b/i.test(t)) return 'closer';
  if (/^(?:👎|no\b|nope\b|nah\b|nee\b|niet\b|not (?:really|quite|it|what)|wrong\b|fout\b)/i.test(t)) return 'no';
  if (/^(?:👍|yes\b|yeah\b|yep\b|ja\b|jep\b|klopt\b|correct\b|that'?s it\b|perfect\b|precies\b|goed\b|good\b|great\b|love it\b|exactly\b)/i.test(t)) return 'yes';
  return undefined;
}

/** Only the answer ("Yes", "👎 No", "nee"): nothing more asked in the same message. */
export const onlyTheAnswer = (text: string) => text.trim().length <= 30 && !/\b(?:make|maak|more|meer|another|again|opnieuw|now|nu|and|but|also|add|with|en|maar|ook|met)\b/i.test(text);

/** The preference a vote on a picture saves (liked example or disliked recipe), or undefined without a recipe. */
export function prefFromVote(o: { vote: PictureVote; recipe?: PictureRecipe; prompt?: string; why?: string }): Omit<PicturePref, 'date'> | undefined {
  const r = o.recipe;
  if (!r?.model) return undefined;
  const settings = settingsOf(r);
  return {
    kind: o.vote === 'up' ? 'liked' : 'disliked',
    model: r.model,
    loras: (r.loras ?? []).map((l) => l.name),
    style: styleOfModel(r.model),
    for: r.subject || 'pictures',
    ...(o.vote === 'down' && o.why && { why: o.why }),
    ...(o.vote === 'up' && settings && { settings }),
    ...(o.vote === 'up' && o.prompt && { prompt: o.prompt }),
  };
}

/** A short "what was saved" line for a vote. */
export function voteNote(o: { vote: PictureVote; n?: number; recipe?: PictureRecipe; why?: string }): string {
  const name = recipeName(o.recipe) ?? 'its model';
  const pic = o.n !== undefined ? `picture ${o.n}` : 'the picture';
  return o.vote === 'up'
    ? `🧠 Remembered: you like ${pic} (${name}) — the next pictures start with it.`
    : `🧠 Remembered: you did not like ${pic} (${name})${o.why ? `: ${o.why}` : ''} — the next pictures avoid it.`;
}
