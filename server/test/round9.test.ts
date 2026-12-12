// Round 9 (v1.0.89 → v1.0.90): R57 select many → archive / delete on the Projects and Problems pages; R58 the nightly
// "learn about me" memory job (Settings → Chat).
import type { FastifyInstance } from 'fastify';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Problem, Project } from '@hivemind/shared';
import { bearer, testApp } from './helpers.js';

let app: FastifyInstance;
let db: typeof import('../src/db/index.js').db;
let errors: typeof import('../src/errors.js');
let night: typeof import('../src/services/nightlyMemory.js');
let mem: typeof import('../src/services/chatMemory.js');
let store: typeof import('../src/services/chatStore.js');
let arc: typeof import('../src/services/chatArchive.js');

beforeAll(async () => {
  ({ app, db } = await testApp('round9', [['u1', 'admin'], ['x1', 'user'], ['n1', 'user'], ['n2', 'user'], ['n3', 'user'], ['n4', 'user'], ['n5', 'user']]));
  errors = await import('../src/errors.js');
  night = await import('../src/services/nightlyMemory.js');
  mem = await import('../src/services/chatMemory.js');
  store = await import('../src/services/chatStore.js');
  arc = await import('../src/services/chatArchive.js');
});

const call = (who: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: bearer(who), ...(payload !== undefined && { payload: payload as Record<string, unknown> }) });

describe('R57: select many on the Projects page', () => {
  it('archive, restore, move and delete many projects at once; archived ones are marked, per user', async () => {
    const make = async (name: string) => (await call('u1', 'POST', '/api/projects', { name })).json() as Project;
    const [a, b, c] = [await make('r57-a'), await make('r57-b'), await make('r57-c')];
    const list = async (who = 'u1') => ((await call(who, 'GET', '/api/projects')).json() as Project[]).filter((p) => p.name.startsWith('r57-'));

    let r = await call('u1', 'POST', '/api/projects/bulk', { ids: [a.id, b.id], action: 'archive' });
    expect(r.json()).toEqual({ done: 2, failed: [] });
    expect((await list()).filter((p) => p.archived).map((p) => p.name).sort()).toEqual(['r57-a', 'r57-b']);
    // Archiving twice is fine; restore brings one back.
    expect((await call('u1', 'POST', '/api/projects/bulk', { ids: [a.id], action: 'archive' })).json()).toEqual({ done: 1, failed: [] });
    await call('u1', 'POST', '/api/projects/bulk', { ids: [b.id], action: 'restore' });
    expect((await list()).filter((p) => p.archived).map((p) => p.name)).toEqual(['r57-a']);

    const folder = (await call('u1', 'POST', '/api/project-folders', { name: 'R57 folder' })).json() as { id: string };
    expect((await call('u1', 'POST', '/api/projects/bulk', { ids: [b.id, c.id], action: 'move', folderId: folder.id })).json()).toEqual({ done: 2, failed: [] });
    expect((await list()).filter((p) => p.folderId === folder.id).map((p) => p.name).sort()).toEqual(['r57-b', 'r57-c']);
    await call('u1', 'POST', '/api/projects/bulk', { ids: [c.id], action: 'move', folderId: null });
    expect((await list()).find((p) => p.id === c.id)!.folderId).toBeUndefined();

    // Another user may not touch u1's projects: each one fails alone.
    r = await call('x1', 'POST', '/api/projects/bulk', { ids: [c.id], action: 'delete' });
    expect(r.json()).toMatchObject({ done: 0, failed: [{ id: c.id }] });
    // A missing project fails alone; the rest go.
    r = await call('u1', 'POST', '/api/projects/bulk', { ids: [a.id, c.id, 'nope'], action: 'delete' });
    expect(r.json()).toMatchObject({ done: 2, failed: [{ id: 'nope' }] });
    expect((await list()).map((p) => p.name)).toEqual(['r57-b']);

    expect((await call('u1', 'POST', '/api/projects/bulk', { ids: [], action: 'archive' })).statusCode).toBe(400);
    expect((await call('u1', 'POST', '/api/projects/bulk', { ids: [b.id], action: 'burn' })).statusCode).toBe(400);
    expect((await call('u1', 'POST', '/api/projects/bulk', { ids: [b.id], action: 'move', folderId: 'not-mine' })).statusCode).toBe(404);
  });
});

