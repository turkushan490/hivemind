// R164: live text of a running turn (the `live` chat event), joined and capped the same way on the server (what a page
// that attaches again gets, and what is stored) and in the browser (what it keeps while it watches).
import { sameLive, type LiveEvent } from './chat.js';

/** Newest live text kept per stream while a turn runs (server and browser) and when it is stored with the answer. */
export const LIVE_KEEP_RUNNING = 60_000;
export const LIVE_KEEP_STORED = 16_000;

/**
 * Puts live deltas into an event list joined: a delta that goes on from the stream's last live event (same kind, step,
 * tool and file) is added to it; else a new event is pushed. Per stream only the newest `cap` characters stay: older
 * text is cut from the front (at a line break when one is near) and the stream's first kept event gets `cut: true`.
 * The events it pushes are its own copies (it changes them later).
 */
export class LiveJoin<E extends { type: string } = { type: string }> {
  private byStream = new Map<string, { evs: LiveEvent[]; size: number }>();
  constructor(
    private list: E[],
    private cap: number,
  ) {}

  add(ev: LiveEvent): void {
    if (!ev.text) return;
    let s = this.byStream.get(ev.stream);
    if (!s) this.byStream.set(ev.stream, (s = { evs: [], size: 0 }));
    const last = s.evs[s.evs.length - 1];
    if (last && sameLive(last, ev)) {
      last.text += ev.text;
      if (ev.at !== undefined) last.endedAt = ev.at;
    } else {
      // (A `cut` already on it stays: a page that attaches again gets the kept part of a stream that was cut.)
      const copy: LiveEvent = { ...ev };
      this.list.push(copy as unknown as E);
      s.evs.push(copy);
    }
    s.size += ev.text.length;
    if (s.size <= this.cap) return;
    while (s.size > this.cap && s.evs.length) {
      const first = s.evs[0];
      const over = s.size - this.cap;
      if (first.text.length <= over && s.evs.length > 1) {
        const at = this.list.lastIndexOf(first as unknown as E);
        if (at >= 0) this.list.splice(at, 1);
        s.evs.shift();
        s.size -= first.text.length;
        continue;
      }
      let from = Math.min(over, first.text.length);
      const nl = first.text.indexOf('\n', from);
      if (nl >= 0 && nl - from < 200) from = nl + 1;
      s.size -= from;
      first.text = first.text.slice(from);
    }
    if (s.evs[0]) s.evs[0].cut = true;
  }
}

/** A stream's name for people: main → "Main", job2 → "Job 2", helper1 → "Helper 1", job1.helper2 → "Job 1 · Helper 2". */
export function liveStreamName(stream: string): string {
  return stream
    .split('.')
    .map((p) => (p === 'main' ? 'Main' : p.replace(/^job(\d+)$/, 'Job $1').replace(/^helper(\d+)$/, 'Helper $1')))
    .join(' · ');
}
