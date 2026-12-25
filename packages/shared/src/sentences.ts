// R184: the one sentence cutter for speech while an answer is written. The server's live speech (/v1 hivemind_speak,
// services/liveSpeech.ts) and the chat page's read-aloud (web/src/chat/talk) both use this class, so both cut the same.

/** Words that end with a dot but don't end a sentence. */
const ABBREV = /(?:^|[\s(])(?:mr|mrs|ms|dr|st|sr|jr|vs|etc|e\.g|i\.e|no|fig|approx|inc|ltd|co|mt|prof)\.$/i;

/**
 * Cuts streamed text into pieces to speak: whole sentences (or lines), a shorter first piece when the first sentence
 * is long (so the first audio comes quickly), never inside a code block, never after "Mr." or "3.".
 */
export class SentenceCutter {
  private buf = '';
  private first = true;
  /** A short sentence waits to be spoken with the next one ("Okay. Here it is."): fewer, more natural pieces. */
  private short = '';

  push(text: string): string[] {
    this.buf += text;
    const out: string[] = [];
    for (;;) {
      const at = this.cut();
      if (at <= 0) break;
      this.emit(this.buf.slice(0, at), out);
      this.buf = this.buf.slice(at);
    }
    return out;
  }

  /** The rest at the end of the answer. */
  flush(): string[] {
    const out: string[] = [];
    if (this.buf.trim()) this.emit(this.buf, out, true);
    else if (this.short.trim()) out.push(this.short);
    this.buf = '';
    this.short = '';
    return out;
  }

  private emit(piece: string, out: string[], last = false) {
    const text = `${this.short}${piece}`;
    // Not the first piece, short, and not the end of a line: keep it for the next one.
    if (!last && !this.first && text.trim().length < 25 && !/\n\s*$/.test(piece)) {
      this.short = text;
      return;
    }
    this.short = '';
    this.first = false;
    if (text.trim()) out.push(text);
  }

  /** Where the next piece ends (an index into buf), or 0 when it needs more text. */
  private cut(): number {
    const b = this.buf;
    let fence = false;
    for (let i = 0; i < b.length; i++) {
      if (b.startsWith('```', i)) {
        fence = !fence;
        i += 2;
        // A closed code block ends a piece (it is said as "(code)").
        if (!fence) return i + 1;
        continue;
      }
      if (fence) continue;
      const c = b[i];
      if (c === '\n') {
        if (b.slice(0, i).trim()) return i + 1;
        continue;
      }
      if (c !== '.' && c !== '!' && c !== '?' && c !== '…') continue;
      // Closing quotes and brackets stay with their sentence.
      let j = i + 1;
      while (j < b.length && /["'”’)\]*_]/.test(b[j])) j++;
      if (j >= b.length) return 0; // maybe "3.5" or "..." still coming
      if (!/\s/.test(b[j])) continue;
      if (c === '.') {
        if (ABBREV.test(b.slice(Math.max(0, i - 8), i + 1))) continue;
        // "1. First" at the start of a line is a list number; "J. R. R." are initials.
        const line = b.slice(b.lastIndexOf('\n', i) + 1, i);
        if (/^\s*\d{1,3}$/.test(line) || /(?:^|\s)\p{Lu}$/u.test(line)) continue;
      }
      return j;
    }
    if (fence) return 0;
    // No sentence end yet: a long first sentence is cut at a comma (or a space), later ones only when very long.
    if (b.length < (this.first ? 100 : 400)) return 0;
    const window = b.slice(0, this.first ? 160 : 450);
    const clause = Math.max(window.lastIndexOf(', '), window.lastIndexOf('; '), window.lastIndexOf(': '), window.lastIndexOf(' – '), window.lastIndexOf(' — '));
    if (clause >= 30) return clause + 2;
    if (b.length < (this.first ? 180 : 500)) return 0;
    const space = window.lastIndexOf(' ');
    return space > 20 ? space + 1 : 0;
  }
}
