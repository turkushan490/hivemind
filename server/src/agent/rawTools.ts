// R167: raw tool mode for Ollama models. With a `tools` field Ollama holds a tool call back until it is complete, so a
// file being written shows nothing for a long time. Here the tools are described in the prompt, the model writes its
// calls as text, and that text is read while it streams:
// - `tool_typing` chunks carry the arguments as they are typed (for the live view only, never run);
// - the calls themselves come at the very end, as the same `tool_call` chunks native mode gives, and only when every
//   call of the answer is complete and valid;
// - a broken call: nothing runs, the step is asked once more with native tools, and the model stays native this turn.
import { parseArgs, type ChatMessage, type ChatRequest, type StreamChunk, type ToolDef } from '../providers/types.js';

const RESULT_TAG = 'tool_result';
/** Text that means the model goes on to invent the result of its own call. */
const RESULT_OPENERS = [`<${RESULT_TAG}`, '<tool_response'];

/**
 * How the tools are described. A ```tool_call block, not <tool_call> tags: some Ollama models have a built-in reader
 * that catches those tags and holds the call back again. Both are read.
 */
export function rawToolsPrompt(tools: ToolDef[]): string {
  return [
    '# Tools',
    'You can call these tools (one per line, with the JSON Schema of its arguments):',
    ...tools.map((t) => JSON.stringify(t.function)),
    '',
    'To call a tool, write a block exactly like this:',
    callBlock('name_of_the_tool', { argument: 'value' }),
    'Rules for a call:',
    '- "name" comes first, then "arguments". It is strict JSON: inside a string write a line break as \\n, a quote as \\" and a backslash as \\\\.',
    '- One block per call. For several calls write several blocks.',
    `- After your last block, stop. The results come in the next message, inside <${RESULT_TAG}> tags. Never write a result yourself.`,
    '- Only a block like this runs a tool. When no tool is needed, just answer.',
  ].join('\n');
}

const callBlock = (name: string, args: unknown) => `\`\`\`tool_call\n${JSON.stringify({ name, arguments: args })}\n\`\`\``;

/** The conversation with its earlier tool calls and results written in the same format, and the tools described. */
export function rawToolMessages(messages: ChatMessage[], tools: ToolDef[], prompt = rawToolsPrompt(tools)): ChatMessage[] {
  const out: ChatMessage[] = [];
  let results: ChatMessage | undefined;
  for (const { toolCalls, toolCallId, toolName, ...m } of messages) {
    if (m.role === 'tool') {
      const text = `<${RESULT_TAG} name="${toolName ?? 'tool'}">\n${m.content}\n</${RESULT_TAG}>`;
      // Results in a row share one message.
      if (results) {
        results.content += `\n${text}`;
        if (m.images?.length) results.images = [...(results.images ?? []), ...m.images];
      } else out.push((results = { ...m, role: 'user', content: text }));
      continue;
    }
    results = undefined;
    out.push(toolCalls?.length ? { ...m, content: [m.content.trimEnd(), ...toolCalls.map((c) => callBlock(c.name, parseArgs(c.arguments)))].filter(Boolean).join('\n') } : { ...m });
  }
  // R171: results look like a user message here: the last ones say whose they are and what was asked, or a small model
  // forgets the request and answers something else.
  if (results && out.at(-1) === results) {
    const asked = messages.filter((m) => m.role === 'user').at(-1)?.content.trim().replace(/\s+/g, ' ');
    if (asked) results.content += `\n(These are the results of your calls, not a message from the user. The last message was: "${asked.slice(0, 600)}". Go on with that: the next call, or the answer when it is done.)`;
  }
  const at = out.findIndex((m) => m.role === 'system');
  if (at >= 0) out[at].content += `\n\n${prompt}`;
  else {
    const first = out.find((m) => m.role === 'user');
    if (first) first.content = `${prompt}\n\n${first.content}`;
    else out.unshift({ role: 'user', content: prompt });
  }
  return out;
}

const isWs = (c: string) => c === ' ' || c === '\n' || c === '\t' || c === '\r';
const isArgsKey = (k: string) => k === 'arguments' || k === 'parameters';

