import type { ChatRequest, StreamChunk } from '../providers/types.js';

/**
 * R349: a model call that brings nothing yet says why. Both cards were answering others (ComfyUI on one, another program's
 * model on the other) and the chat stood at "No sign of life" for 12 minutes: the question before the work went out
 * without a line of its own.
 */
export interface WaitCard {
  name: string;
  /** Jobs in ComfyUI's line, when this is its card. */
  comfy?: number;
  /** Models in it that answer someone else now. */
  answering?: string[];
  /** The model we wait for is in it; `before` = others it answers too. */
  ours?: { before: number };
}
const short = (m: string) => m.split('/').pop()!.replace(/:latest$/, '');
const mins = (ms: number) => (ms < 90_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`);

/** The line for a call that waits `ms` already. `held` = the reason HiveMind's own turn on the card gave. */
export function waitLine(model: string, ms: number, cards: readonly WaitCard[], held?: string): string {
  const m = short(model);
  const ours = cards.find((c) => c.ours);
  const does = (c: WaitCard) =>
    c.comfy ? `the ${c.name} works for ComfyUI (${c.comfy} ${c.comfy > 1 ? 'jobs' : 'job'})` : c.answering?.length ? `the ${c.name} answers someone else with ${c.answering.map(short).join(' and ')}` : undefined;
  if (ours?.ours!.before) return `Waiting for the GPU — ${m} on the ${ours.name} answers ${ours.ours!.before} other${ours.ours!.before > 1 ? 's' : ''} at the same time; waiting for ${mins(ms)}, it goes on by itself…`;
  if (ours) return `${m} is reading what it got, on the ${ours.name}: ${mins(ms)} so far…`;
  const busy = cards.map(does);
  if (cards.length && busy.every(Boolean)) return `Waiting for the GPU — ${cards.length > 1 ? 'all graphics cards are in use: ' : ''}${busy.join(', ')}; waiting for ${mins(ms)}, it goes on by itself…`;
  if (held) return `${held.replace(/…$/, '')}; waiting for ${mins(ms)}, it goes on by itself…`;
  return `Loading ${m}… ${mins(ms)} — big models can take a few minutes${busy.some(Boolean) ? ` (${busy.filter(Boolean).join(', ')})` : ''}`;
}

interface Call {
  model: string;
  at: number;
  held?: string;
}
/** Every model call of a turn passes here, so the one that is silent is known, whichever part of the chat made it. */
export function trackCalls<D extends { stream(ownerId: string, model: string, req: ChatRequest, signal: AbortSignal): AsyncIterable<StreamChunk> }>(deps: D) {
  const silent = new Set<Call>();
  const talking = new Set<Call>();
  async function* stream(ownerId: string, model: string, req: ChatRequest, signal: AbortSignal): AsyncGenerator<StreamChunk> {
    const c: Call = { model, at: Date.now() };
    silent.add(c);
    try {
      for await (const chunk of deps.stream(ownerId, model, req, signal)) {
        if (chunk.type === 'note') c.held = /^waiting for the gpu/i.test(chunk.text) ? chunk.text : undefined;
        else if (chunk.type !== 'loading' && chunk.type !== 'warm' && silent.delete(c)) talking.add(c);
        yield chunk;
      }
    } finally {
      silent.delete(c);
      talking.delete(c);
    }
  }
  return {
    deps: { ...deps, stream } as D,
    /** The newest call that brought nothing for `ms`; none while another call of this turn is writing. */
    waiting: (ms: number): Call | undefined => (talking.size ? undefined : [...silent].filter((c) => Date.now() - c.at >= ms).at(-1)),
  };
}
/** The lines of a step that only say "nothing yet": the reason goes in their place. */
export const SAYS_NOTHING = /has sent nothing back|reads ~[\d.,]+ tokens|(is|and) reading the conversation|^Loading .* big models can take/;
