import { describe, expect, it } from 'vitest';
import { bearer, testApp } from './helpers.js';

describe('R96: Settings → Timers', () => {
  it('lists every timer for an admin, only the own ones for a user', async () => {
    const { app } = await testApp('timers', [
      ['u1', 'admin'],
      ['u2', 'user'],
    ]);
    const admin = (await app.inject({ method: 'GET', url: '/api/timers', headers: bearer('u1') })).json() as { timers: { id: string; when: string; where: string }[] };
    const ids = admin.timers.map((t) => t.id);
    expect(ids).toEqual(expect.arrayContaining(['training-window', 'night-work', 'nightly-memory', 'comfy-leash', 'gpu-watcher', 'keep-warm']));
    expect(admin.timers.find((t) => t.id === 'training-window')!.when).toMatch(/^\d\d:\d\d–\d\d:\d\d every night$/);
    expect(admin.timers.find((t) => t.id === 'night-work')!.where).toBe('nightwork');
    const user = (await app.inject({ method: 'GET', url: '/api/timers', headers: bearer('u2') })).json() as { timers: { id: string }[] };
    expect(user.timers.map((t) => t.id)).toEqual(['training-window', 'model-test', 'nightly-memory']);
    await app.close();
  });
});
