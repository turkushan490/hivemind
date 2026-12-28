// R235-R237: facts are looked up, sums are worked out by code, and the same look-up for many things is a workflow.
// Test of 2026-12-27: "newest Blender?" was answered from memory with three made-up links, 15 countries were filled in
// from memory with one made-up source, and "how many r's in refrigerator" was counted wrong. The AI still writes every
// answer; code only gives it the tools and sees whether it used them.
import type { CanvasGraph, ModelRef } from '@hivemind/shared';
import type { AgentTool } from './chatAgent.js';

/** Words that ask for something that changes, or for a source: the newest version, a price, "right now", links used. */
const FRESH_ASK =
  /\b(?:newest|latest|most recent|right now|as of (?:now|today)|up[- ]to[- ]date|release date|came? out|search online|look(?:ed)? (?:\w+ ){0,3}(?:up|online)|on the (?:web|internet)|(?:with|give|and) (?:me )?(?:the |your |a )?(?:source|link)s?\b|source links?|links? you used|nieuwste|laatste versie|meest recente|op dit moment|online op|met (?:de )?(?:bron|link)(?:nen|s)?)\b/i;
export const asksFresh = (text: string) => FRESH_ASK.test(text);

/** Tools that count as "it looked it up". */
export const LOOKED_UP = ['search_web', 'fetch_page', 'open_pages', 'use_page', 'make_workflow', 'run_workflow'] as const;

const LINK = /https?:\/\/[^\s<>"'`)\]|]+/gi;
/** A link without what does not matter for "is it the same page". */
const bare = (u: string) => u.replace(/^https?:\/\/(?:www\.)?/i, '').replace(/[#?].*$/, '').replace(/[.,;:!*_/]+$/, '').toLowerCase();

/** Links in an answer to a page (not only a site's front page) that no tool result and no message showed: made up. */
export function unseenLinks(answer: string, seen: string): string[] {
  const known = new Set((seen.match(LINK) ?? []).map(bare));
  const out: string[] = [];
  for (const u of answer.replace(/```[\s\S]*?(?:```|$)/g, ' ').match(LINK) ?? []) {
    const b = bare(u);
    if (!b.includes('/') || known.has(b) || /^(?:localhost|127\.|10\.|192\.168\.)/.test(b)) continue;
    const clean = u.replace(/[.,;:!*_]+$/, '');
    if (!out.includes(clean)) out.push(clean);
  }
  return out;
}

/** The links taken out of an answer (the words of a [text](link) stay). */
export function dropLinks(answer: string, links: string[]): string {
  let out = answer;
  for (const l of links) {
    const e = l.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`\\[([^\\]]*)\\]\\(${e}[^)]*\\)`, 'g'), '$1').replace(new RegExp(`<?${e}>?`, 'g'), '(no source found)');
  }
  return out;
}

// ---- calculate -------------------------------------------------------------------------------------------------------

const FUNCS: Record<string, (...a: number[]) => number> = {
  sqrt: Math.sqrt, abs: Math.abs, round: (x, d = 0) => Math.round(x * 10 ** d) / 10 ** d, floor: Math.floor, ceil: Math.ceil,
  min: Math.min, max: Math.max, sin: Math.sin, cos: Math.cos, tan: Math.tan, log: Math.log10, ln: Math.log, exp: Math.exp, pow: Math.pow,
};
const CONSTS: Record<string, number> = { pi: Math.PI, e: Math.E };

