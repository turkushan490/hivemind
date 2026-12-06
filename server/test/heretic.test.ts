import { describe, expect, it, afterAll } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HERETIC_DIR, hereticArgs, runHeretic, trialOf, validModelSource, type HereticDeps, type HereticJob } from '../src/lab/heretic.js';

const made: string[] = [];
afterAll(() => {
  for (const id of made) rmSync(join(HERETIC_DIR, id), { recursive: true, force: true });
});

const job = (over: Partial<HereticJob> = {}): HereticJob => {
  const id = `test-${Math.random().toString(36).slice(2)}`;
  made.push(id);
  return { id, ownerId: 'u1', owner: 'me', model: 'Qwen/Qwen3-4B-Instruct-2507', name: 'qwen3-4b-heretic', providerId: 'ollama', trials: 50, fourBit: false, state: 'waiting', note: '', createdAt: new Date().toISOString(), ...over };
};

/** A fake Python: "heretic" writes a merged model and prints trials, the converter writes the GGUF. */
function fakes(o: { busyFor?: number; hereticExit?: number } = {}) {
  const order: string[] = [];
  let busy = o.busyFor ?? 0;
  const deps: HereticDeps = {
    chatsBusy: () => (busy > 0 ? busy-- : 0),
    holdGpu: async () => {
      order.push('gpu taken');
      return () => order.push('gpu released');
    },
    freeGpu: async () => void order.push('gpu freed'),
    run: async (_cmd, args, x) => {
      if (args[0] === '-m') {
        order.push('heretic');
        x.onLine('Running trial 1 of 50...');
        x.onLine('Running trial 2 of 50...');
        if (o.hereticExit) {
          x.onLine('torch.OutOfMemoryError: CUDA out of memory');
          return o.hereticExit;
        }
        const out = args[args.indexOf('--save-directory') + 1];
        mkdirSync(out, { recursive: true });
        writeFileSync(join(out, 'config.json'), '{}');
        return 0;
      }
      order.push('convert');
      writeFileSync(args[args.indexOf('--outfile') + 1], 'GGUF');
      return 0;
    },
    importGguf: async (file, name) => void order.push(`import ${name} ${file.endsWith('.q8_0.gguf')}`),
    pollMs: 1,
    python: 'python',
    convert: 'convert_hf_to_gguf.py',
  };
  return { deps, order };
}

describe('Heretic (uncensor a model) as a background job', () => {
  it('runs without a single question: every choice Heretic would ask is on the command line', () => {
    const a = hereticArgs({ model: 'org/m', trials: 100, fourBit: true }, '/data/heretic/x/model');
    expect(a.slice(0, 3)).toEqual(['-m', 'heretic', 'org/m']);
    for (const flag of ['--checkpoint-action', '--trial-index', '--export-strategy', '--model-action', '--save-directory']) expect(a).toContain(flag);
    expect(a[a.indexOf('--export-strategy') + 1]).toBe('merge');
    expect(a[a.indexOf('--quantization') + 1]).toBe('bnb_4bit');
    expect(hereticArgs({ model: 'org/m', trials: 100, fourBit: false }, 'o')).not.toContain('--quantization');
  });

  it('only takes Hugging Face ids or folders in the data folder (never a GGUF or a path outside)', () => {
    expect(validModelSource('Qwen/Qwen3-4B-Instruct-2507')).toBe(true);
    expect(validModelSource('../etc/passwd')).toBe(false);
    expect(validModelSource('/etc/x')).toBe(false);
    expect(validModelSource('model.gguf')).toBe(false);
    expect(trialOf('Running trial 12 of 100...')).toEqual({ n: 12, of: 100 });
  });

  it('waits for running chats, takes the GPU, frees it before converting, then imports the GGUF into Ollama', async () => {
    const { deps, order } = fakes({ busyFor: 2 });
    const j = job();
    await runHeretic(j, deps, new AbortController().signal);
    expect(j.state).toBe('done');
    expect(j.trial).toBe(2);
    expect(order).toEqual(['gpu taken', 'gpu freed', 'heretic', 'gpu released', 'convert', 'import qwen3-4b-heretic true']);
  });

  it('a failed run says why (the last error lines) and gives the GPU back', async () => {
    const { deps, order } = fakes({ hereticExit: 1 });
    const j = job();
    await runHeretic(j, deps, new AbortController().signal);
    expect(j.state).toBe('error');
    expect(j.error).toMatch(/out of memory/);
    expect(order).toContain('gpu released');
    expect(order).not.toContain('convert');
  });
});
