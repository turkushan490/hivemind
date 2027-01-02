// Loop guard: watches streamed model text (and agent tool calls) and says when it repeats itself, so the stream can be
// stopped and feedback sent back.
//
// Two things get flagged:
//  1. Streamed text that repeats — the same line/sentence ≥3× in a row, a block of 2-8 lines repeated exactly 3× in a
//     row (R152: a 9B model wrote the same "Step 1 (Done) … Step 2 (Doing): Calling make_pictures … ---" block 165×),
//     lines that only count up, or a fragment echoed as a growing tail (short "ha ha ha …" or a period of up to ~1200
//     characters). Pushed text is accumulated in bounded buffers; normal varied prose is left alone.
//  2. The same tool call (name + JSON args) ≥3× in a row.
//
// Inside a ``` code block repeated lines are normal (closing braces, `ctx.fill();` …): there a repeat needs 8 copies.
// Markdown table rows need 8 copies too. Everything here is allocation-light: the text history is capped to the last few
// dozen lines and a rolling char window, and the long period is only looked for at a line end or every 64 characters.

export interface LoopVerdict {
  loop: boolean;
  /** Short feedback for the person / the calling agent, e.g. 'repeated "…" 3×'. */
  note?: string;
}

// How many identical lines/sentences/tool-calls in a row count as a loop.
const CONSECUTIVE = 3;
// Inside a code block, or for markdown table rows, a repeat needs this many copies.
const LENIENT = 8;
// A repeated line must carry this much real content before it counts (keeps stray "." / "ok" out of it).
const MIN_UNIT_LEN = 3;
// Keep only the tail of the finished lines — a loop is always at the end (8 lines × 8 copies in a code block).
const UNIT_HISTORY = 64;
// R152: a block of up to this many lines/sentences repeated exactly 3× at the end.
const MAX_CYCLE = 8;
// Growing-tail detection: need at least this many repeats covering at least this many chars, period no longer than max.
const TAIL_MIN_REPEATS = 3;
const TAIL_MIN_SPAN = 24;
const TAIL_MAX_PERIOD = 160;
// R152: the long period (a block of several lines), looked for at a line end or every LONG_EVERY characters.
const LONG_MAX_PERIOD = 1200;
const LONG_EVERY = 64;
// Rolling window of raw characters: room for 3 repeats of the longest period.
const MAX_RECENT = LONG_MAX_PERIOD * TAIL_MIN_REPEATS + 200;
// Cap the not-yet-terminated remainder so a terminator-free blob can't grow without bound.
const MAX_PENDING = 400;

function normalize(unit: string): string {
  return unit.trim().replace(/\s+/g, ' ');
}

function hasContent(unit: string): boolean {
  return unit.length >= MIN_UNIT_LEN && /[\p{L}\p{N}]/u.test(unit);
}

/** Real words in a repeated block: at least 4 words of 3+ letters and 20 characters (code symbols and "---" are not). */
function wordy(s: string): boolean {
  return s.replace(/\s+/g, '').length >= 20 && (s.match(/\p{L}{3,}/gu)?.length ?? 0) >= 4;
}

const tableRow = (unit: string) => /^\|.*\|$/.test(unit);

function clip(s: string): string {
  const t = normalize(s);
  return t.length > 40 ? `${t.slice(0, 39)}…` : t;
}

export class LoopGuard {
  // Finished lines/sentences (normalized), tail only; whether each was inside a ``` block.
  private lines: string[] = [];
  private codeLines: boolean[] = [];
  // Text seen since the last sentence/line terminator.
  private pending = '';
  // Rolling raw-character window for growing-tail detection.
  private recent = '';
  // Inside a ``` code block (toggled at every fence; a fence never spans two units, terminators are not backticks).
  private inCode = false;
  // Characters pushed since the long period was last looked for.
  private sinceLong = 0;
  // Previous tool call ("name\0args") and how many times it has repeated in a row.
  private lastTool: string | null = null;
  private toolCount = 0;

