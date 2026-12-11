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
