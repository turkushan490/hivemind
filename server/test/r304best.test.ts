// R304: "which model is best for 3D?" left out the two best ones: the model that answers sat on the card, so there was no
// room for them at that moment. A job still takes only what fits now.
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { testApp } from './helpers.js';

const GB = 1024 ** 3;
const SIZES: Record<string, number> = { 'big-uncensored:q3': 15 * GB, 'small-uncensored:q4': 5 * GB };
let deps: typeof import('../src/agent/chatAgentDeps.js');

beforeAll(async () => {
  const { db } = await testApp('r304best', [['u1', 'admin']]);
  db.prepare("INSERT OR REPLACE INTO providers (id, preset, kind, name, base_url, local) VALUES ('ollama', 'ollama', 'ollama', 'Ollama', 'http://cards.test:11434', 1)").run();
  const json = (v: unknown) => new Response(JSON.stringify(v), { headers: { 'content-type': 'application/json' } });
  vi.stubGlobal('fetch', async (url: string) => {
    const u = String(url);
    if (u.endsWith('/router/status')) return json({ routes: [{ option: 1, name: 'GPU 0', cpu: false, uuid: 'GPU-a', free_mb: 9000, inflight: 1, models: [] }] });
    if (u.endsWith('/api/tags')) return json({ models: Object.entries(SIZES).map(([name, size]) => ({ name, model: name, size, details: {} })) });
    if (u.endsWith('/api/show')) return json({ details: {}, model_info: {}, capabilities: ['completion', 'tools'] });
    return new Response('not found', { status: 404 });
  });
  const cases = (points: number) => ['easy', 'normal', 'hard'].flatMap((level) => [1, 2].map((n) => ({ name: `${level} ${n}`, ok: points > 15, why: '', level, points, max: 20 })));
  const result = (name: string, points: number, tps: number) => ({ v: 2, model: `ollama/${name}`, at: '2026-12-28T06:00:00.000Z', difficulty: 'normal', loadMs: 1000, firstMs: 1, tps, totalMs: 1, pct: points * 5, scores: { build3d: { pct: points * 5, ms: 1, note: '', sample: '', done: 6, asked: 6, cases: cases(points) } } });
  const { setSetting } = await import('../src/db/index.js');
  setSetting('models.bench', JSON.stringify({ status: 'done', results: [result('big-uncensored:q3', 19, 35), result('small-uncensored:q4', 4, 107)], skipped: [] }));
  deps = await import('../src/agent/chatAgentDeps.js');
});
afterAll(() => vi.unstubAllGlobals());

it('the question names the best tested model, a job takes one that fits now', async () => {
  const asked = await deps.defaultChatDeps().bestForWork!('u1', 'build3d', 'hard');
  expect(asked.rows.map((r) => r.id).sort()).toEqual(['ollama/big-uncensored:q3', 'ollama/small-uncensored:q4']);
  expect(asked.pick?.id).toBe('ollama/big-uncensored:q3');
  const job = await deps.bestForWork('u1', 'build3d', 'hard');
  expect(job.rows.map((r) => r.id)).toEqual(['ollama/small-uncensored:q4']);
});
