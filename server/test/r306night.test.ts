// R306: the night test only does what is new, asks before it tries again, and has a total time per model.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hooks = vi.hoisted(() => ({ calls: [] as string[], fail: '', onCall: undefined as undefined | ((model: string) => void) }));
vi.mock('../src/agent/chatAgentDeps.js', async (orig) => ({
  ...(await orig<typeof import('../src/agent/chatAgentDeps.js')>()),
  streamModel: async function* (_uid: string, model: string) {
    hooks.calls.push(model);
    hooks.onCall?.(model);
    if (model === hooks.fail) throw new Error('runner crashed');
    yield { type: 'token', text: 'red blue green' };
    yield { type: 'done', outputTokens: 4, genMs: 400 };
  },
  freeGpu: async () => true,
}));
vi.mock('../src/api/providers.js', async (orig) => ({
  ...(await orig<typeof import('../src/api/providers.js')>()),
  usableRows: () => [{ id: 'n306', name: 'Fake', local: 1, preset: 'ollama', kind: 'ollama', cpu_only: 0, enabled: 1, base_url: 'http://fake.invalid' }],
  allowedModelsOf: async () => ['alpha', 'beta'].map((model) => ({ model, sizeBytes: 1000, modifiedAt: 'x' })),
}));
vi.mock('../src/services/routerStatus.js', async (orig) => ({ ...(await orig<typeof import('../src/services/routerStatus.js')>()), routerStatus: async () => null }));
vi.mock('../src/services/modelTypeTags.js', async (orig) => ({ ...(await orig<typeof import('../src/services/modelTypeTags.js')>()), onlineInfo: () => ({}), typeTagsOf: () => [] }));
vi.mock('../src/services/blender.js', async (orig) => ({ ...(await orig<typeof import('../src/services/blender.js')>()), blenderAvailable: () => false }));
vi.mock('../src/api/chats.js', () => ({ runningTurns: () => 0 }));

const A = 'n306/alpha';
const B = 'n306/beta';
const at = (day: number, h: number) => new Date(2026, 11, day, h);
const user = { id: 'u306n', username: 'night306', role: 'admin' } as never;
const KINDS = ['code', 'tools', 'chat', 'memory', 'long', 'planning', 'decisions', 'instructions', 'prompts', 'syntax', 'agent', 'privacy'];
const tested = (model: string, x: object = {}, skip: string[] = []) => ({ model, at: '2026-12-20T01:00:00Z', v: 2, difficulty: 'normal', loadMs: 1, firstMs: 1, tps: 9, totalMs: 60_000, pct: 80, rating: 80, stamp: '1000|x', scores: Object.fromEntries(KINDS.filter((k) => !skip.includes(k)).map((k) => [k, { pct: 80, ms: 1, note: '', sample: '', cases: [{ name: `${k}.1`, level: 'easy', ok: true, points: 1, max: 1, why: '' }] }])), ...x });
let cur = at(22, 5);

async function boot(results: unknown[]) {
  vi.resetModules();
  (await import('../src/clock.js')).setClock(() => cur);
  const { db, setSetting } = await import('../src/db/index.js');
  db.prepare("INSERT OR IGNORE INTO users (id, username, pw_hash, role) VALUES ('u306n', 'night306', 'x', 'admin')").run();
  setSetting('models.bench', JSON.stringify({ status: 'done', results }));
  setSetting('models.bench.nightMarks', '');
  setSetting('models.bench.window', JSON.stringify({ from: '05:00', to: '09:00' }));
  const m = await import('../src/agent/modelBench.js');
  Object.assign(m.benchTiming, { tickMs: 10 });
  m.resetNightlyBench();
  await m.listModels(user);
  const marks = await import('../src/agent/nightMarks.js');
  const opts: Parameters<typeof m.startBench>[1][] = [];
  const night = async (day: number) => {
    cur = at(day, 5);
    hooks.calls = [];
    const l = await m.nightlyBenchTick({
      open: () => m.benchPart().open,
      night: () => m.nightOf(cur),
      busy: async () => false,
      owner: () => user,
      models: async () => ({ [A]: '1000|x', [B]: '1000|x' }),
      start: (u, o) => (opts.push(o), m.startBench(u, { ...o, benchmarks: ['instructions', 'privacy'] })),
    });
    await vi.waitFor(() => expect(m.getBench().status).not.toBe('running'), { timeout: 10_000 });
    return l;
  };
  return { m, marks, night, opts };
}
beforeEach(() => {
  hooks.fail = '';
  hooks.onCall = undefined;
});
afterEach(async () => (await import('../src/clock.js')).setClock());