describe('R57: select many on the Problems page', () => {
  it('archive selected / all (restarts can stay), an Archived view, restore and delete; archived ones do not count as unseen', async () => {
    db.prepare('DELETE FROM error_log').run();
    const restart = errors.logError({ source: 'crash', message: 'HiveMind stopped unexpectedly last time (no error could be recorded)' })!;
    const p1 = errors.logError({ source: 'server', message: 'one' })!;
    const p2 = errors.logError({ source: 'run', message: 'two' })!;
    const mine = errors.logError({ source: 'web', message: 'x1 page broke', userId: 'x1' })!;
    const ids = async (archived = false, who = 'u1') => ((await call(who, 'GET', `/api/problems${archived ? '?archived=1' : ''}`)).json() as Problem[]).map((p) => p.id).sort((a, b) => a - b);

    expect((await call('u1', 'POST', '/api/problems/bulk', { ids: [p1], action: 'archive' })).json()).toEqual({ changed: 1 });
    expect(await ids()).toEqual([restart, p2, mine]);
    expect(await ids(true)).toEqual([p1]);

    // "Archive all" with restarts hidden leaves the restart in the list.
    expect((await call('u1', 'POST', '/api/problems/bulk', { all: true, hideRestarts: true })).json()).toEqual({ changed: 2 });
    expect(await ids()).toEqual([restart]);
    expect((await call('u1', 'GET', '/api/problems/unseen')).json()).toEqual({ unseen: 1 });

    expect((await call('u1', 'POST', '/api/problems/bulk', { ids: [p2], action: 'restore' })).json()).toEqual({ changed: 1 });
    expect(await ids()).toEqual([restart, p2]);

    // A user acts only on their own problems.
    expect((await call('x1', 'POST', '/api/problems/bulk', { ids: [restart, mine], action: 'delete' })).json()).toEqual({ changed: 1 });
    expect(await ids(true)).toEqual([p1]);

    expect((await call('u1', 'POST', '/api/problems/bulk', { ids: [] })).statusCode).toBe(400);
    expect((await call('u1', 'POST', '/api/problems/bulk', { ids: [p2], action: 'nuke' })).statusCode).toBe(400);
  });
});

// ---- R58 ----------------------------------------------------------------------------------------------------------

function liveChat(owner: string, lock: 'locked' | 'unlocked', msgs: string[]) {
  const c = store.createChat(owner, { title: msgs[0], lock });
  for (const m of msgs) {
    store.appendMessage(owner, c.id, { role: 'user', text: m });
    store.appendMessage(owner, c.id, { role: 'assistant', text: 'Sure.', meta: { model: 'p/4b' } });
  }
  return c;
}
const archived = (owner: string, lock: 'locked' | 'unlocked', msgs: string[]) => arc.archiveChat(owner, liveChat(owner, lock, msgs).id);
const all = (owner: string, space: 'locked' | 'unlocked' = 'locked') => mem.knownLines(owner, space).join('\n');
const idle = { busy: () => false };

