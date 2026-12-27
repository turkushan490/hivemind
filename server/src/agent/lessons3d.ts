// R216: it got better within one chat and started from zero in the next. Code writes down every try at a 3D model (what
// changed, what got better or worse by measuring), the AI turns that into short lessons, and the next model starts with
// them. The lessons are one note in the chat memory ("3d-lessons.md", locked and unlocked apart), so the user can read,
// change and delete them on the Memory page.

export type Verdict3d = 'first' | 'better' | 'same' | 'worse' | 'error' | 'fixed';
export interface Round3d {
  /** The name of the model this try was for. */
  name: string;
  /** A figure (an animal, a monster, a person), not a thing. */
  figure?: boolean;
  /** What this try changed in the script (lines out and in), or how it was first built. */
  changed: string;
  verdict: Verdict3d;
  /** What was measured or seen afterwards. */
  result: string;
}
export interface Lesson3d {
  for: 'figure' | 'object';
  text: string;
  /** Times it held up, and times it turned out wrong. */
  good: number;
  bad: number;
}

export const LESSONS_FILE = '3d-lessons.md';
export const LESSONS_NAME = '3D lessons';
export const LESSONS_ABOUT = 'What the AI learned from its own 3D models (it uses them by itself for every new model).';
export const MAX_LESSONS = 60;
export const SHOWN_LESSONS = 14;
const MAX_TEXT = 420;

const oneLine = (s: unknown, n: number) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

/** The lines that went out and came in between two scripts, short. */
export function scriptChange(before: string, after: string, max = 1100): string {
  const lines = (s: string) => s.replace(/\r/g, '').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  const a = lines(before);
  const b = lines(after);
  if (!a.length) return `first build: ${b.join(' ; ').slice(0, max)}`;
  const A = new Set(a);
  const B = new Set(b);
  const out = a.filter((l) => !B.has(l)).map((l) => `- ${l.slice(0, 220)}`);
  const into = b.filter((l) => !A.has(l)).map((l) => `+ ${l.slice(0, 220)}`);
  return [...out.join('\n').slice(0, max / 2).split('\n'), ...into.join('\n').slice(0, max / 2).split('\n')].filter(Boolean).join('\n') || 'nothing';
}

// ---- The note ----

export function parseLessons(body: string): Lesson3d[] {
  return body.split('\n').flatMap((l) => {
    const m = /^\s*[-*]\s+(?:\[(figure|object)\]\s*)?(.+?)(?:\s*\(worked (\d+)×(?:, wrong (\d+)×)?\))?\s*$/.exec(l);
    // A line the user wrote himself counts as proven.
    return m ? [{ for: (m[1] ?? 'object') as Lesson3d['for'], text: m[2].slice(0, MAX_TEXT), good: m[3] ? Number(m[3]) : 3, bad: Number(m[4] ?? 0) }] : [];
  });
}
export const lessonsBody = (list: readonly Lesson3d[]) => list.map((l) => `- [${l.for}] ${l.text} (worked ${l.good}×${l.bad ? `, wrong ${l.bad}×` : ''})`).join('\n');

const words = (s: string) => new Set((s.toLowerCase().match(/[\p{L}_]{3,}|\d+/gu) ?? []).map((w) => (w.length > 4 ? w.replace(/(ing|ed|es|s)$/, '') : w)));
/** Words that stand in almost every lesson: sharing one of these says nothing. */
const GENERAL = words('the and for with not than use using used height size body model figure figures script look looks like make makes add when ensure value numbers part parts share try too small big large short shorter long longer thin thinner thick thicker below under above over start instead rather from this that');
const alike = (a: string, b: string) => {
  const x = words(a);
  const y = words(b);
  const both = [...x].filter((w) => y.has(w)).length;
  return both / Math.max(1, x.size + y.size - both);
};

