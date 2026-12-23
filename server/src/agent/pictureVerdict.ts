// What the local Picture check's numbers mean: the references' common tags become the prompt (Illustrious-style tags),
// and a new picture gets a score from CLIP similarity (to the references and the text) and tag overlap, plus what is
// missing. A score in doubt is handed to a vision model (qwen3-vl) for a second look. Pure, so it is easy to test.
import type { PictureCheckResult } from '../services/pictureCheck.js';
import { namedSubject } from './picturePlan.js';
import { lookAlikeName } from './promptClean.js';

/** Tags that say how a picture was drawn or posted, not what the subject looks like. */
const META = new Set(
  'simple_background white_background grey_background transparent_background gradient_background black_background monochrome greyscale comic text english_text japanese_text speech_bubble signature watermark artist_name dated web_address twitter_username patreon_username official_art border multiple_views reference_sheet translated commentary_request highres absurdres lowres jpeg_artifacts photo_(medium) traditional_media sketch 4koma copyright_name logo character_name text_focus parody meme english_text japanese_text chinese_text speech_bubble comic_cover cover_page magazine_cover title text_only_page cropped_legs cropped_torso upper_body cowboy_shot full_body portrait close-up solo_focus looking_at_viewer'.split(
    ' ',
  ),
);
/**
 * R71: tags of the SCENE, not of the character: pose, expression, where it looks, the background, how many there are.
 * The references (other pictures of the character) share them by chance ("sitting", "smile", "closed eyes", "facing
 * viewer"): a new picture with another pose or a second subject is not wrong for missing them. Only what the character
 * looks like (colours, body, features) is compared. "solo"/"no humans" are kept apart: see sceneCount.
 */
const SCENE =
  /^(?:sitting|standing|lying|kneeling|squatting|crouching|walking|running|jumping|flying|sleeping|resting|eating|holding\w*|on_(?:back|side|stomach|ground|grass|bed|floor)|all_fours|facing_\w+|looking_\w+|(?:closed|open|half-closed|half_closed)_(?:mouth|eyes)|smile|smiling|grin|blush|happy|:\w|;\w|\^_\^|zzz|sweat|tears|\w*_background|background|outdoors|indoors|day|night|sky|cloud|clouds|grass|tree|trees|nature|water|beach|forest|field|scenery|window|bed|pillow|full_body|upper_body|cowboy_shot|portrait|close-up|from_\w+|solo_focus|pokemon_\(creature\)|pokemon_\(game\)|official_art|fanart)$/;
/** R71: tags that say how many subjects (and whether a human) are in the picture. */
const COUNT = /^(?:solo|no_humans|\d\+?(?:boy|girl|other)s?|multiple_\w+|human|male_focus|female_focus|couple|group)$/;
/** R71: a scene tag (pose, expression, background) — never required from the references. */
export const isSceneTag = (t: string) => SCENE.test(t);
/** R71: a count tag ("solo", "no humans", "1boy"…). */
export const isCountTag = (t: string) => COUNT.test(t);

/**
 * R71: the request has a human or a second subject next to the character ("Snorlax with a man", "Pikachu and Ash",
 * "two Eevees", "Mew met een meisje"). Then "solo"/"no humans" from the references fight the request: never required,
 * never added to the prompt, and never a real fault when missing.
 */
export function hasOthers(text: string | undefined): boolean {
  const t = ` ${(text ?? '').toLowerCase().replace(/\bno[ _]humans?\b|\bnot? (?:a )?(?:human|person|people)\b|\bsolo\b|\bsingle character\b|\b(?:human|person) (?:face|costume)\b/g, ' ')} `;
  if (/\b(?:man|men|woman|women|boy|boys|girl|girls|guy|guys|lady|ladies|person|people|human|humans|kid|kids|child|children|trainer|owner|friend|friends|couple|family|\d\+?(?:boy|girl)s?|vrouw|vrouwen|jongen|jongens|meisje|meisjes|persoon|personen|mensen|mens|kind|kinderen|vriend|vriendin)\b/.test(t)) return true;
  if (/\b(?:group of|together|samen|each other|elkaar)\b/.test(t)) return true;
  // "X with Y" / "X and Y" / "X met Y" / "X en Y" where Y is a named one (a capitalised name in the original text).
  return /\b(?:with|and|met|en|next to|naast|beside)\s+(?:a |an |the |de |het |een )?[A-Z][a-z]{2,}/.test(text ?? '') && !/^(?:[A-Z][a-z]+ ){0,2}(?:style|colou?rs?|background)\b/.test(text ?? '');
}

