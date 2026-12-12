// How a chat picture was made, kept with the picture (R33), and the rules that keep a chat on the look the user saw
// (R32) and that count the pictures a site already has before making more (R29).
import type { PictureRecipe } from '@hivemind/shared';
import type { PictureStyle } from './chatImages.js';

/** The recipe of a picture made with `style` (undefined when no style was used, e.g. the default FLUX graph). */
export function recipeOf(style: PictureStyle | undefined, o: { subject?: string; seed?: number } = {}): PictureRecipe | undefined {
  if (!style?.model) return undefined;
  const r: PictureRecipe = { model: style.model };
  if (style.arch) r.arch = style.arch;
  if (style.clip) r.clip = style.clip;
  if (style.vae) r.vae = style.vae;
  if (style.loras?.length) r.loras = style.loras.map((l) => ({ name: l.name, ...(l.strength !== undefined && { strength: l.strength }) }));
  if (style.negative) r.negative = style.negative;
  for (const k of ['width', 'height', 'steps', 'cfg'] as const) if (typeof style[k] === 'number') r[k] = style[k];
  if (typeof o.seed === 'number') r.seed = o.seed;
  if (o.subject?.trim()) r.subject = o.subject.trim().slice(0, 600);
  return r;
}

/** The style to draw with again from a stored recipe (its seed is not reused: same look, new picture). */
export function styleOfRecipe(r: PictureRecipe): PictureStyle {
  const { seed: _seed, subject: _subject, ...style } = r;
  return { ...style, ...(r.loras && { loras: r.loras.map((l) => ({ ...l })) }) };
}

/** The newest picture in the chat that has a recipe: the look the user last saw. */
export function lastRecipe(pics: { recipe?: PictureRecipe }[]): PictureRecipe | undefined {
  for (let i = pics.length - 1; i >= 0; i--) if (pics[i].recipe) return pics[i].recipe;
  return undefined;
}

const short = (name: string) => name.split(/[\\/]/).pop()!.replace(/\.(safetensors|ckpt|pt|gguf)$/i, '');

/** "modelX + lora1 0.8, lora2" — for the picture list in the prompt and for questions. */
export function recipeLabel(r: { model: string; loras?: { name: string; strength?: number }[] }): string {
  const loras = (r.loras ?? []).map((l) => `${short(l.name)}${l.strength !== undefined ? ` ${l.strength}` : ''}`);
  return `${short(r.model)}${loras.length ? ` + ${loras.join(', ')}` : ''}`;
}

const loraSet = (l?: { name: string }[]) => (l ?? []).map((x) => short(x.name).toLowerCase()).sort().join('|');

/** The user's words ask for another model, LoRA or art style: then a switch is theirs, not the agent's. */
export const ASKS_STYLE_SWITCH =
  /\b(model|checkpoint|loras?|art ?style|another style|different style|new style|other style|anime|manga|realistic|photo\w*|cartoon\w*|pixel(?:[- ]art)?|3d|watercolou?r|sketch\w*|painting|oil paint\w*|chibi|comic)\b/i;

/**
 * R32: the agent wants pictures with another model or LoRA set than the one the user last saw in this chat, and the
 * user did not ask for that. Returns what to tell the agent (keep, or ask the user) — undefined when it is fine.
 */
export function switchNeedsAsk(kept: PictureRecipe | undefined, wanted: PictureStyle | undefined, userText: string): string | undefined {
  if (!kept || !wanted?.model) return undefined;
  const sameModel = short(kept.model).toLowerCase() === short(wanted.model).toLowerCase();
  const sameLoras = wanted.loras === undefined || loraSet(kept.loras) === loraSet(wanted.loras);
  if (sameModel && sameLoras) return undefined;
  if (ASKS_STYLE_SWITCH.test(userText) || userText.toLowerCase().includes(short(wanted.model).toLowerCase())) return undefined;
  return `The pictures in this chat so far were made with ${recipeLabel(kept)}. You want ${recipeLabel({ model: wanted.model, loras: wanted.loras ?? kept.loras })} instead, and the user did not ask for another model or style. Do NOT switch on your own: call make_pictures again without "model"/"loras" (it keeps the current recipe), or ask the user first with the buttons "Keep ${short(kept.model)}", "Switch to ${short(wanted.model)}", "Pick for me" and wait for the answer.`;
}

const WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 };
const NUM = String.raw`(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)`;
const num = (s: string) => WORDS[s.toLowerCase()] ?? Number(s);

/**
 * R29: the user gives a TOTAL number of pictures ("make it six pictures", "6 pictures in total", "I want 6 instead of
 * 5", "up to 6 pictures"): the number, else undefined. "Make 6 new pictures" / "6 more" are not a total.
 */
export function pictureTotal(text: string): number | undefined {
  const t = text.toLowerCase();
  if (new RegExp(String.raw`\b${NUM}\s+(?:more|extra|additional|new|fresh|other|different)\b`).test(t)) return undefined;
  const pats = [
    String.raw`\bmake (?:it|them|that|this) ${NUM}\b`,
    String.raw`\b${NUM}\s+(?:pictures?|images?|photos?|pics?)\s+(?:in total|total|altogether|instead)\b`,
    String.raw`\b(?:in total|total of|altogether)\s+${NUM}\b`,
    String.raw`\b(?:up to|to|have|has|with)\s+${NUM}\s+(?:pictures?|images?|photos?|pics?)\b`,
    String.raw`\b${NUM}\s+instead of\s+${NUM}\b`,
  ];
  for (const p of pats) {
    const m = new RegExp(p).exec(t);
    if (m) {
      const n = num(m[1]);
      if (n >= 1 && n <= 24) return n;
    }
  }
  return undefined;
}

/** The user wants the existing pictures replaced ("new pictures", "redo all", "remake them"): then nothing is counted. */
export const WANTS_NEW_PICTURES = /\b(all new|new (?:pictures?|images?|photos?)|redo (?:all|them|the pictures)|remake (?:all|them|the pictures)|replace (?:all|them|the pictures))\b/i;

/** A change of look only (colours, theme, font, layout, text): no new pictures are needed for it. */
export const STYLE_ONLY_EDIT = /\b(colou?rs?|theme|font|layout|background colou?r|text|title|heading|spacing|dark mode|light mode)\b/i;

/** Pictures a project (folder of files) already holds: its image files. */
export const isPictureFile = (path: string) => /\.(png|jpe?g|webp|gif|avif)$/i.test(path);

/**
 * R29: how many pictures make_pictures may still make this turn: the total the user asked for minus the pictures the
 * site already has. undefined = no limit (no total asked, or the user wants new ones).
 */
export function picturesStillNeeded(text: string, existing: number | undefined): number | undefined {
  if (existing === undefined || WANTS_NEW_PICTURES.test(text)) return undefined;
  const total = pictureTotal(text);
  return total === undefined ? undefined : Math.max(0, total - existing);
}

const LOOK_WORDS = /\b(style|look|looking|version|art|drawn|drawing|render(?:ed)?|like a|as a)\b/i;
const WHOLE_SET = /\b(all|every|each|them|these|those|the set|whole set|all of them|the pictures|the images|everything)\b/i;
const ANY_NUMBER = new RegExp(String.raw`\b${NUM}\b`, 'i');

/**
 * R42: "make it pixel art style" after pictures were made = ONE picture in the new look, not the whole set again (the
 * model read it as "24 pixel art pictures"). 1 when it is such a look change on an existing set without a number and
 * without "all/them"; undefined when the user gave a number, asked for the whole set, or nothing was made yet.
 */
