// Loop guard: watches streamed model text (and agent tool calls) and says when it repeats itself, so the stream can be
// stopped and feedback sent back.
//
// Two things get flagged:
//  1. Streamed text that repeats — the same line/sentence ≥3× in a row, or a short fragment echoed as a growing tail
//     (the model getting stuck on "ha ha ha ha …"). Pushed text is accumulated in bounded buffers; normal varied prose
//     is left alone.
//  2. The same tool call (name + JSON args) ≥3× in a row.
//
// Everything here is allocation-light: the text history is capped to the last few lines and a short rolling char window,
// and the tool watcher only remembers the previous call.

export interface LoopVerdict {
  loop: boolean;
  /** Short feedback for the person / the calling agent, e.g. 'repeated "…" 3×'. */
  note?: string;
}

// How many identical lines/sentences/tool-calls in a row count as a loop.
const CONSECUTIVE = 3;
// A repeated line must carry this much real content before it counts (keeps stray "." / "ok" out of it).
const MIN_UNIT_LEN = 3;
// Keep only the tail of the finished lines — a loop is always at the end.
const UNIT_HISTORY = 16;
// Rolling window of raw characters used to spot a growing repeated tail.
const MAX_RECENT = 600;
// Cap the not-yet-terminated remainder so a terminator-free blob can't grow without bound.
const MAX_PENDING = 400;
// Growing-tail detection: need at least this many repeats covering at least this many chars, period no longer than max.
const TAIL_MIN_REPEATS = 3;
const TAIL_MIN_SPAN = 24;
const TAIL_MAX_PERIOD = 160;

function normalize(unit: string): string {
  return unit.trim().replace(/\s+/g, ' ');
}

function hasContent(unit: string): boolean {
  return unit.length >= MIN_UNIT_LEN && /[\p{L}\p{N}]/u.test(unit);
}

function clip(s: string): string {
  const t = normalize(s);
  return t.length > 40 ? `${t.slice(0, 39)}…` : t;
}

export class LoopGuard {
  // Finished lines/sentences (normalized), tail only.
  private lines: string[] = [];
  // Text seen since the last sentence/line terminator.
  private pending = '';
  // Rolling raw-character window for growing-tail detection.
  private recent = '';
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

    // 1. The same line/sentence repeated at the tail.
    const last = this.lines[this.lines.length - 1];
    if (last && hasContent(last)) {
      let count = 1;
      for (let i = this.lines.length - 2; i >= 0 && this.lines[i] === last; i--) count++;
      if (count >= CONSECUTIVE) return { loop: true, note: `repeated "${clip(last)}" ${count}×` };
    }

    // 2. Lines that only differ in their numbers, in a repeating pattern ("Step 37: Redo picture 33", "Step 38: Check
    // picture 33", "Step 39: Redo picture 34"…): a model counting up a made-up list forever.
    const counting = this.countingCycle();
    if (counting) return { loop: true, note: `kept writing "${clip(counting)}" with only the numbers changing` };

    // 3. A short fragment echoed as a growing tail (no sentence boundaries, e.g. "ha ha ha …").
    const tail = this.repeatingTail(this.recent);
    if (tail) return { loop: true, note: `repeated "${clip(tail.unit)}" ${tail.reps}×` };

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
    const unit = normalize(raw);
    if (!unit) return;
    this.lines.push(unit);
    if (this.lines.length > UNIT_HISTORY) this.lines.shift();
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

  /** Smallest repeating period at the end of `s`, if it repeats enough to look stuck. */
  private repeatingTail(s: string): { unit: string; reps: number } | null {
    const n = s.length;
    if (n < TAIL_MIN_SPAN) return null;
    const maxP = Math.min(TAIL_MAX_PERIOD, Math.floor(n / TAIL_MIN_REPEATS));
    for (let p = 1; p <= maxP; p++) {
      const period = s.slice(n - p);
      if (period.trim().length === 0) continue; // don't flag runs of pure whitespace
      let reps = 1;
      while ((reps + 1) * p <= n && s.slice(n - (reps + 1) * p, n - reps * p) === period) reps++;
      if (reps >= TAIL_MIN_REPEATS && reps * p >= TAIL_MIN_SPAN) return { unit: period, reps };
    }
    return null;
  }
}
