// R152: a graphics card that drops out (nvidia-smi: "Unable to determine the device handle", "GPU is lost", "Unknown
// Error") leaves Ollama running every model on the processor: a 9B model then read the conversation for 4-7 minutes and
// wrote 5 tokens/s, and nothing said why. At the start of a chat turn this says it in ONE line, and the error log gets
// one entry per event (not per turn). Cheap: nvidia-smi is read at most once a minute (the same query the Engines page
// uses), the loaded models come from Ollama's /api/ps, and nothing is ever blocked — it is only a message.
import type { ChatEvent, GpuCard, GpuCardState, RouterStatus } from '@hivemind/shared';

export const GPU_GONE_LINE = 'A graphics card dropped out, so models run on the processor and are very slow. Restart the server to bring it back.';

const FAULT = /Unable to determine the device handle|GPU is lost|Unknown Error/i;

/**
 * The card error in nvidia-smi's output (first matching line), if any. A normal GPU row ("0, GPU-…, …") with one field
 * "[Unknown Error]" (some cards cannot read a sensor) is not a card that dropped out.
 */
export function smiFault(text: string | undefined): string | undefined {
  if (!text) return undefined;
  return text.split('\n').map((l) => l.trim()).find((l) => FAULT.test(l) && !/^\d+\s*,\s*GPU-/i.test(l))?.slice(0, 300);
}

export interface GpuLook {
  /** nvidia-smi's output (stdout + stderr), undefined when there is no nvidia-smi here. */
  smi?: string;
  /** The turn's model is a GPU model (local, shares the GPU, not CPU-only, not the desk model). */
  gpuModel: boolean;
  /** The turn's model as Ollama has it loaded right now (undefined = not loaded). */
  loaded?: { sizeBytes: number; vramBytes: number };
  /** The machine's GPU turn is held (pictures, the checker, training): a model on the CPU then is no card fault. */
  hostBusy?: boolean;
  /** ollama-gpu-router's routes, when it runs: a model bigger than every GPU's free room is on the CPU by size. */
  router?: RouterStatus | null;
}

/** Why the GPU looks gone for this turn ('' = it does not). Pure, for the tests. */
export function gpuGoneWhy(l: GpuLook): string {
  if (!l.gpuModel) return '';
  const fault = smiFault(l.smi);
  if (fault) return `nvidia-smi: ${fault}`;
  const m = l.loaded;
  if (!m || !(m.sizeBytes > 0) || m.vramBytes > 0 || l.hostBusy) return '';
  const gpus = (l.router?.routes ?? []).filter((r) => !r.cpu);
  // With the router: on the CPU although a GPU has room for it (or no GPU route is left at all); else it is just too big.
  if (l.router && gpus.length && !gpus.some((r) => (r.freeBytes ?? 0) >= m.sizeBytes)) return '';
  return `a GPU model is loaded fully on the processor (size_vram 0, ${(m.sizeBytes / 1e9).toFixed(1)} GB)`;
}

let active = '';
/**
 * Remembers the event: logs it the first time it is seen (and again only after it was over), and returns the line for
 * the chat ('' when the GPU is fine).
 */
export function noteGpuGone(why: string, log: (message: string, detail?: string) => void): string {
  if (!why) {
    active = '';
    return '';
  }
  if (!active) log('A graphics card dropped out: models run on the processor (very slow) until the server restarts', why);
  active = why;
  return GPU_GONE_LINE;
}

let smiCache: { at: number; text?: string } | undefined;
/** nvidia-smi's output, read at most once a minute (once per 10 minutes when there is no nvidia-smi). */
export async function smiText(read: () => Promise<string | undefined>, now = Date.now()): Promise<string | undefined> {
  if (smiCache && now - smiCache.at < (smiCache.text === undefined ? 600_000 : 60_000)) return smiCache.text;
  const text = await read().catch(() => undefined);
  smiCache = { at: now, text };
  return text;
}

// ---- R154: every card, its state (ok / hot / gone), and since when ----
//
// The chat shows a notice for a card that dropped out or runs too hot. A card seen once is remembered (name + UUID, in
// the app's own settings), so a restart of the app with that card missing still says it is gone; "This card was
// removed" forgets it. Hot from 90 °C, back to ok only below 85 °C (no flicker). nvidia-smi at most once a minute (the
// smiText cache above); a machine without nvidia-smi and without cards seen before has no cards: nothing is shown.

export const HOT_AT = 90;
export const COOL_AT = 85;
const STORE_KEY = 'gpu.cards';

