// R288: the text of an answer that is put together from more than one step, and a text the user asked to write.
import { contentWords } from './searchRead.js';

// ---- joining -----------------------------------------------------------------------------------------------------------

/** A line without its marks: "- **a.txt** — ready." and "- a.txt - ready" are the same line. */
const bare = (l: string) => l.replace(/\]\([^)]*\)/g, ']').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}.]+/gu, ' ').replace(/\.(?=\s|$)/g, '').trim();
const isItem = (l: string) => /^\s*(?:[-*+•]|\d{1,3}[.)])\s+\S/.test(l);
/** The file a list line is about: it starts with its name ("- [a.txt](…) - ready to copy"). */
const fileOf = (l: string) => (isItem(l) ? /^\s*(?:[-*+•]|\d{1,3}[.)])\s+[^\p{L}\p{N}]*([\p{L}\p{N}][\p{L}\p{N}()_-]{0,80}(?:\.[\p{L}\p{N}()_-]+)*\.[a-z][a-z0-9]{1,4})(?![\p{L}\p{N}])/iu.exec(l)?.[1].toLowerCase() : undefined);

/** Paragraphs; a code block is one with everything in it. */
function blocks(text: string): string[] {
  const out: string[] = [];
  let cur: string[] = [];
  let fence = false;
  for (const l of text.split('\n')) {
    if (/^\s*(?:```|~~~)/.test(l)) fence = !fence;
    if (!fence && !l.trim()) {
      if (cur.length) out.push(cur.join('\n'));
      cur = [];
    } else cur.push(l);
  }
  if (cur.length) out.push(cur.join('\n'));
  return out;
}

/**
 * What an earlier step wrote and what the last one wrote, as one text. A step that already gave the list of files, called one
 * more tool and then wrote the whole answer left that list in it twice: what stands in the later text again is taken out of
 * the earlier one.
 */
export function joinTexts(before: string, after: string): string {
  if (!before.trim()) return after;
  if (!after.trim()) return before;
  const later = after.split('\n');
  const lines = new Set(later.map(bare).filter(Boolean));
  const files = new Set(later.map(fileOf).filter(Boolean));
  const again = (l: string) => !bare(l) || lines.has(bare(l)) || files.has(fileOf(l));
  let changed = false;
  const kept: string[] = [];
  for (const b of blocks(before)) {
    const rows = b.split('\n');
    // Paragraphs, tables and code only as a whole; of a list also single lines.
    if (rows.some(bare) && rows.every(again)) {
      changed = true;
      // "Your files:" above a list that went out says nothing any more.
      if (isItem(rows[0]) && /^[^\n]{1,80}:\W*$/.test(kept.at(-1) ?? '')) kept.pop();
      continue;
    }
    const left = /^\s*(?:```|~~~)/m.test(b) ? rows : rows.filter((l) => !(isItem(l) && again(l)));
    if (left.length === rows.length) kept.push(b);
    else {
      changed = true;
      if (!(left.length === 1 && /:\W*$/.test(left[0]))) kept.push(left.join('\n'));
    }
  }
  if (!changed) return before + after;
  return [...kept, after.trimStart()].join('\n\n');
}

/** The rest of an answer that was cut off: small models write the last lines again before they go on, or start over. */
export function seam(before: string, rest: string): string {
  const a = before.trimEnd();
  const b = rest.trimStart();
  for (let n = Math.min(a.length, b.length, 4000); n >= 12; n--) if (a.endsWith(b.slice(0, n))) return a + b.slice(n);
  const start = a.trimStart().slice(0, 60);
  if (start.length === 60 && b.startsWith(start) && b.length >= a.length * 0.8) return b;
  return before + rest;
}

// ---- a text that was asked for -------------------------------------------------------------------------------------------

const TEXT_NOUN = '(?:email(?:tje)?|mail(?:tje)?|letter|(?:text |whatsapp )?message|sms|invitation|speech|brief(?:je)?|bericht(?:je)?|appje|uitnodiging|toespraak)';
const TEXT_ASK = new RegExp(`(?<!\\p{L})(?:write|draft|compose|prepare|make|create|give|schrijf|maak|stel|geef)((?:\\s+(?!(?:that|which|page|form|app|script|function|file|tool|die|dat|pagina|bestand)(?!\\p{L}))[\\p{L}'’-]+){0,5}?\\s+${TEXT_NOUN})(?!\\p{L})([^.?!;,\\n]{0,40})`, 'giu');
/** "… as a .txt file", "in een Word-bestand": then the file is what was asked. An Excel file next to it is another thing. */
const AS_FILE = /\b(?:as|in|into|to|als|naar)\s+(?:(?:a|an|een|the)\s+)?(?!(?:excel|csv|xlsx|spreadsheet)\b)(?:[\w.-]+[ -])?(?:file|bestand|document|\.?(?:txt|md|docx?|pdf|eml))\b/i;

/** The texts (an email, a message, a letter) the user wants written, without the ones asked for as a file. */
export function textsAsked(message: string): string[] {
  return message
    .replace(/\be-mail/gi, 'email')
    .split(/\n|(?<=[.!?;])\s+/)
    .flatMap((part) => (AS_FILE.test(part) ? [] : [...part.matchAll(TEXT_ASK)].map((m) => `${m[1]}${m[2]}`.replace(/\s+/g, ' ').trim())));
}

export interface MadeFile {
  name: string;
  link: string;
  content: string;
}
const known = (t: string) => new Set(contentWords(t).filter((w) => w.length > 3));

/** The answer with the text itself in it, when it only links to the file the AI wrote that text in. */
export function withTexts(answer: string, texts: string[], files: MadeFile[]): { answer: string; put: string[] } {
  const put: string[] = [];
  if (!texts.length) return { answer, put };
  const asked = known(texts.join(' ').replace(/\be-mail/gi, 'email'));
  let out = answer;
  for (const f of files) {
    const words = [...known(f.content)];
    if (!/\.(?:txt|md|eml|text)$/i.test(f.name) || f.content.length > 8000 || words.length < 3) continue;
    if (![...known(f.name.replace(/[_.-]+/g, ' '))].some((w) => asked.has(w))) continue;
    const there = known(out);
    if (words.filter((w) => there.has(w)).length >= words.length * 0.6) continue;
    // Its own words, as a quote; the line ends stay.
    const quote = f.content.trim().split(/\r?\n/).map((l) => (l.trim() ? `> ${l}  ` : '>')).join('\n');
    const lines = out.split('\n');
    let at = lines.findIndex((l) => l.toLowerCase().includes(f.name.toLowerCase()) && !l.trim().startsWith('|'));
    if (at < 0) out = `${out.trimEnd()}\n\n${quote}`;
    else {
      while (at + 1 < lines.length && lines[at + 1].trim()) at++;
      lines.splice(at + 1, 0, '', quote);
      out = lines.join('\n');
    }
    put.push(f.name);
  }
  return { answer: out, put };
}

// ---- the same file again ---------------------------------------------------------------------------------------------------

/** What a file name says, without filler: "email_to_neighbour.txt" and "email_neighbour.txt" are the same. */
const nameKey = (name: string) => {
  const ext = /\.[a-z0-9]{1,6}$/i.exec(name)?.[0].toLowerCase() ?? '';
  const ws = (name.slice(0, name.length - ext.length).toLowerCase().match(/\p{L}+|\p{N}+/gu) ?? []).filter((w) => !/^(?:to|the|a|an|for|of|my|de|het|een|voor|aan|naar|mijn|final|new|copy|file)$/.test(w));
  return `${[...ws].sort().join(' ')}${ext}`;
};
const likeness = (a: string, b: string) => {
  const x = new Set(a.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
  const y = new Set(b.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
  const both = [...x].filter((w) => y.has(w)).length;
  return both / Math.max(1, x.size + y.size - both);
};
export const sameText = (a: string, b: string) => a.replace(/\r\n/g, '\n').trim() === b.replace(/\r\n/g, '\n').trim();

/** Of the files made this turn the one that is this file again: 'same' = nothing to do, 'newer' = a better version of it. */
export function madeBefore<T extends { name: string; content: string }>(files: T[], name: string, content: string): { file: T; how: 'same' | 'newer' } | undefined {
  const key = nameKey(name);
  const alike = files.filter((f) => nameKey(f.name) === key);
  const hit = alike.find((f) => sameText(f.content, content));
  if (hit) return { file: hit, how: 'same' };
  const near = alike.find((f) => likeness(f.content, content) >= 0.6);
  return near && { file: near, how: 'newer' };
}
