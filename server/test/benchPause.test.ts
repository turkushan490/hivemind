import { describe, expect, it, vi } from 'vitest';

describe('R105 Model test pause', () => {
  it('a run cut off by a restart comes back paused with what it had done, and Stop forgets it', async () => {
    vi.resetModules();
    const { setSetting } = await import('../src/db/index.js');
    setSetting('models.bench', JSON.stringify({ status: 'running', pausing: true, total: 4, done: 2, results: [], skipped: [], resume: { userId: 'u1', opts: { difficulty: 'normal' }, done: ['normal|o/a', 'normal|o/b'] } }));
    const m = await import('../src/agent/modelBench.js');
    const st = m.getBench();
    expect(st.status).toBe('paused');
    expect(st.pausing).toBe(false);
    expect(st.resume?.done).toEqual(['normal|o/a', 'normal|o/b']);
    expect(m.pauseBench().status).toBe('paused');
    const stopped = m.stopBench();
    expect(stopped.status).toBe('done');
    expect(stopped.resume).toBeUndefined();
  });

  const boot = async (over: Record<string, unknown>, resume: Record<string, unknown> = {}) => {
    vi.resetModules();
    const { db, setSetting } = await import('../src/db/index.js');
    db.prepare("INSERT OR IGNORE INTO users (id, username, pw_hash, role) VALUES ('u130', 'bench', 'x', 'admin')").run();
    setSetting('models.bench', JSON.stringify({ status: 'running', total: 4, done: 1, results: [], skipped: [], resume: { userId: 'u130', opts: { difficulty: 'normal', benchmarks: ['privacy'], models: ['o/none'] }, done: ['normal|o/a'], ...resume }, ...over }));
    return import('../src/agent/modelBench.js');
  };
  it('R130: a run cut off by a restart goes on by itself, with what it had done', async () => {
    const m = await boot({});
    expect(await m.resumeAfterRestart(1, 2)).toBe('continued');
    await vi.waitFor(() => expect(m.getBench().status).toBe('done'));
  });
  it('R130: it stays paused when the user paused it, its card is gone, or it stopped the server three times', async () => {
    expect(await (await boot({ status: 'paused' })).resumeAfterRestart(1, 2)).toBe('not needed');
    expect(await (await boot({ pausing: true })).resumeAfterRestart(1, 2)).toBe('not needed');
    const gone = await boot({}, { opts: { gpus: ['GPU-gone'] } });
    expect(await gone.resumeAfterRestart(1, 2)).toBe('stays paused');
    expect(gone.getBench().status).toBe('paused');
    expect(await (await boot({}, { auto: { done: 1, tries: 3 } })).resumeAfterRestart(1, 2)).toBe('stays paused');
  });
  it('R307: a shared list waits for its cards after a restart, and goes on without one that stays away', async () => {
    const m = await boot({}, { cards: ['GPU-late'] });
    const t = Date.now();
    expect(await m.resumeAfterRestart(50, 3)).toBe('continued');
    expect(Date.now() - t).toBeGreaterThanOrEqual(90);
    await vi.waitFor(() => expect(m.getBench().status).toBe('done'));
  });
});
