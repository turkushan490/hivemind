import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { bearer, testApp } from './helpers.js';

// R305: nothing of a Colibri download stays behind unseen: failed, stopped, a failed import, a delete while it downloads.

const { app } = await testApp('r305colibri');
const engine = await import('../src/colibri/engine.js');
const models = await import('../src/colibri/models.js');
models.setColibriRetryTries(1);

let dir: string;
const put = (rel: string, bytes: number | string) => {
  const f = join(dir, rel);
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, typeof bytes === 'number' ? Buffer.alloc(bytes) : bytes);
};
const manifest = (name: string, size: number, complete = true) => put(`.gguf/${name}/.colibri-download.json`, JSON.stringify({ repo: `x/${name}`, complete, files: [{ path: 'w.gguf', size }] }));
const listed = (name: string, folder = name) => {
  put(`${name}/config.json`, '{}');
  put(`${name}/gguf.json`, JSON.stringify({ mode: 'link', gguf: `/data/colibri/models/.gguf/${folder}/w.gguf`, size: 10 }));
};
const until = async (ok: () => boolean) => {
  for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
  expect(ok()).toBe(true);
};
const job = (model: string) => models.listJobs().find((j) => j.model === model);

beforeEach(async () => {
  for (const j of models.listJobs()) await models.deleteJob(j.id);
  dir = mkdtempSync(join(tmpdir(), 'hm-r305-'));
  engine.configureColibri({ modelsDir: dir, launcher: () => ({ cmd: process.execPath, args: ['-e', ''] }) });
});

describe('Colibri downloads (R305)', () => {
  it('a failed import keeps the weights for Retry, drops the half model, and Delete takes it all', async () => {
    let works = false;
    models.setHelperRunner(async (args) => {
      if (args[0] !== 'gguf') return { type: 'result', models: [], disk_free: 1 };
      manifest('kimi', 500);
      put('.gguf/kimi/w.gguf', 500);
      put('kimi/config.json', '{}');
      if (!works) throw new Error('coli import failed: no');
      return { type: 'result' };
    });
    models.startGguf('x/kimi', 'w.gguf', 'kimi');
    await until(() => job('kimi')?.state === 'error');
    expect(engine.isInstalled('kimi')).toBe(false);
    expect(job('kimi')!.diskBytes).toBeGreaterThanOrEqual(500);
    expect(models.leftBehind()).toEqual([]); // its own line has the Delete
    works = true;
    models.retryJob(job('kimi')!.id);
    await until(() => job('kimi')?.state === 'done');
    expect(models.listJobs()).toHaveLength(1);
    expect(engine.isInstalled('kimi')).toBe(true);
    // Deleting the finished line never takes the model.
    await models.deleteJob(job('kimi')!.id);
    expect(engine.isInstalled('kimi')).toBe(true);

    works = false;
    await models.removeModel('kimi');
    models.startGguf('x/kimi', 'w.gguf', 'kimi');
    await until(() => job('kimi')?.state === 'error');
    await models.deleteJob(job('kimi')!.id);
    expect(models.listJobs()).toEqual([]);
    expect(readdirSync(join(dir, '.gguf'))).toEqual([]);
  });

  it('Delete while it downloads waits until the helper has ended, so nothing is written again', async () => {
    models.setHelperRunner(
      (_args, _env, _line, signal) =>
        new Promise((_ok, fail) => {
          put('.gguf/half/w.gguf.part', 100);
          signal!.addEventListener('abort', () =>
            setTimeout(() => {
              put('.gguf/half/w.gguf.part', 200);
              fail(new Error('Cancelled'));
            }, 50),
          );
        }),
    );
    models.startGguf('x/half', 'w.gguf', 'half');
    await until(() => existsSync(join(dir, '.gguf/half/w.gguf.part')));
    await models.removeModel('half');
    expect(existsSync(join(dir, '.gguf/half'))).toBe(false);
    expect(models.listJobs()).toEqual([]);
  });

  it('deletes weights in a folder with another name, but not those another model reads', async () => {
    put('.gguf/weights/w.gguf', 10);
    listed('inkling', 'weights');
    listed('inkling-2', 'weights');
    await engine.deleteModel('inkling');
    expect(existsSync(join(dir, '.gguf/weights'))).toBe(true);
    await engine.deleteModel('inkling-2');
    expect(existsSync(join(dir, '.gguf/weights'))).toBe(false);
  });

  it('shows what is left behind, never what a listed model uses, and deletes or adds only what is asked', async () => {
    manifest('kimi-k3', 500);
    put('.gguf/kimi-k3/w.gguf', 500);
    manifest('stopped', 500, false);
    put('.gguf/stopped/w.gguf.part', 100);
    put('.gguf/loose.gguf.part', 5);
    put('broken/readme.txt', 1);
    put('.gguf/weights/w.gguf', 10);
    listed('inkling', 'weights');

    const left = (await app.inject({ url: '/api/colibri/left', headers: bearer() })).json() as { id: string; canAdd: boolean; canRetry: boolean }[];
    expect(Object.fromEntries(left.map((l) => [l.id, [l.canAdd, l.canRetry]]))).toEqual({
      'gguf/kimi-k3': [true, false],
      'gguf/stopped': [false, true],
      'gguf/loose.gguf.part': [false, false],
      'model/broken': [false, false],
    });
    for (const id of ['gguf/weights', 'model/inkling', 'gguf/../inkling', 'gguf/', ''])
      expect((await app.inject({ method: 'DELETE', url: `/api/colibri/left?id=${encodeURIComponent(id)}`, headers: bearer() })).statusCode).toBe(409);
    expect(engine.isInstalled('inkling')).toBe(true);

    const asked: string[][] = [];
    models.setHelperRunner(async (args) => {
      asked.push(args);
      listed('kimi-k3');
      return { type: 'result' };
    });
    expect((await app.inject({ method: 'POST', url: '/api/colibri/left/use', headers: bearer(), payload: { id: 'gguf/kimi-k3' } })).statusCode).toBe(200);
    await until(() => job('kimi-k3')?.state === 'done');
    expect(asked[0]).toEqual(['import', join(dir, '.gguf/kimi-k3/w.gguf'), dir, 'kimi-k3']);
    expect((await app.inject({ method: 'DELETE', url: '/api/colibri/left?id=gguf/stopped', headers: bearer() })).statusCode).toBe(200);
    expect(models.leftBehind().map((l) => l.id).sort()).toEqual(['gguf/loose.gguf.part', 'model/broken']);
  });
});
