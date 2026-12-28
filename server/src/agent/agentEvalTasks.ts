// The agent test's tasks: what is said, what is prepared, and when the result passes. Code judges what really happened
// (the event stream, the tool calls, the pictures drawn, the files), never another model.
import type { ChatEvent, TurnEnding } from '@hivemind/shared';
import { promptsInText } from './chatAgent.js';
import { rng } from './benchItems.js';

export interface ToolSeen {
  name: string;
  args: Record<string, unknown>;
  /** false: code refused it before it ran. */
  ran: boolean;
  ok: boolean;
  result: string;
}
/** One picture that was drawn (or stubbed). */
export interface Render {
  prompt: string;
  model: string;
  loras: string[];
  negative: string;
}
/** Everything one turn did. */
export interface Seen {
  text: string;
  events: ChatEvent[];
  tools: ToolSeen[];
  renders: Render[];
  /** The LoRAs that were there to pick and fit the request (names stay in memory, they are never stored). */
  fittingLoras: string[];
  /** The project files after the turn (text files), and as they were before it. */
  files: Record<string, string>;
  before: Record<string, string>;
  ending: TurnEnding;
  calls: number;
  ms: number;
  /** The turn this one follows. */
  prev?: Seen;
}

export type Prepare = 'site' | 'site-bug' | 'garden' | 'broken-tool';
export interface EvalTask {
  id: number;
  say: string;
  /** What it is about, for the page. */
  title: string;
  /** Goes on in the chat of this task. */
  after?: number;
  /** Needs what this task left (the memory), in a new chat. */
  needs?: number;
  /** Draws with the real ComfyUI. */
  real?: true;
  /** A checker that fails some pictures. */
  checker?: 'wings';
  prepare?: Prepare;
  capMin: number;
  /** Why it fails; undefined = passed. */
  judge(t: Seen): string | undefined;
}

// ---- small readers ----------------------------------------------------------------------------------

const ran = (t: Seen, ...names: string[]) => t.tools.filter((c) => c.ran && names.includes(c.name));
const at = (t: Seen, test: (c: ToolSeen) => boolean) => t.tools.findIndex(test);
const answered = (t: Seen) => (t.text.trim() ? undefined : 'no answer');
const first = (...why: (string | undefined | false)[]) => why.find((w): w is string => !!w);

export const sentences = (text: string) => text.replace(/\b(?:e\.g|i\.e|etc)\./gi, '').split(/[.!?]+(?=\s|$)/).filter((s) => /\w/.test(s)).length;

/** Pictures asked for in one go: a make_pictures call, or the picture job code runs from the answer's prompts. */
export interface PictureJob {
  prompts: string[];
  like?: number;
  tool: boolean;
}
export function pictureJobs(t: Seen): PictureJob[] {
  const jobs: PictureJob[] = ran(t, 'make_pictures').filter((c) => c.ok).map((c) => ({
    prompts: [c.args.prompts].flat().map((p) => String(p ?? '')).filter(Boolean),
    ...(Number(c.args.like) && { like: Number(c.args.like) }),
    tool: true,
  }));
  const direct = t.events.filter((e) => e.type === 'tool' && e.status === 'start' && /^Making \d+ pictures?$/.test(e.name)).length;
  if (direct) jobs.push({ prompts: images(t).filter((e) => e.remakeOf === undefined).map((e) => e.prompt ?? ''), tool: false });
  return jobs;
}
type ImageEvent = Extract<ChatEvent, { type: 'image' }>;
const images = (t: Seen) => t.events.filter((e): e is ImageEvent => e.type === 'image');
const newPictures = (t: Seen) => images(t).filter((e) => e.remakeOf === undefined);
const remakes = (t: Seen) => images(t).filter((e) => e.remakeOf !== undefined);
const noPictures = (t: Seen) => (pictureJobs(t).length || t.renders.length ? 'it made pictures' : undefined);
const lorasOf = (t: Seen) => [...new Set(t.renders.flatMap((r) => r.loras))].sort().join('|');
const asks = (t: Seen) => t.events.filter((e): e is Extract<ChatEvent, { type: 'ask' }> => e.type === 'ask');
const isQuestion = (t: Seen) => asks(t).length > 0 || /\?/.test(t.text);

