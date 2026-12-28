// R278: the files of the project a follow-up message changes, as they are now. "Show the amounts in euro" was answered with
// "I have read index.html" (no tool call) and two edits of text that was never in the file.
import { contentWords } from './searchRead.js';

export interface ProjectNow {
  id: string;
  name: string;
  /** `text` is absent for pictures and other files that are no text. */
  files: { path: string; size: number; text?: string }[];
}

/** Files nobody edits by hand: only their name. */
const NOT_BY_HAND = /(?:^|\/)(?:node_modules|dist|build|vendor)\/|\.min\.(?:js|css)$|(?:^|\/)(?:package-lock\.json|yarn\.lock)$/i;
const AROUND = 6;
const wordsOf = (request: string) => contentWords(request).filter((w) => w.length >= 3);

/** The whole lines of a file that fit the request best, with a few around them; exact, so they can be copied into an edit. */
export function linesAbout(text: string, request: string, max: number): string {
  const lines = text.split(/\r?\n/);
  const low = lines.map((l) => l.toLowerCase());
  const weight = new Map(wordsOf(request).map((w) => [w, Math.log(1 + lines.length / (1 + low.filter((l) => l.includes(w)).length))]));
  const best = low
    .map((l, i) => ({ i, score: [...weight].reduce((n, [w, v]) => n + (l.includes(w) ? v : 0), 0) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.i - b.i);
  const keep = new Set<number>();
  let size = 0;
  for (const b of best.length ? best : [{ i: 0 }]) {
    const add: number[] = [];
    for (let i = Math.max(0, b.i - AROUND); i <= Math.min(lines.length - 1, b.i + AROUND); i++) if (!keep.has(i)) add.push(i);
    const more = add.reduce((n, i) => n + lines[i].length + 1, 0);
    if (size + more > max) continue;
    size += more;
    for (const i of add) keep.add(i);
  }
  const out: string[] = [];
  const at = [...keep].sort((a, b) => a - b);
  for (let s = 0; s < at.length; ) {
    let e = s;
    while (at[e + 1] === at[e] + 1) e++;
    out.push(`(lines ${at[s] + 1}-${at[e] + 1} of ${lines.length})\n${lines.slice(at[s], at[e] + 1).join('\n')}`);
    s = e + 1;
  }
  return out.join('\n');
}

/** The files as text for the model, at most `max` characters of contents; `whole` = the files that are in it completely. */
export function filesText(p: ProjectNow, request: string, max: number): { text: string; whole: Set<string> } {
  const byHand = p.files.flatMap((f) => (f.text !== undefined && !NOT_BY_HAND.test(f.path) ? [{ path: f.path, text: f.text }] : []));
  const ws = wordsOf(request);
  const said = request.toLowerCase();
  const score = (f: { path: string; text: string }) => {
    const low = f.text.toLowerCase();
    return (said.includes(f.path.split('/').pop()!.toLowerCase()) ? 100 : 0) + ws.filter((w) => low.includes(w)).length;
  };
  const all = byHand.reduce((n, f) => n + f.text.length, 0) <= max;
  const ranked = all ? byHand : byHand.map((f) => ({ f, s: score(f) })).sort((a, b) => b.s - a.s || a.f.text.length - b.f.text.length).map((x) => x.f);
  const whole = new Set<string>();
  const parts: string[] = [];
  let left = max;
  ranked.forEach((f, i) => {
    // Not one long file for everything: each of the best ones gets its part.
    const share = all ? left : Math.min(left, Math.max(2000, Math.floor(left / Math.min(3, ranked.length - i))));
    if (f.text.length <= share) {
      whole.add(f.path.toLowerCase());
      left -= f.text.length;
      parts.push(`--- ${f.path} (the whole file) ---\n${f.text}`);
    } else if (left >= 400) {
      const some = linesAbout(f.text, request, share);
      left -= some.length;
      if (some) parts.push(`--- ${f.path} (only the parts that fit the request; read_file shows the rest) ---\n${some}`);
    }
  });
  const names = p.files.slice(0, 150).map((f) => f.path).join(', ');
  return { whole, text: `Project "${p.name}" (id ${p.id}). Files: ${names || 'none yet'}${p.files.length > 150 ? ` and ${p.files.length - 150} more` : ''}\n${parts.join('\n')}`.trimEnd() };
}

const SAYS_READ = /\b(?:I|we|ik|step \d+|stap \d+)\b[^.\n]{0,30}\b(?:read|reading|opened|opening|inspected|reviewed|looked at|gelezen|geopend|bekeken|lezen)\b|^\W*(?:reading|opening|inspecting)\b/i;
const FILE = /((?:[\w-]+\/)*[\w-]+\.(?:html?|css|jsx?|tsx?|json|md|txt|py|svg))\b/gi;
/** Files the text says were read in this turn ("I have read index.html", "step 1: Reading style.css") that nothing showed it. */
export function falseReadClaims(text: string, seen: ReadonlySet<string>): string[] {
  const out = new Set<string>();
  for (const s of text.replace(/```[\s\S]*?(?:```|$)/g, ' ').split(/\n|(?<=[.!?…])\s+(?=\S)/)) {
    if (!SAYS_READ.test(s) || /\b(?:not|never|will|could|can|should|niet|nooit|zal|kan)\b|n't\b|'ll\b/i.test(s)) continue;
    for (const m of s.matchAll(FILE)) {
      const f = m[1].toLowerCase();
      if (![...seen].some((w) => w === f || w.endsWith(`/${f}`))) out.add(m[1]);
    }
  }
  return [...out].slice(0, 8);
}