interface StoredCard {
  name: string;
  state: GpuCardState;
  since: number;
  temp?: number;
  why?: string;
}
export interface GpuStore {
  cards: Record<string, StoredCard>;
  /** A card error that names no known card (first run after it already dropped out). */
  fault?: { why: string; since: number };
  /** A fault the owner said was a removed card: not shown again while nvidia-smi says the same. */
  forgotFault?: string;
}

/** The card rows of nvidia-smi's GPU list (index, uuid, memory total, used, temperature, [lanes,] name). Lenient: a
 * sensor that says "[Unknown Error]" / "[N/A]" gives no temperature, the card is still there. */
export function smiCards(text: string | undefined): { uuid: string; name: string; temp?: number }[] {
  if (!text) return [];
  return text.split('\n').flatMap((l) => {
    const f = l.split(',').map((x) => x.trim());
    if (f.length < 6 || !/^GPU-/i.test(f[1])) return [];
    const t = /^-?\d+(\.\d+)?$/.test(f[4]) ? Number(f[4]) : undefined;
    const lanes = f.length > 6 && /^(\d+|\[.*\])$/.test(f[5]);
    const name = f.slice(lanes ? 6 : 5).join(', ').replace(/^NVIDIA\s+/i, '').replace(/^GeForce\s+/i, '').trim() || 'A graphics card';
    return [{ uuid: f[1], name, ...(t !== undefined && { temp: t }) }];
  });
}

/** One look at nvidia-smi's output: the next state of every card. Pure, for the tests. */
export function stepCards(prev: GpuStore, smi: string | undefined, now: number, lim = { hotAt: HOT_AT, coolAt: COOL_AT }): GpuStore {
  const rows = smiCards(smi);
  const fault = smiFault(smi);
  const cards: Record<string, StoredCard> = {};
  for (const r of rows) {
    const c = prev.cards[r.uuid];
    const wasHot = c?.state === 'hot';
    const state: GpuCardState = r.temp === undefined ? (wasHot ? 'hot' : 'ok') : r.temp >= lim.hotAt || (wasHot && r.temp >= lim.coolAt) ? 'hot' : 'ok';
    cards[r.uuid] = { name: r.name, state, since: c && c.state === state ? c.since : now, ...(r.temp !== undefined ? { temp: r.temp } : c?.temp !== undefined && { temp: c.temp }) };
  }
  // A card seen before that is not in the list now has dropped out (also after a restart of the app).
  let missing = 0;
  for (const [id, c] of Object.entries(prev.cards)) {
    if (cards[id]) continue;
    missing++;
    const why = fault ? `nvidia-smi: ${fault}` : smi === undefined ? 'nvidia-smi cannot be run any more' : "not in nvidia-smi's list any more";
    cards[id] = { name: c.name, state: 'gone', since: c.state === 'gone' ? c.since : now, why };
  }
  const next: GpuStore = { cards };
  // A card error while every known card is listed: some card we never saw (or the app is new) dropped out.
  if (fault && !missing && prev.forgotFault !== fault) next.fault = { why: `nvidia-smi: ${fault}`, since: prev.fault?.since ?? now };
  if (fault && prev.forgotFault === fault) next.forgotFault = fault;
  return next;
}

/** The cards as the chat gets them: gone first, then hot, then ok. */
export function cardsOf(s: GpuStore): GpuCard[] {
  const order: Record<GpuCardState, number> = { gone: 0, hot: 1, ok: 2 };
  const list: GpuCard[] = Object.entries(s.cards).map(([id, c]) => ({ id, name: c.name, state: c.state, since: c.since, ...(c.temp !== undefined && { temp: c.temp }), ...(c.why && { why: c.why }) }));
  if (s.fault) list.push({ id: 'fault', name: 'A graphics card', state: 'gone', since: s.fault.since, why: s.fault.why });
  return list.sort((a, b) => order[a.state] - order[b.state] || a.name.localeCompare(b.name));
}

/** The card is gone for good (the owner took it out): forget it. Pure. */
export function forgetCard(s: GpuStore, id: string): GpuStore {
  if (id === 'fault') return s.fault ? { cards: s.cards, forgotFault: s.fault.why.replace(/^nvidia-smi: /, '') } : s;
  if (!s.cards[id]) return s;
  const cards = { ...s.cards };
  delete cards[id];
  return { ...s, cards };
}

const shapeOf = (s: GpuStore) => JSON.stringify([Object.entries(s.cards).map(([id, c]) => [id, c.name, c.state, c.since]), s.fault?.since, s.forgotFault]);

