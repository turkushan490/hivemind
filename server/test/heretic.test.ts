import { describe, expect, it, afterAll } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HERETIC_DIR, hereticArgs, inHours, loadHereticJobs, retryHeretic, parseHours, runHeretic, trialOf, validModelSource, type HereticDeps, type HereticJob } from '../src/lab/heretic.js';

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
      if (args[0] === '-c') {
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
    expect(a[0]).toBe('-c');
    expect(a[a.indexOf('--model') + 1]).toBe('org/m');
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

describe('R96: Heretic pauses for other GPU work and keeps to its hours', () => {
  it('hours cross midnight and are checked', () => {
    const at = (h: number, m = 0) => new Date(2026, 11, 15, h, m);
    expect(inHours(undefined, at(12))).toBe(true);
    expect(inHours({ start: '22:00', end: '07:00' }, at(23))).toBe(true);
    expect(inHours({ start: '22:00', end: '07:00' }, at(6, 59))).toBe(true);
    expect(inHours({ start: '22:00', end: '07:00' }, at(7))).toBe(false);
    expect(inHours({ start: '09:00', end: '17:00' }, at(12))).toBe(true);
    expect(parseHours(null)).toBeUndefined();
    expect(() => parseHours({ start: '25:00', end: '07:00' })).toThrow();
    expect(() => parseHours({ start: '07:00', end: '07:00' })).toThrow();
  });

  it('stops Heretic when something else needs the GPU, gives the GPU back, and goes on from its checkpoint', async () => {
    const order: string[] = [];
    const calls: string[][] = [];
    let wanted: string | undefined;
    let runs = 0;
    const deps: HereticDeps = {
      chatsBusy: () => 0,
      busyWhy: async () => wanted,
      holdGpu: async () => {
        order.push('gpu taken');
        return () => order.push('gpu released');
      },
      freeGpu: async () => {},
      run: async (_cmd, args, x) => {
        if (args[0] !== '-c') {
          writeFileSync(args[args.indexOf('--outfile') + 1], 'GGUF');
          return 0;
        }
        calls.push(args);
        runs++;
        if (runs === 1) {
          x.onLine('Running trial 1 of 50...');
          x.onLine('Running trial 2 of 50...');
          // A chat wants the GPU: the watcher must stop this run.
          wanted = 'Chat';
          await new Promise<void>((r) => x.signal.addEventListener('abort', () => r(), { once: true }));
          order.push('heretic stopped');
          setTimeout(() => (wanted = undefined), 20);
          return 143;
        }
        x.onLine('Running trial 3 of 50...');
        const out = args[args.indexOf('--save-directory') + 1];
        mkdirSync(out, { recursive: true });
        writeFileSync(join(out, 'config.json'), '{}');
        return 0;
      },
      importGguf: async () => {},
      pollMs: 2,
      quietMs: 5,
      python: 'python',
      convert: 'convert_hf_to_gguf.py',
    };
    const j = job();
    await runHeretic(j, deps, new AbortController().signal);
    expect(j.state).toBe('done');
    expect(order).toEqual(['gpu taken', 'heretic stopped', 'gpu released', 'gpu taken', 'gpu released']);
    expect(calls[0][calls[0].indexOf('--checkpoint-action') + 1]).toBe('restart');
    expect(calls[1][calls[1].indexOf('--checkpoint-action') + 1]).toBe('continue');
    expect(j.trial).toBe(3);
  });

  it('outside its hours it waits before it starts', async () => {
    const { deps, order } = fakes();
    let t = new Date(2026, 11, 15, 12, 0);
    deps.now = () => t;
    const j = job({ hours: { start: '22:00', end: '07:00' } });
    const run = runHeretic(j, deps, new AbortController().signal);
    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual([]);
    expect(j.note).toMatch(/outside its hours/);
    t = new Date(2026, 11, 15, 22, 30);
    await run;
    expect(j.state).toBe('done');
  });
});

describe('R97: retry a stopped Uncensor job', () => {
  it('runs a failed job again with the same settings', async () => {
    const { deps, order } = fakes({ hereticExit: 1 });
    const j = job();
    await runHeretic(j, deps, new AbortController().signal);
    expect(j.state).toBe('error');
    loadHereticJobs();
    const ok = fakes();
    expect(retryHeretic(j.id, 'someone-else', ok.deps)).toBeUndefined();
    const again = retryHeretic(j.id, 'u1', ok.deps)!;
    expect(again.state).toBe('waiting');
    expect(again.error).toBeUndefined();
    for (let i = 0; i < 100 && again.state !== 'done'; i++) await new Promise((r) => setTimeout(r, 10));
    expect(again.state).toBe('done');
    expect(ok.order).toContain('heretic');
    expect(order).toContain('gpu released');
  });
});

describe('R98: Pause and Resume buttons', () => {
  it('Pause stops Heretic and keeps it waiting; Resume goes on at once from the checkpoint', async () => {
    const calls: string[][] = [];
    let runs = 0;
    const j = job();
    const deps: HereticDeps = {
      chatsBusy: () => 0,
      holdGpu: async () => () => {},
      freeGpu: async () => {},
      run: async (_cmd, args, x) => {
        if (args[0] !== '-c') {
          writeFileSync(args[args.indexOf('--outfile') + 1], 'GGUF');
          return 0;
        }
        calls.push(args);
        runs++;
        if (runs === 1) {
          x.onLine('Running trial 1 of 50...');
          j.heldByUser = true;
          await new Promise<void>((r) => x.signal.addEventListener('abort', () => r(), { once: true }));
          setTimeout(() => Object.assign(j, { heldByUser: undefined, resumeNow: true }), 30);
          return 143;
        }
        const out = args[args.indexOf('--save-directory') + 1];
        mkdirSync(out, { recursive: true });
        writeFileSync(join(out, 'config.json'), '{}');
        return 0;
      },
      importGguf: async () => {},
      pollMs: 2,
      quietMs: 60_000,
      python: 'python',
      convert: 'convert_hf_to_gguf.py',
    };
    const done = runHeretic(j, deps, new AbortController().signal);
    await done;
    expect(j.state).toBe('done');
    expect(calls[1][calls[1].indexOf('--checkpoint-action') + 1]).toBe('continue');
  });
});
