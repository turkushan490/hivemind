// Runaway guard for a model's streamed tool call (R22, Gengar site 2026-12-11): a tool call that streams for minutes
// without finishing, grows past a size, or repeats the same unit at its end is stopped, and the step is asked for
// smaller pieces. Before this, a stream of argument chunks reset the stall watchdog every few hundred ms, so nothing
// ever stopped it (22 minutes, 96 KB).

/** A tool call (its whole streamed arguments) that has not finished after this long is stopped. */
export const TOOL_CALL_MAX_MS = 2 * 60_000;
/** A single tool call's arguments bigger than this are stopped: a whole project file is far smaller. */
export const TOOL_ARG_MAX_CHARS = 60_000;
/** A turn's answer text is stopped past this many characters: a text that goes on and on is a loop, not an answer. */
export const ANSWER_MAX_CHARS = 80_000;

/**
 * The text ends with one unit repeated again and again (`reps` times, covering at least `span` characters): the model
 * is stuck. Returns the repeated unit. Real code rarely repeats 300+ characters six times in a row.
 */
export function repeatsAtEnd(s: string, reps = 6, span = 300): string | undefined {
  const n = s.length;
  for (let p = 1; p <= 400 && reps * p <= n; p++) {
    const unit = s.slice(n - p);
    if (!unit.trim()) continue; // runs of spaces or line breaks are not a loop of content
    let count = 1;
    while ((count + 1) * p <= n && s.slice(n - (count + 1) * p, n - count * p) === unit) count++;
    if (count >= reps && count * p >= span) return unit;
  }
  return undefined;
}

/**
 * R261: a script whose comments turn in circles ("9 * 145 = 1305. This is wrong." for 300 lines, in blocks too long and
 * too uneven for the check above). Only comment lines with real words count; code lines never do.
 */
export function commentCircles(args: string): string | undefined {
  const said = args
    .split(/\\n|\n/)
    .map((l) => l.trim())
    .filter((l) => /^(?:#|\/\/)/.test(l) && (l.match(/\p{L}{2,}/gu) ?? []).length >= 3)
    .slice(-60);
  if (said.length < 45) return undefined;
  const times = new Map<string, number>();
  for (const l of said) times.set(l, (times.get(l) ?? 0) + 1);
  if (times.size > said.length * 0.4) return undefined;
  return [...times].sort((a, b) => b[1] - a[1])[0][0].replace(/^[#/\s]+/, '');
}

/**
 * Why a streaming tool call must be stopped now, or undefined. `args` is what has streamed so far (the tail is checked
 * for repetition only when `checkRepeat` is set, since that is the costly part).
 */
export function toolCallRunaway(
  args: string,
  elapsedMs: number,
  o: { maxMs?: number; maxChars?: number } = {},
  checkRepeat = true,
): string | undefined {
  const maxMs = o.maxMs ?? TOOL_CALL_MAX_MS;
  const maxChars = o.maxChars ?? TOOL_ARG_MAX_CHARS;
  if (elapsedMs > maxMs) return `has been writing for ${Math.round(elapsedMs / 1000)} s without finishing`;
  if (args.length > maxChars) return `has grown to ${(args.length / 1024).toFixed(0)} KB (more than ${Math.round(maxChars / 1024)} KB)`;
  if (checkRepeat) {
    const unit = repeatsAtEnd(args.slice(-4000));
    if (unit) return `keeps repeating "${unit.trim().slice(0, 40)}…"`;
    const circles = commentCircles(args.slice(-9000));
    if (circles) return `keeps thinking in circles in its comments ("${circles.slice(0, 60)}…")`;
  }
  return undefined;
}
