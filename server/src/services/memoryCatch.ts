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

/** Sentences of a message, without code blocks and quoted text. */
function sentences(text: string): string[] {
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
 */
export function catchFromUser(text: string): Caught[] {
  const out: Caught[] = [];
  const all = sentences(text);
  for (let i = 0; i < all.length; i++) {
    const s = all[i];
    if (ONE_OFF.test(s) || NEVER_MIND.test(s) || SECRET.test(s)) continue;
    const ex = EXPLICIT.exec(s);
    if (ex && ex[1].trim().length >= 4) {
      out.push({ kind: FROM_NOW.test(s) || PREFER.test(ex[1]) ? 'preference' : 'note', line: tidy(ex[1]) });
      continue;
    }
    if (/\?\s*$/.test(s)) continue;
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

/** What worked this turn, from its events: pictures that passed the check (character + model + LoRAs), projects made. */
export function catchFromEvents(events: ChatEvent[]): Caught[] {
  const out: Caught[] = [];
  const passed = new Set<string>();
  for (const e of events) if (e.type === 'verdict' && e.ok && e.path) passed.add(e.path);
  const recipes = new Map<string, string>();
  for (const e of events) {
    if (e.type !== 'image' || !e.recipe?.model || !passed.has(e.path)) continue;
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
    if (looksSecret(c.line) || c.line.trim().length < 4) continue;
    if (existing.some((l) => sameFact(l, c.line)) || out.some((o) => sameFact(o.line, c.line))) continue;
    out.push(c);
  }
  return out;
}

/** "- 2026-12-12: line" */
export const datedLine = (line: string, at = new Date()) => `- ${at.toISOString().slice(0, 10)}: ${line.replace(/\s+/g, ' ').trim()}`;
