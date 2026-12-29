// R306: what the Model test is doing this second, per lane: waiting, loading, reading, thinking, writing, building or
// checking, with the tokens so far and the last lines. In memory only (the page asks every second); the run itself is
// saved by modelBench.ts.

export type Doing = 'waiting' | 'loading' | 'reading' | 'thinking' | 'writing' | 'building' | 'checking';
/** What the stream of one call tells. */
export type LiveEvent = { type: 'call'; limitMs: number } | { type: 'loading' | 'warm' | 'other' } | { type: 'token' | 'thinking' | 'tool'; text: string };
export interface Question {
  bench: string;
  level?: string;
  asked?: string;
  nr: number;
  of: number;
}
export interface LiveView {
  gpuName?: string;
  model: string;
  sizeBytes?: number;
  /** The card (or CPU) it is on, once known. */
  card?: string;
  doing: Doing;
  /** Why it waits. */
  note?: string;
  doingMs: number;
  question?: Question & { ms: number };
  /** The time one answer may take. */
  limitMs?: number;
  /** Tokens of this answer so far (thinking included), an estimate: 4 characters each. */
  tokens: number;
  tps?: number;
  /** The last lines it wrote. */
  tail: string;
  /** How long ago anything was heard of it. */
  quietMs: number;
}

const TAIL = 600;
const TAIL_LINES = 5;

export class Live {
  card?: string;
  private doing: Doing = 'waiting';
  private note?: string;
  private doingAt: number;
  private signAt: number;
  private q?: Question & { at: number };
  private limitMs?: number;
  private chars = 0;
  private firstAt = 0;
  private text = '';

  constructor(
    readonly model: string,
    private o: { gpuName?: string; sizeBytes?: number } = {},
    private now: () => number = Date.now,
  ) {
    this.doingAt = this.signAt = now();
  }

  set(doing: Doing, note?: string) {
    this.signAt = this.now();
    if (doing !== this.doing) this.doingAt = this.signAt;
    this.doing = doing;
    this.note = note;
  }
  question(q: Question) {
    // The second try of one question keeps its clock.
    if (this.q?.nr === q.nr && this.q.bench === q.bench) return;
    this.q = { ...q, at: this.now() };
    this.clear();
    // Blender draws the model of a 3D checking question before it is asked.
    this.set(q.bench === 'check3d' ? 'building' : 'reading');
  }
  private clear() {
    this.chars = this.firstAt = 0;
    this.text = '';
    this.limitMs = undefined;
  }
  on(e: LiveEvent) {
    if (e.type === 'call') {
      this.clear();
      this.limitMs = e.limitMs;
      this.set('waiting', 'its turn on the GPU');
    } else if (e.type === 'loading') this.set('loading');
    else if (e.type === 'warm') this.set('reading');
    else if (e.type === 'other') this.signAt = this.now();
    else if ('text' in e) {
      const doing = e.type === 'thinking' ? 'thinking' : 'writing';
      if (doing !== this.doing) this.text = '';
      this.set(doing);
      this.firstAt ||= this.now();
      this.chars += e.text.length;
      this.text = (this.text + e.text).slice(-TAIL);
    }
  }
  /** The answer is in: the code is run, or Blender builds what it wrote. */
  answered() {
    this.set(this.q?.bench === 'build3d' ? 'building' : 'checking');
  }
  view(): LiveView {
    const t = this.now();
    const tokens = Math.round(this.chars / 4);
    const genMs = this.firstAt ? this.signAt - this.firstAt : 0;
    const { at, ...q } = this.q ?? { at: 0 };
    return {
      ...(this.o.gpuName && { gpuName: this.o.gpuName }),
      model: this.model,
      ...(this.o.sizeBytes && { sizeBytes: this.o.sizeBytes }),
      ...(this.card && { card: this.card }),
      doing: this.doing,
      ...(this.note && { note: this.note }),
      doingMs: t - this.doingAt,
      ...(this.q && { question: { ...(q as Question), ms: t - at } }),
      ...(this.limitMs && { limitMs: this.limitMs }),
      tokens,
      ...((this.doing === 'thinking' || this.doing === 'writing') && genMs > 1000 && { tps: Math.round((tokens / genMs) * 10_000) / 10 }),
      tail: this.text.split('\n').slice(-TAIL_LINES).join('\n'),
      quietMs: t - this.signAt,
    };
  }
}