/** Reads one JSON object character by character: knows where it ends, its name, and which part is the arguments. */
class CallJson {
  raw = '';
  name = '';
  /** Argument text not handed out yet. */
  fresh = '';
  sawArgs = false;
  private depth = 0;
  private inStr = false;
  private esc = false;
  private str = '';
  private key = '';
  private inValue = false;
  private inArgs = false;

  /** True when this character closed the object. */
  feed(ch: string): boolean {
    let s = ch;
    let closed = false;
    if (this.inStr) {
      if (this.esc) this.esc = false;
      else if (ch === '\\') this.esc = true;
      else if (ch === '"') {
        this.inStr = false;
        if (this.depth === 1) {
          if (!this.inValue) this.key = this.str;
          else if (this.key === 'name') this.name = this.str;
        }
      }
      // A real line break or tab inside a string is not valid JSON, but it can only mean one thing.
      else if (ch < ' ') s = ch === '\n' ? '\\n' : ch === '\t' ? '\\t' : ch === '\r' ? '\\r' : `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`;
      if (this.inStr && this.depth === 1) this.str += s;
    } else if (ch === '"') {
      this.inStr = true;
      this.str = '';
    } else if (ch === '{' || ch === '[') {
      if (this.depth === 1 && this.inValue && isArgsKey(this.key)) this.inArgs = this.sawArgs = true;
      this.depth++;
    } else if (ch === '}' || ch === ']') {
      this.depth--;
      closed = this.depth === 0;
    } else if (this.depth === 1) {
      if (ch === ':') this.inValue = true;
      else if (ch === ',') this.inValue = false;
    }
    this.raw += s;
    if (this.inArgs) {
      this.fresh += s;
      if (this.depth === 1) this.inArgs = false;
    }
    return closed;
  }
}

type Token = { type: 'token'; text: string };
type Typing = Extract<StreamChunk, { type: 'tool_typing' }>;
export interface RawCall {
  name: string;
  arguments: string;
}

/**
 * R254: a call the model ended by itself, but without its last brackets, or with loose quotes in the file it wrote (an
 * 11 KB page was thrown away for one missing "}"). Undefined when it is not sure what was meant.
 */
