// Do it instead of saying it: a step that only talked about acting is asked once more in a way that must give a call.
// - An engine that knows `tool_choice: required` gets that.
// - Ollama ignores it. There the answer is bound to a JSON schema ({reason, tool, arguments}, tool = one of the offered
//   names) and code turns it into a real tool call.
// "none" is one of the names too: a model that must name a tool when none fits would only guess one.
// Nothing runs unless the answer is complete, names an offered tool and its arguments pass that tool's own check;
// otherwise the step goes on in the ordinary way.
import type { ChatRequest, StreamChunk, ToolDef } from '../providers/types.js';
import { getSetting, setSetting } from '../db/index.js';
import { checkArgs } from './agentLoop.js';
import { rawToolMessages } from './rawTools.js';

const NO_TOOL = 'none';

export const forceCallSchema = (tools: ToolDef[]): Record<string, unknown> => ({
  type: 'object',
  properties: {
    reason: { type: 'string' },
    tool: { type: 'string', enum: [...tools.map((t) => t.function.name), NO_TOOL] },
    arguments: { type: 'object' },
  },
  required: ['reason', 'tool', 'arguments'],
});

export function forceCallPrompt(tools: ToolDef[]): string {
  return [
    '# Tools',
    'These are the tools (one per line, with the JSON Schema of the arguments):',
    ...tools.map((t) => JSON.stringify(t.function)),
    '',
    'Your next reply is ONE JSON object and nothing else. It runs the tool:',
    '{"reason":"one short line: what is needed now","tool":"name of the tool","arguments":{"argument":"value"}}',
    'Fill in every required argument with real values from the conversation. Never invent a name, a path or a number you were not given.',
    `Use "tool":"${NO_TOOL}" with "arguments":{} only when no tool fits, or something you need is missing.`,
  ].join('\n');
}

export type ForcedCall = { call: { name: string; arguments: string } } | { none: string } | { bad: string };

/** Reads the answer to a forced step. A cut-off, unknown or wrongly filled call is `bad` and never runs. */
export function readForcedCall(raw: string, tools: ToolDef[]): ForcedCall {
  let o: { reason?: unknown; tool?: unknown; arguments?: unknown };
  try {
    o = JSON.parse(raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim().replace(/^```(?:json)?\s*|\s*```$/g, '')) as typeof o;
  } catch {
    return { bad: 'it was not one complete JSON object' };
  }
  if (!o || typeof o !== 'object' || typeof o.tool !== 'string') return { bad: 'it named no tool' };
  if (o.tool === NO_TOOL) return { none: typeof o.reason === 'string' ? o.reason.trim().slice(0, 200) : '' };
  const def = tools.find((t) => t.function.name === o.tool);
  if (!def) return { bad: `there is no tool "${o.tool.slice(0, 60)}"` };
  if (!o.arguments || typeof o.arguments !== 'object' || Array.isArray(o.arguments)) return { bad: 'it had no arguments' };
  const checked = checkArgs(def, o.arguments as Record<string, unknown>);
  if (checked.error) return { bad: checked.error.slice(0, 300) };
  return { call: { name: o.tool, arguments: JSON.stringify(checked.args) } };
}

// ---- how often it happens ---------------------------------------------------------------------------

/** talked: steps that only talked and were asked again. Then by which way, and what came of it. */
export interface ForceCounts {
  talked: number;
  schema: number;
  schemaRan: number;
  schemaNone: number;
  schemaBad: number;
  required: number;
  requiredRan: number;
}
const KEY = 'chat.forcedCalls';
const NONE: ForceCounts = { talked: 0, schema: 0, schemaRan: 0, schemaNone: 0, schemaBad: 0, required: 0, requiredRan: 0 };

export function forceCounts(): Record<string, ForceCounts> {
  try {
    const all = JSON.parse(getSetting(KEY) ?? '{}') as Record<string, Partial<ForceCounts>>;
    return Object.fromEntries(Object.entries(all).map(([m, c]) => [m, { ...NONE, ...c }]));
  } catch {
    return {};
  }
}