export function styleChangeCount(text: string, earlierPictures: number): number | undefined {
  if (!earlierPictures) return undefined;
  const t = text.trim();
  if (t.length > 200 || !(ASKS_STYLE_SWITCH.test(t) || LOOK_WORDS.test(t))) return undefined;
  if (!/\b(make|turn|do|redo|change|try|now|in|as|switch)\b/i.test(t)) return undefined;
  if (ANY_NUMBER.test(t) || WHOLE_SET.test(t) || WANTS_NEW_PICTURES.test(t)) return undefined;
  if (/\b(site|website|page|game|app|project|code|file)\b/i.test(t)) return undefined;
  return 1;
}

/**
 * R42/R43: the answer keeps only the prompts that were really made. A model that wrote 24 prompts for one picture left
 * 23 "unmade" prompts in the saved answer, so the page read the turn as unfinished and auto-continued it.
 */
export function keepPromptBlocks(text: string, keep: number): string {
  let seen = 0;
  const out = text.replace(/\n*```prompt\b[\s\S]*?```/gi, (block) => (++seen <= keep ? block : ''));
  if (seen <= keep) return text;
  // "Here are 24 pixel art prompts" → the number that was made.
  return out.replace(new RegExp(String.raw`\b(here (?:are|is)|i wrote|i made|below are)\s+${NUM}\b`, 'i'), (_m, lead: string) => `${lead} ${keep}`).replace(/\n{3,}/g, '\n\n');
}

/**
 * R45: "make a website with these (6) pictures": the chat's own pictures go on the site, never new ones (it made 7 new
 * pictures and used none of the old). True for a site/page/gallery ask that points at existing pictures and does not
 * ask for new ones.
 */
export function usesChatPictures(text: string): boolean {
  if (WANTS_NEW_PICTURES.test(text) || /\b(make|create|generate|draw)\s+(?:\w+\s+){0,2}?(?:more|new|extra|other)\s+(?:pictures?|images?)\b/i.test(text)) return false;
  return (
    /\b(site|website|web ?page|webpage|page|gallery|portfolio|slideshow)\b/i.test(text) &&
    new RegExp(String.raw`\b(these|those|the|my|our|existing|old|earlier|previous|same|made|above|all)\s+(?:${NUM}\s+|\w+\s+){0,2}?(pictures?|images?|photos?|pics?)\b`, 'i').test(text)
  );
}

/** R45: the number of pictures a site ask names ("with these 6 pictures"), else undefined. */
export function sitePictureCount(text: string): number | undefined {
  const m = new RegExp(String.raw`\b${NUM}\s+(?:\w+\s+)?(?:pictures?|images?|photos?|pics?)\b`, 'i').exec(text);
  const n = m ? num(m[1]) : NaN;
  return n >= 1 && n <= 24 ? n : undefined;
}

/**
 * R45: which of the chat's good pictures go on the site: the newest look the user kept (the good pictures made with the
 * newest recipe) when there are enough of them, else the newest good pictures. `want` = the number asked, if any.
 */
export function picturesForSite(pics: { n: number; recipe?: PictureRecipe }[], good: number[], want?: number): number[] {
  const ok = pics.filter((p) => good.includes(p.n));
  if (!ok.length) return [];
  const newest = [...ok].reverse().find((p) => p.recipe)?.recipe;
  const same = newest ? ok.filter((p) => p.recipe && recipeLabel(p.recipe) === recipeLabel(newest)) : [];
  const pickFrom = want ? (same.length >= want ? same : ok) : same.length ? same : ok;
  return (want ? pickFrom.slice(-want) : pickFrom).map((p) => p.n);
}

/**
 * R55/R56: how many pictures the last picture message of the chat made as a SET (what the user asked for, remakes not
 * counted), and whether that message is the latest answer ("right after a set"). undefined when no message made any.
 */
