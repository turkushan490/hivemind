import { speaking } from './speaking.js';
import { speak, speakable, TtsNotConfigured } from './voice.js';

/**
 * V2: speech while the answer is still being written. A streamed /v1/chat/completions with `hivemind_speak: {voice}`
 * gets SSE events next to the text: {type:"audio", seq, text, format, mime, audio_base64} per sentence, in order, as
 * soon as each is spoken. The text is never held back for the audio; a sentence that fails sends {type:"audio_error"}
 * and the rest goes on; when the client leaves, nothing more is spoken. It uses speak() (Settings → Voice), so every
 * voice engine works: Piper, Kokoro, cloned voices, a speech server.
 */

export interface SpeakRequest {
  /** A voice id ("piper:jarvis", "bm_george", "clone:jarvis") or a Voices-for-apps name ("jarvis"); "" = the default. */
  voice: string;
  format: 'wav' | 'mp3';
  speed?: number;
}

/** hivemind_speak from a request body: undefined when not asked for; throws a readable error on a bad value. */
export function speakRequestOf(raw: unknown): SpeakRequest | undefined {
  if (raw === undefined || raw === null || raw === false) return undefined;
  if (raw === true) return { voice: '', format: 'wav' };
  if (typeof raw === 'string') return { voice: raw.trim().slice(0, 100), format: 'wav' };
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('"hivemind_speak" must be {"voice": "<voice>"}');
  const r = raw as { voice?: unknown; format?: unknown; speed?: unknown };
  if (r.voice !== undefined && typeof r.voice !== 'string') throw new Error('"hivemind_speak.voice" must be a string');
  if (r.format !== undefined && r.format !== 'wav' && r.format !== 'mp3') throw new Error('"hivemind_speak.format" must be "wav" or "mp3"');
  const speed = typeof r.speed === 'number' && Number.isFinite(r.speed) ? Math.min(4, Math.max(0.25, r.speed)) : undefined;
  return { voice: String(r.voice ?? '').trim().slice(0, 100), format: r.format === 'mp3' ? 'mp3' : 'wav', ...(speed !== undefined && { speed }) };
}

