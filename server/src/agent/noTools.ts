/**
 * R46: the "cannot call tools" list (chat.noToolsModels). A model lands on it only when a real test call (one tiny
 * tool, the same think setting) also brings no tool call back — one bad turn is not enough (OmniCoder 9B sat on the
 * list for days after a single turn, although Ollama reports it can call tools and a direct test call works).
 * A listing expires after 24 h, and Settings → Chat shows the list with a remove button.
 */
import type { ChatRequest, StreamChunk } from '../providers/types.js';

export interface NoToolsEntry {
  model: string;
  /** When it was listed (ms). */
  at: number;
  /** Why: what the test call showed. */
  why: string;
}

export const NO_TOOLS_TTL_MS = 24 * 3600_000;

/** Models whose tool calls never arrive: the next turn that needs tools goes to another model (or asks first, R35). */
export const NO_TOOLS = new Set<string>();
/** When and why each model was listed (a model added without an entry — tests — never expires). */
export const NO_TOOLS_INFO = new Map<string, NoToolsEntry>();

const isEntry = (x: unknown): x is NoToolsEntry =>
  !!x && typeof x === 'object' && typeof (x as NoToolsEntry).model === 'string' && typeof (x as NoToolsEntry).at === 'number';

/**
 * The stored list, split: entries still within 24 h, and old-style names without a date (before v1.0.86 a single
 * turn put a model there for good). Those old names are not trusted: they are dropped and re-tested.
 */
export function parseNoTools(raw: unknown, now = Date.now()): { keep: NoToolsEntry[]; legacy: string[] } {
  const list = Array.isArray(raw) ? raw : [];
  const keep: NoToolsEntry[] = [];
  const legacy: string[] = [];
  for (const x of list) {
    if (typeof x === 'string') legacy.push(x);
    else if (isEntry(x) && now - x.at < NO_TOOLS_TTL_MS) keep.push({ model: x.model, at: x.at, why: typeof x.why === 'string' ? x.why : '' });
  }
  return { keep, legacy };
}

/** The listing as stored and shown in Settings (newest first). */
export function noToolsEntries(): NoToolsEntry[] {
  return [...NO_TOOLS].map((m) => NO_TOOLS_INFO.get(m) ?? { model: m, at: 0, why: '' }).sort((a, b) => b.at - a.at);
}

export function listNoTools(model: string, why: string, now = Date.now()): void {
  NO_TOOLS.add(model);
  NO_TOOLS_INFO.set(model, { model, at: now, why });
}

export function forgetNoTools(model: string): boolean {
  NO_TOOLS_INFO.delete(model);
  return NO_TOOLS.delete(model);
}

/** Drops listings older than 24 h. Returns the models that left the list. */
export function expireNoTools(now = Date.now()): string[] {
  const gone: string[] = [];
  for (const m of [...NO_TOOLS]) {
    const e = NO_TOOLS_INFO.get(m);
    if (e && now - e.at >= NO_TOOLS_TTL_MS) {
      forgetNoTools(m);
      gone.push(m);
    }
  }
  return gone;
}

export const PROBE_TOOL = {
  type: 'function' as const,
  function: {
    name: 'make_pictures',
    description: 'Make pictures from text prompts.',
    parameters: { type: 'object', properties: { prompts: { type: 'array', items: { type: 'string' } } }, required: ['prompts'] },
  },
};

type Stream = (ownerId: string, model: string, req: ChatRequest, signal: AbortSignal) => AsyncIterable<StreamChunk>;

/**
 * One tiny tool call, like the direct /api/chat test: true = a real tool call came back, false = it answered without
 * one, undefined = the test could not run (model unreachable, timed out).
 */
export async function probeToolCall(stream: Stream, ownerId: string, model: string, o: { think?: boolean | 'high'; signal?: AbortSignal; timeoutMs?: number; numCtx?: number } = {}): Promise<boolean | undefined> {
  const ctl = new AbortController();
  const stop = () => ctl.abort();
  o.signal?.addEventListener('abort', stop, { once: true });
  const timer = setTimeout(stop, o.timeoutMs ?? 120_000);
  try {
    const req: ChatRequest = {
      model,
      messages: [
        { role: 'system', content: 'You are an assistant with tools. Use the make_pictures tool to make pictures.' },
        { role: 'user', content: 'Make 1 picture of a red apple. Call the make_pictures tool now.' },
      ],
      tools: [PROBE_TOOL],
      maxTokens: 1500,
      temperature: 0,
      // The same window as the chat turn: a different one would make Ollama load the model again.
      numCtx: o.numCtx ?? 32768,
      ...(o.think !== undefined && { think: o.think }),
    };
    for await (const c of stream(ownerId, model, req, ctl.signal)) {
      if (c.type === 'tool_call' && (c.name || c.arguments)) return true;
    }
    return ctl.signal.aborted ? undefined : false;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
    o.signal?.removeEventListener('abort', stop);
  }
}

/** Why a model that CAN call tools (its test call worked) still claimed the work without a call in this turn. */
export function noCallReason(o: { ctxUsed: number; ctxSize: number; thinkChars: number; textChars: number }): string {
  if (o.ctxSize && o.ctxUsed >= o.ctxSize * 0.85) return `its memory was ${Math.round((o.ctxUsed / o.ctxSize) * 100)}% full (${o.ctxUsed} of ${o.ctxSize} tokens), so the tool list was squeezed out`;
  if (o.thinkChars > 0 && o.thinkChars >= o.textChars * 3) return `its thinking ate the step (${o.thinkChars} characters of thinking, then text instead of a call)`;
  return 'it wrote the work as text this time (a small model ignoring the rules), not a broken tool setup';
}
