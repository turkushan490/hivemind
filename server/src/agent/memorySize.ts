// R212: the agent chooses how much a turn can hold at once (the context window): up for a long or hard job, down again
// when it is not needed. Code keeps it inside what the model was made for and what is free on the server. Every new turn
// starts at the normal size again, so one big question never keeps the cards full.
import { readFileSync } from 'node:fs';
import type { AgentTool } from './chatAgent.js';

export const MEMORY_STEPS = [32_768, 65_536, 131_072, 196_608, 262_144, 409_600, 524_288, 1_048_576] as const;
/** Kept free for everything else on the server. */
export const KEEP_FREE = 8 * 1024 ** 3;

export interface MemoryLimits {
  /** What the model was made for, in tokens. */
  max: number;
  /** What one token costs in memory, in bytes (absent: not known). */
  perToken?: number;
  /** Memory free for it now, in bytes. */
  free?: number;
}

/** From Ollama's model_info: the model's own maximum and what each token of memory costs (16-bit keys and values). */
export function limitsFromInfo(info: Record<string, unknown> | undefined): MemoryLimits | undefined {
  if (!info) return undefined;
  const num = (end: string) => {
    const k = Object.keys(info).find((x) => x.endsWith(end) && typeof info[x] === 'number');
    return k ? (info[k] as number) : undefined;
  };
  const max = num('.context_length');
  if (!max || max < 2048) return undefined;
  const layers = num('.block_count');
  const heads = num('.attention.head_count');
  const kv = num('.attention.head_count_kv') ?? heads;
  const width = num('.attention.key_length') ?? (num('.embedding_length') && heads ? num('.embedding_length')! / heads : undefined);
  // Some models keep a growing memory in only one of every few layers.
  const every = num('.full_attention_interval') ?? 1;
  const perToken = layers && kv && width ? Math.ceil(layers / Math.max(1, every)) * kv * (width + (num('.attention.value_length') ?? width)) * 2 : undefined;
  return { max, ...(perToken && { perToken }) };
}

/** Free memory of the machine in bytes (inside the container this is the server's own number). */
export function freeMemory(): number | undefined {
  try {
    const m = /MemAvailable:\s+(\d+) kB/.exec(readFileSync('/proc/meminfo', 'utf8'));
    return m ? Number(m[1]) * 1024 : undefined;
  } catch {
    return undefined;
  }
}

/** The biggest window that is possible now; without any known limit only what was always allowed (64K). */
export function memoryCap(l: MemoryLimits | undefined): number {
  if (!l) return 65_536;
  const fits = l.perToken && l.free !== undefined ? Math.max(32_768, Math.floor(Math.max(0, l.free - KEEP_FREE) / l.perToken)) : 131_072;
  return Math.min(l.max, fits);
}

/** The window for a wish: a step of the ladder that holds it, never above the cap. */
export function memoryFor(wish: number, cap: number): number {
  return Math.min(cap, MEMORY_STEPS.find((s) => s >= wish) ?? MEMORY_STEPS[MEMORY_STEPS.length - 1]);
}
export const nextMemory = (now: number, cap: number) => Math.max(now, memoryFor(now + 1, cap));

const k = (n: number) => `${Math.round(n / 1024)}K`;

export function memoryTool(o: { limits: () => Promise<MemoryLimits | undefined>; now: () => number; used: () => number; set: (size: number) => void }): AgentTool {
  return {
    def: {
      type: 'function',
      function: {
        name: 'set_memory',
        description:
          'Choose how much you can hold in mind at once this turn (your context window, normally 32K tokens). Raise it BEFORE a job that needs it: many or long files, a big code base, a long document, deep research with many sources, or when the user asks for a bigger memory. Lower it again when the big part is done. Do not raise it for a normal question: bigger is slower and loads the model again. The next message starts at the normal size.',
        parameters: {
          type: 'object',
          properties: {
            size_k: { type: 'number', description: 'The size in thousands of tokens, e.g. 64, 128, 256 or 400' },
            why: { type: 'string', description: 'A few words: what needs it' },
          },
          required: ['size_k'],
        },
      },
    },
    label: (a) => `Setting its memory to ${Number(a.size_k) > 0 ? `${Math.round(Number(a.size_k))}K` : 'another size'}`,
    async run(a) {
      const wish = Math.round(Number(a.size_k) * 1024);
      if (!Number.isFinite(wish) || wish <= 0) return { text: 'Give size_k as a number, e.g. 128.', failed: true };
      const l = await o.limits().catch(() => undefined);
      const cap = memoryCap(l);
      // Never smaller than what is in it now, with room to answer.
      const size = memoryFor(Math.max(wish, o.used() + 8192, 32_768), cap);
      const was = o.now();
      const why = size < wish ? (l && l.max <= cap ? ` (this model can hold at most ${k(l.max)})` : ' (more does not fit in the free memory of the server now)') : '';
      if (size === was) return { text: `Your memory is ${k(size)} already${why}. Go on with the job.` };
      o.set(size);
      return { text: `Your memory goes from ${k(was)} to ${k(size)} from the next step${why}. Go on with the job.${size < wish ? ' Tell the user this limit if they asked for more.' : ''}` };
    },
  };
}
