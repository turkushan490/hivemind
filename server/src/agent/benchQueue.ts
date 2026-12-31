// R307/R308: one queue for all graphics cards. Every card works by itself: a model is tested on the fastest card that
// holds it; one that fits on no card goes to the largest one with the rest on the CPU, and the other cards go on.
// Pure rules only: modelBench.ts brings the facts and runs the lanes.

export interface Card {
  /** The router's route (GPU UUID). */
  uuid: string;
  label: string;
  bytes: number;
}
/** card = fits on one card; part = partly (or fully) on the CPU; all = it chooses its own cards, so it runs alone. */
export type Kind = 'card' | 'part' | 'all';
export interface Place {
  kind: Kind;
  /** The route its calls are pinned to; none = the server decides. */
  route?: string;
}
export interface Size {
  /** Weights plus the test's context, or what it really took; undefined = not known. */
  bytes?: number;
  /** Not on the router with the cards: a CPU server, Colibri (streams from RAM, can be kept to one card), or a server that chooses for itself. */
  other?: 'cpu' | 'colibri' | 'gpu';
}
/** Tokens a second on one card, from the short speed test. No `at` = measured before R308 (writing only). */
export interface Speed {
  tps: number;
  /** Reading, and the length of the text it was measured with. */
  read?: number;
  readTokens?: number;
  at?: string;
}

/** Working memory next to the weights and the context. */
const SPARE = 0.5 * 1024 ** 3;
export const fits = (c: Card, s: Size) => !s.other && s.bytes !== undefined && s.bytes + SPARE <= c.bytes;
/** The card that tests a model: the first (fastest) that holds it, else the largest. */
export function homeOf(cards: Card[], s: Size): number {
  const k = cards.findIndex((c) => fits(c, s));
  return k >= 0 ? k : cards.reduce((a, c, i) => (c.bytes > cards[a].bytes ? i : a), 0);
}
export const placeAt = (c: Card, s: Size): Place => (fits(c, s) ? { kind: 'card', route: c.uuid } : { kind: 'part', ...(s.other !== 'cpu' && { route: c.uuid }) });

export const FINISHED = 'finished, free for your chats';
export interface QueueNow {
  /** The fastest first. */
  cards: Card[];
  size(model: string): Size;
  /** What runs on the other cards. */
  running: Map<number, Kind>;
}
/** The next model for card `i` from the list, in its order; or why there is none. */
export function pickNext(i: number, waiting: string[], q: QueueNow): { model: string; place: Place } | { why: string } {
  if ([...q.running.values()].includes('all')) return { why: 'the model tested now uses all cards' };
  const homes = waiting.map((m) => (q.size(m).other === 'gpu' ? -1 : homeOf(q.cards, q.size(m))));
  const at = homes.indexOf(i);
  if (at >= 0) return { model: waiting[at], place: placeAt(q.cards[i], q.size(waiting[at])) };
  // What chooses its own cards comes last: only when no card has a model of its own left.
  if (waiting.length && homes.every((h) => h < 0) && !q.running.size) return { model: waiting[0], place: { kind: 'all' } };
  if (homes.some((h) => h >= 0 && h < i) || [...q.running.keys()].some((k) => k < i)) return { why: 'waits for the long texts and speed tests of the faster card' };
  return { why: FINISHED };
}

/** How long this many tokens take at these speeds (seconds). */
export const secondsFor = (t: { read: number; write: number }, s: Pick<Speed, 'tps' | 'read'>) => t.write / s.tps + (s.read ? t.read / s.read : 0);
/** The fastest card first, by the time an average answer takes. A card without a speed keeps the router's order for all. */
export function orderCards<T extends { uuid: string }>(cards: T[], speeds: Record<string, Speed[]>): T[] {
  // Reading counts only when it is known everywhere, or a card that does not tell it would look faster.
  const read = cards.every((c) => speeds[c.uuid]?.every((s) => s.read)) ? 1500 : 0;
  const cost = new Map(cards.map((c) => [c.uuid, (speeds[c.uuid] ?? []).reduce((n, s) => n + secondsFor({ read, write: 300 }, s), 0)]));
  if ([...cost.values()].some((x) => !x)) return cards;
  return [...cards].sort((a, b) => cost.get(a.uuid)! - cost.get(b.uuid)!);
}
