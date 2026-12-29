// The talk model's signal "this is real work": HiveBot's talk prompts let it put [[WORK]] in its answer. The mark is
// never shown, spoken or saved; the same message then goes on as an agent turn. The model decides, code only reads the mark.
// R302: any mark of this shape is taken out, also when the agent writes one itself ("[[WORK]]" stood in its answer).
const MARK = '[[WORK]]';
// [[WORK]] in any case, other marks in capitals only: [[a wiki link]] or a script's [[ -f x ]] is text.
const MARKS = /\[\[[ \t]*(?:[Ww][Oo][Rr][Kk]|[A-Z][A-Z_ ]{1,20})[ \t]*\]\]/g;
/** An end that may still become a mark. */
const OPEN = /\[(?:\[[A-Za-z_ \t]{0,24}\]?)?$/;

export const stripMarks = (text: string) => (text.includes('[[') ? text.replace(MARKS, '').replace(/^\s+/, '') : text);

/** An event without marks in any of its texts (a mark holds nothing that is special in JSON). */
export function stripEvent<T>(ev: T): T {
  const j = JSON.stringify(ev);
  return j.includes('[[') ? (JSON.parse(j.replace(MARKS, '')) as T) : ev;
}

/** Takes the marks out of a streamed answer, also when one is cut over several pieces. */
export class WorkMark {
  /** [[WORK]] was in it. */
  found = false;
  private held = '';
  private atStart = true;
  /** The text of this piece that may be shown now. */
  push(piece: string): string {
    const all = (this.held + piece).replace(MARKS, (m) => {
      if (/work/i.test(m)) this.found = true;
      return '';
    });
    const at = OPEN.exec(all)?.index ?? all.length;
    this.held = all.slice(at);
    return this.clean(all.slice(0, at));
  }
  /** What was kept back and turned out not to be a mark. */
  end(): string {
    const out = this.held;
    this.held = '';
    return this.clean(out);
  }
  /** The answer starts again (redo). */
  reset() {
    this.held = '';
    this.atStart = true;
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
    ? `\nIn this answer you can only talk. When the user asks for real work (make, build, change, look up, open or run something, or recall an earlier talk that is not in this one), begin your answer with ${MARK} and then one short sentence that you are on it: the work then starts in this chat, with tools for the web, finding and looking at pictures, files, 3D, workflows, the home and earlier talks. So never say you cannot do such a thing, and never ask whether you should. Never say something was started, made or finished without ${MARK}.`
    : '\nIn this chat you can only talk: no work can be started. Asked for work, say so plainly. Never say something was started, made or finished.';

/** A persona for the agent: the talk prompt without its sentences about marks (they are for talking only). */
export const personaForWork = (system: string) =>
  system
    .split('\n')
    .map((l) => (l.includes('[[') ? l.split(/(?<=[.!?])\s+/).filter((s) => !s.includes('[[')).join(' ') : l))
    .join('\n')
    .trim();
