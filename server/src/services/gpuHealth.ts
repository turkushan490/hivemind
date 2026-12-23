// R152: a graphics card that drops out (nvidia-smi: "Unable to determine the device handle", "GPU is lost", "Unknown
// Error") leaves Ollama running every model on the processor: a 9B model then read the conversation for 4-7 minutes and
// wrote 5 tokens/s, and nothing said why. At the start of a chat turn this says it in ONE line, and the error log gets
// one entry per event (not per turn). Cheap: nvidia-smi is read at most once a minute (the same query the Engines page
// uses), the loaded models come from Ollama's /api/ps, and nothing is ever blocked — it is only a message.
import type { RouterStatus } from '@hivemind/shared';

export const GPU_GONE_LINE = 'A graphics card dropped out, so models run on the processor and are very slow. Restart the server to bring it back.';

const FAULT = /Unable to determine the device handle|GPU is lost|Unknown Error/i;

/**
 * The card error in nvidia-smi's output (first matching line), if any. A normal GPU row ("0, GPU-…, …") with one field
 * "[Unknown Error]" (some cards cannot read a sensor) is not a card that dropped out.
 */
export function smiFault(text: string | undefined): string | undefined {
  if (!text) return undefined;
  return text.split('\n').map((l) => l.trim()).find((l) => FAULT.test(l) && !/^\d+\s*,\s*GPU-/i.test(l))?.slice(0, 300);
}

export interface GpuLook {
  /** nvidia-smi's output (stdout + stderr), undefined when there is no nvidia-smi here. */
  smi?: string;
  /** The turn's model is a GPU model (local, shares the GPU, not CPU-only, not the desk model). */
  gpuModel: boolean;
  /** The turn's model as Ollama has it loaded right now (undefined = not loaded). */
  loaded?: { sizeBytes: number; vramBytes: number };
  /** The machine's GPU turn is held (pictures, the checker, training): a model on the CPU then is no card fault. */
  hostBusy?: boolean;
  /** ollama-gpu-router's routes, when it runs: a model bigger than every GPU's free room is on the CPU by size. */
  router?: RouterStatus | null;
}

/** Why the GPU looks gone for this turn ('' = it does not). Pure, for the tests. */
export function gpuGoneWhy(l: GpuLook): string {
  if (!l.gpuModel) return '';
  const fault = smiFault(l.smi);
  if (fault) return `nvidia-smi: ${fault}`;
  const m = l.loaded;
  if (!m || !(m.sizeBytes > 0) || m.vramBytes > 0 || l.hostBusy) return '';
  const gpus = (l.router?.routes ?? []).filter((r) => !r.cpu);
  // With the router: on the CPU although a GPU has room for it (or no GPU route is left at all); else it is just too big.
  if (l.router && gpus.length && !gpus.some((r) => (r.freeBytes ?? 0) >= m.sizeBytes)) return '';
  return `a GPU model is loaded fully on the processor (size_vram 0, ${(m.sizeBytes / 1e9).toFixed(1)} GB)`;
}

let active = '';
/**
 * Remembers the event: logs it the first time it is seen (and again only after it was over), and returns the line for
 * the chat ('' when the GPU is fine).
 */
export function noteGpuGone(why: string, log: (message: string, detail?: string) => void): string {
  if (!why) {
    active = '';
    return '';
  }
  if (!active) log('A graphics card dropped out: models run on the processor (very slow) until the server restarts', why);
  active = why;
  return GPU_GONE_LINE;
}

let smiCache: { at: number; text?: string } | undefined;
/** nvidia-smi's output, read at most once a minute (once per 10 minutes when there is no nvidia-smi). */
export async function smiText(read: () => Promise<string | undefined>, now = Date.now()): Promise<string | undefined> {
  if (smiCache && now - smiCache.at < (smiCache.text === undefined ? 600_000 : 60_000)) return smiCache.text;
  const text = await read().catch(() => undefined);
  smiCache = { at: now, text };
  return text;
}

/** Test helper. */
export function resetGpuHealth() {
  active = '';
  smiCache = undefined;
}