  /** Feed the next streamed piece of text. */
  push(text: string): LoopVerdict {
    if (!text) return { loop: false };

    this.recent = (this.recent + text).slice(-MAX_RECENT);

    // Split the accumulated text into finished units at sentence/line terminators; keep the remainder as `pending`.
    this.pending += text;
    const re = /[.!?\n]+/g;
    let cut = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(this.pending))) {
      this.addUnit(this.pending.slice(cut, re.lastIndex));
      cut = re.lastIndex;
    }
    this.pending = this.pending.slice(cut);
    if (this.pending.length > MAX_PENDING) this.pending = this.pending.slice(-MAX_PENDING);
    const newUnits = cut > 0;

    // 1. The same line/sentence repeated at the tail.
    const n = this.lines.length;
    const last = this.lines[n - 1];
    if (newUnits && last && hasContent(last)) {
      let count = 1;
      for (let i = n - 2; i >= 0 && this.lines[i] === last; i--) count++;
      const need = this.codeLines[n - 1] || tableRow(last) ? LENIENT : CONSECUTIVE;
      if (count >= need) return { loop: true, note: `repeated "${clip(last)}" ${count}×` };
    }

    if (newUnits) {
      // 1b. R152: a block of 2-8 lines repeated exactly 3× at the tail (with real words in it).
      const block = this.blockCycle();
      if (block) return { loop: true, note: `repeated a block of ${block.lines} lines ("${clip(block.first)}") ${block.reps}×` };
      // 2. Lines that only differ in their numbers, in a repeating pattern ("Step 37: Redo picture 33", "Step 38: Check
      // picture 33", "Step 39: Redo picture 34"…): a model counting up a made-up list forever.
      const counting = this.countingCycle();
      if (counting) return { loop: true, note: `kept writing "${clip(counting)}" with only the numbers changing` };
    }

    // 3. A short fragment echoed as a growing tail (no sentence boundaries, e.g. "ha ha ha …").
    const tail = repeatingTail(this.recent, 1, TAIL_MAX_PERIOD, this.inCode ? LENIENT : TAIL_MIN_REPEATS, TAIL_MIN_SPAN);
    // Table rows that are the same ("| Eyes open | yes |" three times) are a table, not a loop, until 8 copies.
    if (tail && !(tail.reps < LENIENT && /\|[ \t]*(?:\n|$)/.test(tail.unit) && /(?:^|\n)[ \t]*\|/.test(tail.unit + '\n' + tail.unit)))
      return { loop: true, note: `repeated "${clip(tail.unit)}" ${tail.reps}×` };

    // 4. R152: a long period (several lines, up to ~1200 characters), only at a line end or every LONG_EVERY characters.
    this.sinceLong += text.length;
    if (!this.inCode && (text.includes('\n') || this.sinceLong >= LONG_EVERY)) {
      this.sinceLong = 0;
      const long = repeatingTail(this.recent, TAIL_MAX_PERIOD + 1, LONG_MAX_PERIOD, TAIL_MIN_REPEATS, 0);
      if (long && wordy(long.unit)) return { loop: true, note: `repeated a passage of ${long.unit.length} characters ("${clip(long.unit)}") ${long.reps}×` };
    }

    return { loop: false };
  }

  /** Feed a tool call (name + arguments); the same call too often in a row is a loop. */
  tool(name: string, args: unknown): LoopVerdict {
    let argStr: string;
    try {
      argStr = JSON.stringify(args) ?? 'undefined';
    } catch {
      argStr = String(args);
    }
    const key = `${name}\0${argStr}`;
    if (key === this.lastTool) {
      this.toolCount++;
    } else {
      this.lastTool = key;
      this.toolCount = 1;
    }
    if (this.toolCount >= CONSECUTIVE) {
      return { loop: true, note: `called "${name}" with the same arguments ${this.toolCount}×` };
    }
    return { loop: false };
  }

  private addUnit(raw: string): void {
    const startedInCode = this.inCode;
    if ((raw.match(/```/g)?.length ?? 0) % 2) this.inCode = !this.inCode;
    const unit = normalize(raw);
    if (!unit) return;
    this.lines.push(unit);
    // A unit counts as code when it started inside a block, or opened/closed one.
    this.codeLines.push(startedInCode || this.inCode || raw.includes('```'));
    if (this.lines.length > UNIT_HISTORY) {
      this.lines.shift();
      this.codeLines.shift();
    }
  }

  /** R152: a cycle of 2-8 lines repeated exactly at the tail (3× in prose, 8× in code or a table), with real words. */
  private blockCycle(): { lines: number; reps: number; first: string } | null {
    const L = this.lines;
    const n = L.length;
    for (let p = 2; p <= MAX_CYCLE; p++) {
      if (n < p * CONSECUTIVE) break;
      const cycle = L.slice(n - p);
      // A cycle that is itself one line repeated is rule 1's.
      if (cycle.every((l) => l === cycle[0])) continue;
      const lenient = this.codeLines.slice(n - p).some(Boolean) || cycle.every(tableRow);
      const reps = lenient ? LENIENT : CONSECUTIVE;
      if (n < p * reps) continue;
      let same = true;
      for (let i = 0; i < p * (reps - 1) && same; i++) same = L[n - 1 - i] === L[n - 1 - i - p];
      if (!same || !wordy(cycle.join(' '))) continue;
      let count = reps;
      while (n - (count + 1) * p >= 0 && L.slice(n - (count + 1) * p, n - count * p).every((l, i) => l === cycle[i])) count++;
      return { lines: p, reps: count, first: cycle.find((l) => /\p{L}{3}/u.test(l)) ?? cycle[0] };
    }
    return null;
  }

  /** A cycle of 1-4 lines that repeats with only its numbers changing (8× for one line, 4× for longer cycles). */
  private countingCycle(): string | null {
    const shape = this.lines.map((l) => l.replace(/\d+/g, '#').replace(/^#+\s*/, ''));
    const n = shape.length;
    for (let p = 1; p <= 4; p++) {
      const reps = p === 1 ? 8 : 4;
      if (n < p * reps) continue;
      let same = true;
      for (let i = 0; i < p * (reps - 1) && same; i++) same = shape[n - 1 - i] === shape[n - 1 - i - p];
      // Only when the numbers really change (identical lines are rule 1) and the lines carry words.
      if (same && /\p{L}{3}/u.test(shape[n - 1]) && /#/.test(shape[n - 1]) && this.lines[n - 1] !== this.lines[n - 1 - p]) return this.lines[n - 1];
    }
    return null;
  }
}

/**
 * R152: when the streamed text last brought a NEW line (one whose shape — numbers ignored — was not seen before in it).
 * The time guard stops a tool turn's plain text that has streamed for minutes with nothing new; a long real answer keeps
 * bringing new lines. Bounded: at most 2000 shapes are remembered.
 */
export class FreshLines {
  private seen = new Set<string>();
  private pending = '';
  lastNewAt: number;
  constructor(now = Date.now()) {
    this.lastNewAt = now;
  }
  push(text: string, now = Date.now()): void {
    this.pending += text;
    const re = /[.!?\n]+/g;
    let cut = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(this.pending))) {
      const shape = normalize(this.pending.slice(cut, m.index)).toLowerCase().replace(/\d+/g, '#');
      cut = re.lastIndex;
      if (!hasContent(shape) || this.seen.has(shape)) continue;
      if (this.seen.size < 2000) this.seen.add(shape);
      this.lastNewAt = now;
    }
    this.pending = this.pending.slice(cut).slice(-MAX_PENDING);
  }
}

/** R339: how much of the end must repeat before an outside call is stopped, and the longest piece that may repeat. */
const STUCK_SPAN = 4000;
/** R354: the same for a piece without letters: an empty map or table of zeros is honest code. */
const STUCK_SPAN_NUMBERS = 12_000;
const STUCK_PERIOD = 1000;
/**
 * R339: for calls of outside programs, which mostly write code, where a few equal lines are normal: only when the last
 * 4000 characters are one piece over and over ("%f_%f_%f_…"). Lines that differ anywhere, also in one number, never count.
 * shortcut: over 4000 characters of the same line with words is stopped too; raise STUCK_SPAN if that happens.
 */
export class StuckTail {
  private recent = '';
  /** Per period: how many characters at the end equal the one a period back. */
  private run = new Int32Array(STUCK_PERIOD + 1);
  private period = 0;
  /** R354: how many characters at the end are a copy of what came just before: not sent on until it is clear they are no loop. */
  held = 0;
  /** The piece that repeats at the end. */
  get piece(): string {
    return this.held ? this.recent.slice(-this.period) : '';
  }
  /** Gives the piece once the end is stuck on it. */
  push(text: string): string | undefined {
    const s = (this.recent += text);
    const run = this.run;
    for (let n = s.length - text.length; n < s.length; n++) {
      const c = s.charCodeAt(n);
      this.held = 0;
      for (let p = 1; p <= STUCK_PERIOD; p++) {
        run[p] = p <= n && s.charCodeAt(n - p) === c ? run[p] + 1 : 0;
        if (run[p] > this.held) {
          this.held = run[p];
          this.period = p;
        }
      }
    }
    this.recent = s.slice(-STUCK_PERIOD);
    const span = this.held + this.period;
    if (!this.held || span < STUCK_SPAN) return undefined;
    return span >= STUCK_SPAN_NUMBERS || /\p{L}/u.test(this.piece) ? this.piece : undefined;
  }
}

/**
 * Smallest period p (minP..maxP) whose copies repeat at least `minReps` times at the end of `s`, covering `minSpan`
 * characters. Compared character by character from the end, so a period that does not fit fails at once (cheap).
 */
function repeatingTail(s: string, minP: number, maxP: number, minReps: number, minSpan: number): { unit: string; reps: number } | null {
  const n = s.length;
  if (n < Math.max(minSpan, minP * minReps)) return null;
  const top = Math.min(maxP, Math.floor(n / minReps));
  for (let p = minP; p <= top; p++) {
    if (p * minReps < minSpan) continue;
    // Same last character a period back, else it cannot be this period.
    if (s.charCodeAt(n - 1) !== s.charCodeAt(n - 1 - p)) continue;
    let i = 1;
    const need = p * (minReps - 1);
    while (i < need && s.charCodeAt(n - 1 - i) === s.charCodeAt(n - 1 - i - p)) i++;
    if (i < need) continue;
    const unit = s.slice(n - p);
    // Don't flag runs of pure whitespace or punctuation (table rules, "-----").
    if (!/[\p{L}\p{N}]/u.test(unit)) continue;
    let reps = minReps;
    while ((reps + 1) * p <= n && s.slice(n - (reps + 1) * p, n - reps * p) === unit) reps++;
    return { unit, reps };
  }
  return null;
}

/**
 * R152: keep ONE copy of a repeated tail. A text that ends in the same passage two or more times in a row (whatever
 * cut the stream stopped it at) is cut back to the text before it plus a single copy. Only passages with real words
 * (or a short fragment repeated many times) are collapsed; anything else comes back unchanged.
 */
export function oneCopy(text: string, maxPeriod = 4000): string {
  const s = text.trimEnd();
  const n = s.length;
  if (n < 12) return text;
  let best = 0;
  let bestP = 0;
  const top = Math.min(maxPeriod, Math.floor(n / 2));
  for (let p = 1; p <= top; p++) {
    // A multiple of a period already found over the whole tail only finds less (and costs a full pass).
    if (bestP && p % bestP === 0 && best + bestP >= 2 * p) continue;
    let i = 0;
    while (i < n - p && s.charCodeAt(n - 1 - i) === s.charCodeAt(n - 1 - i - p)) i++;
    // i characters match a period back: the periodic tail is i + p long, so i characters are extra copies.
    if (i >= p && i > best) {
      best = i;
      bestP = p;
    }
  }
  if (!bestP) return text;
  const unit = s.slice(n - bestP);
  if (!wordy(unit) && !(best >= 20 && best / bestP >= 3 && /[\p{L}\p{N}]/u.test(unit))) return text;
  return s.slice(0, n - best) + text.slice(n);
}

/**
 * R152: an old assistant message going back to the model: every block of lines repeated in a row (a block of 2+ lines
 * twice, a single line 3×) is shown once with "(repeated)" after it, so a looped answer never comes back as an example
 * to copy. Anything else is unchanged.
 */
export function collapseRepeats(text: string): string {
  if (text.length < 60) return text;
  const lines = text.split('\n');
  const keys = lines.map(normalize);
  const out: string[] = [];
  let changed = false;
  let i = 0;
  while (i < lines.length) {
    let done = false;
    for (let p = 1; p <= 12 && i + 2 * p <= lines.length; p++) {
      const k = keys.slice(i, i + p);
      if (!k[0] || !wordy(k.join(' '))) continue;
      let reps = 1;
      while (i + (reps + 1) * p <= lines.length && keys.slice(i + reps * p, i + (reps + 1) * p).every((x, j) => x === k[j])) reps++;
      // Two copies of a single line can be a plain refrain; a block twice or a line 3× is a loop.
      if (reps >= 3 || (reps === 2 && p >= 2)) {
        out.push(...lines.slice(i, i + p));
        while (out.length && !out[out.length - 1].trim()) out.pop();
        out.push('(repeated)', '');
        // A last copy that was cut off (at the end of the text, or only missing its blank lines) is part of it too.
        let j = 0;
        const after = i + reps * p;
        while (after + j < lines.length && j < p && keys[after + j] === k[j]) j++;
        const cutCopy = j > 0 && (after + j === lines.length || k.slice(j).every((x) => !x));
        i = after + (cutCopy ? j : 0);
        done = changed = true;
        break;
      }
    }
    if (!done) out.push(lines[i++]);
  }
  if (!changed) return text;
  while (out.length && !out[out.length - 1].trim()) out.pop();
  return out.join('\n');
}
