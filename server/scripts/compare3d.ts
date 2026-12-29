// R301 D4, on the server: which way builds best? Own way, with a target, with Code-Any-Shape. Prints the measured scores.
//   node server/dist/compare3d.js <ollama model> [rounds]        (in the container; OLLAMA_URL, default http://127.0.0.1:11434)
// Needs Blender; Code-Any-Shape only counts when it is installed (Settings → Chat). It makes room on the card itself only
// inside HiveMind, so here a card must be free for it: ANYSHAPE_GPU=<uuid>.
import { compareText, compareWays } from '../src/agent/compare3dWays.js';
import { stlOf } from '../src/agent/bench3dMeasure.js';
import { anyShapeReady, draftShape } from '../src/services/anyShape.js';
import { blenderAvailable } from '../src/services/blender.js';

const [model, rounds = '4'] = process.argv.slice(2);
if (!model) throw new Error('Name a model: node server/dist/compare3d.js <ollama model> [rounds]');
if (!blenderAvailable()) throw new Error('There is no Blender here, so nothing can be measured.');
const url = (process.env.OLLAMA_URL ?? 'http://127.0.0.1:11434').replace(/\/$/, '');
const signal = new AbortController().signal;
const rows = await compareWays(
  {
    ask: async (messages) => {
      const r = await fetch(`${url}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model, messages, stream: false, options: { num_ctx: 24_576, num_predict: 6000, temperature: 0.3 } }) });
      if (!r.ok) throw new Error(`The model server answered ${r.status}: ${(await r.text()).slice(0, 200)}`);
      return ((await r.json()) as { message?: { content?: string } }).message?.content ?? '';
    },
    ...(anyShapeReady() && {
      draft: (target) => draftShape({ mesh: { data: stlOf(target), ext: 'stl' } }, { signal, note: (t) => console.error(t), turn: async () => ({ ...(process.env.ANYSHAPE_GPU && { gpu: process.env.ANYSHAPE_GPU }), release: () => {} }) }),
    }),
    note: (t) => console.error(t),
  },
  { rounds: Math.max(1, Number(rounds) || 4) },
);
console.log(compareText(rows));
