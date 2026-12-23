// R143: a wrong picture is fixed by WHAT is wrong with it, never by a new seed alone. Five tries of a Nidoking had the
// very same prompt: the log said "adding 'tail'", but the prompt already had "tail", so nothing changed. Now every
// missing part climbs a ladder (added → right behind the subject at weight 1.25 → 1.45 → "still missing at the top"),
// words that fight the fix go out ("closed eyes" vs an eye colour), another character drawn puts the wanted name first
// and stronger and the wrong one in the negative. The level is read back from the prompt a picture was really made
// with, so a remake in a later turn goes on from where the last one stopped. Pure, so it is easy to test.

/** What the picture checks of a turn taught: every next picture (also of a later job of the turn) starts with it. */
export interface PictureFix {
  /** Tags added at the end of the prompt (escaped like the prompt: "mew \(pokemon\)"). */
  prompt: Set<string>;
  /** Tags for the negative prompt. */
  negative: Set<string>;
  /** R143: tags moved right behind the subject with a ComfyUI weight (plain lower-case tag → weight; 1 = moved only). */
  boost?: Map<string, number>;
  /** R143: words taken out of the prompt because they fight a fix ("closed eyes" when the eyes must show). */
  drop?: Set<string>;
  /** R143: another character was drawn: the wanted one first, at this weight. */
  lead?: { name: string; weight: number };
  /** R143: tags that are not fixed because the user asked for what hides them (said once). */
  kept?: Set<string>;
}

export const newPictureFix = (): PictureFix => ({ prompt: new Set(), negative: new Set(), boost: new Map(), drop: new Set(), kept: new Set() });

/** The weights a tag climbs: plain, then 1.25, then 1.45 at most (more breaks SDXL pictures). */
export const TOP_WEIGHT = 1.45;
const nextWeight = (w: number): number | undefined => (w < 1 ? 1 : w < 1.25 ? 1.25 : w < TOP_WEIGHT ? TOP_WEIGHT : undefined);

