// R141: words that got into a chat's picture prompts from references of the WRONG thing. "Oké I want 4 images of
// nidoking" once searched references of "Oké" (food packaging), and "still life, food focus, product placement" went
// from the check into the to-do list, the answers and every later prompt — the user never asked for food (2026-12-21).
// The search itself was fixed in R139; this keeps what an old chat still says out of new prompts. Pure.
import { isCountTag, isSceneTag, refsRelated, type CommonTag } from './pictureVerdict.js';

const READ = /\bReferences (?:of .+? already read earlier|read: ).*? shared tags: (.+)$/;
const FOUND = /\b\d+ reference pictures of (.+?) saved in the chat\b/;
const plain = (t: string) => t.toLowerCase().replace(/\\/g, '').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
const esc = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '[\\s_-]+');
const has = (text: string, tag: string) => new RegExp(`(?<![\\p{L}\\d])${esc(tag)}(?![\\p{L}\\d])`, 'iu').test(text);

const COMPLAINT = /\b(?:wh?y+|how come|no|not|never|without|remove|stop|(?:is|are) there|did(?:n'?t)? (?:i|you|u) (?:ask|say|put|add)|waarom|geen|niet|nooit|zonder|weg)\b|n't\b/i;

/** The stray tags of a chat: shared by references that were not of a character, never said by the user. */
export function strayTags(history: { role: string; text?: string; events?: { type: string; note?: string }[] }[], now = ''): string[] {
  // "wy is there food in the back?" is a complaint, not a wish for food.
  const asked = [...history.filter((m) => m.role === 'user').map((m) => m.text ?? ''), now].flatMap((t) => t.split(/[.?!\n]+/)).filter((t) => !COMPLAINT.test(t));
  const said = plain(asked.join(' \n '));
  const stray = new Set<string>();
  const right = new Set<string>();
  let subject = '';
  for (const m of history) {
    if (m.role !== 'assistant') continue;
    for (const e of m.events ?? []) {
      if (e.type !== 'watch' || !e.note) continue;
      subject = e.note.match(FOUND)?.[1] ?? subject;
      const list = e.note.match(READ)?.[1];
      if (!list) continue;
      const tags: CommonTag[] = list.split(',').map((t) => ({ tag: plain(t).replace(/ /g, '_'), share: 1, score: 1 }));
      const into = refsRelated(tags, subject) ? right : stray;
      for (const t of tags) if (!isSceneTag(t.tag) && !isCountTag(t.tag)) into.add(plain(t.tag));
    }
  }
  // Very short ones ("ad", "can") are ordinary words in a prompt; a word the user used ("food") frees every tag with it.
  return [...stray].filter((t) => t.length >= 4 && !right.has(t) && !t.split(' ').some((w) => w.length >= 4 && has(said, w)));
}

/** Splits on separators outside brackets; the separators stay with the part before them. */
function parts(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    cur += c;
    if (c === '(') depth++;
    else if (c === ')') depth = Math.max(0, depth - 1);
    else if (!depth && (c === ',' || c === '\n' || (/[.;!]/.test(c) && /\s|$/.test(text[i + 1] ?? ' ')))) {
      out.push(cur);
      cur = '';
    }
  }
  return cur ? [...out, cur] : out;
}

/**
 * A prompt without the stray tags: a part that has one goes ("product placement,"), and a part that starts with
 * something else keeps that ("Nidoking in a still life of food (berries)" → "Nidoking"). Never leaves an empty prompt.
 */
export function withoutStray(prompt: string, stray: string[]): string {
  if (!stray.some((t) => has(prompt, t))) return prompt;
  const out = parts(prompt).map((p) => {
    if (!stray.some((t) => has(p, t))) return p;
    const end = p.match(/[,.;!\n]\s*$/)?.[0] ?? '';
    const lead = p.match(/^(\s*.+?)\s+(?:in|on|with|among|amid|amidst|surrounded by|as|of)\s/i)?.[1];
    return lead && !stray.some((t) => has(lead, t)) && !/^\s*(?:the )?(?:subject|scene|image|picture|focus|composition|background|setting|is|a|an|the)\b/i.test(lead) ? lead + end : '';
  });
  const clean = out.join('').replace(/\s*,(?:\s*,)+/g, ',').replace(/[ \t]{2,}/g, ' ').replace(/^[\s,.;]+|[\s,;]+$/g, '');
  return /\p{L}{3}/u.test(clean) ? clean : prompt;
}

/** What the model is told, so it does not think the user asked for them. */
export const strayNote = (stray: string[]): string =>
  stray.length
    ? `\n\nNEVER ASKED BY THE USER: ${stray.map((t) => `"${t}"`).join(', ')}. These words came into this chat by mistake, from reference pictures of the wrong thing. Earlier answers, to-do steps and checks that mention them are wrong: do not put them in a new prompt or a plan, and do not name them as a goal. When the user asks why such a thing is in a picture: say honestly that it was a mistake of the reference search, that the prompt had these words though they never asked for it, and that new pictures leave it out.`
    : '';
