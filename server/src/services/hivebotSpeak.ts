// R180 C2: answers that can be spoken. Turns what the model wrote into `speak` events: whole sentences, as soon as each
// is ready, never code, tables, links or file paths. The words are always the model's own (code only cuts and filters);
// a long answer gets a short spoken version written by the fast model (see hivebotTurn.ts).
import type { SpeakEvent, SpeakKind } from '@hivemind/shared';
import { stripMarks } from './workMark.js';

/** At most one progress line per this many ms. */
export const PROGRESS_GAP_MS = 30_000;

/** Plain speakable text: no code blocks, inline code, links, file paths, tables, markdown marks or emoji bullets. */
export function speakable(text: string): string {
  return stripMarks(text)
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\bhttps?:\/\/\S+/gi, ' ')
    .replace(/(^|\s)(?:[\w.-]+\/)+[\w.-]+\.\w{1,6}\b/g, ' ')
    .replace(/(^|\s)[\w-]+\.(?:html?|css|js|ts|tsx|json|py|md|png|jpe?g|webp|gif|svg|txt|stl|glb|zip)\b/gi, ' ')
    .split('\n')
    .filter((l) => !/^\s*\|/.test(l))
    .join('\n')
    .replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|>\s*)/gm, '')
    .replace(/[*_~#>|]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Splits off the whole sentences at the start of a buffer; the unfinished rest stays. */
export function takeSentences(buffer: string): { sentences: string[]; rest: string } {
  const sentences: string[] = [];
  const rx = /[^.!?]*?(?:\d+\.\d+[^.!?]*?)*[.!?]+(?=\s|$)(?:["')\]]+)?/y;
  let at = 0;
  let m: RegExpExecArray | null;
  while (at < buffer.length && (rx.lastIndex = at, (m = rx.exec(buffer)))) {
    // A sentence only counts as finished when something follows it (the end of the stream comes as flush()).
    if (rx.lastIndex >= buffer.length) break;
    const s = m[0].trim();
    if (s) sentences.push(s);
    at = rx.lastIndex;
  }
  return { sentences, rest: buffer.slice(at) };
}

/** Plain prose of at most 3 sentences and ~320 characters: it can be said as it is (no shorter version needed). */
export function shortEnough(text: string): boolean {
  const t = text.trim();
  if (!t || t.length > 320 || /```|\|.*\||https?:\/\/|^\s*[-*]\s|^\s*#/m.test(t)) return false;
  return takeSentences(`${t} `).sentences.length + (takeSentences(`${t} `).rest.trim() ? 1 : 0) <= 3;
}

/** The first n whole sentences of a text, speakable. */
export function firstSentences(text: string, n: number): string {
  const plain = speakable(text);
  const { sentences, rest } = takeSentences(`${plain} `);
  const all = [...sentences, ...(rest.trim() ? [rest.trim()] : [])];
  return all.slice(0, n).join(' ').trim();
}

/**
 * Hands out speak events for one turn: a running seq, the character, one ack, progress at most every 30 s, and the
 * answer sentence by sentence (streamed) or as a whole.
 */
export class Speaker {
  private seq = 0;
  private acked = false;
  private lastAt = 0;
  private buf = '';
  /** Everything said out loud this turn (stored with the answer). */
  readonly said: string[] = [];
  constructor(
    private character: string | undefined,
    private send: (e: SpeakEvent) => void,
    private now: () => number = Date.now,
  ) {}

  setCharacter(c: string | undefined) {
    this.character = c;
  }

  say(kind: SpeakKind, text: string): boolean {
    const t = speakable(text);
    if (!t || !/[\p{L}\p{N}]/u.test(t)) return false;
    this.send({ type: 'speak', seq: ++this.seq, ...(this.character && { character: this.character }), kind, text: t });
    this.said.push(t);
    this.lastAt = this.now();
    return true;
  }

  /** "On it": once per turn, the first sentence or two of what the agent says it will do. */
  ack(text: string): boolean {
    if (this.acked) return false;
    const t = firstSentences(text, 2);
    if (!t) return false;
    this.acked = true;
    return this.say('ack', t);
  }

  /** Something worth hearing while it works: at most once every 30 seconds, never right after another line. */
  progress(text: string): boolean {
    if (this.now() - this.lastAt < PROGRESS_GAP_MS) return false;
    const t = firstSentences(text, 1);
    return t ? this.say('progress', t) : false;
  }

  /** Streamed answer text (talk mode): each whole sentence is spoken as soon as it is there. */
  stream(token: string, kind: SpeakKind = 'answer') {
    this.buf += token;
    // Never inside a code block.
    if ((this.buf.match(/```/g) ?? []).length % 2 === 1) return;
    const { sentences, rest } = takeSentences(this.buf);
    this.buf = rest;
    for (const s of sentences) this.say(kind, s);
  }

  /** The end of a streamed answer: what is left is said too. */
  flush(kind: SpeakKind = 'answer') {
    const rest = this.buf.trim();
    this.buf = '';
    if (rest) this.say(kind, rest);
  }

  get count() {
    return this.seq;
  }
}
