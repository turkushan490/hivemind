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
});
