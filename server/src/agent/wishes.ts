// R147 — the user's wishes as hard rules. "Try a different LoRa." ended with pictures made WITHOUT any LoRA: the wish
// never reached the tool, a small supervisor pushed the agent past its own honest "I cannot", and nothing checked the
// job against what was asked (2026-12-22). Here the explicit wishes of a message (and the standing ones from earlier
// in the chat that were not taken back) are kept as short data with the user's own words; code checks every tool call
// against them before it runs, and a wish that cannot be met ends the turn with a question instead of a substitute.

import { asksFor, canonicalThing, readRefusals } from './promptClean.js';

export type WishKind = 'otherLora' | 'lora' | 'noLora' | 'count' | 'size' | 'not' | 'only' | 'first' | 'fallback' | 'answer';

export interface Wish {
  kind: WishKind;
  /** The user's own words this wish comes from (shown in errors and to the supervisor). */
  words: string;
  /** The thing it is about: a LoRA name, "hat", "search online for a LoRA". */
  value?: string;
  /** count: how many; size: width × height. */
  n?: number;
  w?: number;
  h?: number;
  /** It comes from an earlier message of this chat and still stands. */
  standing?: boolean;
  /** R153: a refusal of something that was already in a picture ("remove that", "why is there …"): it came back. */
  back?: boolean;
}

/** Tools that make or change something: a question never runs them. */
export const MAKING_TOOLS = new Set(['make_pictures', 'install_lora', 'create_project', 'write_file', 'append_file', 'replace_in_file', 'write_code', 'copy_chat_picture', 'copy_chat_file', 'copy_files', 'make_workflow', 'make_chat_file']);
/** Tools that find a LoRA online and add it (R150): find_lora offers what it found, or installs when the user asked for that. */
export const ONLINE_LORA_TOOLS = ['find_lora', 'install_lora'];

