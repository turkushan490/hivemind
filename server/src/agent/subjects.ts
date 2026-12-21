// R79: who is in the picture. Several named characters each get their own subject, LoRA and references; the chat's
// established character stays the subject when a message does not name anyone new ("now on a street"), and a scene
// ("boy holding hand, street scene") is never a reference search. Pure, so it is easy to test.
import type { PictureStyle } from './chatImages.js';
import { familyOf, loraSubject, matchLoras, namedSubjects, sentenceStartNames, type LoraEntry } from './picturePlan.js';
import type { CommonTag } from './pictureVerdict.js';

const short = (n: string) => n.split(/[\\/]/).pop()!;
const key = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/_\(.*?\)$/, '')
    .replace(/[_-]+/g, ' ')
    .replace(/[^a-z0-9 ]/g, '')
    .trim();

/** Two names for the same character ("Snorlax" / "snorlax_(pokemon)", "Miku" / "hatsune_miku"). */
export function sameName(a: string, b: string): boolean {
  const x = key(a);
  const y = key(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const xs = x.split(' ').filter((w) => w.length > 2);
  const ys = y.split(' ').filter((w) => w.length > 2);
  return xs.some((w) => ys.includes(w));
}

/**
 * The characters of a picture request, the chat's established one first. `earlier` = the user's earlier messages
 * (oldest first). A message that names nobody keeps the last named character(s) of the chat; a message that names a
 * new one next to the established one ("add Sophocles holding Snorlax's hand") gets both; a message that names only a
 * new one replaces it.
 *
 * R139: `prompts` = what the pictures will really show. A word that is only capitalized because it starts a sentence
 * must be named there too: "Oké I want 4 images of nidoking" fetched references of "Oké" (food packaging), and 40+
 * right Nidokings failed on "missing food focus" (2026-12-21).
 */
export function chatSubjects(text: string, earlier: string[], loraNames: string[] = [], prompts = ''): string[] {
  const shown = key(prompts);
  const promptNames = prompts ? namedSubjects(prompts) : [];
  const named = (t: string) => {
    const unsure = promptNames.length ? sentenceStartNames(t) : [];
    const n = namedSubjects(t).filter((x) => !unsure.includes(x) || ` ${shown} `.includes(` ${key(x)} `));
    if (n.length) return n;
    const l = loraSubject(t, loraNames);
    return l ? [l] : [];
  };
  const now = named(text);
  let before: string[] = [];
  for (let i = earlier.length - 1; i >= 0 && !before.length; i--) before = named(earlier[i] ?? '');
  if (!now.length) return before.slice(0, 3);
  // The established character goes first when this message names it too ("…holding Snorlax's hand").
  const kept = before.filter((b) => now.some((n) => sameName(n, b)));
  const out = [...kept.map((b) => now.find((n) => sameName(n, b))!), ...now.filter((n) => !kept.some((b) => sameName(n, b)))];
  return out.slice(0, 3);
}

const runsOn = (lora: string, ck: string) => {
  const XL = new Set(['sdxl', 'illustrious', 'pony']);
  return lora === ck || (lora !== 'pony' && ck !== 'pony' && XL.has(lora) && XL.has(ck));
};

/**
 * R79: a LoRA for every named character the style has none for, of a family that runs on the checkpoint (an installed
 * "Sophocles" LoRA for illustrious next to a wai checkpoint). Matched by its name or trigger words naming THAT character,
 * never on a generic word. The checkpoint is never switched for it.
 */
export function characterLoras(names: string[], style: PictureStyle | undefined, loras: LoraEntry[], o: { sfw?: boolean } = {}): { style: PictureStyle | undefined; triggers: string[]; added: { name: string; for: string }[] } {
  if (!style || style.arch === 'flux2' || !names.length) return { style, triggers: [], added: [] };
  const ck = familyOf(style.model);
  const have = [...(style.loras ?? [])];
  const triggers: string[] = [];
  const added: { name: string; for: string }[] = [];
  const words = (n: string) => n.replace(/\.(safetensors|ckpt|pt)$/i, '').replace(/([a-z])([A-Z])/g, '$1 $2');
  for (const who of names) {
    const covers = (name: string, triggerWords: string[] = []) => [words(short(name)), ...triggerWords].some((t) => sameName(t, who));
    if (have.some((l) => covers(l.name, loras.find((x) => x.name === l.name)?.triggers))) continue;
    const pick = matchLoras(who, loras)
      .map((m) => m.lora)
      .filter((l) => covers(l.name, l.triggers.slice(0, 8)) && runsOn(l.family, ck) && !(o.sfw !== false && /nsfw|nude|naked|sex|porn|hentai|lewd/i.test(l.name)))
      // Same family as the checkpoint first, then the shortest name (the plain character LoRA, not an outfit variant).
      .sort((a, b) => Number(b.family === ck) - Number(a.family === ck) || a.name.length - b.name.length)[0];
    if (!pick) continue;
    have.push({ name: pick.name, strength: 0.8 });
    added.push({ name: pick.name, for: who });
    triggers.push(...pick.triggers.slice(0, 2));
  }
  if (!added.length) return { style, triggers: [], added };
  // Two character LoRAs at full strength fight each other: each at 0.8 at most.
  const loraList = have.map((l) => ({ ...l, strength: Math.min(l.strength ?? 0.8, 0.8) }));
  return { style: { ...style, loras: loraList }, triggers: [...new Set(triggers.filter(Boolean))], added };
}

/** Tags that are a print / pattern on clothing ("character_print", "pokemon_print", "pikachu_print"). */
const PRINT = /(?:^|_)print$|^print_/;

/**
 * R79: the references' tags of ANOTHER character are not the subject's look: Sophocles' references share "pikachu,
 * character print" (his shirt) and the check then wanted Pikachu. A character tag that does not name the subject is
 * dropped when another one names it, or when the references share a print tag (the print itself is kept: it is the
 * clothing).
 */
export function forSubject(common: CommonTag[], subject: string | undefined): CommonTag[] {
  if (!subject) return common;
  const isSubject = (t: string) => sameName(t, subject);
  const printed = common.some((t) => PRINT.test(t.tag));
  const named = common.some((t) => t.character && isSubject(t.tag));
  if (!printed && !named) return common;
  return common.filter((t) => !t.character || isSubject(t.tag));
}

const SCENE_WORDS =
  /\b(?:holding|hand|hands|hug|hugging|walking|running|sitting|standing|looking|each other|together|happy|sad|smil\w*|street|scene|park|city|forest|beach|background|room|sky|night|day|sunset|view|pose|posing|with|and)\b/gi;

/**
 * R79: a reference search for a SCENE ("boy holding hand, happy, looking at each other, street scene") instead of a
 * character: no name in it and mostly pose/place words. Such a search finds random pictures that fail every check.
 */
export function sceneQuery(q: string): boolean {
  const t = q.trim();
  if (!t || namedSubjects(t).length) return false;
  const words = t.toLowerCase().match(/\p{L}+/gu) ?? [];
  const scene = (t.match(SCENE_WORDS) ?? []).length;
  return words.length >= 3 && (scene >= 2 || t.split(',').length >= 3);
}
