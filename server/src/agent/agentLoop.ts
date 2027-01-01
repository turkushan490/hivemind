// R86: agent loop hardening (ideas from the agent study, items 2–8; no code copied). Small pure pieces the chat agent's
// tool loop uses: a loop detector across steps, a mistake counter that asks the user, tool-argument checks against the
// schema, a narrow repair prompt for bad arguments, trimming of old tool output, and one shared cap for verify loops.
import type { ChatMessage, ToolDef } from '../providers/types.js';

/** How often the same call (name + arguments) may run in one turn before that path is stopped. */
export const SAME_CALL_LIMIT = 3;
/** Consecutive mistakes before the user is asked how to go on. */
export const MISTAKE_LIMIT = 3;
/** Redo rounds of all verify loops together (picture remakes, site tests, picture checks), per turn. */
export const REFLECTION_CAP = 3;

/** Stable text of a call's arguments (key order does not matter). */
export function callSignature(name: string, args: unknown): string {
  const norm = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(norm) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, norm((v as Record<string, unknown>)[k])])) : v;
  let s: string;
  try {
    s = JSON.stringify(norm(args)) ?? '';
  } catch {
    s = String(args);
  }
  return `${name}\0${s}`;
}

/**
 * Item 2: the same tool with the same arguments, counted over the WHOLE turn (not only in a row: list → check → list →
 * check). The call that reaches the limit is not run; `hit` says why.
 */
export class CallLoops {
  private seen = new Map<string, number>();
  constructor(private readonly limit = SAME_CALL_LIMIT, private readonly skip: (name: string) => boolean = (n) => n === 'todo') {}
  hit(name: string, args: unknown): string | undefined {
    if (this.skip(name)) return undefined;
    const key = callSignature(name, args);
    const n = (this.seen.get(key) ?? 0) + 1;
    this.seen.set(key, n);
    return n >= this.limit ? `${name} was called with exactly the same arguments ${n} times this turn` : undefined;
  }
}

export type MistakeReason = 'invalid_tool_call' | 'tool_failed' | 'model_error';
const MISTAKE_WORDS: Record<MistakeReason, [string, string]> = {
  invalid_tool_call: ['invalid tool call', 'invalid tool calls'],
  tool_failed: ['tool call that failed', 'tool calls that failed'],
  model_error: ['model error', 'model errors'],
};

export const ANOTHER_APPROACH = 'Try another approach';
export const MISTAKE_STOP = 'Stop';
/** What "Try another approach" tells the model (one guidance line). */
export const APPROACH_GUIDANCE =
  'Change your approach: check each tool argument against the tool description (names, paths and options must exist), do not repeat a call that failed, and use another tool or other arguments where one failed.';

/**
 * Item 3: consecutive mistakes by reason. A success resets it. At the limit the user is asked how to go on (buttons),
 * with the reason and the latest error.
 */
/** R139: "a job is still making your pictures" means wait: not a mistake (3 of them in one step ended the turn). */
export const STILL_MAKING = 'is still making the pictures of this request';

export class Mistakes {
  private n = 0;
  private by = new Map<MistakeReason, number>();
  private last = '';
  /** R177: one tool failed again and again this turn (other calls between did not make it work). */
  private sameTool = '';
  constructor(private readonly limit = MISTAKE_LIMIT) {}
  /** R177: the same tool failed `times` times this turn, with successes of other tools in between: stop like at the limit. */
  toolKeepsFailing(tool: string, times: number, error: string): void {
    this.sameTool = `${tool} failed ${times} times this turn`;
    this.last = error.replace(/\s+/g, ' ').trim().slice(0, 240);
  }
  /** Count one; true when this one reaches the limit. */
  add(reason: MistakeReason, error: string): boolean {
    this.n++;
    this.by.set(reason, (this.by.get(reason) ?? 0) + 1);
    this.last = error.replace(/\s+/g, ' ').trim().slice(0, 240);
    return this.n === this.limit;
  }
  ok(): void {
    this.n = 0;
    this.by.clear();
  }
  get count(): number {
    return this.n;
  }
  /** "3 mistakes in a row (2 tool calls that failed, 1 invalid tool call)". */
  reason(): string {
    if (this.sameTool) return this.sameTool;
    const parts = [...this.by.entries()].sort((a, b) => b[1] - a[1]).map(([r, k]) => `${k} ${MISTAKE_WORDS[r][k === 1 ? 0 : 1]}`);
    return `${this.n} mistakes in a row (${parts.join(', ')})`;
  }
  latest(): string {
    return this.last;
  }
  /** The stuck plan for the buttons (the next turn applies the one picked). */
  plan(step: number, tried: string[]): { step: number; tried: string[]; cause: string; options: { label: string; do: string }[] } {
    return {
      step,
      tried,
      cause: `${this.reason()}; latest error: ${this.last}`,
      options: [
        { label: ANOTHER_APPROACH, do: APPROACH_GUIDANCE },
        { label: MISTAKE_STOP, do: 'Stop: tell the user in two lines what was done and what was not.' },
      ],
    };
  }
  question(): string {
    return `I made ${this.reason()}. The latest error: ${this.last || 'unknown'}. How should I go on?`;
  }
}

