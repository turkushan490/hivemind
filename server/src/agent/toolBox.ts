// R293: more tools than a small model can carry in every message. They lie in a tool box: the model sees one tool,
// find_tool, with their names and a few words each; it says what it needs and gets those tools in full, ready to call.
// The choice is the model's own, by meaning: code only hands over (and offers near names when one does not exist).
import type { AgentTool } from './chatAgent.js';

const words = (t: string) => t.toLowerCase().normalize('NFKD').match(/[\p{L}\p{N}]+/gu) ?? [];
const brief = (t: AgentTool) => (t.brief ?? (t.def.function.description ?? '').split(/[.:(]/)[0]).trim();

/** The tools whose name or description lies nearest to these words. */
export function nearTools(wish: string, box: readonly AgentTool[], max = 4): AgentTool[] {
  const w = [...new Set(words(wish.replace(/_/g, ' ')).filter((x) => x.length > 2))];
  const score = (t: AgentTool) => {
    const name = t.def.function.name.replace(/_/g, ' ');
    const text = `${name} ${brief(t)} ${t.def.function.description}`.toLowerCase();
    return w.reduce((n, x) => n + (name.includes(x) ? 3 : text.includes(x.slice(0, Math.max(4, x.length - 2))) ? 1 : 0), 0);
  };
  return box.map((t) => ({ t, s: score(t) })).filter((x) => x.s > 0).sort((a, b) => b.s - a.s).slice(0, max).map((x) => x.t);
}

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
