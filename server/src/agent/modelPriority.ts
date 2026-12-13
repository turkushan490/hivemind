// R78: which picture model draws, decided in ONE place. The order:
//   (a) the model the user named in this or a recent message ("go back to wai", "use Y", a button pick),
//   (b) a model the user gave 👍 (liked),
//   (c) the look of the pictures before in this chat (R32),
//   (d) the automatic pick (the LoRA that fits and its family).
// "Keeping the look" never beats (a); "as asked" / "the model you asked for" is only written for (a).
import type { PictureStyle } from './chatImages.js';

export type StyleSource = 'asked' | 'liked' | 'kept' | 'auto';

const base = (m: string) =>
  m
    .split(/[\\/]/)
    .pop()!
    .replace(/\.(safetensors|ckpt|gguf)$/i, '')
    .toLowerCase();
export const sameModel = (a: string | undefined, b: string | undefined) => !!a && !!b && base(a) === base(b);

/**
 * What decides the model of the next pictures. `asked`: the checkpoint the user named (installed file); `liked`: the
 * model of their 👍 preference; `kept`: the recipe of the chat's last pictures.
 */
export function pictureChoice(o: { asked?: string; liked?: string; kept?: PictureStyle }): { use: StyleSource; model?: string } {
  if (o.asked) return { use: 'asked', model: o.asked };
  // A 👍 model that IS the kept look: keep the whole recipe (its LoRAs too).
  if (o.liked && !sameModel(o.liked, o.kept?.model)) return { use: 'liked', model: o.liked };
  if (o.kept?.model) return { use: 'kept', model: o.kept.model };
  return { use: 'auto' };
}

/** Why a given recipe draws, for the 🎨 note: never "as asked" unless the user named it. */
export type GivenWhy = 'asked' | 'kept' | 'redo' | 'agent' | 'liked';
export function givenWhyText(why: GivenWhy | undefined): string {
  switch (why) {
    case 'asked':
      return 'the model you asked for';
    case 'kept':
      return 'keeping the look of the pictures before';
    case 'redo':
      return 'the recipe of the picture it remakes';
    case 'liked':
      return 'the model you gave 👍';
    default:
      return 'chosen by the agent';
  }
}

/**
 * R78: the short name to search reference pictures for: the character's name, never a whole description ("exactly
 * one Snorlax: a huge round dark-teal Pokémon …" was searched as is). The name found in it (`find`: a capitalized
 * name, else one an installed LoRA has), else nothing: the pictures are then checked against the prompt.
 */
export function referenceName(subject: string | undefined, find: (text: string) => string | undefined): string | undefined {
  const s = (subject ?? '').trim();
  return s ? find(s.slice(0, 600)) : undefined;
}
