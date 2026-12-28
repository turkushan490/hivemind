// R48: what is worth keeping from a chat, found by CODE (not left to the model). Before v1.0.87 the chat memory only
// grew when the model itself called memory_save; the 4B/8B chat models never did (0 saves in 59 archived turns), so
// after many chats the memory held one fact. Now every finished turn is read for:
//   - preferences and choices the user states ("I prefer watercolor", "always ask before switching models",
//     "answer in Dutch", "from now on call ComfyUI Comfy", "use the 9B for code"),
//   - corrections ("that's wrong, …", "no, I meant …", "dat klopt niet"),
//   - what worked (a character + model + LoRAs whose pictures passed the check, a project that was made),
//   - explicit asks ("remember that …", "onthoud …").
// One short line per fact, dated, deduplicated against everything already saved; never a password, token or key.
import type { ChatEvent } from '@hivemind/shared';

export type CatchKind = 'preference' | 'correction' | 'worked' | 'note';
export interface Caught {
  kind: CatchKind;
  /** The fact as one line, without the date. */
  line: string;
}

/** Where each kind lives in the chat memory (one file per kind, one dated line per fact). */
export const CATCH_FILES: Record<CatchKind, { file: string; name: string; description: string }> = {
  preference: { file: 'preferences.md', name: 'Preferences and choices', description: 'what the user likes, wants and chose (models, styles, languages, how to work)' },
  correction: { file: 'corrections.md', name: 'Corrections', description: 'what the user said was wrong and what to do instead' },
  worked: { file: 'what-worked.md', name: 'What worked', description: 'characters, models, LoRAs and projects that worked' },
  note: { file: 'things-to-remember.md', name: 'Things to remember', description: 'what the user asked to remember' },
};

/** Never kept: secrets, and anything that looks like a key. */
const SECRET = /\b(pass(?:word|wd|phrase)?|wachtwoord|token|api[\s_-]?key|secret|credentials?|pin ?code|private key|ssh key|bearer)\b|[A-Za-z0-9_\-+/=]{32,}|\bsk-[A-Za-z0-9]{8,}/i;