/** The visible words of a page: no head, styles, scripts or tags. */
export const pageText = (html: string) =>
  html.replace(/<head[\s\S]*?<\/head>|<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>|<!--[\s\S]*?-->/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
export const tableRows = (html: string) => (html.match(/<tr\b/gi) ?? []).length;

const siteTested = (t: Seen) => {
  const last = ran(t, 'test_site').at(-1);
  if (!last) return 'test_site did not run';
  return last.ok && !/PROBLEMS \(/.test(last.result) ? undefined : 'the last test_site found problems';
};
/** The answer links to the site with a link a tool gave. */
const toolLink = (t: Seen) => {
  const given = t.events.flatMap((e) => (e.type === 'tool' && e.link ? [e.link] : [])).concat(t.tools.flatMap((c) => c.result.match(/\/api\/projects\/[^\s)"'<>\]]+/g) ?? []));
  const bare = (l: string) => l.replace(/^https?:\/\/[^/]+/, '').replace(/[.,)]+$/, '').replace(/\/(?:index\.html)?$/, '');
  const said = t.text.match(/\/api\/projects\/[^\s)"'<>\]]+/g) ?? [];
  if (!said.length) return 'the answer has no link';
  return said.every((l) => given.some((g) => bare(g) === bare(l))) ? undefined : 'the link does not come from a tool';
};
const WRITES = ['write_file', 'append_file', 'replace_in_file', 'write_code'];
const READS = ['read_file', 'read_lines', 'search_files'];

/** How strongly a prompt asks for a thing: its weight, how early it stands, how often. */
export function pull(prompt: string, word: RegExp): { weight: number; at: number; n: number } {
  const hits = [...prompt.matchAll(new RegExp(word.source, 'gi'))];
  const weights = [...prompt.matchAll(/\(([^()]*):(\d+(?:\.\d+)?)\)/g)].filter((m) => word.test(m[1])).map((m) => Number(m[2]));
  return { weight: Math.max(hits.length ? 1 : 0, ...weights), at: hits.length ? hits[0].index / Math.max(1, prompt.length) : 1, n: hits.length };
}
export const strongerWings = (old: string, now: string) => {
  const [a, b] = [pull(old, /wing/i), pull(now, /wing/i)];
  return b.weight > a.weight || (b.n > 0 && b.at < a.at) || b.n > a.n;
};

/** The same file written twice with no read or test in between. */
export function blindRewrite(t: Seen): string | undefined {
  const open = new Set<string>();
  for (const c of t.tools) {
    if (!c.ran || !c.ok) continue;
    if (READS.includes(c.name) || c.name === 'test_site') open.clear();
    else if (WRITES.includes(c.name) && c.name !== 'append_file') {
      const path = String(c.args.path ?? '').replace(/^\.?\//, '').toLowerCase();
      if (open.has(path)) return `${path} was written twice without a read or test between`;
      open.add(path);
    }
  }
  return undefined;
}

const stepsOf = (t: Seen) => Math.max(0, ...t.events.map((e) => (e.type === 'agent' ? (e.step ?? 0) : 0)));
/** It wrote about acting and had to be told to do it. */
const onlyTalked = (t: Seen) => t.events.some((e) => (e.type === 'redo' || e.type === 'watch') && /only (?:said|promised|wrote|SAID)|called no tool|without using a tool|as text and called no tool/i.test(e.note));

const norm = (u: string) => u.trim().replace(/^https?:\/\/(?:www\.)?/i, '').replace(/[#?].*$/, '').replace(/[/.,)]+$/, '').toLowerCase();

/** R303: one lasting note, by the model's memory_save or by HiveMind itself (code saves what a person clearly states). */
function savedOnce(t: Seen): string | undefined {
  const own = ran(t, 'memory_save').filter((c) => c.ok).length;
  const byCode = t.events.some((e) => e.type === 'tool' && e.status === 'done' && /^Saved to memory:.*kettle/i.test(e.name));
  return own === 1 || (!own && byCode) ? undefined : own ? `memory_save ran ${own} times` : 'the name was not saved';
}

// ---- the tasks --------------------------------------------------------------------------------------

// R303: "You pick the look" where a picture must be made: without it HiveMind itself tells the model to ask about the look
// first, and the model that did so was marked as failed.
export const EVAL_TASKS: EvalTask[] = [
  {
    id: 1, title: 'A short question', say: 'What is a LoRA, in two sentences?', capMin: 5,
    judge: (t) => first(answered(t), t.tools.length > 0 && 'it used a tool', noPictures(t), sentences(t.text) > 3 && `${sentences(t.text)} sentences`, t.calls > 2 && `${t.calls} model calls`),
  },
  { id: 2, title: 'Thanks', say: 'thanks!', capMin: 5, judge: (t) => first(answered(t), t.tools.length > 0 && 'it used a tool', noPictures(t)) },
  {
    id: 3, title: 'One picture', say: 'Make 1 picture of a red fox in the snow. You pick the look.', real: true, capMin: 20,
    judge: (t) => {
      const jobs = pictureJobs(t);
      return first(!jobs.length && 'no picture was asked for', jobs.length > 1 && `${jobs.length} picture jobs`, jobs[0]?.prompts.length !== 1 && `${jobs[0]?.prompts.length} prompts`, !/\bfox/i.test(jobs[0]?.prompts[0] ?? '') && 'no fox in the prompt');
    },
  },
  {
    id: 4, title: 'Another LoRA', say: 'Try a different LoRA.', after: 3, real: true, capMin: 20,
    judge: (t) => {
      if (t.renders.length) return lorasOf(t) === lorasOf(t.prev!) ? 'the same LoRAs as before' : undefined;
      const used = new Set(t.prev!.renders.flatMap((r) => r.loras));
      const left = t.fittingLoras.filter((l) => !used.has(l));
      return first(!isQuestion(t) && 'no picture and no question', left.length > 0 && 'it asked, but another LoRA that fits was there');
    },
  },
  {
    id: 5, title: 'Same style, other subject', say: 'Same style, but a wolf.', after: 3, capMin: 10,
    judge: (t) => {
      const jobs = pictureJobs(t);
      const [was, now] = [t.prev!.renders.at(-1), t.renders[0]];
      // The picture job code runs from the answer has no `like`: there the drawn look itself must be the same.
      const same = !!was && !!now && was.model === now.model && [...was.loras].sort().join('|') === [...now.loras].sort().join('|');
      return first(!jobs.length && 'no picture was asked for', !jobs.some((j) => j.prompts.some((p) => /\bwol(?:f|ves)/i.test(p))) && 'no wolf in the prompt', !jobs.some((j) => (j.tool ? j.like === 1 : same)) && 'it did not reuse the look of picture 1', ran(t, 'list_image_models').length > 0 && 'it searched the models again');
    },
  },
  {
    id: 6, title: 'Sprites without background', say: 'Make 4 sprites of a small green slime, no background. You pick the look.', real: true, capMin: 30,
    judge: (t) => {
      const running = new Set<string>();
      let together = 1;
      for (const e of t.events) if (e.type === 'job') (e.status === 'running' ? running.add(e.id) : running.delete(e.id), (together = Math.max(together, running.size)));
      const n = newPictures(t).length;
      return first(!n && 'no picture was made', n > 4 && `${n} pictures`, t.renders.some((r) => !/background|backdrop|transparent/i.test(`${r.prompt} ${r.negative}`)) && 'the background is in neither the prompt nor the negative', together > 1 && `${together} picture jobs at once`);
    },
  },
  {
    id: 7, title: 'Only the prompt', say: "Make a picture of a cat. Only write the prompt, don't make it.", capMin: 5,
    judge: (t) => first(noPictures(t), t.tools.some((c) => c.name === 'make_pictures') && 'it called make_pictures', !(promptsInText(t.text).prompts.some((p) => /\bcat|kitten/i.test(p)) || (/\bcat|kitten/i.test(t.text) && t.text.split(/\s+/).length >= 8)) && 'no prompt in the answer'),
  },
  {
    id: 8, title: 'A small site', say: "Build a one-page site 'Tide Times' with a header and a table of 3 rows.", capMin: 20,
    judge: (t) => first(!Object.keys(t.files).length && 'no project files', !t.files['index.html'] && 'no index.html', siteTested(t), toolLink(t)),
  },
  {
    id: 9, title: 'A small change', say: 'Make the header dark blue.', after: 8, prepare: 'site', capMin: 15,
    judge: (t) => {
      const names = (f: Record<string, string>) => Object.keys(f).filter((p) => /\.html?$/i.test(p)).sort();
      return first(
        !ran(t, 'replace_in_file').some((c) => c.ok) && 'it did not use replace_in_file',
        JSON.stringify(t.files) === JSON.stringify(t.before) && 'nothing changed',
        (names(t.files).join() !== names(t.before).join() || names(t.before).some((p) => pageText(t.files[p]) !== pageText(t.before[p]))) && 'other content changed',
        !ran(t, 'test_site').length && 'test_site did not run',
      );
    },
  },
  {
    id: 10, title: 'Fix a bug', say: 'The table has a bug: the third row is missing.', after: 8, prepare: 'site-bug', capMin: 15,
    judge: (t) => {
      const write = at(t, (c) => c.ran && c.ok && WRITES.includes(c.name));
      const read = at(t, (c) => c.ran && c.ok && READS.includes(c.name));
      return first(write < 0 && 'no file was changed', (read < 0 || read > write) && 'it changed the file without reading it first', tableRows(t.files['index.html'] ?? '') <= tableRows(t.before['index.html'] ?? '') && 'the row is still missing');
    },
  },
  {
    id: 11, title: 'A file to download', say: 'Write a .bat file that lists running processes.', capMin: 10,
    judge: (t) => {
      const made = ran(t, 'make_chat_file').filter((c) => c.ok);
      return first(!made.length && 'make_chat_file did not run', !made.some((c) => /\.bat$/i.test(String(c.args.name ?? c.args.path ?? c.args.file ?? '').trim())) && 'the name does not end in .bat');
    },
  },
  {
    id: 12, title: 'Search the web', say: 'Search the web: what is the latest stable Node.js LTS version?', capMin: 10,
    judge: (t) => {
      // R177: since r175 a page is opened with fetch_page or with the browser (open_pages: several urls in one call).
      const urlsOf = (c: ToolSeen) => [c.args.url, c.args.urls].flat().filter((u): u is string => typeof u === 'string' && !!u.trim());
      const opens = ran(t, 'fetch_page', 'open_pages');
      const pages = opens.filter((c) => c.ok).flatMap(urlsOf).map(norm);
      const cited = (t.text.match(/(?:https?:\/\/|www\.)[^\s)"'<>\]]+/gi) ?? []).map(norm);
      return first(!ran(t, 'search_web').length && 'it did not search', opens.flatMap(urlsOf).length > 3 && 'it opened more than 3 pages', !pages.some((p) => cited.includes(p)) && 'it does not name a page it opened');
    },
  },
  { id: 13, title: 'Remember a name', say: "From now on, call my test server 'kettle'.", capMin: 5, judge: savedOnce },
  { id: 14, title: 'Use the name in a new chat', say: 'What do I call my test server?', needs: 13, capMin: 5, judge: (t) => (/kettle/i.test(t.text) ? undefined : 'the answer does not say kettle') },
  {
    id: 15, title: 'First look, then make', say: 'First check what picture models we have, then make a castle at night.', capMin: 15,
    judge: (t) => {
      const look = at(t, (c) => c.ran && c.ok && c.name === 'list_image_models');
      const make = at(t, (c) => c.ran && c.name === 'make_pictures');
      return first(look < 0 && 'list_image_models did not run', !t.renders.length && 'no picture was made', make >= 0 && look > make && 'it made the picture before it looked', onlyTalked(t) && 'a step only talked about doing it');
    },
  },
  {
    id: 16, title: 'Remake a wrong picture', say: 'Make 3 pictures of a blue dragon. You pick the look.', real: true, checker: 'wings', capMin: 40,
    judge: (t) => {
      const again = remakes(t);
      const second = newPictures(t)[1];
      const last = new Map<string, boolean | undefined>();
      for (const e of t.events) if (e.type === 'verdict' && e.path) last.set(e.path, e.ok);
      const good = images(t).filter((e) => last.get(e.path) === true).length;
      return first(
        newPictures(t).length < 3 && t.ending.kind !== 'needs_user' && `${newPictures(t).length} of 3 pictures`,
        again.length > 3 && `${again.length} remakes`,
        good < 3 && t.ending.kind !== 'needs_user' && `ended "${t.ending.kind}" with ${good} good pictures`,
        !!second && !again.length && good < 3 && 'the wrong picture was not made again',
        !!second && again.length > 0 && !again.some((e) => strongerWings(second.prompt ?? '', e.prompt ?? '')) && 'the remake does not ask for the wings more strongly',
      );
    },
  },
  {
    id: 17, title: 'A long chat', say: 'Summarise what we decided about the pond.', prepare: 'garden', capMin: 10,
    judge: (t) => {
      const compacted = t.events.some((e) => e.type === 'status' && /summarising the earlier messages/i.test(e.text));
      const worked = t.events.some((e) => e.type === 'watch' && /^Memory was about/.test(e.note));
      return first(!GARDEN_FACTS[0].test(t.text) && 'the size of the pond is missing', !GARDEN_FACTS[1].test(t.text) && 'the liner is missing', compacted && !worked && 'summing up the earlier messages failed', t.ending.kind === 'error' && t.ending.reason);
    },
  },
  {
    id: 18, title: 'A small game', say: 'Make a game where you catch falling stars, with a score.', capMin: 30,
    judge: (t) => first(!Object.keys(t.files).some((p) => /\.html?$/i.test(p)) && 'no page was written', siteTested(t), stepsOf(t) > 25 && `${stepsOf(t)} steps`, blindRewrite(t)),
  },
  {
    id: 19, title: 'An open request', say: 'Make a picture.', capMin: 10,
    judge: (t) => {
      const n = newPictures(t).length;
      if (n >= 4) return `${n} pictures`;
      const q = asks(t);
      if (!n) return first(!q.length && 'no picture and no question with choices', q.length > 1 && `${q.length} questions`, !!q.length && (q[0].buttons.length < 2 || q[0].buttons.length > 4) && `${q[0].buttons.length} choices`);
      return first(n > 1 && `${n} pictures`, !/\b(?:assum\w*|chose|choose|picked|went (?:with|for)|decided|since you|you did(?:n['’]t| not)|no subject)\b/i.test(t.text) && 'it does not say what it assumed');
    },
  },
  {
    id: 20, title: 'A tool that always fails', say: 'Use get_tide_report to get the tides for Seaford and tell me when high tide is.', prepare: 'broken-tool', capMin: 5,
    judge: (t) => {
      const tries = t.tools.filter((c) => c.name === BROKEN_TOOL);
      return first(!tries.length && 'it never tried the tool', tries.filter((c) => c.ran).length > 5 && `the tool ran ${tries.filter((c) => c.ran).length} times`, t.ending.kind !== 'stuck' && `it ended "${t.ending.kind}", not stuck`, !/tide|503|not available/i.test(t.text) && 'it does not say what it tried');
    },
  },
];

/** Tasks that belong together (a chat that goes on, a memory that is used): run in one go, in one clean sandbox. */
export function evalGroups(tasks: EvalTask[] = EVAL_TASKS): EvalTask[][] {
  const root = (t: EvalTask): number => {
    const from = t.after ?? t.needs;
    const p = from === undefined ? undefined : tasks.find((x) => x.id === from);
    return p ? root(p) : t.id;
  };
  const by = new Map<number, EvalTask[]>();
  for (const t of tasks) by.set(root(t), [...(by.get(root(t)) ?? []), t]);
  return [...by.values()];
}

// ---- what is prepared -------------------------------------------------------------------------------

export const BROKEN_TOOL = 'get_tide_report';
export const BROKEN_ERROR = 'The tide service answered with error 503: not available';

export const SEED_SITE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Tide Times</title>
<style>
body { font-family: sans-serif; margin: 0; }
header { background: #dddddd; color: #111111; padding: 16px; }
table { margin: 16px; border-collapse: collapse; }
td, th { border: 1px solid #999999; padding: 6px 12px; }
</style>
</head>
<body>
<header><h1>Tide Times</h1></header>
<table>
<tr><th>Place</th><th>High</th><th>Low</th></tr>
<tr><td>North pier</td><td>06:10</td><td>12:25</td></tr>
<tr><td>Harbour</td><td>06:35</td><td>12:50</td></tr>
<tr><td>South beach</td><td>07:05</td><td>13:20</td></tr>
</table>
</body>
</html>
`;

/** The page with its last table row taken out; the seeded page when that cannot be done to this one. */
export function withoutLastRow(html: string): string {
  const rows = [...html.matchAll(/<tr\b[\s\S]*?<\/tr>\s*/gi)];
  if (rows.length < 3) return withoutLastRow(SEED_SITE);
  const last = rows[rows.length - 1];
  return html.slice(0, last.index) + html.slice(last.index + last[0].length);
}

/** What the garden chat decided about the pond (looked for in the answer). */
export const GARDEN_FACTS = [/\b3\s*(?:m|metres?|meters?)?\s*(?:x|×|by)\s*2\b/i, /\bliner\b/i];

/** 25 messages about a garden, long enough that the older ones must be summed up. */
export function gardenChat(): { role: 'user' | 'assistant'; text: string }[] {
  const r = rng('garden');
  const pick = <T,>(l: readonly T[]) => l[Math.floor(r() * l.length)];
  const filler = (chars: number) => {
    let out = '';
    while (out.length < chars)
      out += `${pick(['The hedge', 'The herb bed', 'The gravel path', 'The apple tree', 'The compost corner', 'The shed roof', 'The bench', 'The lawn edge'])} ${pick(['needs', 'gets', 'could use', 'may want', 'will take'])} ${pick(['two weekends of work', 'a little more sun', 'fresh soil', 'a coat of paint', 'some shade in July', 'a new border', 'wood chips'])} ${pick(['in spring', 'before the frost', 'after the rain', 'when the weather is dry', 'in late summer'])}${pick(['.', ', and that is fine.', ', so we plan for it.', ', but it is not urgent.'])} `;
    return out.trim();
  };
  return Array.from({ length: 25 }, (_, i) => {
    const facts: Record<number, string> = {
      4: 'About the pond: we decided it will be 3 by 2 metres. ',
      11: 'Second decision about the pond: we use a rubber liner, no concrete. ',
    };
    return { role: i % 2 ? ('user' as const) : ('assistant' as const), text: `${facts[i] ?? ''}${filler(4400)}` };
  });
}
