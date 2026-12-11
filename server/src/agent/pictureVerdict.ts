// What the local Picture check's numbers mean: the references' common tags become the prompt (Illustrious-style tags),
// and a new picture gets a score from CLIP similarity (to the references and the text) and tag overlap, plus what is
// missing. A score in doubt is handed to a vision model (qwen3-vl) for a second look. Pure, so it is easy to test.
import type { PictureCheckResult } from '../services/pictureCheck.js';

/** Tags that say how a picture was drawn or posted, not what the subject looks like. */
const META = new Set(
  'simple_background white_background grey_background transparent_background gradient_background black_background monochrome greyscale comic text english_text japanese_text speech_bubble signature watermark artist_name dated web_address twitter_username patreon_username official_art border multiple_views reference_sheet translated commentary_request highres absurdres lowres jpeg_artifacts photo_(medium) traditional_media sketch 4koma copyright_name logo character_name cropped_legs cropped_torso upper_body cowboy_shot full_body portrait close-up solo_focus looking_at_viewer'.split(
    ' ',
  ),
);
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
  const rest = tags.filter((t) => !t.character && !/^(?:rating|nsfw|explicit)/.test(t.tag)).map((t) => tagText(t.tag));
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
}

const clamp = (x: number) => Math.max(0, Math.min(1, x));
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

/**
 * A verdict from the numbers: CLIP to the references (the best three), CLIP to the text, and how many of the key
 * reference tags the picture has. ≥ pass → right; < doubt → wrong; in between → in doubt (a vision model decides).
 */
export function judgeLocal(
  r: PictureCheckResult,
  o: { common?: CommonTag[]; sfw?: boolean; pass?: number; doubt?: number },
): LocalVerdict {
  const pass = o.pass ?? 80;
  const low = o.doubt ?? 60;
  const parts: [number, number][] = [];
  const refs = [...(r.clipRefs ?? [])].sort((a, b) => b - a).slice(0, 3);
  // ViT-bigG: the same character in another picture lands around 0.75-0.9, an unrelated one under 0.5.
  if (refs.length) parts.push([clamp((mean(refs) - 0.45) / (0.85 - 0.45)), 0.5]);
  // Text similarity is much flatter: ~0.15 unrelated, ~0.33 a good match.
  if (r.clipText !== undefined) parts.push([clamp((r.clipText - 0.15) / (0.32 - 0.15)), refs.length ? 0.15 : 0.4]);
  const key = (o.common ?? []).filter((t) => t.share >= 0.6 || t.character).slice(0, 15);
  const have = new Set(Object.keys(r.tags ?? {}));
  const missing = key.filter((t) => !have.has(t.tag));
  if (key.length && r.tags) {
    const w = key.reduce((a, t) => a + t.share, 0);
    parts.push([key.filter((t) => have.has(t.tag)).reduce((a, t) => a + t.share, 0) / w, 0.35]);
  }
  const weight = parts.reduce((a, [, w]) => a + w, 0);
  let score = weight ? Math.round((parts.reduce((a, [s, w]) => a + s * w, 0) / weight) * 100) : 0;
  const problems: string[] = [];
  const add: string[] = [];
  for (const t of missing.slice(0, 5)) {
    problems.push(`missing "${tagText(t.tag).replace(/\\/g, '')}"`);
    add.push(tagText(t.tag));
  }
  const faults = new Set<string>();
  for (const t of have) for (const [rx, why] of FAULTS) if (rx.test(t) && (r.tags![t] ?? 0) >= 0.5) faults.add(why);
  for (const f of faults) problems.push(f);
  if (faults.size) score = Math.min(score, low + 5);
  if (o.sfw && (r.rating === 'explicit' || r.rating === 'questionable')) {
    problems.push(`nsfw (${r.rating}) in a safe-for-work chat`);
    score = Math.min(score, low - 1);
  }
  const verdict: LocalVerdict = { score, problems, add, ...(r.caption && { seen: r.caption.slice(0, 400) }), ...(!refs.length && !key.length && { textOnly: true }) };
  // No reference pictures and no reference tags: the prompt text is all there is to go by. That is never a pass — the
  // Gengar site showed "matches the prompt text 100%" as a pass (R24, 2026-12-11). Doubt: the vision model decides.
  if (!refs.length && !key.length) return { ...verdict, doubt: true, problems: [...new Set([...problems, 'no reference pictures to compare with'])] };
  if (!weight) return { ...verdict, doubt: true };
  if (score >= pass && !faults.size) return { ...verdict, ok: true };
  // Only the text to go by (no reference pictures, no reference tags): CLIP text similarity is flat and low for a
  // right picture too (a correct Gengar scored 51%), so a low score alone never says "wrong": the vision model decides.
  if (score < low) return { ...verdict, ok: false, ...(!problems.length && { problems: ['does not look like the references'] }) };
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
