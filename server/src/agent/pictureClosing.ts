import type { GalleryRow, PictureGallery } from '@hivemind/shared';
import { galleryAll } from '@hivemind/shared';

/**
 * R51: every turn that made pictures (or did other long tool work: a site, a project) ends with a short, friendly
 * closing written by the chat model, AFTER the gallery card: what was made, what was remade or left out and why (one
 * line), and one short question or offer, in the user's language. A small model ignores rules (writes a wall, a list
 * of every picture again, a status line, or nothing): code checks what it wrote, keeps at most 3 short lines, and
 * when nothing usable is left writes the closing itself from the same facts. Never empty, never only a status line.
 */

export type Lang = 'English' | 'Dutch' | undefined;

export interface ClosingFacts {
  /** What the work was about, short ("watercolor Blastoise"). */
  subject?: string;
  made: number;
  passed: number[];
  wrong: number[];
  notChecked: number[];
  /** R168: checked, but the check is not sure: [number, about what]. */
  notSure?: [number, string][];
  /** Wrong pictures that were made again: [wrong, remake]. */
  remade: [number, number][];
  best?: { n: number; score?: number };
  /** Why the wrong ones were wrong (one short line). */
  why?: string;
  /** Asked for this many. */
  want?: number;
  /** Other long tool work: "the site gengar-fan", "the project …". */
  work?: string;
  /** A question the turn already asks with buttons (none passed, GPU busy): the closing ends with it, not a new one. */
  ask?: string;
  /** Every picture number of the turn (a closing may only name these). */
  numbers: number[];
}

export function closingFacts(g: PictureGallery | undefined, o: { want?: number; subject?: string; work?: string; ask?: string } = {}): ClosingFacts {
  const all = g ? galleryAll(g) : [];
  const shown = g?.rows ?? [];
  const passed = shown.filter((r) => r.ok === true).map((r) => r.n);
  const scored = shown.filter((r) => r.ok === true && r.score !== undefined).sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
  const remade: [number, number][] = shown.flatMap((r) => r.replaced.map((o2): [number, number] => [o2.n, r.n]));
  const wrongRows = all.filter((r) => r.ok === false);
  return {
    numbers: all.map((r) => r.n),
    made: all.length,
    passed,
    wrong: wrongRows.map((r) => r.n),
    notChecked: shown.filter((r) => r.ok === undefined && !r.unsure).map((r) => r.n),
    ...(shown.some((r) => r.unsure) && { notSure: shown.filter((r) => r.unsure).map((r): [number, string] => [r.n, r.why ?? 'the check could not tell']) }),
    remade,
    ...(scored[0] && passed.length > 1 && { best: { n: scored[0].n, ...(scored[0].score !== undefined && { score: scored[0].score }) } }),
    ...(wrongRows[0]?.why && { why: wrongRows[0].why }),
    ...(o.want && { want: o.want }),
    ...(o.subject && { subject: o.subject.slice(0, 80) }),
    ...(o.work && { work: o.work }),
    ...(o.ask && { ask: o.ask }),
  };
}

const list = (ns: number[]) => ns.map((n) => `#${n}`).join(', ');