export function countForced(model: string, ...what: (keyof ForceCounts)[]): void {
  try {
    const all = forceCounts();
    const c = (all[model] ??= { ...NONE });
    for (const k of what) c[k]++;
    setSetting(KEY, JSON.stringify(all));
  } catch {
    /* counting never breaks a turn */
  }
}

// ---- the two ways -----------------------------------------------------------------------------------

type Stream = (req: ChatRequest, signal: AbortSignal) => AsyncIterable<StreamChunk>;
type Count = (...what: (keyof ForceCounts)[]) => void;

/** `tool_choice: required`, counted. */
export async function* requiredToolStream(stream: Stream, req: ChatRequest, signal: AbortSignal, count: Count): AsyncIterable<StreamChunk> {
  count('talked', 'required');
  let ran = false;
  for await (const c of stream(req, signal)) {
    if (c.type === 'tool_call' && !ran) {
      ran = true;
      count('requiredRan');
    }
    yield c;
  }
}

/** R327: a 4B model bound to the schema typed one endless reply for 4 to 7 minutes ("days between two dates", "World Cup final"). */
export function endless(raw: string, tool?: string): boolean {
  if (tool === undefined && raw.length > 2000) return true;
  if (tool && /^(?:search_|fetch_|look_|calculate$)/.test(tool) && raw.length > 5000) return true;
  // The last 60 characters stand 12 times in the last 6000: it goes round. Real files do not do that.
  return raw.length > 1500 && raw.slice(-6000).split(raw.slice(-60)).length > 12;
}

const OPENED = /"tool"\s*:\s*"([^"]+)"\s*,\s*"arguments"\s*:\s*/;

/** Ollama: the same step bound to the schema above. */
export async function* schemaToolStream(stream: Stream, req: ChatRequest, signal: AbortSignal, count: Count): AsyncIterable<StreamChunk> {
  const { tools = [], toolChoice: _choice, rawTools: _raw, ...rest } = req;
  count('talked', 'schema');
  let raw = '';
  let shown = -1;
  let done: Extract<StreamChunk, { type: 'done' }> | undefined;
  let tool: string | undefined;
  let looked = 0;
  let stuck = false;
  const own = new AbortController();
  const asked: ChatRequest = { ...rest, messages: rawToolMessages(req.messages, tools, forceCallPrompt(tools)), json: forceCallSchema(tools), think: false };
  for await (const c of stream(asked, AbortSignal.any([signal, own.signal]))) {
    if (signal.aborted) return;
    if (c.type === 'done') done = c;
    else if (c.type !== 'token') yield c;
    else {
      raw += c.text;
      if (raw.length - looked > 250) {
        looked = raw.length;
        tool ??= OPENED.exec(raw)?.[1];
        if ((stuck = endless(raw, tool))) break; // R332: not aborted first: closing an aborted connection throws
      }
      // The arguments show while they are typed, like any call. Only shown: the call itself comes at the end.
      if (shown < 0) {
        const m = OPENED.exec(raw);
        if (!m || m[1] === NO_TOOL) continue;
        shown = m.index + m[0].length;
        yield { type: 'tool_typing', index: 0, name: m[1], arguments: raw.slice(shown) };
      } else yield { type: 'tool_typing', index: 0, arguments: c.text };
    }
  }
  if (stuck) own.abort();
  // Stopped: whatever was typed never runs.
  if (signal.aborted) return;
  const got: ForcedCall = stuck ? { bad: 'it kept typing without an end' } : done && done.stopped !== 'length' ? readForcedCall(raw, tools) : { bad: 'it was cut off' };
  if ('call' in got) {
    count('schemaRan');
    yield { type: 'tool_call', index: 0, id: `call_${Math.random().toString(36).slice(2, 12)}`, ...got.call };
    yield done!;
    return;
  }
  count('none' in got ? 'schemaNone' : 'schemaBad');
  if (shown >= 0) yield { type: 'tool_retry' };
  yield { type: 'note', text: 'none' in got ? `Asked for a tool call; it says no tool fits${got.none ? ` (${got.none})` : ''}` : `The tool call it was asked for was not usable (${got.bad}), so it did not run` };
  yield* stream({ ...rest, tools }, signal);
}