/** R141: what a product photo or advert shares ("still life", "food focus", "product placement"): never a character's look. */
const THING = /^(?:still_life|food|food_\w+|\w+_focus|product_\w+|ad|can|soda_can|bottle|package|packaging|label|brand_name_imitation|logo_parody|\w+_parody|no_\w+)$/;

/** R71: the reference tags a new picture must have: what the character looks like, never the scene of the references. */
export function characterTags(common: CommonTag[], o: { others?: boolean } = {}): CommonTag[] {
  return common.filter((t) => t.character || (!isSceneTag(t.tag) && !isStyleTag(t.tag) && (!THING.test(t.tag) || t.tag === 'no_humans') && (!isCountTag(t.tag) || (!o.others && (t.tag === 'solo' || t.tag === 'no_humans')))));
}

/**
 * R75: tags of the drawing STYLE, not of the character ("realistic", "photorealistic", "anime coloring", "3d"): the
 * references' style is never required of a picture ('missing "realistic"' failed a picture on references of the wrong
 * subject). What the user asked for decides the style.
 */
const STYLE = /^(?:realistic|photorealistic|photo-referenced|hyperrealistic|anime_coloring|anime_screencap|official_style|3d|cgi|blender_\(medium\)|chibi|pixel_art|oekaki|flat_color|cel_shading|lineart|painting_\(medium\)|watercolor_\(medium\)|oil_painting_\(medium\)|acrylic_paint_\(medium\)|digital_media_\(medium\)|marker_\(medium\)|pencil_\(medium\)|colored_pencil_\(medium\)|cosplay|photo_background|film_grain|retro_artstyle|1990s_\(style\)|1980s_\(style\)|cover|game_cg|realistic_\w+)$/;
export const isStyleTag = (t: string) => STYLE.test(t);

/** Tags that make a picture wrong whatever was asked. */
const FAULTS: [RegExp, string][] = [
  [/^(?:multiple_views|reference_sheet|split_screen)$/, 'several views in one picture'],
  [/^(?:text|english_text|speech_bubble|watermark|signature|artist_name|web_address)$/, 'text or a watermark in the picture'],
  [/^(?:extra_(?:arms|legs|fingers|digits|limbs|eyes|heads?)|bad_(?:anatomy|hands)|fused_fingers|missing_fingers)$/, 'broken anatomy'],
  [/^(?:duplicate|clone)$/, 'duplicate subject'],
];

export interface CommonTag {
  tag: string;
  /** Share of the references that have it (0..1). */
  share: number;
  score: number;
  character?: boolean;
}

/**
 * R78: references of the wrong thing ("We've" → text/parody pictures): no tag they share names a character or the
 * subject, and they share almost no look tags. Then they
 * say nothing about the subject: their tags are never required of a picture nor added to its prompt.
 */
export function refsRelated(common: CommonTag[], subject = ''): boolean {
  const words = subject.toLowerCase().split(/[^a-z0-9à-ÿ]+/).filter((w) => w.length >= 3);
  if (common.some((t) => t.character || words.some((w) => t.tag.toLowerCase().includes(w)))) return true;
  // A character the tagger does not know by name: most references still share its look (shell, claws, brown eyes…).
  return characterTags(common).filter((t) => t.share >= 0.6).length >= 3;
}

/** The tags most references share (character tags first), best first. */
export function commonTags(refs: PictureCheckResult[], o: { minShare?: number; max?: number } = {}): CommonTag[] {
  const usable = refs.filter((r) => r.tags && Object.keys(r.tags).length);
  if (!usable.length) return [];
  const count = new Map<string, { n: number; sum: number; character: boolean }>();
  for (const r of usable)
    for (const [t, s] of Object.entries(r.tags!)) {
      if (META.has(t)) continue;
      const c = count.get(t) ?? { n: 0, sum: 0, character: false };
      c.n++;
      c.sum += s;
      c.character ||= !!r.characters?.includes(t);
      count.set(t, c);
    }
  const minShare = o.minShare ?? (usable.length >= 4 ? 0.4 : 0.5);
  return [...count.entries()]
    .map(([tag, c]) => ({ tag, share: c.n / usable.length, score: c.sum / c.n, ...(c.character && { character: true }) }))
    .filter((t) => t.share >= minShare)
    .sort((a, b) => Number(!!b.character) - Number(!!a.character) || b.share - a.share || b.score - a.score)
    .slice(0, o.max ?? 30);
}