/** The facts as plain lines for the model (and the tests). */
export function factsText(f: ClosingFacts): string {
  const lines: string[] = [];
  if (f.work) lines.push(`Work done: ${f.work}.`);
  if (f.made) {
    lines.push(`Pictures made: ${f.made}${f.subject ? ` (${f.subject})` : ''}${f.want ? `, ${f.want} asked for` : ''}.`);
    lines.push(`Passed the check: ${f.passed.length ? list(f.passed) : 'none'} (the checker's guess — only the user can say it is what they want).`);
    if (f.best) lines.push(`Best: #${f.best.n}${f.best.score !== undefined ? ` (${f.best.score}%)` : ''}.`);
    for (const [w, r] of f.remade) lines.push(`#${w} was wrong${f.why ? ` (${f.why})` : ''} and was made again as #${r}.`);
    const left = f.wrong.filter((w) => !f.remade.some(([x]) => x === w));
    if (left.length) lines.push(`Still wrong, left out: ${list(left)}${f.why ? ` (${f.why})` : ''}.`);
    if (f.notSure?.length) lines.push(`Checked, but not sure (not a pass, not wrong; the user should look): ${f.notSure.map(([n, why]) => `#${n} (${why})`).join(', ')}.`);
    if (f.notChecked.length) lines.push(`Not checked: ${list(f.notChecked)}.`);
  }
  if (f.ask) lines.push(`The user is asked: ${f.ask}`);
  return lines.join('\n');
}

/** The prompt for the chat model: 1–3 short lines, friendly, the user's language, ends with one question or offer. */
export function closingPrompt(f: ClosingFacts, lang: Lang): { system: string; user: string } {
  return {
    system:
      'You write the last words of a chat turn, shown under the pictures/work the user already sees. Write 1 to 3 short, friendly lines: ' +
      'what was made (and the best one when there are several), what was remade or left out and why in ONE line (only if any), ' +
      `then ONE short question or offer${f.ask ? ' (use the question given in the facts)' : ' (more, another style, or a fix on one of them)'}. ` +
      'No list, no table, no picture prompts, no status lines, no file names, no model names. ' +
      'Never say the pictures are what the user wanted or "perfect": a passed check is only the checker\'s guess. ' +
      `Write in ${lang ?? "the user's language"}.`,
    user: `Facts:\n${factsText(f)}\n\nWrite the closing now.`,
  };
}

/** A status line, not a closing ("Waiting for…", "Rendering…", "⏱ picture 1", "✓ good · 94%"). */
const STATUS =
  /^\s*(?:[-*•]\s*)?(?:⏱|✓|✕|🛠|👁|queued|waiting|rendering|making picture|loading|checking|writing|generating|the pictures? (?:is|are) (?:being|now)|done\.?$|status:)/i;
const STALE = /\b(?:waiting for|(?:is|are) (?:now |still )?being (?:made|rendered|generated|checked|remade)|still (?:rendering|generating|running)|in progress|queued)\b/i;
const LISTY = /^\s*(?:[-*•]|\d+[.)])\s+|^\s*\|/;
/** Picture prompts or a prompt intro ("Here are 4 Blastoise prompts:"): the work itself, never a closing. */
const PROMPTY = /```|^\s*prompt\s*:|\bprompts?\b/i;

/** What the model wrote, made safe: at most 3 short lines, no lists/status/prompts; '' when nothing usable is left. */
export function cleanClosing(raw: string): string {
  const text = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<think>[\s\S]*$/i, '')
    .replace(/```[\s\S]*?(?:```|$)/g, '')
    .replace(/\*\*/g, '')
    .trim();
  const lines = text
    .split('\n')
    // A sentence that is a stale progress note ("Waiting for picture generation to complete.") goes, the rest stays.
    .map((l) => l.split(/(?<=[.!?])\s+/).filter((x) => !STALE.test(x)).join(' ').trim())
    .filter((l) => l && !STATUS.test(l) && !LISTY.test(l) && !PROMPTY.test(l) && /\p{L}/u.test(l));
  // A wall in one line: keep the first sentences up to ~320 characters.
  let out = lines.slice(0, 3).join('\n');
  if (out.length > 360) {
    const sentences = out.replace(/\n/g, ' ').split(/(?<=[.!?])\s+/);
    out = '';
    for (const s of sentences) {
      if ((out + ' ' + s).trim().length > 320) break;
      out = `${out} ${s}`.trim();
    }
    // The question/offer at the end is the part that makes it interactive: keep it when it was cut.
    const q = sentences.filter((s) => /\?\s*$/.test(s)).pop();
    if (q && !out.includes(q) && q.length < 160) out = `${out.slice(0, 320 - q.length)} ${q}`.trim();
  }
  return out.trim();
}

const OFFER: Record<'English' | 'Dutch', string> = {
  English: 'Want more, another style, or a fix on one of them?',
  Dutch: 'Wil je er meer, een andere stijl, of een verbetering aan een ervan?',
};
const WORK_OFFER: Record<'English' | 'Dutch', string> = {
  English: 'Want me to change anything?',
  Dutch: 'Zal ik nog iets aanpassen?',
};

/** The closing from the facts alone (the model wrote nothing usable): short, friendly, never a template wall. */
export function closingFromFacts(f: ClosingFacts, lang: Lang): string {
  const nl = lang === 'Dutch';
  const L = nl ? 'Dutch' : 'English';
  const lines: string[] = [];
  if (f.made) {
    const good = f.passed.length;
    const what = f.subject ? ` ${f.subject}` : '';
    if (nl) lines.push(good ? `Klaar: ${good}${what} afbeelding${good > 1 ? 'en' : ''}${f.best ? `, de beste is #${f.best.n}` : ''}.` : `Klaar, maar geen enkele afbeelding kwam door de controle.`);
    else lines.push(good ? `Done: ${good}${what} picture${good > 1 ? 's' : ''}${f.best ? `, the best is #${f.best.n}` : ''}.` : `Done, but none of the pictures passed the check.`);
    const remade = f.remade.map(([w, r]) => `#${w} → #${r}`).join(', ');
    const left = f.wrong.filter((w) => !f.remade.some(([x]) => x === w));
    if (remade || left.length) {
      const why = f.why ? ` (${f.why})` : '';
      if (nl) lines.push([remade && `Opnieuw gemaakt: ${remade}${why}`, left.length && `weggelaten: ${list(left)}`].filter(Boolean).join('; ') + '.');
      else lines.push([remade && `Made again: ${remade}${why}`, left.length && `left out: ${list(left)}`].filter(Boolean).join('; ') + '.');
    }
  } else if (f.work) lines.push(nl ? `Klaar: ${f.work}.` : `Done: ${f.work}.`);
  lines.push(f.ask ?? (f.made ? OFFER[L] : WORK_OFFER[L]));
  return lines.join('\n');
}

