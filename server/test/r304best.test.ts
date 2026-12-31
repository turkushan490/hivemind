// R304: the best 3D models are larger than one card. They ran in the Model test, and still fell off the list whenever another
// model sat on the card: a hard figure went to a 14% model, and "which model is best?" did not name them.
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { testApp } from './helpers.js';

const GB = 1024 ** 3;
const SIZES: Record<string, number> = { 'big-uncensored:q3': 15 * GB, 'small-uncensored:q4': 5 * GB, 'unmeasured-uncensored:q8': 30 * GB };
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
  const result = (name: string, points: number, tps: number | null) => ({ v: 2, model: `ollama/${name}`, at: '2026-12-28T06:00:00.000Z', difficulty: 'normal', loadMs: 1000, firstMs: 1, tps, totalMs: 1, pct: points * 5, scores: { build3d: { pct: points * 5, ms: 1, note: '', sample: '', done: 6, asked: 6, cases: cases(points) }, planning: { pct: 100, ms: 1, note: '', sample: '', done: 6, asked: 6, cases: cases(20) } } });
  const { setSetting } = await import('../src/db/index.js');
  setSetting('models.bench', JSON.stringify({ status: 'done', results: [result('big-uncensored:q3', 19, 35), result('small-uncensored:q4', 4, 107), result('unmeasured-uncensored:q8', 20, null)], skipped: [] }));
  deps = await import('../src/agent/chatAgentDeps.js');
});
afterAll(() => vi.unstubAllGlobals());

it('a model with a measured speed stays in the choice, one that never ran here needs the room', async () => {
  const c = await deps.bestForWork('u1', 'build3d', 'hard');
  expect(c.rows.map((r) => r.id).sort()).toEqual(['ollama/big-uncensored:q3', 'ollama/small-uncensored:q4']);
  expect(c.pick?.id).toBe('ollama/big-uncensored:q3');
  const job = await deps.defaultChatDeps().pick3d!('u1', 'build', 'ollama/small-uncensored:q4', { level: 'hard' });
  expect(job?.model).toBe('ollama/big-uncensored:q3');
});

it('R318: a small role goes to who is done sooner, its load counted; the chat is told who cannot use tools', async () => {
  const p = await deps.roleModel('u1', 'planning', 'easy', 'ollama/big-uncensored:q3');
  expect(p?.id).toBe('ollama/small-uncensored:q4');
  expect((await deps.roleModel('u1', 'planning', 'easy', 'ollama/small-uncensored:q4'))?.id).toBe('ollama/small-uncensored:q4');
  expect(await deps.roleModel('u1', 'vision', 'easy', 'ollama/small-uncensored:q4')).toBeUndefined();
  expect((await deps.bestForWork('u1', 'build3d', 'hard')).pick?.note).toContain('no tested model is good with tools');
  expect(deps.toolsOk('ollama/small-uncensored:q4', 'hard')).toBe(false);
});

it('R318: the files of a project come back as they were', async () => {
  const { createProject, readProjectText, writeProjectFile } = await import('../src/services/projects.js');
  const { db } = await import('../src/db/index.js');
  const p = createProject(db.prepare("SELECT * FROM users WHERE id = 'u1'").get() as never, 'Tea');
  writeProjectFile(p, 'index.html', 'first');
  const undo = deps.defaultChatDeps().keepProject!('u1', p.id);
  writeProjectFile(p, 'index.html', 'second');
  undo();
  expect(readProjectText(p, 'index.html')).toBe('first');
});
