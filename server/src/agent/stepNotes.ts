// R275: what a model writes between its tool calls ("> todo - Create index.html …", "doing step 2: Creating style.css") is
// its own bookkeeping: it is shown in the work card, not in the answer. Decided on structure only: a tool was called after
// it, and it repeats the to-do list or names what those calls work on. A story, code, a table or a question always stays.

/** Tools that make or change files: only a turn that ran one of these has bookkeeping to take out. */
const MAKES = new Set(['create_project', 'write_file', 'append_file', 'replace_in_file', 'write_code', 'copy_chat_picture', 'copy_chat_file', 'copy_files', 'delete_file']);
/** Those and the tools that look at files: what is written right before one of them can be a progress line. */
const WORKS = new Set([...MAKES, 'read_file', 'read_lines', 'list_files', 'search_files', 'find_files', 'test_site']);

const PROSE_MAX = 240;
/** A line that only names the project is one short sentence: a story can hold those words too. */
const NAME_MAX = 160;

export interface OwnWork {
  /** The to-do items it wrote with the todo tool. */
  todo: string[];
  /** Files and projects its calls work on. */
  targets: string[];
  /** The names of its tools. */
  tools: ReadonlySet<string>;
  /** What it wrote into files, on one line: a text that is in there is content, never progress. */
  written?: string;
}

const tokens = (t: string): string[] => [...new Set((t.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => w.length >= 3))];

/** "creating" and "create", "adding" and "add": the same beginning. */
const sameWord = (a: string, b: string): boolean => {
  const min = Math.min(a.length, b.length);
  let n = 0;
  while (n < min && a[n] === b[n]) n++;
  return n >= Math.min(4, min) && n >= min * 0.6;
};

const share = (of: string[], within: string[]): number => (of.length ? of.filter((a) => within.some((b) => sameWord(a, b))).length / of.length : 0);

const isItem = (line: string) => /^\s*(?:>\s*)*(?:[-*+•]|\d+[.)])\s+\S/.test(line);
const itemText = (line: string) => line.replace(/^\s*(?:>\s*)*(?:[-*+•]|\d+[.)])\s+(?:\[[^\]]{0,2}\]\s*)?/, '').trim();

const isTodoItem = (text: string, todo: string[]): boolean => {
  const a = tokens(text);
  return todo.some((t) => {
    const b = tokens(t);
    return a.length > 0 && b.length > 0 && share(a, b) >= 0.6 && share(b, a) >= 0.6;
  });
};

const oneLine = (t: string) => t.replace(/\s+/g, ' ').trim();

const namesTarget = (text: string, targets: string[], projects = true): boolean => {
  const low = text.toLowerCase();
  const words = tokens(text);
  return targets.some((t) => {
    const base = t.toLowerCase().split('/').pop()!.trim();
    if (/\.[a-z0-9]{1,5}$/.test(base)) return low.includes(base);
    if (!projects) return false;
    const name = tokens(base);
    return name.length > 0 && share(name, words) >= (name.length > 2 ? 0.5 : 1);
  });
};