export interface GpuStoreIO {
  load(): GpuStore | undefined;
  save(s: GpuStore): void;
}
let io: GpuStoreIO | undefined;
let store: GpuStore | undefined;
/** Test helper: where the remembered cards are kept (default: the app's settings). */
export function setGpuStoreIO(x: GpuStoreIO | undefined) {
  io = x;
  store = undefined;
}
async function storeIO(): Promise<GpuStoreIO> {
  if (io) return io;
  const { getSetting, setSetting } = await import('../db/index.js');
  io = {
    load: () => {
      try {
        const v = JSON.parse(getSetting(STORE_KEY) ?? 'null') as GpuStore | null;
        return v && typeof v.cards === 'object' && v.cards ? v : undefined;
      } catch {
        return undefined;
      }
    },
    save: (s) => setSetting(STORE_KEY, JSON.stringify(s)),
  };
  return io;
}

/** nvidia-smi ran but said nothing about any card (it timed out, or was busy): no news, not "every card is gone". */
export const smiBlank = (smi: string | undefined) => smi !== undefined && !smiCards(smi).length && !smiFault(smi) && !/No devices were found|NVIDIA-SMI has failed/i.test(smi);
/** So many blank looks in a row (about a minute apart) do count: then the driver itself hangs. */
const BLANK_MAX = 3;
let blanks = 0;
let blankAt = 0;

type Log = (message: string, detail?: string) => void;
/**
 * The cards right now. nvidia-smi is read at most once a minute (cached), the state is saved only when it changes, and
 * a card that goes gone or hot is logged once per event.
 */
export async function gpuCards(read: () => Promise<string | undefined>, log?: Log, now = Date.now()): Promise<GpuCard[]> {
  const text = await smiText(read, now);
  const x = await storeIO();
  const prev = store ?? x.load() ?? { cards: {} };
  // One look that failed (a 10 s timeout) keeps what we knew; only several in a row mean the cards are gone.
  if (smiBlank(text)) {
    if (smiCache && smiCache.at !== blankAt) {
      blankAt = smiCache.at;
      blanks++;
    }
    if (blanks < BLANK_MAX) return cardsOf(prev);
  } else blanks = 0;
  const next = stepCards(prev, text, now);
  if (shapeOf(prev) !== shapeOf(next)) {
    try {
      x.save(next);
    } catch {
      /* the notice still works from memory */
    }
    for (const c of cardsOf(next)) {
      const was = c.id === 'fault' ? (prev.fault ? 'gone' : 'ok') : prev.cards[c.id]?.state;
      if (c.state === was) continue;
      if (c.state === 'gone') log?.(`Graphics card not working: ${c.name} dropped out — models may run on the processor (very slow) until the server restarts`, c.why);
      else if (c.state === 'hot') log?.(`Graphics card hot: ${c.name} is ${c.temp} °C (limit ${HOT_AT} °C) — it can shut itself off`);
    }
  }
  store = next;
  return cardsOf(next);
}

/** R154: the warning card at the start of a turn (the 'gpu' chat event without its type). */
export type GpuTurnNotice = Omit<Extract<ChatEvent, { type: 'gpu' }>, 'type'>;

/**
 * The warning for a turn on a GPU model: a card that is gone (named; "A graphics card" when only the R152 check saw
 * it), else a card that is hot. Pure, for the tests.
 */
export function turnNotice(cards: GpuCard[], why = ''): GpuTurnNotice | undefined {
  const gone = cards.find((c) => c.state === 'gone');
  if (gone || why) return { level: 'gone', card: gone?.name ?? 'A graphics card', ...(gone?.since && { since: gone.since }), ...((gone?.why || why) && { why: (gone?.why || why).slice(0, 300) }) };
  const hot = cards.find((c) => c.state === 'hot');
  if (hot) return { level: 'hot', card: hot.name, ...(hot.temp !== undefined && { temp: hot.temp }), ...(hot.since && { since: hot.since }) };
  return undefined;
}

/** "This card was removed": forget it (saved). */
export async function forgetGpuCard(id: string): Promise<boolean> {
  const x = await storeIO();
  const prev = store ?? x.load() ?? { cards: {} };
  const next = forgetCard(prev, id);
  if (next === prev) return false;
  store = next;
  x.save(next);
  return true;
}

/** Looks at the cards once a minute, so "dropped out at 03:38" is the real time even when nobody has the chat open. */
export function startGpuHealth(read: () => Promise<string | undefined>, log: Log, everyMs = 60_000) {
  const tick = () => void gpuCards(read, log).catch(() => undefined);
  setTimeout(tick, 5_000).unref();
  setInterval(tick, everyMs).unref();
}

/** Test helper. */
export function resetGpuHealth() {
  active = '';
  smiCache = undefined;
  blanks = 0;
  blankAt = 0;
  store = undefined;
}