type Schema = { type?: string | string[]; properties?: Record<string, Schema>; required?: string[]; enum?: unknown[]; items?: Schema };

const typeOk = (t: string, v: unknown) =>
  t === 'string' ? typeof v === 'string'
  : t === 'number' ? typeof v === 'number' && Number.isFinite(v)
  : t === 'integer' ? Number.isInteger(v)
  : t === 'boolean' ? typeof v === 'boolean'
  : t === 'array' ? Array.isArray(v)
  : t === 'object' ? !!v && typeof v === 'object' && !Array.isArray(v)
  : t === 'null' ? v === null
  : true;

/** The expected arguments, short: `{path: string (required), strength?: number}`. */
export function schemaLine(def: ToolDef): string {
  const p = (def.function.parameters ?? {}) as Schema;
  const req = new Set(p.required ?? []);
  const props = Object.entries(p.properties ?? {}).map(([k, s]) => `${k}${req.has(k) ? '' : '?'}: ${[s.type].flat().filter(Boolean).join('|') || 'any'}${s.enum ? ` (one of ${s.enum.map((x) => JSON.stringify(x)).join(', ')})` : ''}`);
  return `{${props.join(', ')}}`;
}

/** '["a"]' or '{"a":1}' typed as text, for a list or an object. */
const jsonAs = (types: string[], v: unknown): unknown => {
  if (typeof v !== 'string' || !/^\s*[[{]/.test(v) || !types.some((t) => t === 'array' || t === 'object')) return undefined;
  try {
    const j = JSON.parse(v) as unknown;
    return types.some((t) => typeOk(t, j)) ? j : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Item 4: check a call's arguments against the tool's schema (required keys, types, enums). Plain fixes are made in
 * place (a number written as "3", a single value where a list is expected); what cannot be fixed is the error.
 */
export function checkArgs(def: ToolDef, args: Record<string, unknown>): { args: Record<string, unknown>; error?: string } {
  const p = (def.function.parameters ?? {}) as Schema;
  const props = p.properties ?? {};
  const out = { ...args };
  const errors: string[] = [];
  for (const k of p.required ?? []) if (out[k] === undefined || out[k] === null || out[k] === '') errors.push(`"${k}" is missing`);
  for (const [k, v] of Object.entries(out)) {
    const s = props[k];
    if (!s || v === undefined) continue;
    // R351: an optional one left empty (null) is one not given.
    if (v === null && !(p.required ?? []).includes(k) && ![s.type].flat().includes('null')) {
      delete out[k];
      continue;
    }
    const types = [s.type].flat().filter((t): t is string => typeof t === 'string');
    if (types.length && !types.some((t) => typeOk(t, v))) {
      if (types.some((t) => t === 'number' || t === 'integer') && typeof v === 'string' && v.trim() && Number.isFinite(Number(v))) out[k] = Number(v);
      else if (types.includes('boolean') && (v === 'true' || v === 'false')) out[k] = v === 'true';
      // R290: a list or object typed as text ('{"D2":"=B2*C2"}'), and rows given as a list where the file's text belongs.
      else if (jsonAs(types, v) !== undefined) out[k] = jsonAs(types, v);
      else if (k === 'content' && types.includes('string') && v !== null && typeof v === 'object') out[k] = JSON.stringify(v, null, 2);
      else if (types.includes('array') && v !== null && typeof v !== 'object') out[k] = [v];
      else if (types.includes('string') && (typeof v === 'number' || typeof v === 'boolean')) out[k] = String(v);
      else errors.push(`"${k}" must be ${types.join(' or ')}, not ${Array.isArray(v) ? 'a list' : typeof v}`);
    }
    if (s.enum && !s.enum.some((e) => e === out[k])) errors.push(`"${k}" must be one of ${s.enum.map((x) => JSON.stringify(x)).join(', ')}`);
  }
  return errors.length ? { args: out, error: `Bad arguments for ${def.function.name}: ${errors.join('; ')}. Expected ${schemaLine(def)}.` } : { args: out };
}

/** Item 5: a failure that is about the ARGUMENTS (a name, path or option that does not exist), worth one repair call. */
export const ARG_ERROR =
  /\b(?:bad arguments|unknown|not found|no such|does not exist|doesn't exist|not installed|invalid|missing|required|must be|expected|no (?:lora|model|checkpoint|file|project|picture) (?:named|called)|did you mean|one of)\b/i;

/** Item 5: the narrow repair prompt: only the tool, its schema, the failed arguments and the error. */
export function repairPrompt(def: ToolDef, args: Record<string, unknown>, error: string): { system: string; user: string } {
  return {
    system:
      'You fix the arguments of ONE failed tool call. Reply with ONLY a JSON object: the corrected arguments. Change only what the error is about; keep every other argument exactly as it was. Use only names, paths and options that the error or the schema lists. No advice, no explanation.',
    user: `TOOL: ${def.function.name}${def.function.description ? ` — ${def.function.description.slice(0, 600)}` : ''}\nSCHEMA: ${schemaLine(def)}\nFAILED ARGUMENTS: ${JSON.stringify(args).slice(0, 4000)}\nERROR: ${error.slice(0, 2000)}`,
  };
}

/** The repaired arguments from the repair call's reply, or undefined when it changed nothing / is not JSON. */
export function repairedArgs(raw: string, before: Record<string, unknown>): Record<string, unknown> | undefined {
  const m = /\{[\s\S]*\}/.exec(raw);
  if (!m) return undefined;
  try {
    const j = JSON.parse(m[0]) as unknown;
    if (!j || typeof j !== 'object' || Array.isArray(j)) return undefined;
    const merged = { ...before, ...(j as Record<string, unknown>) };
    return callSignature('', merged) === callSignature('', before) ? undefined : merged;
  } catch {
    return undefined;
  }
}

/**
 * Item 6: before every model call, tool results older than the last `keep` are cut to a one-line preview (no model
 * call). The conversation itself is not changed: only what is sent.
 */
export function trimToolOutput(messages: ChatMessage[], o: { keep?: number; maxChars?: number; preview?: number } = {}): ChatMessage[] {
  const keep = o.keep ?? 4;
  const max = o.maxChars ?? 1200;
  const preview = o.preview ?? 200;
  let seen = 0;
  const cut = new Set<number>();
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role !== 'tool') continue;
    if (++seen > keep && messages[i].content.length > max) cut.add(i);
  }
  if (!cut.size) return messages;
  return messages.map((m, i) => (cut.has(i) ? { ...m, content: `${m.content.slice(0, preview).replace(/\s+/g, ' ').trim()} …(older ${m.toolName ?? 'tool'} result trimmed: ${m.content.length} chars)` } : m));
}

/**
 * Item 8: one cap for every verify loop of a turn (picture checks, remakes, site tests). `take` is true while there is
 * room; once the cap is reached the loop that wanted another round gets the reason.
 */
export class Reflections {
  private used: string[] = [];
  private blocked = '';
  constructor(private readonly cap = REFLECTION_CAP) {}
  take(kind: string): boolean {
    if (this.used.length >= this.cap) {
      if (!this.blocked) this.blocked = kind;
      return false;
    }
    this.used.push(kind);
    return true;
  }
  get count(): number {
    return this.used.length;
  }
  /** Why a verify loop was not run again, once (then undefined). */
  capNote(): string | undefined {
    if (!this.blocked) return undefined;
    const kind = this.blocked;
    this.blocked = '\0';
    if (kind === '\0') return undefined;
    return `${kind}: the turn already used its ${this.cap} redo rounds (${this.used.join(', ')}), so it stops redoing`;
  }
}