/** A line that is only the name of a tool ("> todo", "**write_file**:"). */
const toolLine = (line: string, tools: ReadonlySet<string>): boolean => tools.has(line.replace(/^[\s>#*_`-]+|[\s*_`:.]+$/g, ''));

/** Blocks split on blank lines; a code fence is one block with everything in it. */
function blocksOf(text: string): string[] {
  const out: string[] = [];
  let cur: string[] = [];
  let fence = false;
  const flush = () => {
    if (cur.length) out.push(cur.join('\n'));
    cur = [];
  };
  for (const line of text.split('\n')) {
    if (/^\s*(?:```|~~~)/.test(line)) fence = !fence;
    if (!fence && !line.trim()) flush();
    else cur.push(line);
  }
  flush();
  return out;
}

const isContent = (b: string) => /```|~~~|\]\(|https?:|\?|^\s*(?:\||#)/m.test(b);

/** One or two short sentences about the work itself ("Creating index.html"). */
function isProgress(b: string, work: OwnWork): boolean {
  const t = b.trim();
  if (t.length > PROSE_MAX || t.split('\n').some(isItem)) return false;
  const sentences = t.split(/[.!…]+(?=\s|$)/).filter((s) => s.trim()).length;
  if (sentences > 2 || work.written?.includes(oneLine(t))) return false;
  // `color: red` is something for the reader; `index.html` or `write_file` is its own work.
  if ([...t.matchAll(/`([^`]+)`/g)].some((m) => !work.tools.has(m[1]) && !namesTarget(m[1], work.targets))) return false;
  return namesTarget(t, work.targets, sentences === 1 && t.length <= NAME_MAX) || isTodoItem(t.replace(/^[^:]{0,24}:\s*/, ''), work.todo);
}

/** Splits a step's text into what is for the user and its own notes (`listed`: tool names and to-do lists; `prose`: progress lines). */
export function splitNotes(text: string, work: OwnWork, prose = true): { keep: string; listed: string; prose: string } {
  const keep: string[] = [];
  const listed: string[] = [];
  const lines: string[] = [];
  let todo = work.todo;
  let head = '';
  for (const b of blocksOf(text)) {
    const rows = b.split('\n').filter((l) => l.trim());
    const named = toolLine(rows[0], work.tools);
    const rest = named ? rows.slice(1) : rows;
    if (named && !rest.length) {
      // "> todo" alone: it belongs to the list right after it, if that is its own.
      if (head) listed.push(head);
      head = b;
      continue;
    }
    const items = rest.filter(isItem).map(itemText);
    const own = items.filter((i) => isTodoItem(i, todo)).length;
    const ownList =
      items.length > 0 && items.length === rest.length && !isContent(rest.join('\n')) &&
      (own * 2 >= items.length || ((named || !!head) && items.some((i) => namesTarget(i, work.targets))));
    if (ownList) {
      listed.push(head ? `${head}\n${b}` : b);
      todo = [...todo, ...items];
    } else {
      if (head) listed.push(head);
      if (prose && !isContent(b) && isProgress(b, { ...work, todo })) lines.push(b);
      else keep.push(b);
    }
    head = '';
  }
  if (head) listed.push(head);
  // Nothing taken out: the text stays exactly as it was.
  return { keep: listed.length || lines.length ? keep.join('\n\n') : text, listed: listed.join('\n\n'), prose: lines.join('\n\n') };
}

/** Says nothing by itself: "Done.", "Klaar!" (a number, a link or code does say something). */
export const saysNothing = (t: string) => !/[\d`]|https?:|\]\(/.test(t) && (t.match(/[\p{L}\p{N}]+/gu) ?? []).length < 4;

interface Step {
  text: string;
  /** Files were worked on right after it. */
  works: boolean;
  listed: string[];
  prose: string[];
}

/** The texts of a turn's tool steps, and which part of them was taken out of the answer. */
export class StepNotes {
  private steps: Step[] = [];
  private targets = new Set<string>();
  private made = false;
  private written = '';
  /** The answer as it stood after the last tool step: what comes after it is the final step's own text. */
  private before = '';

  /** A step called tools. Returns the answer without its own notes, and those notes (empty: nothing changed). */
  add(answer: string, stepText: string, calls: { name: string; args: Record<string, unknown> }[], todo: string[], tools: ReadonlySet<string>): { answer: string; moved: string } {
    for (const c of calls) {
      if (MAKES.has(c.name)) this.made = true;
      if (!WORKS.has(c.name)) continue;
      for (const k of ['content', 'replace']) if (typeof c.args[k] === 'string') this.written += ` ${oneLine(c.args[k])}`;
      for (const k of ['project', 'path', 'file', 'files', ...(c.name === 'create_project' ? ['name'] : [])])
        for (const v of [c.args[k]].flat())
          if (typeof v === 'string' && v.length <= 200) for (const one of v.split(',').map((x) => x.trim())) if (one && one !== 'all') this.targets.add(one);
    }
    this.steps.push({ text: stepText.trim(), works: calls.some((c) => WORKS.has(c.name)), listed: [], prose: [] });
    const moved: string[] = [];
    let out = answer;
    // Earlier steps too: "I'll make the savings app" is only known as its own once the project has that name.
    if (this.made)
      for (const s of this.steps) {
        const at = s.text ? out.lastIndexOf(s.text) : -1;
        if (at < 0) continue;
        const r = splitNotes(s.text, { todo, targets: [...this.targets], tools, written: this.written }, s.works || s === this.steps[0]);
        if (!r.listed && !r.prose) continue;
        if (r.listed) s.listed.push(r.listed);
        if (r.prose) s.prose.push(r.prose);
        moved.push(...[r.prose, r.listed].filter(Boolean));
        out = [out.slice(0, at).trimEnd(), r.keep.trim(), out.slice(at + s.text.length).trim()].filter(Boolean).join('\n\n');
        s.text = r.keep.trim();
      }
    this.before = out;
    return { answer: out, moved: moved.join('\n\n') };
  }

  /** The end of the turn: what was taken out comes back when the last step does not say it better. */
  finish(answer: string): string {
    const cut = answer.startsWith(this.before) ? this.before.length : 0;
    const last = answer.slice(cut).trim();
    const anyProse = this.steps.some((s) => s.prose.length);
    const back = saysNothing(last)
      ? // The lists only when there is no sentence to give back.
        this.steps.flatMap((s) => (anyProse ? s.prose : s.listed))
      : // Said right before the last tool call (saving, copying): that can be the answer, unless a longer one follows.
        (this.steps.at(-1)?.prose ?? []).filter((p) => last.length < p.length * 2 && !oneLine(last).includes(oneLine(p)));
    if (!back.length) return answer;
    return [answer.slice(0, cut).trim(), ...back, last].filter(Boolean).join('\n\n');
  }
}
