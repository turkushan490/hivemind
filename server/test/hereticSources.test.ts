import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cachedHfModels, fitFor, hereticName, matchRepo, paramsOf, resolveSource, type HfGet } from '../src/lab/hereticSources.js';
import { hereticProgress, type HereticJob } from '../src/lab/heretic.js';

const GB = 1e9;

describe('Uncensoring models: the dropdown', () => {
  it('names the result after the source with -heretic', () => {
    expect(hereticName('qwen3.5:9b')).toBe('qwen3.5:9b-heretic');
    expect(hereticName('llama3.2')).toBe('llama3.2-heretic');
    expect(hereticName('gemma3:latest')).toBe('gemma3-heretic');
    expect(hereticName('hf.co/unsloth/Qwen3-4B-Instruct-2507-GGUF:Q4_K_M')).toBe('qwen3-4b-instruct-2507-heretic');
    expect(hereticName('Qwen/Qwen3-4B')).toBe('qwen3-4b-heretic');
    // Always a valid Ollama name.
    for (const n of ['qwen3.5:9b', 'hf.co/a/B_C.D-GGUF:Q8_0', 'some/User Model']) expect(hereticName(n)).toMatch(/^[a-z0-9][a-z0-9._-]{0,60}(:[a-z0-9][a-z0-9._-]{0,40})?$/);
  });

  it('knows a model size from the provider, the tag or the file size', () => {
    expect(paramsOf({ model: 'x', params: '9.7B' })).toBeCloseTo(9.7e9);
    expect(paramsOf({ model: 'qwen3:4b' })).toBe(4e9);
    expect(paramsOf({ model: 'mine', sizeBytes: 6 * GB, quant: 'Q4_K_M' })).toBeCloseTo(10e9);
  });

  it('marks what does not fit GPU + RAM (4-bit as the way out), and never without a GPU', () => {
    const hw = { vramBytes: 16 * GB, ramBytes: 32 * GB };
    expect(fitFor(4e9, hw)).toMatchObject({ ok: true, fourBit: false });
    expect(fitFor(14e9, hw)).toMatchObject({ ok: true, fourBit: true, fourBitFits: true });
    // R99: a 27B is 21 GB in 4-bit — more than a 16 GB GPU, and 4-bit can't go to RAM: full precision in RAM, slow.
    expect(fitFor(27e9, { vramBytes: 19.2 * GB, ramBytes: 77 * GB })).toMatchObject({ ok: true, fourBit: false, fourBitFits: false, why: expect.stringMatching(/even in 4-bit/) });
    const big = fitFor(235e9, hw);
    expect(big.ok).toBe(false);
    expect(big.why).toMatch(/Too big/);
    expect(fitFor(4e9, { vramBytes: 0, ramBytes: 64 * GB })).toMatchObject({ ok: false, why: expect.stringMatching(/No GPU/) });
  });

  it("finds the publisher's plain safetensors repo for an Ollama library name", () => {
    const qwen = ['Qwen/Qwen3.5-9B-GGUF', 'Qwen/Qwen3.5-9B-Base', 'Qwen/Qwen3.5-9B', 'Qwen/Qwen3.5-9B-AWQ', 'Qwen/Qwen2.5-9B'];
    expect(matchRepo('qwen3.5:9b', undefined, qwen)).toBe('Qwen/Qwen3.5-9B');
    expect(matchRepo('llama3.2:3b', undefined, ['meta-llama/Llama-3.2-3B', 'meta-llama/Llama-3.2-3B-Instruct', 'meta-llama/Llama-3.2-1B-Instruct'])).toBe('meta-llama/Llama-3.2-3B-Instruct');
    expect(matchRepo('gemma3:4b', undefined, ['google/gemma-3-4b-pt', 'google/gemma-3-4b-it'])).toBe('google/gemma-3-4b-it');
    expect(matchRepo('qwen2.5-coder:7b', undefined, ['Qwen/Qwen2.5-7B-Instruct', 'Qwen/Qwen2.5-Coder-7B-Instruct'])).toBe('Qwen/Qwen2.5-Coder-7B-Instruct');
    // latest: the size comes from the provider.
    expect(matchRepo('qwen3', 8.2e9, ['Qwen/Qwen3-8B', 'Qwen/Qwen3-8B-Base'])).toBe('Qwen/Qwen3-8B');
    expect(matchRepo('qwen3:8b', undefined, ['Qwen/Qwen3-4B'])).toBeUndefined();
  });

  it('resolves a hf.co GGUF through its base model, and says why when it cannot', async () => {
    const repos: Record<string, object> = {
      'unsloth/Qwen3-4B-GGUF': { id: 'unsloth/Qwen3-4B-GGUF', cardData: { base_model: 'Qwen/Qwen3-4B' } },
      'Qwen/Qwen3-4B': { id: 'Qwen/Qwen3-4B', safetensors: { total: 4.02e9 } },
      'Qwen/Qwen3.5-9B': { id: 'Qwen/Qwen3.5-9B', safetensors: { total: 9.6e9 }, gated: false },
    };
    const get: HfGet = async (url) => {
      if (url.includes('?author=Qwen')) return [{ id: 'Qwen/Qwen3.5-9B-GGUF' }, { id: 'Qwen/Qwen3.5-9B' }];
      const r = repos[url.replace('https://huggingface.co/api/models/', '')];
      if (!r) throw new Error('404');
      return r;
    };
    expect(await resolveSource('hf.co/unsloth/Qwen3-4B-GGUF:Q4_K_M', { get })).toMatchObject({ repo: 'Qwen/Qwen3-4B', params: 4.02e9, via: expect.stringMatching(/base model/) });
    expect(await resolveSource('qwen3.5:9b', { get })).toMatchObject({ repo: 'Qwen/Qwen3.5-9B', params: 9.6e9 });
    expect((await resolveSource('mymodel:latest', { get })).why).toMatch(/No known Hugging Face publisher/);
    expect((await resolveSource('qwen3.5:9b-heretic', { get })).why).toMatch(/Already uncensored/);
  });

  it('lists Hugging Face models already downloaded with safetensors', () => {
    const home = mkdtempSync(join(tmpdir(), 'hfhome-'));
    try {
      mkdirSync(join(home, 'hub', 'models--Qwen--Qwen3-4B', 'snapshots', 'abc'), { recursive: true });
      writeFileSync(join(home, 'hub', 'models--Qwen--Qwen3-4B', 'snapshots', 'abc', 'model.safetensors'), '');
      mkdirSync(join(home, 'hub', 'models--x--half', 'snapshots', 'abc'), { recursive: true });
      expect(cachedHfModels(home)).toEqual(['Qwen/Qwen3-4B']);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('gives a progress bar with step, elapsed time and an ETA from the trial pace', () => {
    const now = Date.parse('2026-12-06T12:00:00Z');
    const j: HereticJob = {
      id: 'x',
      ownerId: 'u',
      owner: 'me',
      model: 'Qwen/Qwen3-4B',
      name: 'qwen3:4b-heretic',
      providerId: 'ollama',
      trials: 100,
      fourBit: false,
      state: 'running',
      note: '',
      trial: 10,
      createdAt: '2026-12-06T11:00:00Z',
      startedAt: '2026-12-06T11:00:00Z',
      trialsStartedAt: '2026-12-06T11:50:00Z',
    };
    const p = hereticProgress(j, now);
    expect(p.step).toMatch(/^2 of 4/);
    expect(p.elapsedSec).toBe(3600);
    expect(p.pct).toBe(12);
    expect(p.etaSec).toBe(90 * 60 + 300);
    expect(hereticProgress({ ...j, state: 'done' }, now).pct).toBe(100);
  });
});