/** A Danbooru tag as prompt text: "long_tail" → "long tail", "mew_(pokemon)" → "mew \(pokemon\)". */
export const tagText = (t: string) => t.replace(/_/g, ' ').replace(/([()])/g, '\\$1');

/** An Illustrious-style prompt: quality tags, the character, the subject, then the shared look tags. */
export function promptFromTags(subject: string, tags: CommonTag[], o: { sfw?: boolean; max?: number } = {}): string {
  const chars = tags.filter((t) => t.character).map((t) => tagText(t.tag));
  // R71: the look of the character only — the pose, background and "solo/no humans" of the references are the
  // references' scene, not the one asked for (they made the man of "Snorlax with a man" disappear). A lone creature
  // still gets "no humans, solo" from guardCreature when its pictures are made.
  const rest = characterTags(tags, { others: true }).filter((t) => !t.character && !/^(?:rating|nsfw|explicit)/.test(t.tag)).map((t) => tagText(t.tag));
  const parts = ['masterpiece', 'best quality', 'amazing quality', ...chars, subject.trim(), ...rest.slice(0, o.max ?? 20)];
  if (o.sfw) parts.push('safe');
  const seen = new Set<string>();
  return parts.filter((p) => p && !seen.has(p.toLowerCase()) && seen.add(p.toLowerCase())).join(', ');
}

export interface LocalVerdict {
  /** 0..100: how alike / how right. */
  score: number;
  /** true ≥ pass, false < doubt, undefined = in doubt (ask the vision model). */
  ok?: boolean;
  doubt?: boolean;
  problems: string[];
  /** Tags to add to the prompt (what was missing). */
  add: string[];
  /** Only the prompt text to compare with (no reference pictures, no reference tags): the score is no "alike". */
  textOnly?: boolean;
  seen?: string;
  /** R53: a real problem (another creature, a human, a second copy, broken anatomy, text, nsfw) — not only small details. */
  real?: boolean;
  /** R153: the caption names a look-alike ("Nidoqueen" for Nidoking): never a pass without a tie-break. */
  lookAlike?: string;
}

/**
 * R53: missing reference tags that are real problems on their own: "solo" missing is a second copy, "no humans" missing
 * is a human in the picture. Every other missing tag (cannon, eye colour, closed mouth, standing…) is a small detail
 * that never fails a picture by itself (Blastoise failed again and again on "missing cannon" / "missing brown eyes").
 */
const REAL_MISSING: Record<string, string> = { solo: 'a second copy', no_humans: 'a human in the picture' };

/**
 * R143: the subject's name, also when it is written in lower case: "nidoking" (from find_references) named nobody, so a
 * Nidoqueen in the caption was never "another character" and passed in doubt. A lower-case subject only counts as a
 * name when it is ONE word after the generic ones ("nidoking pokemon" → Nidoking); "a blue turtle" names nobody.
 */
