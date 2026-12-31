// R293: more tools than a small model can carry in every message. They lie in a tool box: the model sees one tool,
// find_tool, with their names and a few words each; it says what it needs and gets those tools in full, ready to call.
// The choice is the model's own, by meaning: code only hands over (and offers near names when one does not exist).
import type { AgentTool } from './chatAgent.js';

const words = (t: string) => t.toLowerCase().normalize('NFKD').match(/[\p{L}\p{N}]+/gu) ?? [];
const brief = (t: AgentTool) => (t.brief ?? (t.def.function.description ?? '').split(/[.:(]/)[0]).trim();

/** Words that say nothing about which tool. */
const EMPTY = new Set('the and for you can are what how with this that from have want need please een het van voor met dat dit kan kun wat hoe mij mijn naar aan zijn der den ook even graag wil wilt maak make give geef'.split(' '));

/** These things in the order in which they fit the words; what does not fit at all is left out. */
export function rank<T>(wish: string, all: readonly T[], of: (x: T) => { name: string; text: string }): T[] {
  const w = [...new Set(words(wish.replace(/_/g, ' ')).filter((x) => x.length > 2 && !EMPTY.has(x)))];
  const docs = all.map((x) => {
    const d = of(x);
    return { x, name: words(d.name.replace(/_/g, ' ')), text: words(d.text) };
  });
  // "herinneren" and "herinner", "slides" and "slide": the same beginning counts, but less than the word itself.
  const like = (a: string, b: string) => (a === b ? 1 : Math.min(a.length, b.length) >= 4 && (a.startsWith(b) || b.startsWith(a)) ? 0.7 : a.length > 5 && b.length > 5 && a.slice(0, 5) === b.slice(0, 5) ? 0.4 : 0);
  const best = (q: string, list: string[]) => list.reduce((m, b) => Math.max(m, like(q, b)), 0);
  const scores = docs.map(() => 0);
  for (const q of w) {
    const hits = docs.map((d) => Math.max(best(q, d.name) * 2, best(q, d.text)));
    // A word that fits few of them says more than one that fits many.
    const weight = Math.log(1 + docs.length / Math.max(1, hits.filter((h) => h >= 0.7).length));
    hits.forEach((h, i) => (scores[i] += h * weight));
  }
  return docs.map((d, i) => ({ x: d.x, s: scores[i] })).filter((r) => r.s > 0).sort((a, b) => b.s - a.s).map((r) => r.x);
}

/** The tools whose name or description lies nearest to these words. */
export const nearTools = (wish: string, box: readonly AgentTool[], max = 4): AgentTool[] =>
  rank(wish, box, (t) => ({ name: t.def.function.name, text: `${brief(t)} ${t.def.function.description}` })).slice(0, max);

const schemaLine = (t: AgentTool) => `${t.def.function.name}: ${t.def.function.description}\n  arguments: ${JSON.stringify(t.def.function.parameters)}`;

/** take: puts these tools next to the ones the model has now. */
export function findTool(box: readonly AgentTool[], take: (tools: AgentTool[]) => void): AgentTool {
  const byName = new Map(box.map((t) => [t.def.function.name, t]));
  return {
    def: {
      type: 'function',
      function: {
        name: 'find_tool',
        description: `More tools, not loaded yet. When one of these does the job better than what you have, call find_tool with its name first; after that you can call it. ${box.map((t) => `${t.def.function.name} (${brief(t)})`).join(', ')}.`,
        parameters: { type: 'object', properties: { names: { type: 'array', items: { type: 'string' }, description: 'One or more names from the list' }, need: { type: 'string', description: 'Or: what you need, in a few words' } }, required: [] },
      },
    },
    label: (a) => `Getting a tool: ${(Array.isArray(a.names) ? a.names.join(', ') : String(a.names ?? a.need ?? '')).replace(/_/g, ' ').slice(0, 60)}`,
    run: async (a) => {
      const asked = (Array.isArray(a.names) ? a.names : typeof a.names === 'string' ? a.names.split(/[,\s]+/) : []).map((x) => String(x).trim()).filter(Boolean);
      const found = asked.flatMap((n) => byName.get(n) ?? []);
      const got = found.length ? found : nearTools(`${asked.join(' ')} ${String(a.need ?? '')}`, box);
      if (!got.length) return { text: `No tool in the box does that. There are: ${[...byName.keys()].join(', ')}. Use the tools you have, or tell the user it is not possible.`, failed: true };
      take(got);
      return { text: `Loaded, call ${got.length === 1 ? 'it' : 'them'} now:\n${got.map(schemaLine).join('\n')}` };
    },
  };
}