const EXPLICIT = /^(?:please\s+|pls\s+|and\s+|also\s+)?(?:remember|onthoud|don'?t forget|do not forget|vergeet niet|keep in mind)\b(?:\s+(?:that|dat|this))?[:,]?\s*(.+)$/i;
const FROM_NOW = /\b(?:from now on|vanaf nu|voortaan|in the future|next time|de volgende keer)\b/i;
const PREFER = new RegExp(
  [
    String.raw`\b(?:i|we)\s+(?:really\s+|always\s+|do\s+)?(?:like|love|prefer|hate|dislike|don'?t like|do not like|can'?t stand|want you to|need you to)\b`,
    String.raw`\b(?:i|we)\s+(?:always|never)\s+want\b`,
    String.raw`\b(?:my favou?rite|i'?d rather|ik hou van|ik wil (?:altijd|nooit|liever)|mijn favoriet)\b`,
    String.raw`\bliever\b`,
    String.raw`\b(?:always|never|altijd|nooit)\s+(?:ask|use|make|give|answer|write|reply|speak|talk|start|switch|pick|keep|put|show|vraag|gebruik|maak|geef|antwoord|schrijf)\b`,
    String.raw`\b(?:ask (?:me )?(?:first|before)|vraag (?:eerst|het eerst))\b`,
    String.raw`\b(?:answer|reply|talk|speak|write|antwoord|praat)\s+(?:to me\s+)?in\s+(?:het\s+)?(?:dutch|english|german|french|spanish|turkish|nederlands|engels|duits|frans|turks)\b`,
    String.raw`\b(?:my name is|call me|ik heet|noem me)\b`,
  ].join('|'),
  'i',
);
const CORRECT = new RegExp(
  [
    String.raw`^(?:no|nee)[,.!]?\s+(?:i (?:meant|mean|said|asked)|that'?s not|it'?s|not|use|do|make|ik bedoel)`,
    String.raw`\b(?:that'?s|that is|this is|it'?s|it is)\s+(?:wrong|not (?:right|correct|what i (?:asked|meant|wanted)))`,
    String.raw`\b(?:you got it wrong|wrong (?:model|lora|style|character|one|file|project|picture)|i (?:did ?n[o']t|never) (?:ask|say)|i meant\b|dat klopt niet|dat is fout|dat bedoelde ik niet|ik bedoelde)`,
  ].join('|'),
  'i',
);
/** A bare one-off reply ("ok", "go on", "stop") is never a fact. */
const ONE_OFF = /^(?:ok(?:ay)?|yes|no|ja|nee|thanks?|thank you|dank(?:je|jewel)?|go( on| ahead)?|continue|keep going|stop|wait|ga door|hou op)[.!]*$/i;
const NEVER_MIND = /\bnever ?mind\b/i;

/**
 * R223: what never becomes a memory by itself, told to every AI that saves one (memory_save, the night runs). An X-ray
 * effect tried once in one chat was remembered and came back in other prompts weeks later.
 */
export const ONE_OFF_RULE =
  'Never save a one-off: what one prompt, picture, video, 3D model or test was about, an effect, look or setting tried once, a character or thing made up in this chat, a correction of only this one result. Asking for something once in a task is no preference. Save it only when the user says it is lasting ("from now on", "remember", "I always want", "I like / hate …"), or when it is a fact about the user, their projects or a decision they made. When in doubt, do not save.';

const LATER = /\b(?:from now on|vanaf nu|voortaan|next time|de volgende keer)\b/i;
const ALWAYS = /\b(?:always|never|every time|altijd|nooit|elke keer)\b/i;
const ABOUT_ME = /\b(?:my name is|call me|ik heet|noem me)\b/i;
/** The user speaks about themselves or a decision, not about the thing being made. */
const SELF = /\b(?:i|i'm|my|we|our|us|ik|mijn|wij|ons|onze|decided|decision|besloten|besluit)\b/i;
/** A task: it starts with what to do. */
const TASK =
  /^(?:(?:ok(?:ay)?|now|and|then|please|pls|also|yes|no|can you|could you|nu|en|dan|ook|ja|nee|kun je|kan je)[,\s]+)*(?:make|draw|create|generate|render|write|rewrite|fix|change|add|remove|put|let|give|show|try|test|use|maak|teken|schrijf|verander|voeg|haal|zet|laat|geef|probeer|gebruik)\b/i;
/** A wish for now, not a taste. */
const REQUEST = /\b(?:(?:i|we)\s+(?:really\s+|do\s+|would\s+)?(?:want|need|like to|would like)|(?:i|we) would like|i'?d (?:like|rather)|ik wil|liever)\b/i;
const TASTE =
  /\b(?:i|we)\s+(?:really\s+|do\s+)?(?:like(?! to\b)|love|prefer|hate|dislike|don'?t like|do not like|can'?t stand)\b|\bmy favou?rite\b|\bik hou van\b|\bmijn favoriet\b|\bik (?:heb|vind)\b.*\bliever\b/i;
/** Points at the one thing that was made or is being made. */
const THIS_ONE = new RegExp(
  [
    String.raw`\b(?:like|love|prefer|hate|dislike|stand|hou van)\s+(?:it|this|that|these|those|them|dit|dat|deze|die)\b(?!\s+(?:style|kind|look|way|stijl|soort))`,
    String.raw`\b(?:this|that|these|those|last|first|second|third|dit|dat|deze|die|laatste|eerste|tweede)\s+(?:[\w-]+\s+){0,2}(?:ones?|pictures?|images?|photos?|prompts?|versions?|renders?|results?|videos?|models?|tests?|plaatjes?|afbeelding(?:en)?|foto'?s?|versies?)\b`,
    String.raw`\b(?:the|de|het)\s+(?:[\w-]+\s+)?(?:picture|image|photo|prompt|version|render|result|plaatje|afbeelding|foto|versie|resultaat)\b`,
    String.raw`(?:#|\b(?:picture|number|nummer)\s)\s*\d`,
  ].join('|'),
  'i',
);

/** Words a character says, or that stand in quotes or prompt marks, are not the user speaking. */
const ownWords = (s: string) =>
  s
    .replace(/<d>.*?(?:<\/?d>|$)/gi, ' ')
    .replace(/\$\{[^}]*\}/g, ' ')
    .replace(/["“”][^"“”]*["“”]/g, ' ');

/** R223: a sentence that stays true after this chat (the user says so), not a wish for the thing being made now. */
export function staysTrue(sentence: string): boolean {
  const s = ownWords(sentence);
  if (LATER.test(s) || ABOUT_ME.test(s)) return true;
  if (THIS_ONE.test(s)) return false;
  if (ALWAYS.test(s)) return PREFER.test(s);
  if (TASTE.test(s)) return !TASK.test(s);
  if (REQUEST.test(s) || CORRECT.test(s)) return false;
  return PREFER.test(s);
}

/** R223: a saved line that was only about one result ("I want you to add an X-ray effect"). */
export const oneOffLine = (line: string) => {
  const s = line.trim().replace(/^[-*\s]*\[?\d{4}-\d{2}-\d{2}\]?:?\s*/, '');
  return (PREFER.test(s) || CORRECT.test(s) || FROM_NOW.test(s)) && !staysTrue(s);
};

/** R223: a line a model wrote that is about something made or tried, with nothing lasting in it. */
export const aboutOneResult = (line: string) =>
  /\b(?:prompts?|pictures?|images?|photos?|videos?|renders?|effects?|tests?|tested|plaatjes?|afbeelding(?:en)?|foto'?s?|effecten)\b/i.test(line) &&
  !/\b(?:always|never|usually|every|likes?|loves?|prefers?|hates?|dislikes?|favou?rite|decided|decision|projects?|from now on|altijd|nooit|houdt van|liever|besloten|voortaan|vanaf nu)\b/i.test(line);

/** R223: the user said this as something lasting, or about themselves, their projects or a decision. */
export const saidToLast = (sentence: string) => {
  const s = ownWords(sentence);
  return staysTrue(sentence) || (SELF.test(s) && ![TASK, REQUEST, CORRECT, THIS_ONE].some((r) => r.test(s)) && !aboutOneResult(s));
};

const FILLER = new Set(
  `a an the and or but so then of to for from in on at by with about as if when what which who how why there here i me my mine we us our you your he she they them their it its this that these those is are was were be been am do does did can could will would shall should may might must have has had not no yes please pls also just only too very really always never ever again every each any some all more now later next time times future on first before after everything something anything nothing same
   de het een en of maar dus dan van voor met op aan bij te om uit over als wat welke wie hoe waarom er hier daar ik mij me mijn we wij ons onze jij je jou jouw u uw hij zij ze hun dit dat deze die is zijn was waren ben bent kan kun kunnen zal zullen zou zouden moet moeten mag heb hebt heeft had niet geen ja nee graag ook alleen altijd nooit weer elke keer nu later volgende eerst alles iets niets zo`.split(/\s+/),
);
/** Doing words and empty nouns that say nothing without the thing they are about. */
const EMPTY = new Set(
  `ask tell say give get show know keep save store remember forget note use make made go come want need like information info data detail details thing things stuff question questions answer point way
   vraag vragen zeg zeggen geef geven toon weet weten bewaar bewaren onthoud onthouden vergeet gebruik maak doe doen wil nodig informatie gegevens ding dingen vraag antwoord manier`.split(/\s+/),
);
const POINTS = /\b(?:it|this|that|these|those|them|dit|dat|deze|die|het)\b/i;
/**
 * R295: a line that only points at something in its own chat ("ask me this information") says nothing later: without
 * that chat nobody knows what "this" was. A line with one word of its own (a name, a thing, a language) is kept, and so
 * is a rule that needs none ("always ask me first").
 */
export function saysNoFact(line: string): boolean {
  const all = line.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}'.-]*/gu)?.map((w) => w.replace(/[.'-]+$/, '')) ?? [];
  const left = all.filter((w) => !FILLER.has(w));
  if (left.some((w) => !EMPTY.has(w))) return false;
  return !left.length || POINTS.test(line);
}

/** Sentences of a message, without code blocks and quoted text. */
export function sentences(text: string): string[] {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^>.*$/gm, ' ')
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter((s) => s.length >= 6);
}

