import { describe, expect, it } from 'vitest';
import { db } from '../src/db/index.js';
import { compareJob, holdOut, saveCompareSet } from '../src/lab/compare.js';
import { addItems, createDataset } from '../src/lab/datasets.js';
import { appLabel, datasetsOverview, sizeAdvice } from '../src/lab/origins.js';
import { buildDataset, listSources } from '../src/lab/trainSources.js';
import { bearer, testApp } from './helpers.js';

describe('R185: Lab datasets and Build an AI', () => {
  it('gives honest advice for few examples', () => {
    expect(sizeAdvice(0).level).toBe('refuse');
    expect(sizeAdvice(5).level).toBe('refuse');
    expect(sizeAdvice(5, true).level).toBe('warn');
    expect(sizeAdvice(19).text).toMatch(/at least 20/);
    expect(sizeAdvice(50).level).toBe('warn');
    expect(sizeAdvice(250).level).toBe('ok');
  });

  it('labels app sources by their token name', () => {
    expect(appLabel('API: dm')).toBe('App with API token "dm"');
    expect(appLabel('/v1: coder')).toMatch(/token "coder".*\/v1/);
    expect(appLabel('Schedule')).toBe('Schedule');
  });

  it('describes where each dataset comes from, grouped, with what is missing', async () => {
    const { app } = await testApp('r185-origins', [['o1', 'admin'], ['o2', 'admin']]);
    const thumbs = createDataset('o1', { name: 'My good answers' });
    addItems(thumbs.id, 'thumbs', [{ input: 'q', output: 'a' }]);
    const dm = createDataset('o1', { name: 'DungeonMind DM' });
    const voice = createDataset('o1', { name: 'hivebot-voice-test', kind: 'voice' });
    addItems(voice.id, 'block', [{ input: 'hello', output: '', files: ['voice/a.wav'] }]);
    db.prepare("INSERT INTO canvases (id, owner_id, name, graph) VALUES ('wf1', 'o1', 'Voice collector', ?)").run(JSON.stringify({ nodes: [{ config: { dataset: 'hivebot-voice-test' } }] }));
    db.prepare("INSERT INTO canvases (id, owner_id, name, graph, hidden) VALUES ('wf2', 'o1', 'Secret flow', ?, 1)").run(JSON.stringify({ nodes: [{ config: { dataset: 'hivebot-voice-test' } }] }));
    const run = db.prepare("INSERT INTO runs (id, owner_id, question, status, final, source, started_at) VALUES (?, 'o1', 'q', 'done', 'a', 'API: dm', ?)");
    run.run('r1', '2026-12-01 10:00:00');
    run.run('r2', '2026-12-02 11:00:00');

    const list = datasetsOverview('o1');
    const t = list.find((d) => d.id === thumbs.id)!.origin!;
    expect(t.group).toBe('text');
    expect(t.from[0]).toMatch(/👍.*: 1$/);
    expect(t.missing).toMatch(/1 ready, 20 or more/);
    expect(t.trainIn).toBe('build');
    const d = list.find((x) => x.id === dm.id)!.origin!;
    expect(d.note).toMatch(/DungeonMind.*nightly/);
    expect(d.note).toMatch(/App with API token "dm": 2 answers, last 2026-12-02 11:00/);
    expect(d.from[0]).toMatch(/nothing received yet/);
    const v = list.find((x) => x.id === voice.id)!.origin!;
    expect(v.group).toBe('voices');
    expect(v.from[0]).toMatch(/workflow "Voice collector"/);
    expect(v.from[0]).not.toMatch(/Secret/);
    expect(v.ready).toBe(true);
    // Someone else's datasets are not listed.
    expect(datasetsOverview('o2')).toEqual([]);
    const res = await app.inject({ method: 'GET', url: '/api/datasets/overview', headers: bearer('o1') });
    expect(res.statusCode).toBe(200);
    expect(res.json().length).toBe(3);
    await app.close();
  });

  it('lists app sources with labels and refuses tiny builds unless it is a test run', async () => {
    const { app } = await testApp('r185-sources', [['s1', 'admin']]);
    const user = { id: 's1', username: 's1', role: 'admin' as const };
    const run = db.prepare("INSERT INTO runs (id, owner_id, question, status, final, source) VALUES (?, 's1', ?, 'done', ?, 'API: dm')");
    for (let i = 0; i < 5; i++) run.run(`sr${i}`, `question ${i}`, `answer ${i}`);
    const src = listSources(user);
    expect(src.apps).toEqual([expect.objectContaining({ source: 'API: dm', runs: 5, label: 'App with API token "dm"' })]);
    expect(() => buildDataset(user, { apps: ['API: dm'] }, [], 'tiny:v1')).toThrow(/at least 20/);
    const r = buildDataset(user, { apps: ['API: dm'] }, [], 'tiny:v1', { testRun: true });
    // Too few to hold out: all 5 are trained on, and the test questions say so.
    expect(r).toMatchObject({ examples: 5, heldOut: false });
    expect(r.test).toHaveLength(3);
    await app.close();
  });

  it('holds out three examples only when enough are left', () => {
    const many = Array.from({ length: 50 }, (_, i) => ({ input: `q${i}`, output: `a${i}` }));
    const h = holdOut(many);
    expect(h.heldOut).toBe(true);
    expect(h.test).toHaveLength(3);
    expect(h.train).toHaveLength(47);
    expect(h.train.some((t) => t.input === h.test[0].input)).toBe(false);
    const few = holdOut(many.slice(0, 10));
    expect(few.heldOut).toBe(false);
    expect(few.train).toHaveLength(10);
  });

  it('compares the base and the new model on the held-out questions', async () => {
    const { app } = await testApp('r185-compare', [['c1', 'admin'], ['c2', 'admin']]);
    const ds = createDataset('c1', { name: 'Build an AI: x' });
    saveCompareSet(ds.id, { baseModel: 'base:1b', baseProviderId: 'p-base', heldOut: true, examples: [{ input: 'What is 2+2?', output: '4' }, { input: 'Capital?', output: 'Paris' }] });
    db.prepare("INSERT INTO lab_trains (id, owner_id, base, name, provider_id, settings, rows, state, dataset_id) VALUES ('j1', 'c1', 'org/base', 'mine:v1', 'p-new', '{}', 10, 'done', ?)").run(ds.id);
    const asked: string[] = [];
    const ask = async (provider: string, model: string, prompt: string) => {
      asked.push(`${provider}/${model}`);
      if (model === 'base:1b' && prompt === 'Capital?') throw new Error('offline');
      return `${model} says ${prompt}`;
    };
    const r = await compareJob('c1', 'j1', ask);
    expect(r).toMatchObject({ base: 'base:1b', trained: 'mine:v1', heldOut: true });
    expect(r.rows[0]).toEqual({ question: 'What is 2+2?', expected: '4', base: 'base:1b says What is 2+2?', trained: 'mine:v1 says What is 2+2?' });
    expect(r.rows[1].base).toMatch(/no answer: offline/);
    expect(asked).toEqual(['p-base/base:1b', 'p-new/mine:v1', 'p-base/base:1b', 'p-new/mine:v1']);
    // Someone else's job is not found; a model the user may not use is refused.
    await expect(compareJob('c2', 'j1', ask)).rejects.toMatchObject({ statusCode: 404 });
    await expect(compareJob('c1', 'j1', ask, () => false)).rejects.toMatchObject({ statusCode: 403 });
    db.prepare("UPDATE lab_trains SET state = 'training' WHERE id = 'j1'").run();
    await expect(compareJob('c1', 'j1', ask)).rejects.toMatchObject({ statusCode: 409 });
    await app.close();
  });
});