const rx = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** A tag as plain lower-case words: "mew \(pokemon\)" → "mew (pokemon)". */
export const plainTag = (t: string) => t.replace(/\\([()])/g, '$1').replace(/_/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
const escTag = (t: string) => t.replace(/([()])/g, '\\$1');
const unesc = (p: string) => p.toLowerCase().replace(/\\([()])/g, '$1');
const word = (t: string) => new RegExp(`(?<![\\p{L}\\p{N}])${rx(t)}(?![\\p{L}\\p{N}])`, 'u');

/** The weight a tag has in a prompt: 0 not in it, 1 plain, w for "(tag:w)". */
export function levelIn(prompt: string, tag: string): number {
  const t = plainTag(tag);
  const low = unesc(prompt);
  const m = low.match(new RegExp(`\\(\\s*${rx(t)}\\s*:\\s*(\\d+(?:\\.\\d+)?)\\s*\\)`));
  if (m) return Number(m[1]);
  return word(t).test(low) ? 1 : 0;
}

/** A tag (or name) with its weight in ComfyUI syntax; plain words for a model that does not read weights (FLUX.2). */
export const weighted = (tag: string, w: number, flux = false) => (flux || w <= 1 ? escTag(tag) : `(${escTag(tag)}:${w})`);

/** Words of a free-form problem that name no part of the subject ("the main subject is missing"). */
const NOT_A_PART = /^(?:(?:main |the )?subject|character|the character|details?|background|anything|nothing|something|man|woman|person|people|human|humans|reference|prompt|copy|second copy|picture|image|style|colou?rs?|pose|it|them|one)$/;

/**
 * The parts a check says are missing: 'missing "tail"' from the local check, and the vision model's own words
 * ("missing the tail", "has no tail", "the tail is not visible").
 */
export function missingParts(problems: string[]): string[] {
  const out: string[] = [];
  const add = (t: string | undefined) => {
    const p = t ? plainTag(t).replace(/^(?:the|a|an|its|his|her|any)\s+/, '') : '';
    if (p.length >= 2 && p.split(' ').length <= 3 && !NOT_A_PART.test(p) && !out.includes(p)) out.push(p);
  };
  for (const raw of problems) {
    const quoted = raw.match(/^missing "([^"]{2,40})"$/)?.[1];
    if (quoted) {
      add(quoted);
      continue;
    }
    const p = raw.toLowerCase();
    // Not the quoted form and not about the whole subject or a count ("extra or missing limbs" says nothing to add).
    if (/\bextra\b|\bor missing\b|subject is missing/.test(p)) continue;
    add(p.match(/\b(?:missing|lacks?|lacking|has no|have no|no visible|does(?: not|n'?t) have)\s+((?:the |a |an |its |his |her |any )?[a-z][a-z-]*(?: [a-z][a-z-]*){0,2}?)\s*(?:$|[,.;(]|\b(?:and|but|which|that|in|on|from|is|are)\b)/)?.[1]);
    add(p.match(/^(?:the |its |a )?([a-z][a-z-]*(?: [a-z][a-z-]*){0,2}?)\s+(?:is|are)\s+(?:missing|not visible|not shown|absent|gone)\b/)?.[1]);
  }
  return out;
}

/**
 * Words in a prompt that fight a fix: the eyes cannot show their colour when they are closed, fangs do not show in a
 * closed mouth, a tail or claws are out of a close-up. `neg` goes to the negative when they are taken out.
 */
const CLASHES: { fix: RegExp; words: string[]; neg: string[]; add?: string }[] = [
  { fix: /\b(?:eyes?|pupils?|irises?|sclera)\b/, words: ['closed eyes', 'eyes closed', 'half-closed eyes', 'sleeping', 'asleep', 'sleepy'], neg: ['closed eyes', 'sleeping'] },
  { fix: /\b(?:fangs?|teeth|tooth|tusks?|tongue|open mouth)\b/, words: ['closed mouth', 'mouth closed'], neg: ['closed mouth'] },
  { fix: /\b(?:tail|claws?|feet|foot|legs?|paws?|toes?|full body)\b/, words: ['close-up', 'closeup', 'close up', 'portrait', 'upper body', 'headshot', 'face focus', 'bust', 'cowboy shot'], neg: ['close-up', 'upper body'], add: 'full body' },
  // R148: the head was cut off at the edge: more room around the subject.
  { fix: /\bzoomed out\b/, words: ['close-up', 'closeup', 'close up', 'extreme close-up', 'face focus', 'cropped'], neg: ['head out of frame', 'out of frame', 'cropped'] },
];

/**
 * R148: what the detail check found, as the parts a next try must show and what goes in the negative: "eyes closed,
 * should be open" → "open eyes" (and "closed eyes" out); "eye pink, should be white (sclera)" → "white sclera" with
 * "pink eyes" in the negative; "face cut off on the left" → "zoomed out"; broken teeth → "bad teeth" in the negative.
 */
export function detailParts(problems: string[]): { parts: string[]; negative: string[] } {
  const parts: string[] = [];
  const negative: string[] = [];
  for (const p of problems) {
    let m: RegExpMatchArray | null;
    if (/^eyes closed, should be open/.test(p)) parts.push('open eyes');
    else if ((m = p.match(/^iris (\w+), should be (\w+)/))) parts.push(`${m[2]} eyes`), negative.push(`${m[1]} eyes`);
    else if ((m = p.match(/^eye (\w+), should be (\w+) \(sclera\)/))) parts.push(`${m[2]} sclera`), negative.push(`${m[1]} eyes`);
    else if (/^face cut off\b/.test(p)) parts.push('zoomed out');
    else if (/^teeth or jaw malformed/.test(p)) negative.push('bad teeth', 'deformed mouth');
    else if ((m = p.match(/^teeth do not match the references \(should be: ([^)]{2,40})\)/))) parts.push(m[1].toLowerCase());
    else if ((m = p.match(/^\d+ horns?, should be (\d+)/))) parts.push(m[1] === '1' ? 'single horn' : `${m[1]} horns`);
  }
  return { parts: [...new Set(parts)], negative: [...new Set(negative)] };
}

/** The fix a missing part needs, unless the user asked for what hides it (a sleeping Snorlax has closed eyes). */
function clashOf(part: string, asked: string): { words: string[]; neg: string[]; add?: string; userWants?: string } | undefined {
  if (/^(?:closed|half-closed)\s/.test(part)) return undefined;
  const c = CLASHES.find((x) => x.fix.test(part));
  if (!c) return undefined;
  const low = asked.toLowerCase();
  const userWants = c.words.find((w) => word(w).test(low));
  return { words: c.words, neg: c.neg, ...(c.add && { add: c.add }), ...(userWants && { userWants }) };
}

/** A phrase taken out of one comma part, with the "or"/"and"/"with" that joined it: "closed eyes or small fangs" → "small fangs". */
function dropFrom(part: string, phrase: string): string {
  const p = rx(phrase);
  return part
    .replace(new RegExp(`\\(\\s*${p}\\s*:\\s*[\\d.]+\\s*\\)`, 'gi'), ' ')
    .replace(new RegExp(`(?<![\\p{L}\\p{N}])${p}(?![\\p{L}\\p{N}])`, 'giu'), ' ')
    .replace(/\s+/g, ' ')
    .replace(/^\s*(?:or|and|with|,)\s+/i, '')
    .replace(/\s+(?:or|and|with)\s*$/i, '')
    .replace(/\b(?:or|and)\s+(?=(?:or|and)\b)/gi, '')
    .trim();
}

/** Comma parts of a prompt (a weight never holds a comma). */
const parts = (prompt: string) => prompt.split(',').map((s) => s.trim()).filter(Boolean);
const samePart = (part: string, tag: string) => {
  const p = unesc(part).replace(/^\((.*):[\d.]+\)$/, '$1').trim();
  return p === plainTag(tag);
};
const QUALITY = /^(?:masterpiece|best quality|amazing quality|high quality|very aesthetic|absurdres|highres|newest|score_\d\w*|safe|sfw)$/i;

/**
 * The prompt with what was learned: the trigger words first, then (R143) the wanted character at its weight, the
 * prompt without the words that fight a fix, the boosted tags right behind the subject, and the added tags at the end.
 * `fix` may be the old plain set of added tags.
 */
export function buildPrompt(prompt: string, triggers: string[], fix: Set<string> | PictureFix, o: { flux?: boolean; subject?: string } = {}): string {
  const f: PictureFix = fix instanceof Set ? { prompt: fix, negative: new Set() } : fix;
  const low0 = unesc(prompt);
  // Nothing to move or take out: the prompt stays as it was written, only the added tags go at the end.
  const reshape = !!(f.boost?.size || [...(f.drop ?? [])].some((d) => word(d).test(low0)) || (f.lead && word(f.lead.name.toLowerCase()).test(low0)));
  if (!reshape) {
    const head = triggers.filter((t) => t && !low0.includes(t.toLowerCase()));
    const tail = [...f.prompt].filter((t) => !low0.includes(plainTag(t)));
    return [...head, prompt, ...tail].join(', ');
  }
  let ps = parts(prompt);
  for (const d of f.drop ?? []) ps = ps.map((p) => dropFrom(p, d)).filter(Boolean);
  const boosts = [...(f.boost ?? [])];
  // Where a boosted tag already stood (used when the subject is not found in the prompt).
  const stood = ps.findIndex((p) => boosts.some(([t]) => samePart(p, t)));
  ps = ps.filter((p) => !boosts.some(([t]) => samePart(p, t)));
  // The wanted character goes first only in a prompt that is about it (a later job of the turn may draw someone else).
  const lead = f.lead && word(f.lead.name.toLowerCase()).test(unesc(prompt)) ? f.lead : undefined;
  if (lead) ps = ps.filter((p) => !samePart(p, lead.name));
  if (boosts.length) {
    const subj = (lead?.name ?? o.subject ?? '').toLowerCase();
    let at = subj ? ps.findIndex((p) => unesc(p).includes(subj)) + 1 : 0;
    if (at <= 0 && stood >= 0) at = stood;
    else if (at <= 0) {
      at = 0;
      while (at < ps.length && QUALITY.test(ps[at])) at++;
    }
    ps.splice(at, 0, ...boosts.map(([t, w]) => weighted(t, w, o.flux)));
  }
  const body = ps.join(', ');
  const low = unesc(body);
  const head = triggers.filter((t) => t && !low.includes(t.toLowerCase()));
  const tail = [...f.prompt].filter((t) => !low.includes(plainTag(t)) && !boosts.some(([b]) => b === plainTag(t)));
  return [...head, ...(lead ? [weighted(lead.name, lead.weight, o.flux)] : []), body, ...tail].filter(Boolean).join(', ');
}

export interface FixStep {
  /** What is NEW for the next try, in plain words ("'tail' stronger (1.25)", "took out \"closed eyes\""). */
  changes: string[];
  /** Parts that are at the top weight and still missing: only another model or LoRA can help. */
  maxed: string[];
}

/**
 * R143: what a wrong picture's problems change, measured against the prompt it was REALLY made with (`made`): a
 * missing part that is not in it is added; one that is in it goes behind the subject at 1.25, then 1.45; at 1.45 it is
 * "maxed". Words that fight the fix go out and into the negative — never what the user asked for (`asked`): then the
 * part is not a fault to fix. Another character: the wanted name first and stronger, the wrong one in the negative
 * (not when the user asked for both).
 */
export function fixStep(problems: string[], fix: PictureFix, o: { made: string; asked?: string; flux?: boolean; others?: boolean }): FixStep {
  const changes: string[] = [];
  const maxed: string[] = [];
  const asked = o.asked ?? '';
  fix.boost ??= new Map();
  fix.drop ??= new Set();
  fix.kept ??= new Set();
  const made = o.made;
  // R148: what the detail check found wrong (closed eyes, a pink eye, a head cut off) climbs the same ladder.
  const detail = detailParts(problems);
  const newNeg = detail.negative.filter((n) => !fix.negative.has(n) && !word(n).test(asked.toLowerCase()));
  for (const n of newNeg) fix.negative.add(n);
  if (newNeg.length) changes.push(`negative + "${newNeg.join(', ')}"`);
  for (const part of [...new Set([...missingParts(problems), ...detail.parts])]) {
    // R71: never "solo"/"no humans" when a human or a second subject was asked for.
    if (o.others && /^(?:solo|no humans|single character)$/.test(part)) continue;
    const clash = clashOf(part, asked);
    if (clash?.userWants) {
      if (!fix.kept.has(part)) changes.push(`'${part}' left as it is: you asked for "${clash.userWants}"`);
      fix.kept.add(part);
      continue;
    }
    const was = levelIn(made, part);
    const have = Math.max(fix.boost.get(part) ?? 0, [...fix.prompt].some((t) => plainTag(t) === part) ? 1 : 0);
    if (have > was) {
      // Another picture of this job already moved it on: still new for this picture's next try.
      changes.push(have === 1 ? `prompt + "${part}"` : `'${part}' stronger (${have})`);
    } else if (o.flux && was >= 1) {
      // FLUX.2 reads no weights: it can only move to the front once.
      if (fix.boost.has(part)) maxed.push(part);
      else {
        fix.boost.set(part, 1);
        changes.push(`'${part}' moved right behind the subject`);
      }
    } else {
      const next = nextWeight(was);
      if (next === undefined) maxed.push(part);
      else if (next === 1) {
        fix.prompt.add(escTag(part));
        changes.push(`prompt + "${part}"`);
      } else {
        fix.boost.set(part, next);
        changes.push(`'${part}' stronger (${next})`);
      }
    }
    // What fights the fix goes out (only what is really in the prompt) and its opposite into the negative.
    if (clash) {
      const out = clash.words.filter((w) => word(w).test(unesc(made)) && !fix.drop!.has(w));
      for (const w of out) fix.drop.add(w);
      if (out.length) changes.push(`took out ${out.map((w) => `"${w}"`).join(', ')}`);
      const neg = clash.neg.filter((n) => !fix.negative.has(n));
      for (const n of neg) fix.negative.add(n);
      if (neg.length) changes.push(`negative + "${neg.join(', ')}"`);
      if (clash.add && !fix.prompt.has(clash.add) && !word(clash.add).test(unesc(made))) {
        fix.prompt.add(clash.add);
        changes.push(`prompt + "${clash.add}"`);
      }
    }
  }
  // R153: something the user refused is in the picture ("has ice cream, you said no …"): out of the prompt and into the
  // negative (its weight is set where the prompt is cleaned before the render, stronger each time it comes back).
  for (const p of problems) {
    const m = p.match(/^has (.+?), you said no\b/);
    if (!m) continue;
    const thing = m[1].toLowerCase();
    if (!fix.drop.has(thing)) fix.drop.add(thing);
    fix.negative.add(thing);
    changes.push(`'${thing}' out of the prompt and stronger in the negative (you said no)`);
  }
  // Another character was drawn ("shows Nidoqueen, not Nidoking").
  for (const p of problems) {
    const m = p.match(/^shows (.+?), not (.+)$/);
    if (!m || /^the subject$/i.test(m[2])) continue;
    const [, wrong, wanted] = m;
    // Named in the prompt or not, the next try names it first: the ladder starts at "plain".
    const was = Math.max(levelIn(made, wanted), 1);
    const have = fix.lead?.name.toLowerCase() === wanted.toLowerCase() ? fix.lead.weight : 0;
    if (have > was) changes.push(`'${wanted}' first and stronger (${have})`);
    else {
      const next = o.flux ? (have ? undefined : 1) : nextWeight(was);
      if (next === undefined) maxed.push(wanted);
      else {
        fix.lead = { name: wanted, weight: next };
        changes.push(o.flux ? `'${wanted}' first` : `'${wanted}' first and stronger (${next})`);
      }
    }
    // Not when the user asked for both of them.
    const bad = wrong.toLowerCase();
    if (!word(bad).test(asked.toLowerCase()) && !fix.negative.has(bad)) {
      fix.negative.add(bad);
      changes.push(`'${bad}' in the negative`);
    }
  }
  return { changes, maxed };
}

/** The setting of a render that a retry must change: prompt, negative and the LoRA weights (the seed does not count). */
export const renderKey = (prompt: string, style: { model?: string; negative?: string; loras?: { name: string; strength?: number }[] } | undefined) =>
  `${prompt}\u0000${style?.model ?? ''}\u0000${style?.negative ?? ''}\u0000${(style?.loras ?? []).map((l) => `${l.name}:${l.strength ?? 1}`).join('+')}`;
