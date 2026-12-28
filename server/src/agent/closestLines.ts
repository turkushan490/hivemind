// R275: an edit whose old text is not in the file gets the lines that look most like it back, so the model can correct
// the call at once instead of spending a step on reading the whole file again.

const AROUND = 3;
const MAX_CHARS = 2400;
const LINE_MAX = 500;
const LIKE = 0.45;

interface Prep {
  t: string;
  p: Map<string, number>;
}

/** A line without its spacing, and its letter pairs. */
function prep(line: string): Prep {
  const t = line.replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 300);
  const p = new Map<string, number>();
  for (let i = 0; i < t.length - 1; i++) p.set(t.slice(i, i + 2), (p.get(t.slice(i, i + 2)) ?? 0) + 1);
  return { t, p };
}

/** How alike two lines are, 0..1 (shared letter pairs). */
function alike(a: Prep, b: Prep): number {
  if (a.t === b.t) return 1;
  const total = Math.max(0, a.t.length - 1) + Math.max(0, b.t.length - 1);
  if (!total) return 0;
  let same = 0;
  for (const [k, n] of a.p) same += Math.min(n, b.p.get(k) ?? 0);
  return (2 * same) / total;
}

export interface Closest {
  /** Line numbers, from 1. */
  from: number;
  to: number;
  text: string;
  /** Not everything fitted, so a part is missing. */
  cut: boolean;
}

/** The part of a file that looks most like `find`, with a few lines around it, or undefined when nothing does. */
export function closestLines(file: string, find: string): Closest | undefined {
  const raw = file.split(/\r?\n/);
  const want = find.split(/\r?\n/).map(prep).filter((l) => l.t).slice(0, 40);
  // Blank lines do not count: they are often what differs.
  const have = raw.map((l, n) => ({ n, ...prep(l) })).filter((l) => l.t).slice(0, 10_000);
  if (!want.length || !have.length) return undefined;
  let best = { score: 0, at: 0 };
  // Each line of the old text against the lines at its place, one up or one down (a line left out or added).
  for (let at = 0; at < have.length; at++) {
    let sum = 0;
    for (let i = 0; i < want.length; i++) {
      // What is left cannot beat the best any more.
      if (sum + (want.length - i) <= best.score) break;
      let top = 0;
      for (const d of [0, 1, -1]) {
        const h = i + d >= 0 ? have[at + i + d] : undefined;
        if (h) top = Math.max(top, alike(want[i], h) - (d ? 0.01 : 0));
        if (top === 1) break;
      }
      sum += top;
    }
    if (sum > best.score) best = { score: sum, at };
  }
  if (best.score / want.length < LIKE) return undefined;
  const from = Math.max(0, have[best.at].n - AROUND);
  const end = Math.min(raw.length - 1, have[Math.min(have.length - 1, best.at + want.length - 1)].n + AROUND);
  const out: string[] = [];
  let size = 0;
  let cut = false;
  for (let n = from; n <= end; n++) {
    const line = raw[n].slice(0, LINE_MAX);
    if (size + line.length > MAX_CHARS) {
      cut = true;
      break;
    }
    if (line.length < raw[n].length) cut = true;
    size += line.length + 1;
    out.push(line);
  }
  return { from: from + 1, to: from + out.length, text: out.join('\n'), cut };
}

/** An edit whose old text is not in the file. The first line is the reason, the rest is for the model. */
export class OldTextMissing extends Error {
  /** `now`: what the file holds, for when nothing looks like the old text (R278: shown at once, no step to read it). */
  constructor(path: string, near: Closest | undefined, now?: string) {
    super(
      near
        ? `That old text is not in ${path}. Nothing was changed.\nThe closest part of ${path} now (lines ${near.from}-${near.to}${near.cut ? ', not all of it' : ''}):\n<<<\n${near.text}\n>>>\nIf this is the place: call replace_in_file again with "find" copied exactly from these lines (spaces and line breaks too)${near.cut ? '; of a very long line copy only a part' : ''}. If it is not: read_file.`
        : `That old text is not in ${path}, and nothing in the file looks like it. Nothing was changed.\n${now ? `${path} now:\n<<<\n${now}\n>>>\nCall replace_in_file again with "find" copied exactly from these lines (spaces and line breaks too).` : 'Read the file again with read_file and copy the text exactly (spaces and line breaks too).'}`,
    );
    this.name = 'OldTextMissing';
  }
}