export function mendCall(raw: string): RawCall | undefined {
  const text = raw.replace(/<\/tool_call>[\s\S]*$/, '').trimEnd();
  const read = (t: string): RawCall | undefined => {
    try {
      const o = JSON.parse(t) as { name?: unknown; arguments?: unknown; parameters?: unknown };
      const a = o.arguments ?? o.parameters;
      return typeof o.name === 'string' && a && typeof a === 'object' ? { name: o.name, arguments: JSON.stringify(a) } : undefined;
    } catch {
      return undefined;
    }
  };
  for (const end of ['', '}', '}}']) {
    const c = read(text + end);
    if (c) return c;
  }
  // A file with loose quotes: everything between "content": " and the last quote is the file.
  const m = /^(\s*\{\s*"name"\s*:\s*"(?:write_file|append_file)"\s*,\s*"(?:arguments|parameters)"\s*:\s*\{[\s\S]*?"content"\s*:\s*")([\s\S]*?)("(?:\s*,\s*"(?:project|path|file|name)"\s*:\s*"[^"\n]*")*\s*\}{0,2})$/.exec(text);
  if (!m) return undefined;
  const body = m[2].replace(/\\[\s\S]|["\n\r\t]/g, (c) => (c === '"' ? '\\"' : c === '\n' ? '\\n' : c === '\r' ? '\\r' : c === '\t' ? '\\t' : c));
  return read(`${m[1]}${body}${m[3].replace(/\s*\}*$/, '')}}}`);
}

/**
 * Splits a model's text stream into the visible answer (`token`), the arguments being typed (`tool_typing`) and, once
 * the stream is over, the complete `calls`. Chunks may be cut anywhere.
 */
export class RawToolParser {
  calls: RawCall[] = [];
  /** Why a call cannot be used. Nothing more is read then. */
  broken?: string;
  /** It wrote its calls and now invents their results: stop reading, the calls are complete. */
  finished = false;
  /** A call was started (complete or not). */
  started = false;

  private state: 'text' | 'call' | 'close' = 'text';
  /** Text not decided on yet (it may be the start of a call). */
  private buf = '';
  private closer: 'tag' | 'fence' | 'none' = 'none';
  private json = new CallJson();
  private said = '';
  /** The ordinary code block the text is in: how many backticks opened it. */
  private fence = 0;
  private lineStart = true;
  private prev = '';
  /** Right after a call: white space there is not part of the answer. */
  private afterCall = false;

  constructor(private readonly names: Set<string>) {}

  push(text: string): (Token | Typing)[] {
    const out: (Token | Typing)[] = [];
    this.buf += text;
    while (this.buf && !this.broken && !this.finished) if (!(this.state === 'text' ? this.readText(out) : this.state === 'call' ? this.readCall(out) : this.readClose())) break;
    return out;
  }

  /** The stream ended by itself: the text still held back. An unfinished call makes it `broken`. */
  end(): Token[] {
    if (this.broken || this.finished) return [];
    if (this.state === 'call') {
      const whole = mendCall(this.json.raw);
      if (whole && this.names.has(whole.name)) this.calls.push(whole);
      else this.broken = 'the call was not finished';
      return [];
    }
    const rest = this.state === 'text' && !(this.afterCall && !this.buf.trim()) ? this.buf : '';
    this.buf = '';
    return rest ? [{ type: 'token', text: rest }] : [];
  }

  /** Each reader returns false when it needs more text. */
  private readText(out: (Token | Typing)[]): boolean {
    const b = this.buf;
    let i = 0;
    const say = () => {
      if (!i) return;
      out.push({ type: 'token', text: b.slice(0, i) });
      this.buf = b.slice(i);
    };
    if (this.afterCall) {
      const from = b.search(/\S/);
      if (from < 0) return false;
      const rest = b.slice(from);
      const o = this.opener(rest, true);
      if (o === 'wait') return false;
      if (o === 'result') {
        this.finished = true;
        return false;
      }
      if (o) return this.open(rest, o);
      this.afterCall = false;
      this.lineStart = true;
    }
    while (i < b.length) {
      const ch = b[i];
      if (ch === '<' || ch === '`' || ch === '{') {
        const rest = b.slice(i);
        const o = this.opener(rest, this.lineStart);
        if (o === 'wait') {
          say();
          return false;
        }
        if (o === 'result') {
          say();
          this.finished = true;
          return false;
        }
        if (o) {
          say();
          return this.open(rest, o);
        }
        if (ch === '`') {
          // A run of backticks at once: at the start of a line it opens or closes an ordinary code block.
          const run = /^`+/.exec(rest)![0].length;
          if (run >= 3 && this.lineStart) {
            if (!this.fence) this.fence = run;
            else if (run >= this.fence && /^`+[ \t]*(\r?\n|$)/.test(rest)) this.fence = 0;
          }
          i += run;
          this.lineStart = false;
          this.prev = '`';
          continue;
        }
      }
      if (ch === '\n') this.lineStart = true;
      else if (!isWs(ch)) this.lineStart = false;
      this.prev = ch;
      i++;
    }
    say();
    return false;
  }

  /** Does a call start here? 'wait': cannot tell yet; undefined: no; else how it closes and where its body starts. */
  private opener(rest: string, lineStart: boolean): 'wait' | 'result' | { closer: 'tag' | 'fence' | 'none'; skip: number } | undefined {
    if (rest[0] === '`') {
      const run = /^`+/.exec(rest)![0].length;
      if (run === rest.length) return 'wait';
      if (run < 3 || this.fence) return this.fence && lineStart && run >= this.fence && /^`+[ \t]*\r?$/.test(rest) ? 'wait' : undefined;
      const hard = /^`+[ \t]*tool(?:_call)?(?=[\s{])/.exec(rest);
      if (hard) return { closer: 'fence', skip: hard[0].length };
      if (/^`+[ \t]*(?:t(?:o(?:o(?:l(?:_(?:c(?:a(?:ll?)?)?)?)?)?)?)?)?$/.test(rest)) return 'wait';
      if (!lineStart) return undefined;
      // ```json (or no language): a call only when it is exactly a call of a tool that exists.
      const info = /^`+[ \t]*(?:json)?[ \t]*\r?\n/.exec(rest);
      if (!info) return /^`+[ \t]*(?:j(?:s(?:on?)?)?)?[ \t]*\r?$/.test(rest) ? 'wait' : undefined;
      const looks = this.looksLikeCall(rest.slice(info[0].length));
      return looks === 'yes' ? { closer: 'fence', skip: info[0].length } : looks === 'maybe' ? 'wait' : undefined;
    }
    if (this.fence) return undefined;
    if (rest[0] === '<') {
      if (this.prev === '`') return undefined;
      const tags = ['<tool_call>', ...(lineStart ? ['<function='] : []), ...(this.calls.length ? RESULT_OPENERS : [])];
      const hit = tags.find((t) => rest.startsWith(t));
      if (hit === '<tool_call>') return { closer: 'tag', skip: hit.length };
      // <function=…>: a call in another format. It is not read (its values have no clear end), so native tools take over.
      if (hit === '<function=') return { closer: 'none', skip: 0 };
      if (hit) return 'result';
      return tags.some((t) => t.startsWith(rest)) ? 'wait' : undefined;
    }
    if (rest[0] === '{' && lineStart) {
      const looks = this.looksLikeCall(rest);
      return looks === 'yes' ? { closer: 'none', skip: 0 } : looks === 'maybe' ? 'wait' : undefined;
    }
    return undefined;
  }

  /** `{"name": "<a real tool>", "arguments": {` — or still on its way there. */
  private looksLikeCall(s: string): 'yes' | 'maybe' | 'no' {
    const steps = [['{'], ['"name"'], [':'], [...this.names].map((n) => JSON.stringify(n)), [','], ['"arguments"', '"parameters"'], [':'], ['{']];
    let at = 0;
    for (const words of steps) {
      while (at < s.length && isWs(s[at])) at++;
      const rest = s.slice(at);
      if (!rest) return 'maybe';
      const hit = words.find((w) => rest.startsWith(w));
      if (hit) at += hit.length;
      else return words.some((w) => w.startsWith(rest)) ? 'maybe' : 'no';
    }
    return 'yes';
  }

  private open(rest: string, o: { closer: 'tag' | 'fence' | 'none'; skip: number }): boolean {
    this.started = true;
    this.state = 'call';
    this.closer = o.closer;
    this.buf = rest.slice(o.skip);
    this.newJson();
    return true;
  }

  private newJson() {
    this.json = new CallJson();
    this.said = '';
  }

  private readCall(out: (Token | Typing)[]): boolean {
    const j = this.json;
    const b = this.buf;
    let i = 0;
    let closed = false;
    if (!j.raw) while (i < b.length && isWs(b[i])) i++;
    if (!j.raw && i < b.length && b[i] !== '{') {
      this.broken = 'the call was not a JSON object';
      return false;
    }
    while (i < b.length && !closed) closed = j.feed(b[i++]);
    this.buf = b.slice(i);
    if (j.fresh || j.name !== this.said) {
      out.push({ type: 'tool_typing', index: this.calls.length, ...(j.name && { name: j.name }), ...(j.fresh && { arguments: j.fresh }) });
      j.fresh = '';
      this.said = j.name;
    }
    if (!closed) {
      if (!j.sawArgs && j.raw.length > 4000) this.broken = 'the call has no arguments object';
      return false;
    }
    const call = finishedCall(j.raw);
    if (typeof call === 'string') {
      this.broken = call;
      return false;
    }
    // R344: the very same call again: the model goes round in circles (it wrote one make_music for 12 minutes). One is enough.
    if (this.calls.some((c) => c.name === call.name && c.arguments === call.arguments)) {
      this.finished = true;
      return false;
    }
    this.calls.push(call);
    if (this.closer === 'none') this.toText();
    else this.state = 'close';
    return true;
  }

  private toText() {
    this.state = 'text';
    this.afterCall = true;
    this.lineStart = true;
    this.prev = '';
  }

  /** After a call: its closing mark, or one more call in the same block. Anything else: the call was not what it seemed. */
  private readClose(): boolean {
    this.buf = this.buf.trimStart();
    const b = this.buf;
    if (!b) return false;
    if (b[0] === '{') {
      this.state = 'call';
      this.newJson();
      return true;
    }
    const mark = this.closer === 'tag' ? '</tool_call>' : '```';
    if (b.startsWith(mark)) {
      this.buf = b.slice(mark.length);
      this.toText();
      return true;
    }
    if (!mark.startsWith(b)) this.broken = 'there was more text inside the call after its JSON';
    return false;
  }
}

/** A complete call from its JSON text, or why it is not one. */
function finishedCall(raw: string): RawCall | string {
  const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
  try {
    const o = JSON.parse(raw) as Record<string, unknown>;
    const call = isObj(o.tool_call) ? o.tool_call : isObj(o.function) ? o.function : o;
    if (typeof call.name !== 'string' || !call.name) return 'the call has no tool name';
    let args = call.arguments ?? call.parameters;
    if (typeof args === 'string') args = JSON.parse(args);
    if (!isObj(args)) return 'the call has no arguments object';
    return { name: call.name, arguments: JSON.stringify(args) };
  } catch {
    return 'the call was not valid JSON';
  }
}

/** Ollama's own reader failed on a call it found in the text. */
const OLLAMA_CALL_ERROR = /tool.?call|does not match the expected|invalid character|unexpected end of JSON|XML syntax|unmarshal/i;

type Stream = (req: ChatRequest, signal: AbortSignal) => AsyncIterable<StreamChunk>;

/** Whether this call goes the raw way: the caller asked for it, tools are offered, and the model did not fail at it before. */
export function useRawTools(req: ChatRequest): boolean {
  if (!req.rawTools || !req.tools?.length || req.rawTools.has(req.model)) return false;
  // A step that must call a tool follows one where no call came: native tools from here on.
  if (req.toolChoice === 'required') req.rawTools.add(req.model);
  return req.toolChoice === undefined || req.toolChoice === 'auto';
}

/** One model call in raw tool mode (see the top of this file). */
export async function* rawToolStream(stream: Stream, req: ChatRequest, signal: AbortSignal): AsyncIterable<StreamChunk> {
  const { rawTools, tools = [], toolChoice: _, ...rest } = req;
  const parser = new RawToolParser(new Set(tools.map((t) => t.function.name)));
  /** Calls Ollama read out of the text itself: complete, but held to the end like the others. */
  const own: RawCall[] = [];
  let done: Extract<StreamChunk, { type: 'done' }> | undefined;
  let broken: string | undefined;
  try {
    for await (const c of stream({ ...rest, messages: rawToolMessages(req.messages, tools) }, signal)) {
      if (signal.aborted) return;
      if (c.type === 'token') {
        yield* parser.push(c.text);
        if (parser.broken || parser.finished) break;
      } else if (c.type === 'tool_call') {
        const call = { name: c.name ?? '', arguments: c.arguments ?? '{}' };
        if (own.some((x) => x.name === call.name && x.arguments === call.arguments)) {
          parser.finished = true;
          break;
        }
        own.push(call);
      }
      else if (c.type === 'done') done = c;
      else yield c;
    }
  } catch (e) {
    if (signal.aborted || !OLLAMA_CALL_ERROR.test((e as Error).message)) throw e;
    broken = 'Ollama could not read the call';
  }
  // Stopped: whatever was typed never runs.
  if (signal.aborted) return;
  const called = parser.started || own.length > 0;
  if (!broken && !parser.broken && called && done?.stopped === 'length') {
    // Cut off at the token limit: nothing runs. The agent asks for smaller pieces (the same error as a cut native call).
    yield { ...done, stopped: undefined };
    throw new Error('The tool call arguments were cut off: the answer reached its token limit');
  }
  if (!broken && !parser.finished) {
    if (done) yield* parser.end();
    else if (called) parser.broken ??= 'the answer broke off';
  }
  broken ??= parser.broken;
  if (broken) {
    rawTools?.add(req.model);
    yield { type: 'tool_retry' };
    yield { type: 'note', text: `The tool call came out broken (${broken}) — asking this step again in the standard way…` };
    const { rawTools: _raw, ...native } = req;
    yield* stream(native, signal);
    return;
  }
  let index = 0;
  for (const c of [...parser.calls, ...own]) yield { type: 'tool_call', index: index++, id: `call_${Math.random().toString(36).slice(2, 12)}`, ...c };
  if (done) yield done;
}
