// The talk model's signal "this is real work": HiveBot's talk prompts let it put [[WORK]] in its answer. The mark is
// never shown, spoken or saved; the same message then goes on as an agent turn. The model decides, code only reads the mark.
const MARK = '[[WORK]]';

/** Takes the mark out of a streamed answer, also when it is cut over several pieces. */
export class WorkMark {
  found = false;
  private held = '';
  private atStart = true;
  /** The text of this piece that may be shown now. */
  push(piece: string): string {
    this.held += piece;
    let out = '';
    for (;;) {
      const i = this.held.toUpperCase().indexOf(MARK);
      if (i < 0) break;
      this.found = true;
      out += this.held.slice(0, i);
      this.held = this.held.slice(i + MARK.length);
    }
    // Keep back an end that may still become the mark.
    let keep = Math.min(MARK.length - 1, this.held.length);
    while (keep > 0 && !MARK.startsWith(this.held.slice(-keep).toUpperCase())) keep--;
    out += this.held.slice(0, this.held.length - keep);
    this.held = keep ? this.held.slice(-keep) : '';
    return this.clean(out);
  }
  /** What was kept back and turned out not to be the mark. */
  end(): string {
    const out = this.held;
    this.held = '';
    return this.clean(out);
  }
  private clean(out: string): string {
    if (this.atStart) out = out.replace(/^\s+/, '');
    if (out) this.atStart = false;
    return out;
  }
}

/** Added to the talk prompt: in a chat that may work, how to hand it over; in one that may not, to say so honestly. */
export const workNote = (canWork: boolean) =>
  canWork
    ? `\nIn this answer you can only talk. When the user asks for real work (make, build, change, look up, open or run something), begin your answer with ${MARK} and then one short sentence that you are on it: the work then starts in this chat. Never say something was started, made or finished without ${MARK}.`
    : '\nIn this chat you can only talk: no work can be started. Asked for work, say so plainly. Never say something was started, made or finished.';