/** The lessons for this request: those about the same thing first, then the best proven ones. */
export function pickLessons(list: readonly Lesson3d[], request: string, n = SHOWN_LESSONS): Lesson3d[] {
  const want = words(request);
  return list
    .map((l) => ({ l, s: [...words(l.text)].filter((w) => want.has(w)).length * 2 + Math.log2(1 + l.good) - l.bad }))
    .sort((a, b) => b.s - a.s)
    .slice(0, n)
    .map((x) => x.l);
}

export function lessonsNote(list: readonly Lesson3d[]): string {
  if (!list.length) return '';
  return `\n\nWHAT YOU LEARNED FROM YOUR OWN EARLIER 3D MODELS (measured, not guesses). Do this right from the FIRST build, where it fits this model; sizes the user gives come first:\n${list.map((l) => `- ${l.for === 'figure' ? '(figures) ' : ''}${l.text}`).join('\n')}`;
}

// ---- Learning ----

/** Only tries that show something: one that got better or worse, an error, or a change the user asked for. */
export const worthLearning = (rounds: readonly Round3d[], userAskedChange: boolean) => rounds.some((r) => r.verdict !== 'first' && r.verdict !== 'same') || (userAskedChange && rounds.some((r) => r.verdict !== 'error'));

export function learnPrompt(o: { request: string; userAskedChange: boolean; rounds: readonly Round3d[]; known: readonly Lesson3d[] }): string {
  const tries = o.rounds.slice(-9);
  return [
    'You built a 3D model with Blender scripts in several tries. Below is what really happened, written down by code. Take from it what you must do differently at the FIRST build of the NEXT model.',
    `The user asked${o.userAskedChange ? ' (a change to a model you had made: what they had to ask for is what you should have done by yourself)' : ''}: "${oneLine(o.request, 500)}"`,
    ...tries.map((r, i) => `TRY ${i + 1} (${r.verdict}):\n${r.changed}\nRESULT: ${r.result}`),
    o.known.length ? `LESSONS YOU ALREADY HAVE:\n${o.known.map((l, i) => `${i + 1}. ${l.text}`).join('\n')}` : '',
    [
      // No example lesson here: the model wrote the example down as if it had learned it.
      'Answer with JSON only, in this form: {"new":[{"lesson":"<one sentence>","tries":[<numbers>]}],"held":[{"lesson":<number>,"tries":[<numbers>]}],"wrong":[{"lesson":<number>,"tries":[<numbers>]}]}',
      '- "new": at most 4 lessons, the most useful first. One sentence of at most 35 words each: in which situation, what to do, with the exact function and the numbers from the tries (as a share of the height or size). "tries" = the tries above that prove it.',
      ...(tries.some((r) => r.verdict === 'error') ? ['- A script error is a lesson: name the call that fails and, when a later try works, the call that works instead.'] : []),
      '- A try that was thrown back gives "do not ..." with the reason.',
      '- General craft that also helps with a completely different model. Never the name of this model or of any character, nothing about the user.',
      '- Only what the tries above show, with their own numbers. Nothing shown: an empty list.',
      ...(o.known.length ? ['- Do not repeat a lesson you have. "held": the number of one that these tries show again. "wrong": the number of one that these tries show is not true. A lesson these tries say nothing about is in neither list.'] : []),
    ].join('\n'),
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** Reads the answer: only lessons that name a try which really shows something are kept, and never with the model's name. */
export function readLearned(said: string, rounds: readonly Round3d[], known: readonly Lesson3d[], userAskedChange: boolean, request = ''): { fresh: Lesson3d[]; held: Lesson3d[]; wrong: Lesson3d[] } {
  const none = { fresh: [], held: [], wrong: [] };
  let j: { new?: unknown; held?: unknown; wrong?: unknown };
  try {
    j = JSON.parse(said.slice(said.indexOf('{'), said.lastIndexOf('}') + 1)) as typeof j;
  } catch {
    return none;
  }
  if (!j || typeof j !== 'object') return none;
  const tries = rounds.slice(-9);
  const shows = (n: unknown) => {
    const v = tries[Number(n) - 1]?.verdict;
    return !!v && ((v !== 'first' && v !== 'same') || (userAskedChange && v !== 'same'));
  };
  const names = [...new Set(tries.flatMap((r) => [r.name, r.name.replace(/[-_]+/g, ' ')]))].filter((n) => n.length > 3);
  // R223: a character of this chat is no part of a lesson: "Grumbor" in the request goes too, also when the model is
  // called "grumbor-v2". A capital at the start of a sentence counts only when the model is named after that word.
  const parts = new Set(names.flatMap((n) => n.toLowerCase().split(/[^\p{L}\p{N}]+/u)));
  for (const m of request.matchAll(/(?<![\p{L}\p{N}])\p{Lu}\p{Ll}{3,}(?![\p{L}\p{N}])/gu)) {
    const inside = /[\p{L}\p{N},]\s$/u.test(request.slice(0, m.index));
    if ((inside || parts.has(m[0].toLowerCase())) && !/^(?:Blender|Python|Eevee|Cycles)$/.test(m[0]) && !GENERAL.has(m[0].toLowerCase())) names.push(m[0]);
  }
  // An old lesson counts up or down only with a try that shows it, and that is about the same thing: the model also
  // "confirmed" a lesson about legs with a try that never touched the legs.
  const about = (n: number, list: unknown[]) => {
    const mine = [...words(known[n - 1]?.text ?? '')].filter((w) => w.length > 2 && !/^\d+$/.test(w) && !GENERAL.has(w));
    const seen = words(list.map((i) => tries[Number(i) - 1]).map((r) => (r ? `${r.changed} ${r.result}` : '')).join(' '));
    return mine.some((w) => seen.has(w));
  };
  const at = (v: unknown) =>
    Array.isArray(v) ? [...new Set((v as Record<string, unknown>[]).flatMap((x) => (x && Array.isArray(x.tries) && x.tries.some(shows) && about(Number(x.lesson), x.tries) ? [Number(x.lesson)] : [])))].flatMap((n) => known[n - 1] ?? []) : [];
  const figure = tries.some((r) => r.figure);
  const fresh = (Array.isArray(j.new) ? (j.new as Record<string, unknown>[]) : []).slice(0, 4).flatMap((x): Lesson3d[] => {
    if (!x || typeof x !== 'object') return [];
    let text = oneLine(x.lesson, MAX_TEXT).replace(/^[-*\s]+/, '');
    for (const n of names) text = text.replace(new RegExp(`(?<![\\p{L}\\p{N}])${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'giu'), 'the model');
    if (text.length < 20 || !(Array.isArray(x.tries) && x.tries.some(shows))) return [];
    return [{ for: figure ? 'figure' : 'object', text, good: 1, bad: 0 }];
  });
  return { fresh, held: at(j.held), wrong: at(j.wrong) };
}

/** Puts what was learned into the list: a lesson that says the same counts up, one that proved wrong more often than right goes. */
export function mergeLessons(list: readonly Lesson3d[], learned: { fresh: readonly Lesson3d[]; held: readonly Lesson3d[]; wrong: readonly Lesson3d[] }): { list: Lesson3d[]; added: Lesson3d[] } {
  const out = list.map((l) => ({ ...l }));
  const find = (l: Lesson3d) => out.find((x) => x.text === l.text);
  for (const l of learned.held) {
    const x = find(l);
    if (x) x.good++;
  }
  for (const l of learned.wrong) {
    const x = find(l);
    if (x) x.bad++;
  }
  const added: Lesson3d[] = [];
  for (const l of learned.fresh) {
    const x = out.find((y) => y.for === l.for && alike(y.text, l.text) > 0.6);
    if (x) x.good++;
    else {
      out.push({ ...l });
      added.push(l);
    }
  }
  const left = out.filter((l) => l.bad < Math.max(2, l.good));
  // Full: the least proven, oldest ones go first (the newest stand at the end).
  while (left.length > MAX_LESSONS) {
    const low = Math.min(...left.map((l) => l.good - l.bad));
    left.splice(left.findIndex((l) => l.good - l.bad === low), 1);
  }
  return { list: left, added: added.filter((l) => left.some((x) => x.text === l.text)) };
}