const NUM: Record<string, number> = { one: 1, a: 1, an: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twee: 2, drie: 3, vier: 4, vijf: 5, zes: 6 };
const LORA = '(?:lora|lore|loar|lorra)s?';
const OTHER_LORA = new RegExp(`\\b(?:different|other|another|new|andere|nieuwe)\\s+${LORA}\\b|\\b(?:change|switch|swap)\\s+(?:the\\s+)?${LORA}\\b`, 'i');
const NO_LORA = new RegExp(`\\b(?:no|without|zonder|geen)\\s+(?:a\\s+|any\\s+|the\\s+)?${LORA}\\b`, 'i');
const NAMED_LORA = new RegExp(`\\b(?:with|use|using|met)\\s+(?:the\\s+)?([a-z0-9][\\w.\\-]*(?:\\s+[a-z0-9][\\w.\\-]*){0,2})\\s+${LORA}\\b`, 'i');
const NOT_A_NAME = /^(?:a|an|any|the|different|other|another|new|no|that|this|these|those|same|some|your|my|his|her|their|its|our|both|all|one|andere|nieuwe|een|zijn|haar|hun)\b/i;
// The number belongs to a make verb ("make 2 pictures", "I want you to make 4 images"), not to "a site with these 6 pictures".
const COUNT = /\b(?:make|generate|create|draw|render|paint|try|maak|teken|give me)\s+(?:me\s+|us\s+)?(?:[a-z]+\s+){0,2}?(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|twee|drie|vier|vijf|zes)\s+(?:new\s+|more\s+|other\s+|nieuwe\s+)?(?:pictures?|images?|photos?|pics?|afbeeldingen|plaatjes|foto'?s)\b/i;
const MAKE = /\b(?:make|generate|create|draw|render|redo|remake|try|maak|teken|build|install|download|paint|another|again|instead|version|change|fix|add|remove|update|put|turn|give it|use)\b/i;
const SIZE = /\b(\d{3,4})\s*[x×]\s*(\d{3,4})\b/;
const NOT_X = /\b(?:no|without|zonder|geen)\s+([a-z][a-z-]{2,20}(?:\s+[a-z][a-z-]{2,20}){0,2})(?=\s*(?:[,.;!?]|$|\b(?:and|or|but|please|en|of)\b))/gi;
// "no problem", "no more", "no I meant": not a thing to keep out of a picture.
const NOT_STOP = /^(?:lora|loras|lore|problem|problems|need|idea|way|matter|thanks|thank|more|longer|one|pictures?|images?|text|tools?|worries|rush|hurry|wait|you|that|this|the|it|its|not|longer|offence|clue|online|search)\b/i;
const ONLY = /\b(?:only|alleen)\s+([^,.;!?\n]{2,50})/i;
const FIRST = /\b(?:first|eerst)\s+([^,.;!?\n]{3,60})/i;
const ONLINE = /\b(?:online\s+search|search\s+(?:it\s+)?online|search\s+(?:on\s+)?(?:civitai|the\s+web|the\s+internet|internet)|look\s+(?:it\s+up\s+)?online|zoek\s+(?:het\s+)?online|online\s+zoeken)\b/i;
const NO_ONLINE = /\b(?:don'?t|do not|no|never|stop|niet)\s+(?:do\s+an?\s+)?(?:search(?:ing)?\s+online|online\s+search|search\s+(?:on\s+)?civitai|zoek(?:en)?\s+online)\b/i;
const PROMPT_ASK = /\b(?:give|send|show|tell|what(?:'s| is| was| were)?|which|geef|stuur|wat)\b[^.?!\n]{0,25}\bprom(?:pt|p)s?\b/i;
const QUESTION = /\?\s*$|^(?:what|why|how|who|when|where|which|is|are|does|did|wat|waarom|hoe|wie|wanneer|waar|welke)\b/i;

const said = (text: string, re: RegExp) => re.exec(text)?.[0]?.trim();
const sentence = (text: string, at: string) => {
  const i = text.toLowerCase().indexOf(at.toLowerCase());
  if (i < 0) return at;
  const start = Math.max(text.lastIndexOf('.', i), text.lastIndexOf('?', i), text.lastIndexOf('!', i), text.lastIndexOf('\n', i)) + 1;
  const ends = ['.', '?', '!', '\n'].map((c) => text.indexOf(c, i + at.length)).filter((n) => n >= 0);
  return text.slice(start, ends.length ? Math.min(...ends) + 1 : undefined).trim().slice(0, 160);
};

/** A message that only asks something (a question, "give me the prompt"): it gets an answer and nothing made. */
export function asksOnly(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  if (PROMPT_ASK.test(t) && !/\b(?:and|then|en)\s+(?:make|generate|draw|maak)\b/i.test(t)) return true;
  return QUESTION.test(t) && !MAKE.test(t);
}

/** The "not X" wishes of one message ("no hats" → hat). */
function nots(text: string): Wish[] {
  const out: Wish[] = [];
  for (const m of text.matchAll(NOT_X)) {
    const thing = m[1].toLowerCase().trim().replace(/\s+(?:please|thanks|anymore|now|ok|okay|this time)$/, '');
    if (NOT_STOP.test(thing) || NO_LORA.test(m[0])) continue;
    // R153: "why is there no tail", "it has no horn": something that must be there is missing — no "not" wish.
    if (/\b(?:there|have|has|had|got|heeft|er)\s*$/i.test(text.slice(0, m.index))) continue;
    // One thing, singular: "hats" → hat, "dresses" → dress, "glasses" stays. R153: spellings and near words of one
    // thing are one thing ("no icecream", "no ice cream cone" → ice cream).
    const one = canonicalThing(thing);
    if (one.length < 3 || out.some((w) => w.value === one)) continue;
    out.push({ kind: 'not', words: m[0].trim(), value: one });
  }
  return out;
}

/**
 * R153: the "not" wishes of one message: "no X" and every refusal shape ("remove that", "stop with the icecream", "why
 * is there an ice cream cone", "haal het ijsje weg"). `last` is what "remove that" means when the message names nothing.
 */
function allNots(text: string, last?: string): Wish[] {
  const out = nots(text);
  for (const r of readRefusals(text, last)) {
    const had = out.find((w) => w.value === r.thing);
    if (had) had.back = true;
    else out.push({ kind: 'not', words: r.words, value: r.thing, back: true });
  }
  return out;
}

/**
 * The explicit wishes of `text`, plus the standing ones of `earlier` user messages (oldest first) that were not taken
 * back: the "search online if we don't have one" fallback and the "no X" of an earlier picture ask.
 */
export function readWishes(text: string, earlier: string[] = []): Wish[] {
  const t = text.trim();
  const out: Wish[] = [];
  if (asksOnly(t)) out.push({ kind: 'answer', words: t.slice(0, 160) });
  const other = said(t, OTHER_LORA);
  const none = said(t, NO_LORA);
  if (none) out.push({ kind: 'noLora', words: sentence(t, none) });
  else if (other) out.push({ kind: 'otherLora', words: sentence(t, other) });
  else {
    const m = NAMED_LORA.exec(t);
    if (m && !NOT_A_NAME.test(m[1])) out.push({ kind: 'lora', words: sentence(t, m[0]), value: m[1].trim() });
  }
  const c = COUNT.exec(t);
  if (c) {
    const n = /^\d+$/.test(c[1]) ? Number(c[1]) : NUM[c[1].toLowerCase()];
    if (n && n <= 20) out.push({ kind: 'count', words: c[0], n });
  }
  const s = SIZE.exec(t);
  if (s) out.push({ kind: 'size', words: s[0], w: Number(s[1]), h: Number(s[2]) });
  // R153: "remove that" with nothing named in the message: the last thing complained about before.
  let lastRefused: string | undefined;
  for (const m of earlier) lastRefused = readRefusals(m, lastRefused).pop()?.thing ?? lastRefused;
  out.push(...allNots(t, lastRefused));
  const only = ONLY.exec(t);
  if (only && !/\b(?:only\s+(?:the\s+)?prom)/i.test(only[0])) out.push({ kind: 'only', words: only[0].trim() });
  const first = FIRST.exec(t);
  if (first) out.push({ kind: 'first', words: first[0].trim() });
  // Standing wishes: the latest earlier fallback still stands unless a later message (or this one) took it back.
  const all = [...earlier, t];
  let fallback: string | undefined;
  for (const m of all) {
    if (NO_ONLINE.test(m)) fallback = undefined;
    else if (ONLINE.test(m) && /\blora|lore\b/i.test(m)) fallback = sentence(m, said(m, ONLINE)!);
  }
  if (fallback) out.push({ kind: 'fallback', words: fallback, value: 'search online for a LoRA', standing: !ONLINE.test(t) });
  // An earlier "no hats" on a picture ask stands until a later message names the thing without "no". R153: so does
  // every earlier refusal ("stop with the icecream"), on any message, until the user asks for that thing again.
  let before: string | undefined;
  for (const [i, m] of earlier.entries()) {
    const ws = MAKE.test(m) ? allNots(m, before) : allNots(m, before).filter((w) => w.back);
    before = readRefusals(m, before).pop()?.thing ?? before;
    for (const w of ws) {
      const later = [...earlier.slice(i + 1), t];
      const askedAgain = later.some((l) => asksFor(l, w.value!) && !allNots(l).some((x) => x.value === w.value));
      const had = out.find((o) => o.kind === 'not' && o.value === w.value);
      if (had) {
        if (w.back) had.back = true;
      } else if (!askedAgain) out.push({ ...w, standing: true });
    }
  }
  return out;
}

/** One line per wish, for the model and the supervisor. */
export function wishLines(wishes: Wish[]): string[] {
  return wishes.map((w) => {
    const q = `"${w.words}"`;
    switch (w.kind) {
      case 'otherLora':
        return `${q}: the pictures must use a LoRA that was not used before`;
      case 'lora':
        return `${q}: the pictures must use the LoRA "${w.value}"`;
      case 'noLora':
        return `${q}: no LoRA`;
      case 'count':
        return `${q}: exactly ${w.n} picture${w.n === 1 ? '' : 's'}`;
      case 'size':
        return `${q}: size ${w.w}x${w.h}`;
      case 'not':
        return `${q}: nothing with "${w.value}" in it`;
      case 'fallback':
        return `${q}: when no fitting LoRA is here, search online for one first`;
      case 'answer':
        return `${q}: only an answer in words — make nothing`;
      default:
        return q;
    }
  });
}

/** The block for the system prompt (empty without wishes). */
export function wishNote(wishes: Wish[]): string {
  if (!wishes.length) return '';
  return `\n\nTHE USER'S WISHES — hard rules, checked in code before every tool call:\n${wishLines(wishes).map((l) => `- ${l}`).join('\n')}\nDo exactly this, nothing else. When a wish cannot be met, do NOT make something else instead: say which wish, why (what the tools showed) and ask the user what to do (ask_user, 2-3 short options).`;
}

const base = (n: string) => n.split(/[\\/]/).pop()!.replace(/\.(safetensors|ckpt|pt)$/i, '').toLowerCase();
const loraNames = (a: Record<string, unknown>) =>
  (Array.isArray(a.loras) ? a.loras : typeof a.loras === 'string' && a.loras.trim() ? [a.loras] : [])
    .map((l) => (typeof l === 'string' ? l : String((l as { name?: unknown })?.name ?? '')).trim())
    .filter(Boolean);
const keyWords = (s: string) => s.toLowerCase().split(/[\s_\-.]+/).filter((w) => w.length > 1);
const promptsOf = (a: Record<string, unknown>) => (Array.isArray(a.prompts) ? a.prompts : [a.prompts]).map((p) => String(p ?? '')).filter((p) => p.trim());

/** What list_image_models showed about LoRAs (only totals for the locked ones, never their names). */
export interface LoraFacts {
  search: string;
  matched: number;
  visible: number;
  hidden: number;
}

/** "LoRAs matching "x" (0 of 2):" → the counts, from the list_image_models text. */
export function loraCounts(listText: string): { matched: number; visible: number } | undefined {
  const m = /LoRAs(?: matching "[^"]*")? \((\d+) of (\d+)\)/.exec(listText);
  return m ? { matched: Number(m[1]), visible: Number(m[2]) } : undefined;
}

/** The extra lines under list_image_models: what is hidden or limited, and what to do next. */
export function loraNextStep(f: LoraFacts, wishes: Wish[], canSearchOnline: boolean): string {
  const lines: string[] = [];
  if (f.hidden > 0)
    lines.push(`This chat may use ${f.visible} LoRA${f.visible === 1 ? '' : 's'}; ${f.hidden} more ${f.hidden === 1 ? 'is' : 'are'} behind the lock (their names are not shown here). The user can unlock the chat, or make a LoRA normal on the Models page.`);
  const wantsLora = wishes.some((w) => w.kind === 'otherLora' || w.kind === 'lora');
  if (f.search.trim() && f.matched === 0) {
    const fb = wishes.find((w) => w.kind === 'fallback');
    lines.push(
      `No LoRA this chat may use matches "${f.search}".${f.hidden > 0 ? ' Do not say that none exists: say that none of the ones this chat may use fits.' : ''} Next: ${
        fb && canSearchOnline
          ? `the user said "${fb.words}" — do that now: find_lora with the subject, then install_lora.`
          : wantsLora && canSearchOnline
            ? 'call find_lora with the subject: it looks online and offers the user what it found. Do NOT make pictures without a LoRA.'
          : wantsLora
            ? 'do NOT make pictures without a LoRA. Tell the user and ask (ask_user) what to do: search online for one, make them without a LoRA, or stop.'
            : 'search with other words, or make the pictures without a LoRA (the style in the prompt words).'
      }`,
    );
  }
  return lines.length ? `\n${lines.join('\n')}` : '';
}

/** Why a tool call breaks a wish, or undefined when it may run. */
export interface Refusal {
  wish: Wish;
  error: string;
}

/**
 * The wishes of a turn, checked against every tool call (before it runs) and against what the turn really did (before
 * it ends). Pure bookkeeping: chatAgent.ts tells it what ran and what list_image_models showed.
 */
export class WishGuard {
  /** Pictures started this turn by make_pictures (not counting remakes of a wrong picture). */
  started = 0;
  refused: Refusal[] = [];
  loras?: LoraFacts;
  private fallbackPushed = false;

  constructor(
    readonly wishes: Wish[],
    private readonly o: { usedLoras?: string[]; canSearchOnline?: boolean } = {},
  ) {}

  has(kind: WishKind) {
    return this.wishes.find((w) => w.kind === kind);
  }

  /** The error the model gets instead of the tool result, or undefined. */
  check(name: string, args: Record<string, unknown>): string | undefined {
    const r = this.why(name, args);
    if (!r) return undefined;
    this.refused.push(r);
    return r.error;
  }

  private why(name: string, a: Record<string, unknown>): Refusal | undefined {
    const ans = this.has('answer');
    if (ans && MAKING_TOOLS.has(name))
      return { wish: ans, error: `Not run: the user only asked something ("${ans.words}"). Answer it in words — do not call ${name} or make anything.` };
    if (name !== 'make_pictures') return undefined;
    const loras = loraNames(a);
    const used = (this.o.usedLoras ?? []).map(base);
    const fb = this.has('fallback');
    const ifNone = fb && this.o.canSearchOnline
      ? `If none of them fits: the user said "${fb.words}" — do that first (find_lora, then install_lora).`
      : this.o.canSearchOnline
        ? 'If none fits: call find_lora, it looks online and offers the user what it found. Do NOT make pictures without one.'
      : 'If none fits: do NOT make pictures without one — tell the user what this chat has and ask (ask_user) what to do.';
    const other = this.has('otherLora');
    if (other) {
      const fresh = loras.filter((l) => !used.includes(base(l)));
      if (!fresh.length)
        return {
          wish: other,
          error: `Not run — the user asked "${other.words}", but this call has ${loras.length ? `only the LoRA used before (${loras.join(', ')})` : 'no LoRA'}${a.redo || a.like ? ' (redo/like keeps the old LoRA)' : ''}. Give "loras" with a LoRA from list_image_models that was not used before${used.length ? ` (used before: ${used.join(', ')})` : ''}, and "model" (a checkpoint of its family). ${ifNone}`,
        };
    }
    const named = this.has('lora');
    if (named && !loras.some((l) => keyWords(named.value!).every((w) => base(l).includes(w))))
      return { wish: named, error: `Not run — the user asked "${named.words}", but the LoRA "${named.value}" is not in this call's "loras". Find its exact name with list_image_models and give it in "loras" with "model". ${ifNone}` };
    if ((other || named) && loras.length && !(typeof a.model === 'string' && a.model.trim()))
      return { wish: (other ?? named)!, error: `Not run — without "model" the LoRAs are not used, so "${(other ?? named)!.words}" would not be met. Give "model": a checkpoint of the LoRA's family (lora_info tells which).` };
    const no = this.has('noLora');
    if (no && loras.length) return { wish: no, error: `Not run — the user said "${no.words}": leave "loras" out.` };
    const count = this.has('count');
    const isRedo = Number(a.redo) > 0;
    const prompts = promptsOf(a);
    if (count && !isRedo && this.started + prompts.length > count.n!)
      return {
        wish: count,
        error: `Not run — the user asked for exactly ${count.n} picture${count.n === 1 ? '' : 's'} ("${count.words}"); this call has ${prompts.length} prompt${prompts.length === 1 ? '' : 's'}${this.started ? ` and ${this.started} ${this.started === 1 ? 'was' : 'were'} already started` : ''}. Give exactly ${Math.max(0, count.n! - this.started)}.`,
      };
    for (const w of this.wishes.filter((x) => x.kind === 'not')) {
      const re = new RegExp(`(?<!\\b(?:no|without)\\s)\\b${w.value!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:e?s)?\\b`, 'i');
      const hit = prompts.findIndex((p) => re.test(p));
      if (hit >= 0) return { wish: w, error: `Not run — the user said "${w.words}", but prompt ${hit + 1} has "${w.value}". Take it out of every prompt (put it in "negative" instead).` };
    }
    const size = this.has('size');
    if (size && ((a.width !== undefined && Number(a.width) !== size.w) || (a.height !== undefined && Number(a.height) !== size.h)))
      return { wish: size, error: `Not run — the user asked for ${size.w}x${size.h} ("${size.words}"): give width ${size.w} and height ${size.h}.` };
    return undefined;
  }

  /** A tool really ran (after the check). */
  ran(name: string, args: Record<string, unknown>) {
    if (name === 'make_pictures' && !(Number(args.redo) > 0)) this.started += promptsOf(args).length;
  }

  sawLoras(f: LoraFacts) {
    this.loras = f;
  }

  /**
   * The turn wants to end. A LoRA wish that cannot be met (a call was refused for it, or the list showed nothing that
   * fits) and no picture made: first the user's own fallback (once, when it was not tried), else stop and ask.
   */
  hold(o: { pictures: number; ran: (name: string) => number }): { push: string } | { text: string; question: string; buttons: string[] } | undefined {
    const wish = this.has('otherLora') ?? this.has('lora');
    if (!wish || o.pictures > 0) return undefined;
    const refused = this.refused.some((r) => r.wish === wish);
    const f = this.loras;
    const none = !!f && (f.search.trim() ? f.matched === 0 : f.visible - (wish.kind === 'otherLora' ? (this.o.usedLoras ?? []).length : 0) <= 0);
    if (!refused && !none) return undefined;
    const fb = this.has('fallback');
    const searched = ONLINE_LORA_TOOLS.some((t) => o.ran(t) > 0);
    if (this.o.canSearchOnline && !searched && !this.fallbackPushed) {
      this.fallbackPushed = true;
      if (!fb) return { push: `No LoRA this chat may use fits "${wish.words}". Call find_lora with the subject now: it looks online and offers the user what it found. Do not make pictures without a LoRA.` };
      return { push: `No LoRA this chat may use fits "${wish.words}". The user already said what to do then: "${fb.words}". Do that now: find_lora with the subject, then install_lora with the best one it found, then make the pictures with it. Do not make pictures without it.` };
    }
    const facts = f
      ? `this chat may use ${f.visible} LoRA${f.visible === 1 ? '' : 's'}${f.search.trim() ? `, and none of ${f.visible === 1 ? 'it' : 'them'} fits "${f.search}"` : wish.kind === 'otherLora' ? `, and none is new for these pictures` : ''}${f.hidden > 0 ? `; ${f.hidden} more ${f.hidden === 1 ? 'is' : 'are'} behind the lock (unlock the chat, or make one normal on the Models page)` : ''}`
      : 'no LoRA that fits was found';
    const tried = searched ? ' The online search found nothing I could install.' : '';
    const buttons = [...(!searched && this.o.canSearchOnline ? ['Search online for a LoRA'] : []), 'Make them without a LoRA', 'Stop here'];
    return {
      text: `I can't do "${wish.words}" yet: ${facts}.${tried} I made no pictures, so nothing was made with something else instead.`,
      question: 'What should I do?',
      buttons,
    };
  }
}

/** The final text asks the user something (a choice, "shall I …?"): the user decides, nobody pushes past it. */
export function asksUser(answer: string): boolean {
  const tail = answer.replace(/```[\s\S]*?```/g, '').trim().slice(-400);
  if (!tail) return false;
  const last = tail.split(/(?<=[.!?])\s+|\n+/).filter((s) => s.trim()).pop() ?? '';
  return /\?\s*\**\s*$/.test(last) || /\b(?:which (?:would|do) you (?:like|prefer|want)|would you like|do you want|let me know (?:which|what|if|how))\b/i.test(tail.slice(-200));
}

/** It says plainly that it cannot (a fact from a tool, not a promise). */
export function saysCannot(answer: string): boolean {
  return /\b(?:can(?:no|')t|could(?: not|n'?t)|unable to|not (?:possible|available)|no (?:matching|fitting|other|such) \w+|none (?:of them )?(?:fits?|matches|is available|found)|(?:not|nothing) found)\b/i.test(answer);
}

/**
 * Claims in the closing text that the tools do not back up: pictures said to be made while none was, a tool said to
 * be called that never ran. One plain line each, added under the answer.
 */
export function falseClaims(answer: string, did: { pictures: number; jobsRunning: boolean; ran: (name: string) => number }): string[] {
  const out: string[] = [];
  const t = answer.replace(/```[\s\S]*?```/g, ' ');
  if (!did.pictures && !did.jobsRunning && /\b(?:I(?:'ve| have)?\s+(?:now\s+)?(?:made|generated|created|rendered|drawn)\s+(?:\w+\s+){0,3}(?:pictures?|images?)|here (?:are|is) (?:the|your) (?:new )?(?:pictures?|images?))\b/i.test(t))
    out.push('No picture was made in this turn.');
  for (const m of t.matchAll(/\b(?:by calling|I(?:'ll| will| am)?\s+(?:now\s+)?(?:call(?:ing)?|run(?:ning)?|proceed(?:ing)? (?:by|with) calling))\s+`?([a-z]+_[a-z_]+)`?/gi)) {
    const tool = m[1].toLowerCase();
    if (!did.ran(tool) && !out.some((o) => o.startsWith(`${tool} `))) out.push(`${tool} was not run.`);
  }
  return out;
}

// ---- an unknown word that decides the work ("cloarpainting"): ask once with the likely meaning ----

const STYLES = ['color painting', 'watercolor', 'oil painting', 'acrylic painting', 'pastel', 'ink drawing', 'pencil drawing', 'pixel art', 'anime', 'manga', 'comic', 'digital painting', 'concept art', 'charcoal', 'gouache', 'sketch', 'line art', 'cel shading', 'chibi', 'realistic', 'photo', 'cartoon', '3d render', 'clay', 'low poly', 'vaporwave', 'cyberpunk', 'fantasy', 'ukiyo-e', 'impressionist', 'art nouveau', 'pop art', 'graffiti', 'stained glass', 'mosaic'];
const STYLE_PARTS = new Set(['color', 'colour', 'water', 'watercolor', 'watercolour', 'oil', 'acrylic', 'pastel', 'ink', 'pencil', 'pixel', 'anime', 'manga', 'comic', 'digital', 'concept', 'charcoal', 'gouache', 'sketch', 'line', 'cel', 'chibi', 'realistic', 'photo', 'cartoon', 'clay', 'poly', 'fantasy', 'retro', 'vintage', 'dark', 'bright', 'soft', 'flat', 'finger', 'spray', 'sand', 'glass', 'paper', 'wall', 'face', 'body', 'cave', 'oriental', 'chinese', 'japanese', 'modern', 'classic', 'abstract', 'art', 'game', 'movie', 'disney', 'ghibli', 'pokemon', 'the', 'this', 'that', 'same', 'old', 'new', 'other', 'different', 'nice', 'good', 'cute', 'cool', 'any', 'some', 'your', 'my', 'his', 'her', 'their', 'its', 'one', 'real', 'detailed', 'simple', 'painting']);

/** Edit distance with swaps of two letters next to each other ("cloar" → "color" is 2). */
function distance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  return d[a.length][b.length];
}

/**
 * A style word nobody knows that decides the pictures ("in a cloarpainting style"): the question with its likely
 * meanings, or undefined (a known word, a name, or already asked in this chat — then it is read as meant).
 */
export function unclearStyle(text: string, earlierAnswers: string[] = []): { word: string; question: string; buttons: string[] } | undefined {
  const m = /\b([a-z]{4,})(painting|paint|style|drawing|art)\b/i.exec(text) ?? /\b([a-z]{4,})\s+(style|painting)\b/i.exec(text);
  if (!m) return undefined;
  const head = m[1].toLowerCase();
  if (STYLE_PARTS.has(head) || STYLES.some((s) => s.replace(/[\s-]/g, '') === `${head}${m[2].toLowerCase()}` || s.split(' ')[0] === head)) return undefined;
  const word = m[0].toLowerCase().includes(' ') ? m[0].trim() : m[0];
  const glued = `${head}${m[0].includes(' ') ? '' : m[2].toLowerCase()}`;
  // Only a likely typo of a known style: a word far from all of them may be a name (an artist, a LoRA) — not asked.
  const close = STYLES.map((s) => ({ s, d: Math.min(distance(head, s.split(' ')[0]), distance(glued, s.replace(/[\s-]/g, ''))) }))
    .filter((x) => x.d <= 2)
    .sort((a, b) => a.d - b.d);
  if (!close.length) return undefined;
  if (earlierAnswers.some((a) => a.toLowerCase().includes(`"${word.toLowerCase()}"`))) return undefined;
  const cap = (s: string) => s[0].toUpperCase() + s.slice(1);
  const picks = [...new Set([close[0].s, ...(close[0].s === 'watercolor' ? ['oil painting'] : ['watercolor']), 'oil painting'])].slice(0, 2);
  return { word, question: `I don't know "${word}". Do you mean ${picks[0]} or ${picks[1]}?`, buttons: [...picks.map(cap), 'Something else'] };
}
