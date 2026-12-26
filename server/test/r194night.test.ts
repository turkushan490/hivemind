// R194: the Night work canvas (memory sort) stops for a person and starts again after the quiet spell. The runs are
// stand-ins: nothing here starts a model.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ started: 0, cancelled: [] as string[], ends: new Map<string, () => void>(), finish: false }));
vi.mock('../src/events/runs.js', async (orig) => ({
  ...(await orig<typeof import('../src/events/runs.js')>()),
  startRun: () => `run${++h.started}`,
  activeRuns: () => [],
  busyRunCount: () => 0,
  runEnded: (id: string) => (h.finish ? Promise.resolve(true) : new Promise<boolean>((r) => h.ends.set(id, () => r(true)))),
  cancelRun: (id: string) => (h.cancelled.push(id), h.ends.get(id)?.(), true),
}));
vi.mock('../src/api/runs.js', async (orig) => ({ ...(await orig<typeof import('../src/api/runs.js')>()), canvasFor: () => ({ id: 'c1', name: 'Sorter', graph: '{}' }) }));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let night: typeof import('../src/services/nightWork.js');
let person: typeof import('../src/services/personFirst.js');
beforeEach(async () => {
  Object.assign(h, { started: 0, cancelled: [], finish: false });
  h.ends.clear();
  const { db } = await import('../src/db/index.js');
  db.prepare("INSERT OR IGNORE INTO users (id, username, pw_hash, role) VALUES ('u194n', 'night194', 'x', 'admin')").run();
  night = await import('../src/services/nightWork.js');
  person = await import('../src/services/personFirst.js');
  night.nightTiming.lookMs = 10;
  night.saveNightSettings({ enabled: true, fromHour: 0, toHour: 24, memorySortCanvas: 'Sorter' }, 'u194n');
});
afterEach(() => person.resetPerson());

describe('R194: Night work', () => {
  it('scheduled: a message cancels the run at once, and it runs again after the quiet spell', async () => {
    person.resetPerson(120);
    const all = night.runNightWork('scheduled');
    for (let i = 0; i < 200 && !h.ends.size; i++) await sleep(10);
    expect(h.started).toBe(1);
    const end = person.personBegins();
    expect(h.cancelled).toEqual(['run1']);
    await sleep(60);
    h.finish = true;
    end();
    await sleep(60);
    expect(h.started).toBe(1);
    const r = await all;
    expect(h.started).toBe(2);
    expect(r.ran.join()).toContain('ran "Sorter" (run run2)');
  }, 20_000);

  it('asked for by hand it is not cancelled', async () => {
    person.resetPerson(60_000);
    const all = night.runNightWork('by hand');
    for (let i = 0; i < 200 && !h.ends.size; i++) await sleep(10);
    person.personBegins()();
    expect(h.cancelled).toEqual([]);
    h.ends.get('run1')!();
    expect((await all).ran.join()).toContain('ran "Sorter"');
  }, 20_000);
});