/** The closing: the model's words when usable (plus the question when it forgot one), else from the facts. */
export function finishClosing(raw: string, f: ClosingFacts, lang: Lang): { text: string; by: 'model' | 'code' } {
  const clean = cleanClosing(raw);
  if (!clean || clean.length < 12 || !factsHold(clean, f)) return { text: closingFromFacts(f, lang), by: 'code' };
  const L = lang === 'Dutch' ? 'Dutch' : 'English';
  // A turn that asks with buttons ends with that question (the buttons answer it), not one the model made up.
  if (f.ask) {
    if (clean.includes(f.ask)) return { text: clean, by: 'model' };
    const lead = clean.replace(/[^.!?\n]*\?\s*$/, '').trim();
    return { text: `${lead ? `${lead}\n` : ''}${f.ask}`, by: 'model' };
  }
  if (!/\?/.test(clean)) return { text: `${clean}\n${f.made ? OFFER[L] : WORK_OFFER[L]}`, by: 'model' };
  return { text: clean, by: 'model' };
}

const WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, een: 1, twee: 2, drie: 3, vier: 4, vijf: 5, zes: 6, zeven: 7, acht: 8, negen: 9, tien: 10 };

/**
 * A small model makes up numbers ("All 6 pictures are done" when 2 were made, "#9 is the best" with no #9): every
 * "#N" / "picture N" must be a picture of this turn, and every "N pictures" a count the facts have.
 */
