import { describe, expect, it } from 'vitest';
import { catalogTable, entryOf, modelDetails, pickForTask, planChoices, rankModels, type CatalogEntry } from '../src/agent/modelCatalog.js';
import { modelCatalogTools } from '../src/agent/chatAgent.js';

// R145: a trusted result of the new test (v2, sure not low); old results no longer rank.
const bench = (scores: Record<string, number>, extra: Record<string, unknown> = {}) =>
  ({ model: '', at: '2026-12-12T00:00:00Z', difficulty: 'normal', loadMs: 3000, firstMs: 100, tps: 30, totalMs: 1, pct: 70, v: 2, rating: 70, sure: 'medium', scores: Object.fromEntries(Object.entries(scores).map(([k, v]) => [k, { pct: v, ms: 1, note: '', sample: '', cases: [{ name: `${k} case`, ok: v >= 100, why: v >= 100 ? 'ok' : `${k} failed because` }] }])), ...extra }) as never;

const list: CatalogEntry[] = [
  entryOf('o/small-planner:4b', { sizeBytes: 3e9 }, { typeTags: ['chat', 'tools', 'small'], userTags: [], bench: bench({ planning: 88, tools: 95, decisions: 70 }, { tps: 60, strengths: ['strong at planning (88%)'] }) }),
  entryOf('o/big-planner:32b', { sizeBytes: 20e9 }, { typeTags: ['chat', 'tools', 'vision', 'large'], userTags: [], bench: bench({ planning: 92, tools: 90, decisions: 95 }, { tps: 12 }) }),
  entryOf('o/coder:14b', { sizeBytes: 9e9, quant: 'Q4_K_M' }, { typeTags: ['code', 'tools'], userTags: [], bench: bench({ code: 100, tools: 100 }, { weaknesses: ['weak at memory (20%)'] }) }),
  entryOf('o/spicy:12b', { sizeBytes: 8e9 }, { typeTags: ['chat', 'uncensored'], userTags: ['unlocked-only'], bench: bench({ chat: 90, instructions: 90 }) }),
  entryOf('o/nomic-embed', { sizeBytes: 3e8 }, { typeTags: ['embedding'], userTags: [] }),
];

describe('R84 model catalog', () => {
  it('ranks by the Model test for the needs and leaves out what cannot do them', () => {
    const r = rankModels(list, ['code', 'tools'], { lock: 'unlocked' });
    expect(r[0].entry.id).toBe('o/coder:14b');
    expect(r.some((x) => x.entry.id === 'o/nomic-embed')).toBe(false);
    expect(rankModels(list, ['vision'], { lock: 'locked' }).map((x) => x.entry.id)).toEqual(['o/big-planner:32b']);
    expect(rankModels(list, ['chat'], { lock: 'locked', maxGB: 10 }).every((x) => (x.entry.sizeGB ?? 0) <= 10)).toBe(true);
  });

  it('never gives a locked chat a model marked unlocked-only; unlocked may use it', () => {
    expect(rankModels(list, ['writing'], { lock: 'locked' }).some((x) => x.entry.id === 'o/spicy:12b')).toBe(false);
    expect(rankModels(list, ['writing', 'uncensored'], { lock: 'unlocked' })[0].entry.id).toBe('o/spicy:12b');
    const r = pickForTask(list, 'writing', { lock: 'locked', want: 'spicy:12b' });
    expect('error' in r && r.error).toMatch(/unlocked-only/);
  });

  it('picks per task: a small plan → the quick planner, a big plan → the big one, with a note', () => {
    const small = pickForTask(list, 'plan', { lock: 'locked' });
    const big = pickForTask(list, 'plan', { lock: 'locked', big: true });
    expect('model' in small && small.model).toBe('o/small-planner:4b');
    expect('model' in big && big.model).toBe('o/big-planner:32b');
    expect('note' in small && small.note).toMatch(/^🧠 planning with small-planner:4b — planning 88%, tools 95%, 3\.0 GB/);
    const c = planChoices(list, 'locked');
    expect([c.big?.id, c.fast?.id]).toEqual(['o/big-planner:32b', 'o/small-planner:4b']);
    const bad = pickForTask(list, 'vision', { lock: 'locked', want: 'coder:14b' });
    expect('error' in bad && bad.error).toMatch(/cannot do vision/);
    const missing = pickForTask(list, 'code', { lock: 'locked', want: 'nope:1b' });
    expect('error' in missing && missing.alternatives[0]).toBe('o/coder:14b');
  });

  it('list_models is a short table; model_details shows the failed cases', () => {
    const t = catalogTable(rankModels(list, ['planning'], { lock: 'locked' }), ['planning']);
    expect(t.split("\n")[1]).toMatch(/^1\. o\/small-planner:4b — fit \d+ · 3\.0 GB, gpu, 60 tok\/s · planning 88% · tags: chat tools small · strong at planning/);
    const d = modelDetails(list, 'coder:14b');
    expect(d).toMatch(/Q4_K_M/);
    expect(d).toMatch(/weaknesses: weak at memory/);
    expect(modelDetails(list, 'big-planner')).toMatch(/failed cases:[\s\S]*- planning case: planning failed because/);
  });

  it('pick_model: code validates, the user pick wins, a plan of unknown size asks with two buttons', async () => {
    const picks: string[] = [];
    const tools = modelCatalogTools(async () => list, 'locked', { userPicked: false, onPick: (t, p) => void picks.push(`${t}:${p.model}`) });
    const pick = tools.find((t) => t.def.function.name === 'pick_model')!;
    expect((await pick.run({ task: 'code' }, {} as never)).text).toMatch(/Picked o\/coder:14b for code/);
    expect(picks).toEqual(['code:o/coder:14b']);
    expect((await pick.run({ task: 'plan', size: 'unsure' }, {} as never)).text).toMatch(/ask_user.*big planner big-planner:32b \(slower\) or the fast small-planner:4b/);
    const userTools = modelCatalogTools(async () => list, 'locked', { userPicked: true });
    expect((await userTools.find((t) => t.def.function.name === 'pick_model')!.run({ task: 'code' }, {} as never)).text).toMatch(/user picked/);
    const lm = tools.find((t) => t.def.function.name === 'list_models')!;
    expect((await lm.run({ need: ['vision'] }, {} as never)).text).toMatch(/big-planner/);
  });
});
