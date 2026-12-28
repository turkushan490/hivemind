// R164: the live view — what each part of a turn types right now (a tool call's code as it streams, each job's and
// helper's text and thinking), so the user can follow the AI. Pure helpers, easy to test:
// - ArgsDecoder: a tool call's JSON arguments, decoded while they stream (real line breaks, escapes split over chunks).
// - LiveBatch: at most about 5 events a second per stream (deltas of the same stream+kind+file joined in between).
// - LiveJoin: joins consecutive deltas into the event list a page reads back, and keeps the newest N chars per stream.
import { sameLive, type LiveEvent } from '@hivemind/shared';

/** Argument fields that hold a file path: shown as the file name, never as code. */
const PATH_KEYS = new Set(['path', 'file', 'filename', 'file_path', 'filepath', 'target']);
/** Argument fields that are the code/text itself: shown as they are (other string fields get "key: " in front). */
const CODE_KEYS = new Set([
  'content', 'code', 'text', 'patch', 'diff', 'html', 'css', 'js', 'script', 'source', 'body', 'new_text', 'old_text',
  'new_string', 'old_string', 'new', 'old', 'replace', 'replacement', 'find', 'search', 'data', 'markdown', 'svg', 'python',
  'command', 'prompt',
]);

type Frame = { kind: 'obj'; expectKey: boolean } | { kind: 'arr' };

/**
 * Decodes a tool call's JSON arguments progressively: push(chunk) returns the decoded string text that arrived (code
 * fields as they are, other fields as "key: value" lines) and the file the call writes once its path is known.
 * An escape cut in two by a chunk (`\` | `n`, `\u00` | `e9`) waits for its next chunk.
 */
export class ArgsDecoder {
  file?: string;
  private stack: Frame[] = [];
  private inString = false;
  private stringIsKey = false;
  private key = '';
  private keyBuf = '';
  private pathBuf = '';
  private esc = '';
  private lastEmittedKey: string | undefined;
  private emitted = false;
  /** The key the string being read belongs to (an array's strings belong to the array's key). */
  private valueKey = '';

  push(chunk: string): { text: string; file?: string } {
    let out = '';
    const emit = (s: string) => {
      if (!s) return;
      const k = this.valueKey;
      if (PATH_KEYS.has(k)) return void (this.pathBuf += s);
      if (k !== this.lastEmittedKey) {
        if (this.emitted && !out.endsWith('\n')) out += '\n';
        if (!CODE_KEYS.has(k) && k) out += `${k}: `;
        this.lastEmittedKey = k;
      }
      out += s;
      this.emitted = true;
    };
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i];
      if (this.inString) {
        if (this.esc) {
          this.esc += ch;
          const decoded = decodeEscape(this.esc);
          if (decoded === undefined) continue; // \uXXXX not complete yet
          this.esc = '';
          if (this.stringIsKey) this.keyBuf += decoded;
          else emit(decoded);
          continue;
        }
        if (ch === '\\') {
          this.esc = '\\';
          continue;
        }
        if (ch === '"') {
          this.inString = false;
          if (this.stringIsKey) this.key = this.keyBuf;
          else if (PATH_KEYS.has(this.valueKey) && this.pathBuf) this.file = this.pathBuf.slice(0, 200);
          continue;
        }
        // A run of plain characters at once (fast path for big code).
        let j = i;
        while (j < chunk.length && chunk[j] !== '"' && chunk[j] !== '\\') j++;
        const run = chunk.slice(i, j);
        if (this.stringIsKey) this.keyBuf += run;
        else emit(run);
        i = j - 1;
        continue;
      }
      const top = this.stack[this.stack.length - 1];
      if (ch === '"') {
        this.inString = true;
        this.stringIsKey = top?.kind === 'obj' && top.expectKey;
        if (this.stringIsKey) this.keyBuf = '';
        else {
          if (top?.kind === 'obj') this.valueKey = this.key;
          if (PATH_KEYS.has(this.valueKey)) this.pathBuf = '';
        }
      } else if (ch === '{') {
        this.stack.push({ kind: 'obj', expectKey: true });
      } else if (ch === '[') {
        // Strings in the array belong to the key that holds it.
        if (top?.kind === 'obj') this.valueKey = this.key;
        this.stack.push({ kind: 'arr' });
      } else if (ch === '}' || ch === ']') {
        this.stack.pop();
      } else if (ch === ':') {
        if (top?.kind === 'obj') top.expectKey = false;
      } else if (ch === ',') {
        if (top?.kind === 'obj') top.expectKey = true;
      }
    }
    return { text: out, ...(this.file && { file: this.file }) };
  }
}