/** Works out a sum: + - * / % ^, brackets, functions. "%" is the remainder. A small parser: no code is ever run. */
export function calculate(expression: string): number {
  const s = expression.replace(/×/g, '*').replace(/[÷:]/g, '/').replace(/\*\*/g, '^').replace(/−/g, '-').replace(/(\d)[_ ](?=\d{3}\b)/g, '$1');
  if (s.length > 500) throw new Error('The sum is too long');
  const t = s.match(/\d+(?:\.\d+)?(?:e[+-]?\d+)?|\.\d+|[a-z]+|[-+*/%^(),]|\S/gi) ?? [];
  let i = 0;
  const need = (c: string) => {
    if (t[i++] !== c) throw new Error(`Expected "${c}" in "${expression}"`);
  };
  const atom = (): number => {
    const x = t[i++];
    if (x === undefined) throw new Error(`"${expression}" is not complete`);
    if (x === '(') {
      const v = sum();
      need(')');
      return v;
    }
    if (/^[\d.]/.test(x)) return Number(x);
    const name = x.toLowerCase();
    if (t[i] === '(' && Object.hasOwn(FUNCS, name)) {
      i++;
      const args = [sum()];
      while (t[i] === ',') (i++, args.push(sum()));
      need(')');
      return FUNCS[name](...args);
    }
    if (Object.hasOwn(CONSTS, name)) return CONSTS[name];
    throw new Error(`"${x}" is not a number or a known function (${Object.keys(FUNCS).join(', ')})`);
  };
  const power = (): number => {
    const v = atom();
    return t[i] === '^' ? (i++, v ** unary()) : v;
  };
  const unary = (): number => (t[i] === '-' ? (i++, -unary()) : t[i] === '+' ? (i++, unary()) : power());
  const product = (): number => {
    let v = unary();
    while (t[i] === '*' || t[i] === '/' || t[i] === '%') {
      const op = t[i++];
      const r = unary();
      if (op !== '*' && r === 0) throw new Error('Dividing by zero');
      v = op === '*' ? v * r : op === '/' ? v / r : v % r;
    }
    return v;
  };
  const sum = (): number => {
    let v = product();
    while (t[i] === '+' || t[i] === '-') v = t[i++] === '+' ? v + product() : v - product();
    return v;
  };
  const v = sum();
  if (i < t.length) throw new Error(`"${t[i]}" does not belong in "${expression}"`);
  if (!Number.isFinite(v)) throw new Error('The result is not a number');
  return Number(v.toPrecision(14));
}

/** How often a piece of text stands in another (letters in a word: capitals do not matter). */
export function countOf(text: string, find: string): number {
  const f = find.toLowerCase();
  return f ? text.toLowerCase().split(f).length - 1 : 0;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** R246: the days, weeks and weekday between two dates (YYYY-MM-DD), or the date some days after one. */
export function dateMath(from: string, to: string): string {
  const at = (d: string) => {
    const n = DAY.test(d) ? Date.parse(`${d}T00:00:00Z`) : NaN;
    if (Number.isNaN(n) || new Date(n).toISOString().slice(0, 10) !== d) throw new Error(`"${d}" is not a date like 2027-03-14`);
    return n;
  };
  const day = (n: number) => `${new Date(n).toISOString().slice(0, 10)} (${new Date(n).toLocaleDateString('en-GB', { weekday: 'long', timeZone: 'UTC' })})`;
  const a = at(from.trim());
  if (/^[+-]?\d{1,6}$/.test(to.trim())) return `${to.trim()} days after ${day(a)} is ${day(a + Number(to) * 86_400_000)}`;
  const b = at(to.trim());
  const n = Math.round((b - a) / 86_400_000);
  return `From ${day(a)} to ${day(b)}: ${n} days (${Math.trunc(n / 7)} weeks and ${n % 7} days)`;
}

export const calculateTool = (): AgentTool => ({
  def: {
    type: 'function',
    function: {
      name: 'calculate',
      description:
        'Works out sums exactly, and counts letters or words exactly. Use it for EVERY sum, percentage, size, price or count in your answer: never do them in your head. "sums": e.g. ["3*14-17", "(3*14-17)%5"] (% is the remainder; sqrt, round, floor, ceil, min, max work too). To count: "text" = the word or text, "find" = the letter or word to count in it. Dates: "from" and "to" as YYYY-MM-DD give the days between them; "to" as a number gives the date that many days later.',
      parameters: { type: 'object', properties: { sums: { type: 'array', items: { type: 'string' } }, text: { type: 'string' }, find: { type: 'string' }, from: { type: 'string', description: 'A date, YYYY-MM-DD' }, to: { type: 'string', description: 'A date, or a number of days' } } },
    },
  },
  label: (a) => (a.find ? `Counting "${String(a.find).slice(0, 20)}"` : 'Working it out'),
  run: async (a) => {
    const out: string[] = [];
    let failed = false;
    for (const s of (Array.isArray(a.sums) ? a.sums : a.sums ? [a.sums] : []).map(String).slice(0, 30))
      try {
        out.push(`${s} = ${calculate(s)}`);
      } catch (e) {
        failed = true;
        out.push(`${s}: ${(e as Error).message}`);
      }
    if (typeof a.text === 'string' && a.text && typeof a.find === 'string' && a.find) out.push(`"${a.find}" is in "${a.text.slice(0, 200)}" ${countOf(a.text, a.find)} time(s)`);
    if (a.from && a.to !== undefined && a.to !== '')
      try {
        out.push(dateMath(String(a.from), String(a.to)));
      } catch (e) {
        failed = true;
        out.push((e as Error).message);
      }
    if (!out.length) return { text: 'Give "sums" (a list), "text" and "find", or "from" and "to".', failed: true };
    return { text: out.join('\n'), ...(failed && { failed }) };
  },
});

// R240: does a page really say it? See factCheck.ts.
export { FACT_CHECK_SYSTEM, unbackedFacts } from './factCheck.js';

// ---- the same look-up for many things --------------------------------------------------------------------------------

/** From this many things on, one workflow does the look-ups instead of the chat model one by one. */
export const LOOKUP_MIN = 4;

/**
 * R282: the things of "for each of these 15 countries: … Netherlands, Belgium, …, Poland and Ireland." when the planner was too
 * slow or left them out: the longest row of short names with commas between them, or the lines of a list. [] = no list.
 */
export function listedIn(text: string): string[] {
  const name = (x: string) => x.replace(/^\s*(?:[-*•]|\d{1,2}[.)])\s+/, '').replace(/^(?:and|en|&|or|of)\s+/i, '').replace(/[.!?;]+$/, '').trim();
  // A name: 1 to 4 words, starting with a capital or a digit ("7-Zip"), no sentence.
  const isName = (x: string) => /^[\p{Lu}\d]/u.test(x) && x.length <= 40 && x.split(/\s+/).length <= 4;
  const rows = text.split(/\n|(?<=[^\s.]{2}[.!?:])\s+/).map((part) => {
    const parts = part.replace(/,?\s+(?:and|en|&)\s+(?=[\p{Lu}\d][^,]*$)/u, ', ').split(/\s*,\s*/).map(name).filter(Boolean);
    return parts.length >= LOOKUP_MIN && parts.every(isName) ? parts : [];
  });
  const lines = text.split('\n').filter((l) => /^\s*(?:[-*•]|\d{1,2}[.)])\s+\S/.test(l)).map(name);
  if (lines.length >= LOOKUP_MIN && lines.every(isName)) rows.push(lines);
  const best = rows.sort((x, y) => y.length - x.length)[0] ?? [];
  return [...new Set(best)].slice(0, 30);
}