/** Words that end with a dot but don't end a sentence. */
const ABBREV = /(?:^|[\s(])(?:mr|mrs|ms|dr|st|sr|jr|vs|etc|e\.g|i\.e|no|fig|approx|inc|ltd|co|mt|prof)\.$/i;

/**
 * Cuts streamed text into pieces to speak: whole sentences (or lines), a shorter first piece when the first sentence
 * is long (so the first audio comes quickly), never inside a code block, never after "Mr." or "3.".
 */
export class SentenceCutter {
  private buf = '';
  private first = true;
  /** A short sentence waits to be spoken with the next one ("Okay. Here it is."): fewer, more natural pieces. */
  private short = '';

  push(text: string): string[] {
    this.buf += text;
    const out: string[] = [];
    for (;;) {
      const at = this.cut();
      if (at <= 0) break;
      this.emit(this.buf.slice(0, at), out);
      this.buf = this.buf.slice(at);
    }
    return out;
  }

  /** The rest at the end of the answer. */
  flush(): string[] {
    const out: string[] = [];
    if (this.buf.trim()) this.emit(this.buf, out, true);
    else if (this.short.trim()) out.push(this.short);
    this.buf = '';
    this.short = '';
    return out;
  }

  private emit(piece: string, out: string[], last = false) {
    const text = `${this.short}${piece}`;
    // Not the first piece, short, and not the end of a line: keep it for the next one.
    if (!last && !this.first && text.trim().length < 25 && !/\n\s*$/.test(piece)) {
      this.short = text;
      return;
    }
    this.short = '';
    this.first = false;
    if (text.trim()) out.push(text);
  }

  /** Where the next piece ends (an index into buf), or 0 when it needs more text. */
  private cut(): number {
    const b = this.buf;
    let fence = false;
    for (let i = 0; i < b.length; i++) {
      if (b.startsWith('```', i)) {
        fence = !fence;
        i += 2;
        // A closed code block ends a piece (it is said as "(code)").
        if (!fence) return i + 1;
        continue;
      }
      if (fence) continue;
      const c = b[i];
      if (c === '\n') {
        if (b.slice(0, i).trim()) return i + 1;
        continue;
      }
      if (c !== '.' && c !== '!' && c !== '?' && c !== '…') continue;
      // Closing quotes and brackets stay with their sentence.
      let j = i + 1;
      while (j < b.length && /["'”’)\]*_]/.test(b[j])) j++;
      if (j >= b.length) return 0; // maybe "3.5" or "..." still coming
      if (!/\s/.test(b[j])) continue;
      if (c === '.') {
        if (ABBREV.test(b.slice(Math.max(0, i - 8), i + 1))) continue;
        // "1. First" at the start of a line is a list number; "J. R. R." are initials.
        const line = b.slice(b.lastIndexOf('\n', i) + 1, i);
        if (/^\s*\d{1,3}$/.test(line) || /(?:^|\s)\p{Lu}$/u.test(line)) continue;
      }
      return j;
    }
    if (fence) return 0;
    // No sentence end yet: a long first sentence is cut at a comma (or a space), later ones only when very long.
    if (b.length < (this.first ? 100 : 400)) return 0;
    const window = b.slice(0, this.first ? 160 : 450);
    const clause = Math.max(window.lastIndexOf(', '), window.lastIndexOf('; '), window.lastIndexOf(': '), window.lastIndexOf(' – '), window.lastIndexOf(' — '));
    if (clause >= 30) return clause + 2;
    if (b.length < (this.first ? 180 : 500)) return 0;
    const space = window.lastIndexOf(' ');
    return space > 20 ? space + 1 : 0;
  }
}

export type SpeakFn = (text: string, signal: AbortSignal) => Promise<{ audio: Buffer; type: string; note?: string }>;

/** The audio of one answer: speaks the pieces one after another and writes each event as an SSE line. */
export class LiveSpeech {
  private cutter = new SentenceCutter();
  private queue: { seq: number; text: string; say?: boolean }[] = [];
  private seq = 0;
  private running = false;
  private stopped = false;
  private fatal = false;
  private idle: (() => void)[] = [];
  private abort = new AbortController();
  spoken = 0;
  failed = 0;

  constructor(
    private o: {
      /** Writes one raw SSE chunk ("data: …\n\n" or a ": comment\n\n"). */
      write: (chunk: string) => void;
      speak: SpeakFn;
    },
  ) {}

  /** Text that was just sent to the client. */
  push(text: string) {
    if (this.stopped || !text) return;
    for (const piece of this.cutter.push(text)) this.enqueue(piece);
  }

  /** A sayNow line ("One moment…"): spoken on its own, before what follows. */
  say(text: string) {
    if (this.stopped) return;
    this.enqueue(text, true);
  }

  /** The client left: stop at once (what is being spoken now is thrown away). */
  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.queue = [];
    this.abort.abort();
    for (const w of this.idle.splice(0)) w();
  }

  /**
   * The answer is complete: speak the rest, wait until every piece is sent (at most maxMs), then a closing
   * {type:"audio_done"}. Keeps the connection alive with comments meanwhile.
   */
  async end(maxMs = 10 * 60_000): Promise<void> {
    if (this.stopped) return;
    for (const piece of this.cutter.flush()) this.enqueue(piece);
    if (this.running || this.queue.length) {
      const ping = setInterval(() => !this.stopped && this.o.write(': speaking\n\n'), 10_000);
      let timer: NodeJS.Timeout | undefined;
      await new Promise<void>((resolve) => {
        this.idle.push(resolve);
        timer = setTimeout(resolve, maxMs);
      });
      clearInterval(ping);
      if (timer) clearTimeout(timer);
    }
    if (this.stopped) return;
    const left = this.queue.length + (this.running ? 1 : 0);
    this.send({ type: 'audio_done', count: this.spoken, failed: this.failed + left, ...(left && { timedOut: true }) });
    this.stop();
  }

  private send(ev: Record<string, unknown>) {
    if (!this.stopped) this.o.write(`data: ${JSON.stringify(ev)}\n\n`);
  }

  private enqueue(raw: string, say = false) {
    const text = speakable(raw).replace(/\s+/g, ' ').trim().slice(0, 4000);
    if (!/[\p{L}\p{N}]/u.test(text)) return;
    this.queue.push({ seq: this.seq++, text, ...(say && { say: true }) });
    void this.pump();
  }

  private async pump() {
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.length && !this.stopped) {
        const item = this.queue.shift()!;
        if (this.fatal) {
          this.failed++;
          continue;
        }
        const t0 = Date.now();
        try {
          const out = await this.o.speak(item.text, this.abort.signal);
          if (this.stopped) break;
          this.spoken++;
          const format = /mpeg|mp3/.test(out.type) ? 'mp3' : 'wav';
          this.send({ type: 'audio', seq: item.seq, text: item.text, ...(item.say && { say: true }), format, mime: out.type, ms: Date.now() - t0, ...(out.note && { note: out.note }), audio_base64: out.audio.toString('base64') });
        } catch (err) {
          if (this.stopped) break;
          this.failed++;
          // Not set up at all: every later sentence would fail the same way, so say it once and stop trying.
          const notSetUp = err instanceof TtsNotConfigured;
          if (notSetUp) this.fatal = true;
          this.send({ type: 'audio_error', seq: item.seq, text: item.text, error: (err as Error).message.slice(0, 300), ...(notSetUp && { code: (err as TtsNotConfigured).code }) });
        }
      }
    } finally {
      this.running = false;
      for (const w of this.idle.splice(0)) w();
    }
  }
}

/**
 * The live speech of one streamed /v1 answer, or undefined when the request did not ask for it. Stops by itself when
 * the client leaves (the response closes).
 */
export function liveSpeechFor(
  res: { write: (chunk: string) => unknown; once: (ev: 'close', fn: () => void) => unknown; destroyed?: boolean; writableEnded?: boolean },
  req: SpeakRequest | undefined,
  userId: string,
  speakFn?: SpeakFn,
): LiveSpeech | undefined {
  if (!req) return undefined;
  const speech = new LiveSpeech({
    write: (chunk) => {
      if (!res.destroyed && !res.writableEnded) res.write(chunk);
    },
    speak:
      speakFn ??
      ((text, signal) =>
        speaking(userId, () => speak(text, userId, { ...(req.voice && { voice: req.voice }), format: req.format, ...(req.speed !== undefined && { speed: req.speed }), app: true, signal }))),
  });
  res.once('close', () => speech.stop());
  return speech;
}