export function factsHold(text: string, f: ClosingFacts): boolean {
  if (!f.made) return true;
  const known = new Set(f.numbers);
  // R56: never an offer to remake a picture that was already made again ("want me to remake #27?" when #27 → #29).
  const remadeOld = new Set(f.remade.map(([w]) => w));
  for (const s of text.split(/(?<=[.!?])\s+|\n+/))
    if (/\b(?:remake|redo|re-?do|make (?:it |that |this )?again|fix|regenerat\w*|try again|another try|opnieuw|herstel)\b/i.test(s))
      for (const m of s.matchAll(/(?:#|\b(?:picture|image|afbeelding|plaatje)\s+#?)(\d+)\b/gi)) if (remadeOld.has(Number(m[1]))) return false;
  for (const m of text.matchAll(/(?:#|\b(?:picture|image|afbeelding|plaatje)\s+(?:no\.?\s*|nr\.?\s*)?#?)(\d+)\b/gi)) if (!known.has(Number(m[1]))) return false;
  const counts = new Set([f.made, f.passed.length, f.wrong.length, f.remade.length, f.notChecked.length, f.notSure?.length ?? 0, ...(f.want ? [f.want] : [])]);
  for (const m of text.matchAll(/\b(\d+|one|two|three|four|five|six|seven|eight|nine|ten|een|twee|drie|vier|vijf|zes|zeven|acht|negen|tien)\s+(?:new\s+|more\s+|good\s+|\w+\s+)?(?:pictures?|images?|afbeeldingen|plaatjes)\b/gi)) {
    const n = /^\d+$/.test(m[1]) ? Number(m[1]) : WORDS[m[1].toLowerCase()];
    if (n !== undefined && !counts.has(n)) return false;
  }
  return true;
}

/**
 * Whether a finished answer of other long tool work already ends with a usable wrap-up: a last paragraph that is not
 * empty, not a status line, and short (1–3 lines). A turn that ends with a file list or "Writing index.html…" gets one.
 */
export function endsWithWrapUp(answer: string): boolean {
  const paras = answer.trim().split(/\n\s*\n/);
  const last = paras[paras.length - 1]?.trim() ?? '';
  if (!last || !/\p{L}/u.test(last)) return false;
  const lines = last.split('\n').filter((l) => l.trim());
  if (lines.length > 3 || lines.every((l) => STATUS.test(l) || LISTY.test(l))) return false;
  return last.length <= 400;
}

/** Which pictures of this chat the user wants to SEE: all of them, only the good ones, or the best one. */
export type ShowKind = 'all' | 'good' | 'best';

/** "u made", "ur pics", "uve made": the way people type on a phone. */
const plainYou = (t: string) =>
  t
    .replace(/[’`]/g, "'")
    .replace(/\bu'?ve\b/gi, 'you have')
    .replace(/\bur\b/gi, 'your')
    .replace(/\bu\b/gi, 'you')
    .replace(/\btil+\b/gi, 'till');

const PICTURE_WORD = /\b(pictures?|images?|photos?|pics?|imgs?|afbeelding(?:en)?|plaatjes?|foto'?s?)\b/i;
const MADE_BEFORE =
  /\b(?:you|we|i)(?:'ve| have| had)?(?: already| just)* (?:made|created|generated|drawn|rendered)\b|\b(?:you|we)(?:'ve)? (?:have|got|have got)(?: now| already)?\s*[?.!]*$|\balready (?:made|there)\b|\b(?:so far|(?:till|until|up to|up till) now|in this chat|from this chat)\b|\b(?:tot nu toe|tot nu|(?:al )?gemaakt (?:hebt|heb|hebben)|(?:hebt|heb|hebben) (?:\w+ )?gemaakt|je gemaakt|in deze chat)\b/i;
const SHOW_WORD = /\b(list|lijst|overview|overzicht|show|give|send|see|get|have|want|toon|zien|geef|stuur|laat|which|welke|what|wat|all|alle)\b/i;
/** Something new or another job on top: never answered with only the card. */
const NEW_WORK =
  /\b(make|making|generate|create|draw|render|paint|new|another|more|again|redo|remake|fix|change|edit|upscale|improve|better|instead|check|compare|delete|remove|download|use|put|add|why|wrong with|website|site|page|project|game|folder|zip|prompts?|maak|genereer|teken|nieuwe?|nog een|andere?|opnieuw|meer|verander|verbeter|betere|controleer|vergelijk|verwijder|gebruik|zet|waarom)\b/i;

/** What is left of a message once "(that) you made" and "make a list" are taken out: does it still ask for new work? */
export function asksNewWork(text: string): boolean {
  const rest = plainYou(text)
    .replace(/\b(?:you|we|i)(?:'ve| have| had)?(?: already| just)* (?:made|created|generated|drawn|rendered)\b/gi, ' ')
    .replace(/\b(?:make|create|maak)(?: me)?(?: an?| the| een)? (?:list|overview|lijst|overzicht)\b/gi, ' ');
  return NEW_WORK.test(rest);
}

/** Words a message that ONLY asks to see pictures is made of (English + Dutch, with the usual filler). */
const ONLY_SHOW = new Set(
  (
    'list overview show showing give gimme send see get have has had want wanna need look looking view display open pull bring let lets let\'s me my i we us you your it them they he that this these those the a an of from in on at to for and or with so as is are ar was were be been do did does done can could would will please pls plz just only now right here there again? ok okay oke oké hey hi yo bro dude thanks thank all any every both which what one ones that\'s are\'t not n\'t yet already ever ' +
    'made make? created generated drawn rendered came turned out good best closest highest passed nice ok great well worked okay bad wrong ugly picture pictures image images photo photos pic pics img imgs far till until up chat score percentage percent % ' +
    'lijst overzicht toon laat zien zie geef stuur mij mijn ik wil graag alle allemaal welke wat de het een die dat deze dit van uit en of tot nu toe je jij jou jouw u hebt heb heeft hebben is zijn waren was gemaakt goed goede beste hoogste gelukt gelukte goedgekeurd goedgekeurde afbeelding afbeeldingen plaatje plaatjes foto foto\'s even eens maar alleen niet slechte foute al er aan kan kun mag alsjeblieft aub'
  )
    .split(/\s+/)
    .map((w) => w.replace(/\?$/, '')),
);

/**
 * The words of a message that are about something else than seeing pictures. "wy is there food in back of image ? give me
 * promp u made ?" was answered with the pictures four times (2026-12-22): a list of words that STOP the shortcut never
 * knows every typo, so a word it does not know stops it.
 */
export function otherWords(text: string): string[] {
  const t = plainYou(text.toLowerCase()).replace(/\b(?:make|create|maak)(?: me)?(?: an?| the| een)? (?:list|overview|lijst|overzicht)\b/g, ' ');
  return (t.match(/[\p{L}\d%][\p{L}\d'%-]*/gu) ?? []).filter((w) => !ONLY_SHOW.has(w) && !/^(?:you|we|i|they)'(?:ve|re|d|ll)$/.test(w));
}

/** All, only the good ones, or the best one ("not good" is not "good"). */
export function showKind(text: string): ShowKind {
  if (/\b(best|closest|highest|beste|hoogste)\b/i.test(text)) return 'best';
  return !/(?:\bnot|n't|\bniet|\bgeen) (?:\w+ )?(?:good|goed)/i.test(text) && /\b(good|passed|goede?|gelukt\w*|goedgekeurd\w*)\b/i.test(text) ? 'good' : 'all';
}

/**
 * R140: the user wants pictures that EXIST ("give me the image that u made that ar good till now", 2026-12-22: read as
 * "make 1 picture" because of the word image, while 4 pictures had passed). undefined = not such a question.
 */
export function showPicturesAsk(text: string): ShowKind | undefined {
  const t = plainYou(text.trim());
  if (!t || t.length > 300 || !SHOW_WORD.test(t) || asksNewWork(t) || otherWords(t).length) return undefined;
  const kind = showKind(t);
  const best = kind === 'best';
  const good = kind === 'good';
  // "the good ones" / "the best one" says pictures without the word; "the best picture of a cat" is a new picture.
  const these = (best || good) && /\b(?:the|those|these|your|de|het|die) (?:\w+ )?(?:good|best|closest|highest|goede?|beste)\b/i.test(t) && !/\b(?:of|van) (?:an?|een)\b/i.test(t);
  if (!(PICTURE_WORD.test(t) && (MADE_BEFORE.test(t) || these)) && !(these && /\b(?:ones?|beste|goede)\b/i.test(t))) return undefined;
  return kind;
}

/** R50: "list the pictures you made" — answered with the gallery card from the stored events, in any mode. */
export const listPicturesAsk = (text: string): boolean => showPicturesAsk(text) !== undefined;

const isGood = (r: GalleryRow) => r.vote === 'up' || (r.ok === true && r.vote !== 'down');
/** The wrong character is further off than any missing detail, whatever its score. */
const wrongOne = (r: GalleryRow) => (/\bshows\b.+\bnot\b|does not look like/i.test(r.why ?? '') ? 1 : 0);
const pct = (r: GalleryRow) => (r.score !== undefined ? ` (${r.score}%)` : '');

/** R140: the card and the words for it: the good ones, or an honest "none is good, this is the closest". Code, no model. */
export function shownPictures(g: PictureGallery, kind: ShowKind, lang: Lang): { gallery: PictureGallery; text: string } {
  const nl = lang === 'Dutch';
  const all = galleryAll(g);
  const plural = (n: number) => (nl ? (n === 1 ? 'afbeelding' : 'afbeeldingen') : n === 1 ? 'picture' : 'pictures');
  if (kind === 'all' || !all.length) {
    const n = g.rows.length;
    const folded = all.length - n;
    const extra = !folded
      ? ''
      : nl
        ? ` (${folded} foute, opnieuw gemaakt, zitten onder hun nieuwe versie)`
        : ` (${folded} wrong one${folded > 1 ? 's' : ''} that ${folded > 1 ? 'were' : 'was'} made again ${folded > 1 ? 'are' : 'is'} folded under the remake)`;
    return { gallery: g, text: nl ? `De ${n} ${plural(n)} uit deze chat${extra}:` : `The ${n} ${plural(n)} made in this chat${extra}:` };
  }
  const card = (rows: GalleryRow[]): PictureGallery => ({ ...(g.recipe && { recipe: g.recipe }), rows: rows.map((r) => ({ ...r, replaced: [] })) });
  const byScore = (a: GalleryRow, b: GalleryRow) => Number(b.vote === 'up') - Number(a.vote === 'up') || (b.score ?? -1) - (a.score ?? -1) || b.n - a.n;
  const good = all.filter(isGood).sort(byScore);
  if (good.length) {
    const top = good[0];
    const why = top.vote === 'up' ? (nl ? ' — die vond je goed' : ' — you liked it') : '';
    if (kind === 'best') return { gallery: card([top]), text: nl ? `De beste tot nu toe is #${top.n}${pct(top)}${why}.` : `The best one so far is #${top.n}${pct(top)}${why}.` };
    const nums = good.map((r) => `#${r.n}`).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
    const text =
      good.length === 1
        ? nl
          ? `1 van de ${all.length} ${plural(all.length)} is goed: #${top.n}${pct(top)}${why}.`
          : `1 of the ${all.length} ${plural(all.length)} is good: #${top.n}${pct(top)}${why}.`
        : nl
          ? `${good.length} van de ${all.length} afbeeldingen zijn goed: ${nums.join(', ')}. De beste is #${top.n}${pct(top)}${why}.`
          : `${good.length} of the ${all.length} pictures are good: ${nums.join(', ')}. The best is #${top.n}${pct(top)}${why}.`;
    return { gallery: card([...good].sort((a, b) => a.n - b.n)), text };
  }
  const open = all.filter((r) => r.ok === undefined && r.vote !== 'down');
  const near = all.filter((r) => r.ok !== undefined || r.vote === 'down').sort((a, b) => Number(a.vote === 'down') - Number(b.vote === 'down') || wrongOne(a) - wrongOne(b) || byScore(a, b));
  // R168: "not sure" was checked: said with its reason, never as "not checked".
  const notSure = open.filter((r) => r.unsure);
  const unchecked = open.length - notSure.length;
  const said = (rs: GalleryRow[]) => rs.map((r) => `#${r.n}${r.why ? ` (${r.why})` : ''}`).join(', ');
  // Nothing was checked: no claim about good or wrong, just show them.
  if (!near.length && notSure.length)
    return {
      gallery: card(open),
      text: nl
        ? `De controle is niet zeker over ${said(notSure)}.${unchecked ? ` ${unchecked} niet gecontroleerd.` : ''} Kijk zelf even:`
        : `The check is not sure about ${said(notSure)}.${unchecked ? ` ${unchecked} not checked.` : ''} Have a look yourself:`,
    };
  if (!near.length)
    return { gallery: card(open), text: nl ? `De ${plural(open.length)} uit deze chat ${open.length === 1 ? 'is' : 'zijn'} nog niet gecontroleerd — kijk zelf even:` : `The ${plural(open.length)} in this chat ${open.length === 1 ? 'was' : 'were'} not checked yet — have a look yourself:` };
  const top = near[0];
  const why = top.vote === 'down' ? top.voteWhy : top.why;
  const unsure = [
    ...(notSure.length ? [nl ? ` Niet zeker over ${said(notSure)}.` : ` Not sure about ${said(notSure)}.`] : []),
    ...(unchecked ? [nl ? ` ${unchecked} ${unchecked === 1 ? 'is' : 'zijn'} niet gecontroleerd.` : ` ${unchecked} ${unchecked === 1 ? 'was' : 'were'} not checked.`] : []),
  ].join('');
  return {
    gallery: card([top]),
    text: nl
      ? `Eerlijk gezegd is geen van de ${all.length} ${plural(all.length)} goed. De beste die we hebben is #${top.n}${pct(top)}${why ? ` — wat er mis is: ${why}` : ''}.${unsure}\nZal ik het opnieuw proberen, of hou je deze?`
      : `Honestly, none of the ${all.length} ${plural(all.length)} is good yet. The best one we have is #${top.n}${pct(top)}${why ? ` — what is wrong: ${why}` : ''}.${unsure}\nShall I try again, or do you want to keep this one?`,
  };
}

/** R140: "The image cannot be made because …" above a picture that WAS made: that sentence goes. */
export function dropFalseRefusal(text: string): string {
  const no = /\b(?:image|picture|it|photo)s?\b[^.!?\n]{0,60}\b(?:cannot|can't|can not|could not|couldn't) be (?:made|generated|created|rendered|drawn|produced)\b|\b(?:cannot|can't|unable to) (?:make|generate|create|render|draw|produce)\b[^.!?\n]{0,60}\b(?:image|picture|photo)s?\b/i;
  return text
    .split(/(```[\s\S]*?(?:```|$))/)
    .map((part) => (part.startsWith('```') ? part : part.split('\n').map((l) => (no.test(l) ? l.split(/(?<=[.!?])\s+/).filter((x) => !no.test(x)).join(' ') : l)).join('\n')))
    .join('')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
