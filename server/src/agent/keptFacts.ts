// R177: when a long chat is summed up, the numbers, names and decisions are copied by code, word for word, next to the
// model's summary. The summary model is a small CPU model with a short window: it reads only the end of a long chat,
// so "we decided it will be 3 by 2 metres" (message 5 of 25) was simply gone after compaction (agent test, 2026-12-24).
import type { ChatTurnMessage } from '@hivemind/shared';

/** The heading the kept lines stand under in a summary (a later summary carries them over). */
export const KEPT_HEADING = 'KEPT FACTS (copied word for word from the earlier messages):';

/** A decision, an agreement or a standing rule, in English or Dutch. */
const DECIDED = /\b(?:decid\w*|decision|agreed?|agreement|chose|chosen|choose|settled|go(?:ing)? with|we(?:'ll| will| use| keep)|from now on|instead of|must|never|always|besloten|beslissing|gekozen|afgesproken|voortaan|vanaf nu|nooit|altijd)\b/i;
/** A number: a size, a count, a time, a price, a version. */
const NUMBER = /\d/;
/** A name the user gave in quotes. */
const QUOTED = /["“'‘][^"“”'‘’\n]{2,40}["”'’]/;

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** The sentences of a message, without code blocks. */
function sentences(text: string): string[] {
  return text
    .replace(/```[\s\S]*?(?:```|$)/g, ' ')
    .split(/\n+|(?<=[.!?])\s+(?=[A-Z0-9"“'‘(])/)
    .map((s) => s.replace(/^[\s>*•-]+/, '').replace(/\s+/g, ' ').trim())
    .filter((s) => s.length >= 8);
}

/**
 * The lines worth keeping from messages that are summed up: sentences with a number, a decision or a quoted name. At
 * most `max` lines, in the order they were said; when there are more, decisions with numbers and the user's own words
 * go first. The kept lines of an earlier summary are kept again.
 */
export function keptFacts(history: ChatTurnMessage[], max = 40): string[] {
  const found: { line: string; at: number; score: number }[] = [];
  const seen = new Set<string>();
  let at = 0;
  const add = (line: string, score: number) => {
    const key = norm(line);
    if (!key || seen.has(key)) return;
    seen.add(key);
    found.push({ line, at: at++, score });
  };
  for (const m of history) {
    if (m.role === 'summary') {
      const i = m.text.indexOf(KEPT_HEADING);
      if (i >= 0)
        for (const l of m.text.slice(i + KEPT_HEADING.length).split('\n')) {
          const line = l.replace(/^\s*-\s*/, '').trim();
          if (line) add(line, 3);
        }
      continue;
    }
    const who = m.role === 'user' ? 'USER' : 'ASSISTANT';
    for (const s of sentences(m.text ?? '')) {
      const decided = DECIDED.test(s);
      const number = NUMBER.test(s);
      if (!decided && !number && !QUOTED.test(s)) continue;
      const line = s.length > 240 ? `${s.slice(0, 239)}…` : s;
      add(`${who}: ${line}`, (decided ? 2 : 0) + (number ? 1 : 0) + (m.role === 'user' ? 1 : 0));
    }
  }
  if (found.length <= max) return found.map((f) => f.line);
  // Too many: the strongest lines, newest first among equals, then back in the order they were said.
  return found
    .slice()
    .sort((a, b) => b.score - a.score || b.at - a.at)
    .slice(0, max)
    .sort((a, b) => a.at - b.at)
    .map((f) => f.line);
}

/** The kept lines as a block for a summary (empty when there are none). */
export const keptBlock = (lines: string[]) => (lines.length ? `${KEPT_HEADING}\n${lines.map((l) => `- ${l}`).join('\n')}` : '');
