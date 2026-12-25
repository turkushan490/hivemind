// R188b: a graphics card too full to load a model is never a reason to go straight to the processor.
// 2026-12-25: a 3D job in ComfyUI held the RTX 3080, a chat model call was routed there and failed to load (out of
// memory), and the old code asked again with num_gpu 0: one call ran 7.5 minutes on the processor while the 3080 had
// 9.6 GB free 30 s later and the Tesla T4 had 15.8 GB free all the time. Now:
//  1. ask again WITHOUT num_gpu 0, up to 3 times with short waits (about 2, 5, 10 s), making room between tries; when
//     another card (an ollama-gpu-router lane) has room for the whole model, pin the call there and say so;
//  2. only when no card can hold it within ~20 s: the processor, with an honest note;
//  3. a call on the processor only because the cards were full is watched (see providers/ollama.ts): when a card has
//     room and no visible text was sent yet, it is stopped and started again on that card (once per call).

/** One card of a router, as far as HiveMind can see it. */
export interface Lane {
  uuid: string;
  name: string;
  freeBytes?: number;
}

/** Room a model needs on a card: its file, its context and working memory (same margin as freeLane). */
export const fitsOn = (lane: Lane, sizeBytes: number) => (lane.freeBytes ?? 0) >= sizeBytes * 1.25 + 1024 ** 3;

/** The first card with room for the whole model; undefined when none (or the size is not known). */
export function laneWithRoom(lanes: Lane[] | undefined, sizeBytes: number | undefined): Lane | undefined {
  if (!lanes?.length || !sizeBytes) return undefined;
  return lanes.find((l) => fitsOn(l, sizeBytes));
}

export interface GpuRetryDeps {
  /** One try on the GPU (never num_gpu 0); `route` pins it to one card. */
  chat(route?: string): Promise<Response>;
  /** The cards with their free memory (the router's /router/status); undefined = a plain Ollama (one card). */
  lanes(): Promise<Lane[] | undefined>;
  /** The model's size in bytes (undefined: not known). */
  sizeBytes(): Promise<number | undefined>;
  /** Unloads idle models (and the idle voice engine) on the full card; returns the lines it said. */
  makeRoom(): Promise<string[]>;
  /** Whether a load failure text means "the card is full". */
  isFull(text: string): boolean;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  /** Waits before each try (tests pass short ones). */
  waits?: number[];
}

export const RETRY_WAITS = [2000, 5000, 10000];

/** A failed answer whose body was read: the same answer again, so the caller can read it as before. */
const again = (text: string, res: Response) => new Response(text, { status: res.status, headers: res.headers });

/**
 * After an "out of memory" load: tries the GPU again (see the top of this file). Returns the answer to use (ok, or an
 * error that is not "full": the caller handles it as before), or no answer when every card stayed full: then the
 * processor. `notes` are the lines for the chat.
 */
export async function retryOnGpu(d: GpuRetryDeps, signal: AbortSignal): Promise<{ res?: Response; notes: string[]; lane?: Lane }> {
  const notes: string[] = [];
  const size = await d.sizeBytes().catch(() => undefined);
  for (const wait of d.waits ?? RETRY_WAITS) {
    if (signal.aborted) return { notes };
    notes.push(...(await d.makeRoom().catch(() => [])));
    // Another card with room right now: pin the call there.
    const lanes = await d.lanes().catch(() => undefined);
    const lane = laneWithRoom(lanes, size);
    if (lane) {
      const res = await d.chat(lane.uuid);
      if (res.ok) {
        const full = lanes!.filter((l) => l.uuid !== lane.uuid).map((l) => l.name);
        notes.push(full.length === 1 ? `The ${full[0]} was full: using the ${lane.name}` : `A card was full: using the ${lane.name}`);
        return { res, notes, lane };
      }
      const text = await res.text().catch(() => '');
      if (!d.isFull(text)) return { res: again(text, res), notes };
    }
    await d.sleep(wait, signal);
    if (signal.aborted) return { notes };
    // The router measures the free memory again and may take the other card by itself.
    const res = await d.chat();
    if (res.ok) {
      notes.push('The graphics card was full for a moment: loaded on a card after a short wait');
      return { res, notes };
    }
    const text = await res.text().catch(() => '');
    if (!d.isFull(text)) return { res: again(text, res), notes };
  }
  return { notes };
}

export const cpuNote = (model: string) =>
  `No graphics card had room for ${model} within 20 s (another job holds the memory): running on the processor, which is much slower. It moves to a card if one frees up before the answer starts.`;
export const movedNote = (model: string, lane?: string) => `A card has room again: moved ${model} from the processor to the ${lane ?? 'graphics card'} and started again there`;

/** Waits ms, or less when the signal fires. */
export const sleepFor = (ms: number, signal: AbortSignal) =>
  new Promise<void>((r) => {
    if (signal.aborted) return r();
    const done = () => {
      clearTimeout(t);
      signal.removeEventListener('abort', done);
      r();
    };
    const t = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