const clip = (s: string, n = 220) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
const tidy = (s: string) => clip(s.replace(/^[-*•\s]+/, '').replace(/\s*[,;:]\s*$/, '').trim());

/**
 * The facts in what the user wrote (code, not a model: a 4B that never calls memory_save cannot lose them).
 * Questions are skipped ("do you like…?" is not a preference), and so are bare one-off replies.
 * R223: lastingOnly = what is saved by itself (every turn, the night run): only what the user states as lasting. Without
 * it (the Extract list, where the user ticks the lines) corrections and wishes for one result are offered too.
 */
export function catchFromUser(text: string, lastingOnly = false): Caught[] {
  const out: Caught[] = [];
  const all = sentences(text);
  for (let i = 0; i < all.length; i++) {
    const s = all[i];
    if (ONE_OFF.test(s) || NEVER_MIND.test(s) || SECRET.test(s)) continue;
    const ex = EXPLICIT.exec(s);
    if (ex && ex[1].trim().length >= 4) {
      // R223: "don't forget the horns" / "remember to add a kettle" is part of the task, not something to keep.
      const plainAsk = /^(?:\w+\s+)?(?:remember|onthoud)\b(?!\s+(?:to|om)\b)/i.test(s);
      if (lastingOnly && !plainAsk && !staysTrue(s) && (!SELF.test(ex[1]) || THIS_ONE.test(s))) continue;
      out.push({ kind: FROM_NOW.test(s) || PREFER.test(ex[1]) ? 'preference' : 'note', line: tidy(ex[1]) });
      continue;
    }
    if (/\?\s*$/.test(s)) continue;
    if (lastingOnly && !staysTrue(s)) continue;
    if (CORRECT.test(s)) {
      // "That's wrong." alone says little: keep the next sentence with it ("That's wrong. Use the Water-Color LoRA.").
      const next = all[i + 1] && !/\?\s*$/.test(all[i + 1]) && !SECRET.test(all[i + 1]) ? all[i + 1] : '';
      const line = s.length < 40 && next ? `${s} ${next}` : s;
      if (line.length >= 15) {
        out.push({ kind: 'correction', line: tidy(line) });
        if (line !== s) i++;
      }
      continue;
    }
    // "I like this one, make 4 more" is about this picture, not a lasting taste.
    if (!FROM_NOW.test(s) && /\b(?:like|love|hate)\s+(?:it|this|that|these|those|them)\b(?!\s+(?:style|kind|look|way))/i.test(s)) continue;
    if (FROM_NOW.test(s) || PREFER.test(s)) out.push({ kind: 'preference', line: tidy(s) });
  }
  return out;
}

