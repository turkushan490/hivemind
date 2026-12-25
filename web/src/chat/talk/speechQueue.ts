// R184: reading answers aloud piece by piece, so the sound starts within a couple of seconds even for a long answer.
// One queue for the whole page (one voice at a time): the 🔊 button, "read answers aloud" while they are written,
// the agent's read_aloud tool and conversation mode all go through it. Pieces are cut by the same SentenceCutter the
// server's live speech uses. No browser objects here: the page passes how to fetch and play a piece (tests use fakes).
import { SentenceCutter } from '@hivemind/shared';

/** A piece that is playing: resolves when it is over; stop() ends it. */
export interface PieceSound {
  done: Promise<unknown>;
  stop: () => void;
}

export interface SpeechDeps {
  /**
   * Gets a piece ready (fetches its audio) and returns how to start it; null = nothing to play (skipped). Called for
   * the next piece while the one before still plays, so there is no gap.
   */
  prepare: (text: string, voice: string | undefined, signal: AbortSignal) => Promise<(() => Promise<PieceSound>) | null>;
  /** Plain words from a markdown piece (code, tables and links left out); '' = nothing to say. */
  clean: (piece: string) => string;
  /** A piece failed (reported once per run). */
  onError?: (err: Error) => void;
}

export type SpeechState = 'idle' | 'speaking';

interface Item {
  text: string;
  ready?: Promise<(() => Promise<PieceSound>) | null>;
}

export class SpeechQueue {
  private items: Item[] = [];
  private cutter = new SentenceCutter();
  private key: string | undefined;
  /** The answer text of `key` already taken in (a reconnect sends the same text again: only what is new is read). */
  private seen = '';
  /** The rest of this turn is not read (Stop or talking through it). */
  private silenced = false;
  private ended = false;
  private running = false;
  private playing: PieceSound | null = null;
  private abort = new AbortController();
  private listeners = new Set<(s: SpeechState) => void>();
  private onDone: (() => void) | undefined;
  private failedOnce = false;
  voice: string | undefined;

  constructor(private deps: SpeechDeps) {}

  get state(): SpeechState {
    return this.running || this.items.length ? 'speaking' : 'idle';
  }

  subscribe(fn: (s: SpeechState) => void): () => void {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }

  /**
   * The whole answer text of turn `key` so far (streamed). Only the part not taken in before is read: a reconnect or a
   * live join that sends the same text again never reads it twice. Text that changed (the answer was written again)
   * starts over.
   */
  feed(key: string, full: string) {
    if (key !== this.key) this.follow(key);
    if (!full.startsWith(this.seen)) {
      // Rewritten (a redo): what is queued is dropped, the new text is read from its start.
      this.items = [];
      this.cutter = new SentenceCutter();
      this.seen = '';
    }
    const delta = full.slice(this.seen.length);
    this.seen = full;
    if (!delta || this.silenced || this.ended) return;
    for (const piece of this.cutter.push(delta)) this.enqueue(piece);
  }

  /** Take in the text of turn `key` without reading it (joining an answer half way: only what comes next is read). */
  skip(key: string, full: string) {
    if (key !== this.key) this.follow(key);
    if (full.startsWith(this.seen)) this.seen = full;
  }

  /** Whether turn `key` is the one this queue follows (fed or skipped before). */
  knows(key: string) {
    return this.key === key;
  }

  /** The answer of turn `key` is complete: the rest is read too. */
  end(key: string) {
    if (key !== this.key || this.ended) return;
    this.ended = true;
    if (this.silenced) return;
    for (const piece of this.cutter.flush()) this.enqueue(piece);
  }

  /** Reads a whole text now (stops what was being read). onDone: when it is over or stopped. */
  say(text: string, onDone?: () => void) {
    // What was read before is over now: its onDone runs (its 🔊 button shows "Read aloud" again).
    const before = this.onDone;
    this.onDone = undefined;
    this.stop();
    before?.();
    this.key = undefined;
    this.silenced = false;
    this.ended = true;
    this.onDone = onDone;
    const c = new SentenceCutter();
    for (const p of [...c.push(text), ...c.flush()]) this.enqueue(p);
    if (!this.items.length && !this.running) this.finish();
  }

  /** Stops at once; the rest of the turn it follows is not read either. */
  stop() {
    this.silenced = true;
    this.items = [];
    this.abort.abort();
    this.abort = new AbortController();
    const p = this.playing;
    this.playing = null;
    p?.stop();
    if (!this.running) this.finish();
  }

  private follow(key: string) {
    const d = this.onDone;
    this.onDone = undefined;
    this.items = [];
    this.abort.abort();
    this.abort = new AbortController();
    this.playing?.stop();
    this.playing = null;
    this.key = key;
    this.seen = '';
    this.cutter = new SentenceCutter();
    this.silenced = false;
    this.ended = false;
    this.failedOnce = false;
    d?.();
  }

  private enqueue(piece: string) {
    const text = this.deps.clean(piece);
    if (!/[\p{L}\p{N}]/u.test(text)) return;
    this.items.push({ text });
    // The first piece (and the one after the one playing) is fetched straight away.
    this.prefetch();
    if (!this.running) void this.pump();
  }

  private prefetch() {
    const signal = this.abort.signal;
    for (const it of this.items.slice(0, 2)) {
      if (!it.ready) it.ready = this.deps.prepare(it.text, this.voice, signal).catch((e: Error) => this.fail(e, signal));
    }
  }

  private fail(e: Error, signal: AbortSignal): null {
    if (!signal.aborted && !this.failedOnce) {
      this.failedOnce = true;
      this.deps.onError?.(e);
    }
    return null;
  }

  private async pump() {
    if (this.running) return;
    this.running = true;
    this.emit();
    try {
      while (this.items.length) {
        const signal = this.abort.signal;
        const it = this.items[0];
        if (!it.ready) this.prefetch();
        const start = await it.ready!;
        // Stopped (or another turn began) while it was fetched: the queue is empty or new now.
        if (signal.aborted || this.items[0] !== it) continue;
        this.items.shift();
        this.prefetch();
        if (!start) continue;
        let sound: PieceSound;
        try {
          sound = await start();
        } catch (e) {
          this.fail(e as Error, signal);
          continue;
        }
        if (signal.aborted) {
          sound.stop();
          continue;
        }
        this.playing = sound;
        await sound.done;
        if (this.playing === sound) this.playing = null;
      }
    } finally {
      this.running = false;
      this.finish();
    }
  }

  private finish() {
    const d = this.onDone;
    this.onDone = undefined;
    d?.();
    this.emit();
  }

  private emit() {
    const s = this.state;
    for (const l of this.listeners) l(s);
  }
}
