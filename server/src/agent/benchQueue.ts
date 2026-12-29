// R307: one queue for all graphics cards. A free card takes the next model that fits on it alone; a bigger one runs on
// the largest card (the rest on the CPU) or, when the router has a route over all cards, on all of them, as the last.
// Pure rules only: modelBench.ts brings the facts and runs the lanes.

export interface Card {
  /** The router's route (GPU UUID). */
  uuid: string;
  label: string;
  bytes: number;
}
/** card = fits on one card; part = partly (or fully) on the CPU; all = needs the whole machine to itself. */
export type Kind = 'card' | 'part' | 'all';
export interface Place {
  kind: Kind;
  /** The route its calls are pinned to; none = the server decides. */
  route?: string;
}
export interface Size {
  /** Weights plus the test's context, or what it really took; undefined = not known. */
  bytes?: number;
  /** Not on the router with the cards: a CPU server, or another kind of server. */
  other?: 'cpu' | 'gpu';
}

/** Working memory next to the weights and the context. */
const SPARE = 0.5 * 1024 ** 3;
const fits = (c: Card, s: Size) => !s.other && s.bytes !== undefined && s.bytes + SPARE <= c.bytes;
const biggest = (cards: Card[]) => cards.reduce((a, c, i) => (c.bytes > cards[a].bytes ? i : a), 0);
export const gb = (bytes: number) => `${Math.round(bytes / 1024 ** 3)} GB`;

/** How a model runs when card `i` takes it; undefined = not on this card. `both` = the router's route over all cards. */
export function placeOn(i: number, cards: Card[], s: Size, both?: string): Place | undefined {
  if (s.other === 'gpu' || (!s.other && s.bytes === undefined)) return { kind: 'all' };
  if (s.other !== 'cpu') {
    if (fits(cards[i], s)) return { kind: 'card', route: cards[i].uuid };
    if (cards.some((c) => fits(c, s))) return undefined;
    if (both) return { kind: 'all', route: both };
  }
  return i === biggest(cards) ? { kind: 'part', ...(!s.other && { route: cards[i].uuid }) } : undefined;
}

/** Its answers come partly from the CPU: more than one card beside it would change the speed that is measured. */
export const crowded = (kind: Kind, running: Kind[]) => (kind === 'part' ? running.length > 1 || running.includes('part') : running.includes('part') && running.length > 1);
export const CROWDED = 'a model partly on the CPU is tested: at most one card works beside it';

export interface QueueNow {
  cards: Card[];
  both?: string;
  size(model: string): Size;
  /** What runs on the other cards. */
  running: Kind[];
  /** Cards without a model: one before `i` takes what fits on it first. */
  idle: Set<number>;
}
/** The next model for card `i` from the list, in its order; or why there is none. */
export function pickNext(i: number, waiting: string[], q: QueueNow): { model: string; place: Place } | { why: string } {
  if (q.running.includes('all')) return { why: 'the model tested now needs all cards' };
  if (crowded('card', q.running)) return { why: CROWDED };
  let whole: { model: string; place: Place } | undefined;
  // What an earlier (faster) card can do is left to that card for as long as this one has work of its own.
  const own = (m: string) => !q.cards.some((c, k) => k < i && fits(c, q.size(m)));
  for (const model of [...waiting.filter(own), ...waiting.filter((m) => !own(m))]) {
    const s = q.size(model);
    const place = placeOn(i, q.cards, s, q.both);
    if (!place) continue;
    if (place.kind === 'all') whole ??= { model, place };
    else if (place.kind === 'part' ? !crowded('part', q.running) : ![...q.idle].some((c) => c < i && fits(q.cards[c], s))) return { model, place };
  }
  if (whole && !q.running.length) return whole;
  if (whole) return { why: 'the models left need all cards: they start when the other card is done' };
  if (!waiting.length) return { why: 'no models left, the other card does the last one' };
  return { why: `nothing left that fits on ${gb(q.cards[i].bytes)} with its context (${waiting.length} waiting for another card)` };
}