describe('R58: the nightly memory job', () => {
  it('reads archived and changed normal chats into the chat memory, without repeats; a second run adds nothing', async () => {
    archived('n1', 'locked', ['I prefer square pictures for sprites.']);
    liveChat('n1', 'locked', ['From now on always answer in English.']);
    let asked = 0;
    const ask = async (prompt: string) => (asked++, /square/.test(prompt) ? 'PREFERENCE: square pictures for sprites\nFACT: user lives on the moon' : 'NONE');
    const e = await night.runNightly('n1', { ...idle, ask });
    expect(e).toMatchObject({ chats: 2, by: 'now' });
    expect(e.facts).toBeGreaterThanOrEqual(2);
    expect(asked).toBe(2); // one model call per chat, one after the other
    expect(all('n1')).toMatch(/square pictures/);
    expect(all('n1')).toMatch(/answer in English/);
    expect(all('n1')).not.toMatch(/moon/); // not in the chat: never saved
    expect(all('n1').match(/square pictures/g)).toHaveLength(1); // code and model both found it: once

    // Forget the last run: everything is read again, but no line is added twice.
    const s = night.nightlySettings('n1');
    db.prepare('UPDATE settings SET value = ? WHERE key = ?').run(JSON.stringify({ ...s, lastRun: undefined }), 'chat.nightlyMemory.n1');
    const again = await night.runNightly('n1', { ...idle, ask });
    expect(again).toMatchObject({ chats: 2, facts: 0 });
    expect(all('n1').match(/square pictures/g)).toHaveLength(1);
    // The archive is not read again after a run (only chats archived or changed since).
    const third = await night.runNightly('n1', { ...idle, ask });
    expect(third.chats).toBeLessThanOrEqual(1); // at most the live chat changed in the same second
    expect(third.facts).toBe(0);
    expect(night.nightlySettings('n1').log.map((l) => l.facts)).toEqual([0, 0, e.facts]);
  });

  it('never reads hidden (unlocked) chats or their archive, and never writes the unlocked memory', async () => {
    archived('n2', 'unlocked', ['I prefer dark themes.']);
    liveChat('n2', 'unlocked', ['I love horror stories.']);
    const prompts: string[] = [];
    const e = await night.runNightly('n2', { ...idle, ask: async (p) => (prompts.push(p), 'NONE') });
    expect(e).toMatchObject({ chats: 0, facts: 0 });
    expect(prompts).toEqual([]);
    expect(all('n2', 'unlocked')).toBe('');
    expect(all('n2')).toBe('');
  });

  it('does not start while a chat is busy, and stops (without moving the last run) when a chat starts', async () => {
    liveChat('n3', 'locked', ['I prefer anime style.']);
    liveChat('n3', 'locked', ['Please answer in Dutch.']);
    await expect(night.runNightly('n3', { busy: () => true })).rejects.toMatchObject({ statusCode: 409 });
    expect(night.nightlySettings('n3').log).toEqual([]);

    // The first chat is read; while the model reads it, a chat starts: the model is aborted, the run stops.
    let chatBusy = false;
    const ask = (_p: string, signal: AbortSignal) =>
      new Promise<string>((_res, rej) => {
        chatBusy = true;
        signal.addEventListener('abort', () => rej(new Error('aborted')));
      });
    const e = await night.runNightly('n3', { busy: () => chatBusy, ask });
    expect(e.stopped).toMatch(/chat started/);
    expect(e.chats).toBe(1);
    expect(night.nightlySettings('n3').lastRun).toBeUndefined();
    // Next time (no chat busy) both chats are read; what code already saved is not added twice.
    const next = await night.runNightly('n3', idle);
    expect(next.chats).toBe(2);
    expect(all('n3')).toMatch(/anime style/);
    expect(all('n3')).toMatch(/answer in Dutch/);
    expect(all('n3').match(/anime style/g)).toHaveLength(1);
  });

  it('one run at a time on the server (one model at a time)', async () => {
    liveChat('n4', 'locked', ['I prefer watercolor.']);
    let release!: (v: string) => void;
    const first = night.runNightly('n4', { ...idle, ask: () => new Promise<string>((r) => (release = r)) });
    await expect(night.runNightly('n5', idle)).rejects.toMatchObject({ statusCode: 409 });
    expect(night.nightlyRunning()).toBe('n4');
    await new Promise((r) => setTimeout(r, 20));
    release('NONE');
    await first;
    expect(night.nightlyRunning()).toBeUndefined();
  });

  it('runs once a night at its time, only when on and no chat is busy; turning it on late waits for tomorrow', async () => {
    liveChat('n5', 'locked', ['I prefer pixel art.']);
    const at = (h: number, m = 0, day = 12) => new Date(2026, 11, day, h, m);
    let busy = false;
    const depsFor = async () => ({ busy: () => busy });
    const mine = async (now: Date) => (await night.nightlyTick(depsFor, now)).length;

    expect(await mine(at(3))).toBe(0); // off
    night.setNightly('n5', { enabled: true, time: '02:00' }, at(1));
    expect(await mine(at(1, 59))).toBe(0); // before its time
    busy = true;
    expect(await mine(at(2, 0))).toBe(0); // a chat is busy: waits
    busy = false;
    expect(await mine(at(2, 1))).toBe(1);
    expect(all('n5')).toMatch(/pixel art/);
    expect(night.nightlySettings('n5').log[0]).toMatchObject({ by: 'night', chats: 1 });

    // Turned off and on again after its time: not again that day.
    night.setNightly('n5', { enabled: false });
    night.setNightly('n5', { enabled: true }, at(9, 0, 20));
    expect(await mine(at(9, 1, 20))).toBe(0);
    expect(() => night.setNightly('n5', { time: '25:00' })).toThrow(/02:00/);
  });

  it('the settings API: on/off, time, Run now and the log', async () => {
    let r = await call('n4', 'GET', '/api/chat/nightly-memory');
    expect(r.json()).toMatchObject({ enabled: false, time: '02:00', running: false });
    r = await call('n4', 'PUT', '/api/chat/nightly-memory', { enabled: true, time: '3:30' });
    expect(r.json()).toMatchObject({ enabled: true, time: '03:30' });
    expect((await call('n4', 'PUT', '/api/chat/nightly-memory', { time: 'later' })).statusCode).toBe(400);
    r = await call('n4', 'POST', '/api/chat/nightly-memory/run');
    expect(r.statusCode, r.body).toBe(200);
    for (let i = 0; i < 200 && night.nightlyRunning(); i++) await new Promise((res) => setTimeout(res, 10));
    const log = ((await call('n4', 'GET', '/api/chat/nightly-memory')).json() as { log: { by: string }[] }).log;
    expect(log[0].by).toBe('now');
  });
});