/** The workflow: for every item its own Wikipedia page and the best other site are read, and only what they say is written down. */
export function lookupGraph(task: string, model: ModelRef, search?: string): CanvasGraph {
  const what = task.replace(/\{\{|\}\}/g, '').trim();
  const nodes = [
    { id: 'list', type: 'input', label: 'The list', config: {} },
    // Three at once: while the model writes down one item, the pages of the next ones are read.
    { id: 'each', type: 'foreach', label: 'For each', config: { maxItems: 30, atOnce: 3 } },
    // The search words are the same for every item when the chat model gave them: no model call per item for that.
    search?.trim() ? { id: 'words', type: 'template', label: 'Search words', config: { raw: true, prompt: `{{inputs}} ${search.replace(/\{\{|\}\}|\{?\bitem\b\}?/gi, '').replace(/\s+/g, ' ').trim().slice(0, 120)}` } } : { id: 'words', type: 'llm', label: 'Search words', config: { model, think: false, temperature: 0, maxTokens: 60, system: 'You write ONE web search query. Reply with only the query: 3 to 10 words, no quotes.', prompt: `The thing: {{inputs}}\nWhat must be found: ${what}\nToday: {{now}}` } },
    { id: 'search', type: 'deepSearch', label: 'Search and read', config: { model, source: 'duckduckgo', itemPages: true, pageBatch: 2, maxPages: 2, maxRounds: 1 } },
    {
      id: 'facts',
      type: 'llm',
      label: 'Write down the facts',
      config: {
        model, think: false, temperature: 0, maxTokens: 700,
        system: 'You copy facts about ONE thing from web pages. Use ONLY what the pages below say, never your own memory. Start with the name of the thing. Every fact gets the link of the page it stands on (its LINK line), copied exactly. A page often starts with a table of facts, one "name: value" per line: look there first. A page about something else with a similar name does not count. A search result that was not opened counts only when no page has the fact. What none of them say: write for that fact "not found on the pages". A number must be about the thing itself as a whole: not a city, a part, an older year or a smaller group of it. When pages differ, take the most official and newest one and say so. Short: a few lines.',
        prompt: `What must be found: ${what}\nToday: {{now}}\n\n{{inputs}}`,
      },
    },
    { id: 'all', type: 'collect', label: 'All results', config: {} },
    { id: 'out', type: 'output', label: 'Result', config: {} },
  ];
  return {
    nodes: nodes.map((n, i) => ({ ...n, position: { x: i * 260, y: 120 } })),
    // The item itself goes to the search too, not only the search words.
    edges: [...nodes.slice(1).map((n, i) => ({ id: `e${i}`, source: nodes[i].id, target: n.id })), { id: 'item', source: 'each', target: 'search' }],
  } as unknown as CanvasGraph;
}