const baseName = (p: string) => p.split(/[\\/]/).pop()!.replace(/\.(safetensors|ckpt|gguf|pt)$/i, '');

/**
 * What worked this turn, from its events: pictures that passed the check (character + model + LoRAs), projects made.
 * R223: lastingOnly = without the pictures: a check that passed is no word of the user (a 👍 is, and is saved apart).
 */
export function catchFromEvents(events: ChatEvent[], lastingOnly = false): Caught[] {
  const out: Caught[] = [];
  const passed = new Set<string>();
  for (const e of events) if (e.type === 'verdict' && e.ok && e.path) passed.add(e.path);
  const recipes = new Map<string, string>();
  for (const e of events) {
    if (lastingOnly || e.type !== 'image' || !e.recipe?.model || !passed.has(e.path)) continue;
    const r = e.recipe;
    const loras = (r.loras ?? []).map((l) => `${baseName(l.name)}${l.strength !== undefined ? ` ${l.strength}` : ''}`);
    const who = (r.subject ?? '').trim();
    const line = `${who ? `${who}: ` : 'Pictures: '}model ${baseName(r.model)}${loras.length ? ` + LoRA ${loras.join(', ')}` : ''}${r.width && r.height ? ` (${r.width}x${r.height})` : ''} — the pictures passed the check`;
    recipes.set(line.toLowerCase(), line);
  }
  out.push(...[...recipes.values()].slice(0, 3).map((line) => ({ kind: 'worked' as const, line: clip(line) })));
  for (const e of events) {
    const made = e.type === 'tool' && e.status === 'done' ? /^Creating project\s+(.{2,80})$/.exec(e.name.trim()) : null;
    if (made) out.push({ kind: 'worked', line: clip(`Project "${made[1].trim()}" was made`) });
  }
  return out;
}

const words = (t: string) =>
  new Set(
    t
      .toLowerCase()
      .replace(/^\s*-\s*\d{4}-\d{2}-\d{2}:\s*/, '')
      .replace(/[^\p{L}\p{N}.]+/gu, ' ')
      .split(' ')
      .map((w) => w.replace(/^\.+|\.+$/g, ''))
      .filter((w) => w.length > 1),
  );

/** Two lines say the same thing: most of the words of the shorter one are in the other. */
export function sameFact(a: string, b: string): boolean {
  const wa = words(a);
  const wb = words(b);
  if (!wa.size || !wb.size) return false;
  const [small, big] = wa.size <= wb.size ? [wa, wb] : [wb, wa];
  let hit = 0;
  for (const w of small) if (big.has(w)) hit++;
  return hit / small.size >= 0.8;
}

/** True when a line may never be saved (a password, token or key). */
export const looksSecret = (line: string) => SECRET.test(line);

/** Drop repeats (within the new ones and against what is saved already) and secrets. */
export function dedupCaught<T extends { line: string }>(caught: T[], existing: string[]): T[] {
  const out: T[] = [];
  for (const c of caught) {
    if (looksSecret(c.line) || c.line.trim().length < 4 || saysNoFact(c.line)) continue;
    if (existing.some((l) => sameFact(l, c.line)) || out.some((o) => sameFact(o.line, c.line))) continue;
    out.push(c);
  }
  return out;
}

/** "- 2026-12-12: line" */
export const datedLine = (line: string, at = new Date()) => `- ${at.toISOString().slice(0, 10)}: ${line.replace(/\s+/g, ' ').trim()}`;
