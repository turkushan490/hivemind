/**
 * R70: a question the model WROTE with its options ("1. Try again … 2. Switch … Which do you prefer?", "- A\n- B",
 * "anime or realistic?") becomes buttons. Buttons otherwise only came when the model called ask_user, and small models
 * (OmniCoder, 4B) just write the question. The answer text stays as written; the buttons go under it.
 */

export interface WrittenChoices {
  /** The question line (as written). */
  question: string;
  /** 2-4 options, short, as button labels (tapping one sends it as the answer). */
  options: string[];
}

const MAX_OPTION = 140;
// "1. x", "1) x", "(1) x", "- x", "* x", "• x", "A) x", "a. x", "**A.** x", "Option 1: x"
const ITEM_RX = /^\s*(?:[-*•–]\s+|\(?\d{1,2}[.)]\s+|\(?[A-Da-d][.)]\s+|\*\*\s*(?:\d{1,2}|[A-Da-d])[.):]?\s*\*\*[.):]?\s+|option\s+(?:\d|[A-Da-d])\s*[:.)-]\s*)(.+)$/i;
const NOT_A_QUESTION = /^(?:let me know|tell me|just say|reply with|say)\b/i;

/** Markdown and filler off an option: "**Try again** with the same model — more steps" → readable button text. */
export function cleanOption(raw: string): string {
  let s = raw
    .replace(/\*\*|__|`/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  s = s.replace(/^(?:option\s+)?(?:\d{1,2}|[A-Da-d])\s*[:.)-]\s+/i, '').trim();
  s = s.replace(/[\s,;:.]+$/, '');
  if (s.length > MAX_OPTION) {
    // A long option: cut at a clause (the full text is still in the answer above the buttons).
    const cut = s.slice(0, MAX_OPTION);
    const at = Math.max(cut.lastIndexOf(' — '), cut.lastIndexOf(' - '), cut.lastIndexOf(': '), cut.lastIndexOf('. '), cut.lastIndexOf(', '));
    const sp = cut.lastIndexOf(' ');
    // No "…" at the end: in the chat a button ending in "…" opens a text box instead of sending.
    s = (at > 30 ? cut.slice(0, at) : sp > 30 ? cut.slice(0, sp) : cut).trim().replace(/[\s,;:.…-]+$/, '');
  }
  return s ? s[0].toUpperCase() + s.slice(1) : '';
}

const isQuestion = (line: string) => /\?\s*(?:\*\*|_)?\s*\)?$/.test(line.trim()) && !NOT_A_QUESTION.test(line.trim());
const stripMd = (s: string) => s.replace(/\*\*|__|`/g, '').replace(/^#+\s*/, '').trim();

const LEAD = new Set(['want', 'prefer', 'like', 'rather', 'choose', 'pick', 'use', 'i', 'we', 'you', 'to']);

/** "Do you want anime or realistic?" → ['Anime', 'Realistic']. Undefined when it is not a short either/or. */
export function eitherOr(question: string): string[] | undefined {
  const q = stripMd(question).replace(/\?+\s*$/, '').trim();
  if (q.length > 220 || !/\bor\b/i.test(q)) return undefined;
  // The last sentence only ("I made 4. Do you want anime or realistic?").
  const sentence = q.split(/(?<=[.!])\s+/).pop()!.trim();
  const parts = sentence.split(/\s*,\s*(?:or\s+)?|\s+or\s+/i).map((p) => p.trim()).filter(Boolean);
  if (parts.length < 2 || parts.length > 4) return undefined;
  // "… or is something else broken?" / "… or should I stop?" is a new clause, not a choice.
  if (parts.slice(1).some((p) => /^(?:is|are|was|were|should|shall|can|could|would|do|does|did|will|have|has)\b/i.test(p))) return undefined;
  // The first part carries the lead-in ("Do you want anime", "Should I retry with the same model"): the option starts
  // after the last lead word.
  const words = parts[0].split(/\s+/);
  let cut = -1;
  words.forEach((w, k) => {
    const lw = w.toLowerCase();
    if (LEAD.has(lw) || (lw === 'with' && words[k - 1]?.toLowerCase() === 'go')) cut = k + 1;
  });
  const n = Math.max(1, Math.min(4, parts[parts.length - 1].split(/\s+/).length));
  const first = cut > 0 && cut < words.length ? words.slice(cut).join(' ') : words.slice(-n).join(' ');
  const out = [first, ...parts.slice(1)].map(cleanOption).filter(Boolean);
  // Long clauses ("or is something else wrong with the way the site loads") are not choices.
  if (out.length < 2 || out.some((o) => o.split(/\s+/).length > 8)) return undefined;
  if (new Set(out.map((o) => o.toLowerCase())).size !== out.length) return undefined;
  return out;
}

/**
 * The question with options at the END of an answer, or undefined. Needs a question (a line ending in "?") right
 * after a list of 2-4 options, or a question / "…:" lead-in right before it, or a short "A or B?" as the last line.
 * Lists in the middle of an answer (steps, results) are never buttons.
 */
export function writtenChoices(text: string): WrittenChoices | undefined {
  const lines = text
    .replace(/```[\s\S]*?```/g, '\n')
    .split('\n')
    .map((l) => l.replace(/\s+$/, ''));
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  if (!lines.length) return undefined;
  let i = lines.length - 1;
  const skipBlank = () => {
    while (i >= 0 && !lines[i].trim()) i--;
  };
  let after: string | undefined;
  if (!ITEM_RX.test(lines[i]) && isQuestion(lines[i])) {
    after = lines[i].trim();
    i--;
    skipBlank();
  }
  const items: string[] = [];
  while (i >= 0) {
    const l = lines[i];
    const m = ITEM_RX.exec(l);
    if (m) {
      items.unshift(m[1]);
      i--;
      continue;
    }
    // A wrapped option line (indented continuation) belongs to the item below it.
    if (items.length && /^\s{2,}\S/.test(l)) {
      items[0] = `${l.trim()} ${items[0]}`;
      i--;
      continue;
    }
    // A blank line between two items.
    if (!l.trim() && items.length && i > 0 && ITEM_RX.test(lines[i - 1])) {
      i--;
      continue;
    }
    break;
  }
  skipBlank();
  const before = i >= 0 ? lines[i].trim() : '';
  if (items.length >= 2 && items.length <= 4) {
    const leadIn = isQuestion(before) || /:\s*(?:\*\*)?$/.test(before);
    const question = after ?? (isQuestion(before) ? before : undefined);
    // "Options for the next generation:" + list + "Which approach do you prefer?" — or "Which do you want?" + list.
    if (question && (after || leadIn)) {
      const options = items.map(cleanOption).filter(Boolean);
      if (options.length >= 2 && new Set(options.map((o) => o.toLowerCase())).size === options.length) return { question: stripMd(question), options };
    }
    return undefined;
  }
  if (items.length) return undefined;
  // No list: a short either/or as the last line.
  if (after) {
    const opts = eitherOr(after);
    if (opts) return { question: stripMd(after), options: opts };
  }
  return undefined;
}

/** An option that only says "another model" without naming one ("Switch to a different model (list_image_models…)"). */
export const VAGUE_MODEL_SWITCH = /\b(?:switch|change|try|use|pick)\b[^.\n]{0,40}?\b(?:a |an )?(?:different|another|other|new)\s+(?:image\s+)?(?:model|checkpoint)s?\b/i;

/** The vague "another model" option rewritten with the real model names it would use (R70). */
export function nameModels(option: string, names: string[]): string {
  if (!names.length || !VAGUE_MODEL_SWITCH.test(option)) return option;
  if (names.some((n) => option.toLowerCase().includes(n.toLowerCase()))) return option;
  return `Try another model: ${names.slice(0, 2).join(' / ')}`;
}

const shortModel = (m: string) =>
  m
    .split(/[\\/]/)
    .pop()!
    .replace(/\.(safetensors|ckpt|pt|gguf)$/i, '')
    .replace(/[_-]+v?\d+(?:[._]\d+)*$/i, '');

/** The look of a checkpoint from its name: realistic or anime/drawn (undefined when the name does not say). */
export function modelLook(model: string): 'realistic' | 'anime' | undefined {
  if (/realis|\breal\b|photo|(?:^|\/)irl\//i.test(model)) return 'realistic';
  if (/wai|illustrious|noob|anime|pony|cartoon|toon|manga/i.test(model)) return 'anime';
  return undefined;
}

/**
 * R70: the models a "Try another model" would really use, by name and look: "waiIllustrious (anime)",
 * "epiCRealism (realistic)". The fitting list goes first (best first), models already used are left out; one of
 * each look when there is one, so the user sees what they pick between.
 */
export function modelChoiceNames(o: { fitting?: string[]; installed?: string[]; used?: string[] }, max = 2): string[] {
  const used = new Set((o.used ?? []).map((m) => shortModel(m).toLowerCase()));
  const seen = new Set<string>();
  const pool: string[] = [];
  for (const m of [...(o.fitting ?? []), ...(o.installed ?? [])]) {
    if (/inpaint|refiner|vae/i.test(m)) continue;
    const s = shortModel(m);
    const k = s.toLowerCase();
    if (!s || used.has(k) || seen.has(k)) continue;
    seen.add(k);
    pool.push(m);
  }
  const out: string[] = [];
  const looks = new Set<string | undefined>();
  for (const m of pool) {
    if (out.length >= max) break;
    const look = modelLook(m);
    if (look && looks.has(look) && pool.some((p) => !out.includes(p) && p !== m && modelLook(p) && !looks.has(modelLook(p)))) continue;
    looks.add(look);
    out.push(m);
  }
  for (const m of pool) if (out.length < max && !out.includes(m)) out.push(m);
  return out.map((m) => {
    const look = modelLook(m);
    return `${shortModel(m)}${look ? ` (${look})` : ''}`;
  });
}