export function subjectName(subject: string | undefined): string | undefined {
  if (!subject) return undefined;
  const named = namedSubject(subject);
  if (named) return named;
  const words = subject
    .toLowerCase()
    .replace(/\\?\([^)]*\\?\)/g, ' ')
    .split(/[^\p{L}\p{N}'-]+/u)
    .filter((w) => w && !/^(?:pok[eé]mon|character|creature|the|a|an|of|art|anime|fanart|picture|pictures|image|images|official)$/.test(w));
  return words.length === 1 && words[0].length >= 4 && /^\p{L}/u.test(words[0]) ? words[0][0].toUpperCase() + words[0].slice(1) : undefined;
}

/**
 * R143: the caption clearly names this part ("a long tail", "with sharp claws") — not negated ("without a tail", "no
 * tail", "the tail is not visible"). The check said 'missing "tail"' while its own caption said "a long tail".
 * Never a count tag ("solo", "no humans") and never a character tag: a caption cannot tell those.
 */
export function captionHas(caption: string | undefined, tag: string): boolean {
  if (!caption || isCountTag(tag) || /\(/.test(tag)) return false;
  const words = tag.replace(/_/g, ' ').toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length || words.length > 3) return false;
  const head = words[words.length - 1];
  const mods = words.slice(0, -1);
  const isHead = (w: string) => w === head || w === `${head}s` || `${w}s` === head || w === `${head}es`;
  const NEG = /^(?:no|not|without|lacks?|lacking|missing|absent|nor|never|hidden|none)$/;
  for (const clause of caption.toLowerCase().split(/[.;!?]|,|\bbut\b|\bwhile\b|\bwhereas\b/)) {
    const cw = clause.match(/[\p{L}\p{N}'-]+/gu) ?? [];
    for (let i = 0; i < cw.length; i++) {
      if (!isHead(cw[i])) continue;
      const before = cw.slice(Math.max(0, i - 4), i);
      if (mods.some((m) => !before.includes(m))) continue;
      const after = cw.slice(i + 1, i + 4);
      if (before.some((w) => NEG.test(w)) || (/^(?:is|are)$/.test(after[0] ?? '') && after.slice(1).some((w) => NEG.test(w) || w === 'not'))) continue;
      return true;
    }
  }
  return false;
}

/** R53: the LoRA list has one made for this subject ("XLBlastoiseV2.safetensors" for Blastoise). */
export function loraFitsSubject(loras: string[] | undefined, subject: string | undefined): boolean {
  const name = subjectName(subject);
  if (!name || !loras?.length) return false;
  const k = nameKey(name).replace(/\s+/g, '');
  return k.length > 2 && loras.some((l) => nameKey(l.split('/').pop() ?? l).replace(/\s+/g, '').includes(k));
}

const clamp = (x: number) => Math.max(0, Math.min(1, x));
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

/**
 * A verdict from the numbers: CLIP to the references (the best three), CLIP to the text, and how many of the key
 * reference tags the picture has. ≥ pass → right; < doubt → wrong; in between → in doubt (a vision model decides).
 */
/** A character name as plain lower-case words: "Nidoqueen", "nidoqueen_(pokemon)" → "nidoqueen". */
const nameKey = (s: string) => s.toLowerCase().replace(/_\(.*?\)$/, '').replace(/[_-]+/g, ' ').replace(/[^a-z0-9 ]/g, '').trim();

/**
 * R36: the caption (or the tagger's character tags) names ANOTHER character than the subject: that character, else
 * undefined. "Digital illustration of the Pokémon character Nidoqueen" for a Blastoise is wrong, whatever the score.
 * Only for a subject with a name; a caption without a name says nothing.
 */
export function otherCharacter(r: Pick<PictureCheckResult, 'caption' | 'characters'>, subject: string | undefined): string | undefined {
  // R143: also a lower-case subject ("nidoking"): it named nobody, so Nidoqueen pictures passed in doubt.
  const want = subjectName(subject);
  if (!want) return undefined;
  const w = nameKey(want);
  const subj = nameKey(subject ?? '');
  const same = (name: string) => {
    const k = nameKey(name);
    return !!k && (k === w || subj.includes(k) || k.includes(w) || k.split(' ').some((x) => x.length > 2 && w.split(' ').includes(x)));
  };
  const named: string[] = [];
  for (const m of (r.caption ?? '').matchAll(/\b(?:pok[eé]mon(?:\s+character)?|character|named|called|depicts|depicting|of)\s*,?\s+([A-Z][\w'’-]{2,}(?:\s+[A-Z][\w'’-]{2,})?)/g)) {
    const name = m[1].replace(/['’]s$/, '');
    // Words that only start a sentence ("of A …", "of Digital…") are no names.
    if (/^(?:A|An|The|This|That|Its|His|Her|Their|Digital|Illustration|Watercolor|Watercolour|Anime|Cartoon|Pokemon|Pokémon|Character)$/i.test(name.split(/\s+/)[0])) continue;
    named.push(name);
  }
  if (named.length && !named.some(same)) return named[0];
  const chars = (r.characters ?? []).filter(Boolean);
  if (chars.length && !chars.some(same)) return nameKey(chars[0]).replace(/\b\w/g, (c) => c.toUpperCase());
  return undefined;
}

export function judgeLocal(
  r: PictureCheckResult,
  o: { common?: CommonTag[]; sfw?: boolean; pass?: number; doubt?: number; subject?: string; loras?: string[]; others?: boolean },
): LocalVerdict {
  const pass = o.pass ?? 80;
  const low = o.doubt ?? 60;
  const parts: [number, number][] = [];
  const refs = [...(r.clipRefs ?? [])].sort((a, b) => b - a).slice(0, 3);
  // ViT-bigG: the same character in another picture lands around 0.75-0.9, an unrelated one under 0.5.
  if (refs.length) parts.push([clamp((mean(refs) - 0.45) / (0.85 - 0.45)), 0.5]);
  // Text similarity is much flatter: ~0.15 unrelated, ~0.33 a good match.
  if (r.clipText !== undefined) parts.push([clamp((r.clipText - 0.15) / (0.32 - 0.15)), refs.length ? 0.15 : 0.4]);
  // R71: only the character's look (no pose, background or count tags of the references; no "solo"/"no humans" when a
  // human or a second subject was asked for).
  const key = characterTags(o.common ?? [], { others: o.others }).filter((t) => t.share >= 0.6 || t.character).slice(0, 15);
  const have = new Set(Object.keys(r.tags ?? {}));
  // R143: a part the caption clearly names counts as there ("a long tail" while the tagger missed "tail").
  for (const t of key) if (!have.has(t.tag) && captionHas(r.caption, t.tag)) have.add(t.tag);
  const missing = key.filter((t) => !have.has(t.tag));
  if (key.length && r.tags) {
    const w = key.reduce((a, t) => a + t.share, 0);
    parts.push([key.filter((t) => have.has(t.tag)).reduce((a, t) => a + t.share, 0) / w, 0.35]);
  }
  // R53: the same score with the small missing details counted as present (only "solo"/"no humans" still count).
  const lenient = parts.slice();
  if (key.length && r.tags) {
    const w = key.reduce((a, t) => a + t.share, 0);
    lenient[lenient.length - 1] = [key.filter((t) => have.has(t.tag) || !REAL_MISSING[t.tag] || o.others).reduce((a, t) => a + t.share, 0) / w, 0.35];
  }
  const weight = parts.reduce((a, [, w]) => a + w, 0);
  let score = weight ? Math.round((parts.reduce((a, [s, w]) => a + s * w, 0) / weight) * 100) : 0;
  const problems: string[] = [];
  const add: string[] = [];
  const faults = new Set<string>();
  let realMissing = false;
  for (const t of missing.filter((x) => !META.has(x.tag)).slice(0, 5)) {
    problems.push(`missing "${tagText(t.tag).replace(/\\/g, '')}"`);
    add.push(tagText(t.tag));
    if (REAL_MISSING[t.tag] && !o.others) realMissing = true;
  }
  for (const t of have) for (const [rx, why] of FAULTS) if (rx.test(t) && (r.tags![t] ?? 0) >= 0.5) faults.add(why);
  for (const f of faults) problems.push(f);
  if (faults.size) score = Math.min(score, low + 5);
  // R36: it shows another character (the caption or the tagger names it): wrong, whatever the numbers say.
  // R53: not when a LoRA made for the subject drew it and the shape fits (score at the doubt bar or above): the
  // captioner then names a look-alike (Blastoise read as "Slowking", "Rhydon", "Slowpoke") — that name is no proof.
  const named = otherCharacter(r, o.subject);
  // R153: the caption named Nidoqueen for a Nidoking on nearly every picture, and they passed as "looks right": the
  // name was only read after "Pokémon"/"character"/"of" ("A purple Nidoqueen stands …" named nobody), and with a LoRA
  // for the subject a named look-alike was ignored altogether. Now a look-alike name anywhere in the caption is never
  // a pass by itself: the tagger's character tag or the second look breaks the tie, else it is "not sure".
  const want = subjectName(o.subject);
  const tagsSaySubject = !!want && (r.characters ?? []).some((c) => nameKey(c).includes(nameKey(want)));
  // R53 stays: with the subject's LoRA, a caption naming some other creature ("Slowpoke" for Blastoise) is no proof;
  // only a name that looks like the subject's ("Nidoqueen" for Nidoking) keeps it from passing.
  const similar = want ? lookAlikeName(r.caption, want) : undefined;
  const loraLook = score >= low && loraFitsSubject(o.loras, o.subject);
  const other = named && !loraLook && !tagsSaySubject ? named : undefined;
  const lookAlike = !other && !tagsSaySubject && similar && (!named || named.toLowerCase().startsWith(similar.toLowerCase().slice(0, 4))) ? similar : undefined;
  if (other) {
    problems.unshift(`shows ${other}, not ${subjectName(o.subject) ?? 'the subject'}`);
    score = Math.min(score, low - 1);
    faults.add('another character');
  }
  if (o.sfw && (r.rating === 'explicit' || r.rating === 'questionable')) {
    problems.push(`nsfw (${r.rating}) in a safe-for-work chat`);
    score = Math.min(score, low - 1);
    faults.add('nsfw');
  }
  const real = faults.size > 0 || realMissing || score < low - 15;
  const verdict: LocalVerdict = { score, problems, add, ...(r.caption && { seen: r.caption.slice(0, 400) }), ...(!refs.length && !key.length && { textOnly: true }), ...(real && { real: true }) };
  // No reference pictures and no reference tags: the prompt text is all there is to go by. That is never a pass — the
  // Gengar site showed "matches the prompt text 100%" as a pass (R24, 2026-12-11). Doubt: the vision model decides.
  // Another character named: wrong at once, also without references (never "in doubt" and passed by a second look).
  if (other) return { ...verdict, ok: false };
  if (lookAlike) return { ...verdict, doubt: true, lookAlike, problems: [...problems, `the caption names ${lookAlike}, not ${want}`] };
  if (!refs.length && !key.length) return { ...verdict, doubt: true, problems: [...new Set([...problems, 'no reference pictures to compare with'])] };
  if (!weight) return { ...verdict, doubt: true };
  if (score >= pass && !faults.size) return { ...verdict, ok: true };
  // Only the text to go by (no reference pictures, no reference tags): CLIP text similarity is flat and low for a
  // right picture too (a correct Gengar scored 51%), so a low score alone never says "wrong": the vision model decides.
  // R53: under the bar only because of small missing details (with them counted as present it reaches the bar):
  // in doubt (a second look), never wrong on details alone. The user's bands still decide everything else (R28).
  const lenientScore = weight ? Math.round((lenient.reduce((a, [x, w]) => a + x * w, 0) / weight) * 100) : 0;
  const onlyDetails = !real && missing.length > 0 && lenientScore >= low;
  if (score < low && !onlyDetails) return { ...verdict, ok: false, real: true, ...(!problems.length && { problems: ['does not look like the references'] }) };
  return { ...verdict, doubt: true };
}

/** "Picture 1: 88% alike, missing tail → adding 'long tail'". */
export function verdictLine(n: number, v: LocalVerdict): string {
  const what = v.ok === true ? 'looks right' : v.ok === false ? 'wrong' : 'in doubt';
  const miss = v.problems.length ? `, ${v.problems.slice(0, 3).join(', ')}` : '';
  const fix = v.ok !== true && v.add.length ? ` → adding '${v.add.slice(0, 3).join("', '")}'` : '';
  // No references: "100% alike" said nothing (2026-12-11) — it only matched the prompt text.
  // No percentage and no "passed": without references a score says nothing about the subject (R24).
  if (v.textOnly) return `Picture ${n}: no reference pictures to compare with — not a pass (${what})${miss}${fix}`;
  return `Picture ${n}: ${v.score}% alike (${what})${miss}${fix}`;
}

/**
 * R37: a "what I see" that only repeats the prompt ("A watercolor-style close-up of Blastoise's face … as requested."):
 * the checker did not look (a model that cannot see, or one that paraphrased the prompt). Such an answer is no check.
 */
export function echoesPrompt(seen: string | undefined, prompt: string | undefined): boolean {
  if (!seen?.trim()) return false;
  if (/\bas (?:requested|asked|described|specified|instructed|prompted)\b|\bmatches the (?:prompt|description)\b/i.test(seen)) return true;
  if (!prompt?.trim()) return false;
  const words = (t: string) => t.toLowerCase().match(/[a-zà-ÿ]{4,}/g) ?? [];
  const inPrompt = new Set(words(prompt));
  const w = words(seen);
  if (w.length < 4) return false;
  if (w.filter((x) => inPrompt.has(x)).length / w.length < 0.8) return false;
  // R53: an honest look at a picture made from a long, detailed prompt uses the prompt's words too ("Blastoise standing
  // in shallow water, brown shell, two cannons"): only a COPY counts — six or more prompt words in a row, in order.
  const p = words(prompt);
  for (let i = 0; i + 6 <= w.length; i++) {
    const run = w.slice(i, i + 6).join(' ');
    if (` ${p.join(' ')} `.includes(` ${run} `)) return true;
  }
  return false;
}