describe('R306 the night', () => {
  it('nothing new: nothing runs, and it says so; an old or changed result only says a newer test is there', async () => {
    const { m, night } = await boot([tested(A, { stamp: '999|old' }), { ...tested(B), v: undefined }]);
    expect(await night(22)).toEqual([]);
    expect(hooks.calls).toEqual([]);
    const { nightReport, resetNightReport } = await import('../src/agent/nightReport.js');
    resetNightReport();
    expect(m.getBench().nightly).toMatchObject({ nothing: true, tested: [] });
    expect(m.newerTest({ [A]: '1000|x', [B]: '1000|x' }, m.getBench().results).map((x) => x.why)).toEqual(['the model was downloaded again since its test', 'its result is from the old test']);
    expect(await nightReport()).toMatchObject({ bench: { tested: 0, nothing: true }, ask: [], off: [] });
  });

  it('a tested model gets only the kinds never done for it, and keeps the rest', async () => {
    const { m, night, opts } = await boot([tested(A), tested(B, {}, ['instructions'])]);
    expect(await night(22)).toEqual([B]);
    expect(opts[0]).toMatchObject({ kinds: { [B]: ['instructions'] } });
    const r = m.getBench().results.find((x) => x.model === B)!;
    expect(r.scores.instructions?.cases?.length).toBeGreaterThan(1);
    expect(r.scores.code?.pct).toBe(80);
    expect(await night(23)).toEqual([]);
  });

  it('a failed model is asked about, not tried again; Yes tries once more, No and Never switch it off, the switch brings it back', async () => {
    const { m, marks, night } = await boot([tested(B)]);
    hooks.fail = A;
    expect(await night(22)).toEqual([A]);
    expect(marks.nightMarks()[A].ask?.why).toContain('runner crashed');
    expect(m.getBench().nightly?.tested).toEqual([]);
    const { db } = await import('../src/db/index.js');
    expect(db.prepare("SELECT message FROM error_log WHERE level = 'notice' ORDER BY id DESC LIMIT 1").get()).toMatchObject({ message: expect.stringContaining('Test again?') });
    expect(await night(23)).toEqual([]);

    marks.answerNight(A, 'yes');
    expect(await night(24)).toEqual([A]);
    expect(marks.nightMarks()[A].ask).toBeDefined(); // failed again: asked again
    for (const no of ['no', 'never'] as const) {
      marks.answerNight(A, no);
      expect(marks.nightMarks()[A].off).toBe(true);
    }
    expect(await night(25)).toEqual([]);
    expect(await night(26)).toEqual([]);

    marks.answerNight(A, 'on');
    hooks.fail = '';
    expect(await night(27)).toEqual([A]);
    expect(marks.nightMarks()[A]).toBeUndefined();
    expect(m.getBench().nightly?.tested).toEqual([A]);
  }, 30_000);

  it('one failing model does not end the night', async () => {
    const { m, night } = await boot([]);
    hooks.fail = A;
    await night(22);
    expect(m.getBench().nightly?.tested).toEqual([B]);
  });

  it('a model that used its hour is asked about, and Yes goes on with the questions it did', async () => {
    const { m, marks, night } = await boot([tested(B)]);
    hooks.onCall = () => (cur = new Date(cur.getTime() + 25 * 60_000));
    await night(22);
    expect(marks.nightMarks()[A].ask?.why).toBe('it was not finished in its 60 minutes');
    const first = hooks.calls.length;
    expect(await night(23)).toEqual([]);
    marks.answerNight(A, 'yes');
    hooks.onCall = undefined;
    expect(await night(24)).toEqual([A]);
    const all = m.getBench().results.find((r) => r.model === A)!.scores.instructions!.cases!.length;
    expect(hooks.calls.length).toBeLessThan(all);
    expect(hooks.calls.length + first).toBeGreaterThanOrEqual(all);
  });

  it('a model the end of the night cut off is not asked about: it goes on the next night', async () => {
    const { marks, night } = await boot([tested(B)]);
    let n = 0;
    hooks.onCall = () => void (++n === 2 && (cur = at(22, 10)));
    await night(22);
    expect(marks.nightMarks()[A]).toBeUndefined();
    hooks.onCall = undefined;
    expect(await night(23)).toEqual([A]);
  });

  it('off by hand and on again needs no test', async () => {
    const { marks, night } = await boot([tested(A), tested(B)]);
    marks.answerNight(A, 'off');
    marks.answerNight(A, 'on');
    expect(marks.nightMarks()).toEqual({});
    expect(await night(22)).toEqual([]);
  });
});
