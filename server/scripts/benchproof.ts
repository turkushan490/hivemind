// R308, on the server: does a model give the same answers on every card? The same 30 questions of the Model test, with its
// fixed temperature and seed: the first card twice, the other once. Prints how many answers differ.
//   node server/dist/benchproof.js <small ollama model> <card uuid> <other card uuid>     (in the container, with no test
//   running; OLLAMA_URL = the ollama-gpu-router, default http://127.0.0.1:11434)
import { bankItems, type Ask } from '../src/agent/benchItems.js';

const [model, first, other] = process.argv.slice(2);
if (!model || !first || !other) throw new Error('node server/dist/benchproof.js <ollama model> <card uuid> <other card uuid>');
const url = (process.env.OLLAMA_URL ?? 'http://127.0.0.1:11434').replace(/\/$/, '');
const all = bankItems().filter((i) => i.level !== 'hard');
const items = Array.from({ length: Math.min(30, all.length) }, (_, i) => all[Math.floor((i * all.length) / Math.min(30, all.length))]);

type Answer = { said: string; points: number };
async function round(route: string): Promise<Answer[]> {
  const out: Answer[] = [];
  for (const item of items) {
    let said = '';
    const ask: Ask = async (req) => {
      const r = await fetch(`${url}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'X-Ollama-Route': route },
        body: JSON.stringify({ model, messages: req.messages, stream: false, ...(req.tools && { tools: req.tools }), options: { temperature: 0, seed: 1, num_ctx: 16_384, num_predict: req.maxTokens } }),
      });
      if (!r.ok) throw new Error(`The model server answered ${r.status}: ${(await r.text()).slice(0, 200)}`);
      const m = ((await r.json()) as { message?: { content?: string; tool_calls?: { function: { name: string; arguments: Record<string, unknown> } }[] } }).message;
      const calls = (m?.tool_calls ?? []).map((c) => ({ name: c.function.name, args: c.function.arguments }));
      said += `${m?.content ?? ''}${calls.length ? JSON.stringify(calls) : ''}\n`;
      return { text: m?.content ?? '', calls };
    };
    out.push({ points: (await item.run(ask)).points, said });
    console.error(`${route}: ${out.length} of ${items.length}`);
  }
  return out;
}
const a = await round(first);
const again = await round(first);
const b = await round(other);
const diff = (x: Answer[], y: Answer[]) => `${x.filter((p, i) => p.said !== y[i].said).length} of ${items.length} answers differ, ${x.filter((p, i) => p.points !== y[i].points).length} get another score`;
console.log(`${model}, ${items.length} questions\nthe same card twice: ${diff(a, again)}\nthe two cards:       ${diff(a, b)}`);