export function lastPictureSet(history: { role: string; events?: { type: string; [k: string]: unknown }[] }[]): { n: number; recent: boolean } | undefined {
  const answers = history.filter((m) => m.role === 'assistant');
  for (let i = answers.length - 1; i >= 0; i--) {
    const ev = answers[i].events ?? [];
    let n = 0;
    for (const e of ev) {
      const m = e.type === 'tool' && e.status === 'start' && typeof e.name === 'string' ? /^Making (\d+) pictures?$/.exec(e.name) : null;
      if (m) n += Number(m[1]);
    }
    if (!n) {
      const jobs = new Map<string, number>();
      for (const e of ev) if (e.type === 'job' && typeof e.id === 'string' && typeof e.name === 'string') jobs.set(e.id, Number(/^(\d+) pictures?$/.exec(e.name)?.[1] ?? 0));
      n = [...jobs.values()].reduce((a, b) => a + b, 0);
    }
    if (!n) n = ev.filter((e) => e.type === 'image' && e.remakeOf === undefined).length;
    if (n) return { n, recent: i === answers.length - 1 };
  }
  return undefined;
}

/** "go back to watercolor", "back to the pixel style", "return to the old look". */
const GO_BACK = /\b(?:go(?:ing)? back|back to|return to|switch back|revert|terug naar)\b/i;
/** "picture 3", "pictures 3 and 5", "#3, #5": the pictures the user names. */
const NAMED_PICTURES = /(?:\b(?:pictures?|images?|pics?|afbeeldingen?|plaatjes?)\s+|#)(\d{1,3}(?:\s*(?:,|and|en|&|\+)\s*#?\d{1,3})*)/i;

export type Restyle = { count: number; why: string; named?: number[] } | { ask: string; buttons: string[] };

/**
 * R55/R56: a look change on the pictures of this chat ("make it pixel art", "go back to watercolor") is ONE set in the
 * new look: the pictures the user names, the number the user gives, else the same number as the last set — said out
 * loud. When the last set is not right before (or unknown), the user is asked with buttons. undefined when the message
 * is no look change on existing pictures (a site, a new subject, nothing made yet).
 */
export function restyleCount(text: string, o: { chatPictures: number; last?: { n: number; recent: boolean } }): Restyle | undefined {
  if (!o.chatPictures) return undefined;
  const t = text.trim();
  if (t.length > 300 || !(ASKS_STYLE_SWITCH.test(t) || LOOK_WORDS.test(t))) return undefined;
  if (!(GO_BACK.test(t) || /\b(make|turn|do|redo|change|try|now|in|as|switch|style|look)\b/i.test(t))) return undefined;
  if (/\b(site|website|page|game|app|project|code|file|folder)\b/i.test(t)) return undefined;
  // A bare "another model" is the retry button's job, not a look change.
  if (!GO_BACK.test(t) && !/\b(art ?style|style|look|anime|manga|realistic|photo\w*|cartoon\w*|pixel(?:[- ]art)?|3d|watercolou?r|sketch\w*|painting|oil paint\w*|chibi|comic|drawn|drawing)\b/i.test(t)) return undefined;
  const named = NAMED_PICTURES.exec(t);
  if (named) {
    const ns = [...new Set(named[1].match(/\d{1,3}/g)!.map(Number))];
    return { count: ns.length, named: ns, why: `the picture${ns.length > 1 ? 's' : ''} you named (${ns.map((n) => `#${n}`).join(', ')})` };
  }
  const m = new RegExp(String.raw`\b${NUM}\b`, 'i').exec(t.replace(/\b(?:3d|2d)\b/gi, ''));
  if (m) {
    const n = num(m[1]);
    if (n >= 1 && n <= 20) return { count: n, why: `${n} as you asked` };
  }
  const last = o.last;
  if (last && (last.recent || WHOLE_SET.test(t) || GO_BACK.test(t))) return { count: Math.min(20, last.n), why: `the same number as the last set (${last.n})` };
  const n = last?.n ?? o.chatPictures;
  const buttons = n > 1 ? [`Redo all ${n} pictures`, 'Just 1 picture', ...(n >= 4 ? [`${Math.ceil(n / 2)} pictures`] : [])] : ['Just 1 picture', '4 pictures'];
  return { ask: `How many pictures in the new look?`, buttons };
}