/** One JSON escape (with its backslash), or undefined when a \u escape is not complete yet. */
function decodeEscape(e: string): string | undefined {
  const c = e[1];
  if (c === 'u') {
    if (e.length < 6) return undefined;
    const n = parseInt(e.slice(2, 6), 16);
    return Number.isNaN(n) ? e : String.fromCharCode(n);
  }
  switch (c) {
    case 'n':
      return '\n';
    case 't':
      return '\t';
    case 'r':
      return '\r';
    case 'b':
      return '\b';
    case 'f':
      return '\f';
    default:
      return c; // \" \\ \/
  }
}

export type LiveDelta = Omit<LiveEvent, 'type'>;

/**
 * At most one event per stream every `gapMs` (200 ms = 5 a second): deltas in between are joined. A delta of another
 * kind/file in the same stream sends what was waiting first. due() sends what waited long enough (call it on a tick),
 * flush() sends everything (end of a step / of the turn).
 */
export class LiveBatch {
  private pend = new Map<string, LiveEvent>();
  private last = new Map<string, number>();
  constructor(
    private gapMs = 200,
    private now: () => number = Date.now,
  ) {}

  push(d: LiveDelta): LiveEvent[] {
    if (!d.text) return [];
    const out: LiveEvent[] = [];
    const ev: LiveEvent = { type: 'live', ...d };
    const p = this.pend.get(d.stream);
    if (p && !sameLive(p, ev)) {
      out.push(p);
      this.pend.delete(d.stream);
    }
    const cur = this.pend.get(d.stream);
    if (cur) cur.text += d.text;
    else this.pend.set(d.stream, ev);
    if (this.now() - (this.last.get(d.stream) ?? 0) >= this.gapMs) out.push(...this.take(d.stream));
    return out;
  }

  due(): LiveEvent[] {
    const t = this.now();
    return [...this.pend.keys()].filter((s) => t - (this.last.get(s) ?? 0) >= this.gapMs).flatMap((s) => this.take(s));
  }

  flush(stream?: string): LiveEvent[] {
    return [...this.pend.keys()].filter((s) => stream === undefined || s === stream).flatMap((s) => this.take(s));
  }

  private take(stream: string): LiveEvent[] {
    const p = this.pend.get(stream);
    this.pend.delete(stream);
    this.last.set(stream, this.now());
    return p ? [p] : [];
  }
}

export { LiveJoin, LIVE_KEEP_RUNNING, LIVE_KEEP_STORED } from '@hivemind/shared';

type WithEvents = { events?: { type: string }[]; meta?: { versions?: { messages?: WithEvents[] }[] } & Record<string, unknown> };

/** A stored message without its live text (also in its earlier versions): for a share, never the live view. */
export function withoutLiveText<M extends WithEvents>(m: M): M {
  const versions = m.meta?.versions;
  return {
    ...m,
    ...(m.events && { events: m.events.filter((e) => e.type !== 'live' && e.type !== 'web') }),
    ...(versions && { meta: { ...m.meta, versions: versions.map((v) => ({ ...v, ...(v.messages && { messages: v.messages.map(withoutLiveText) }) })) } }),
  };
}

/**
 * What a tool call was asked, in plain words, for a step that is still running: "path: index.html · query: red fox".
 * Long text (a file's content) is said as its size, never copied whole.
 */
export function askedLine(args: Record<string, unknown>, max = 400): string {
  const say = (v: unknown): string => {
    if (typeof v === 'string') {
      const lines = v.split('\n').length;
      return v.length > 160 ? `${lines > 1 ? `${lines} lines` : `${v.length.toLocaleString('en')} characters`} (“${v.slice(0, 60).replace(/\s+/g, ' ').trim()}…”)` : v;
    }
    if (typeof v === 'number' || typeof v === 'boolean') return String(v);
    if (Array.isArray(v)) return v.length <= 4 && v.every((x) => typeof x !== 'object') ? v.map(say).join(', ') : `${v.length} items`;
    if (v && typeof v === 'object') return `{${Object.keys(v).slice(0, 5).join(', ')}}`;
    return '';
  };
  const parts = Object.entries(args)
    .map(([k, v]) => [k, say(v)] as const)
    .filter(([, v]) => v !== '')
    .map(([k, v]) => `${k.replace(/_/g, ' ')}: ${v}`);
  const line = parts.join(' · ');
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
