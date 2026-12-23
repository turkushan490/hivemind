// R154: the pure logic of the graphics-card notice (which card, which words, dismissed or not). The look is GpuNotice.tsx.
import type { ChatEvent, GpuCard, GpuHealth, ModelPlace } from '@hivemind/shared';

/** The R152 line older turns stored (as a say AND a watch line): shown as the warning card now, once. */
export const LEGACY_GPU_LINE = 'A graphics card dropped out, so models run on the processor and are very slow. Restart the server to bring it back.';

export type GpuEv = Extract<ChatEvent, { type: 'gpu' }>;

export interface GpuNoticeText {
  level: 'gone' | 'hot';
  title: string;
  text: string;
  todo: string;
}

const two = (n: number) => String(n).padStart(2, '0');
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "at 03:38" today, "on 22 Dec at 03:38" on another day (the browser's own time). */
export function whenText(since: number | undefined, now = Date.now()): string {
  if (!since) return '';
  const d = new Date(since);
  const n = new Date(now);
  const at = `at ${two(d.getHours())}:${two(d.getMinutes())}`;
  return d.toDateString() === n.toDateString() ? at : `on ${d.getDate()} ${MONTHS[d.getMonth()]} ${at}`;
}

/** The words of the notice: a bold title, one plain sentence, what to do. Admins restart the server; others ask them. */
export function noticeText(n: { level: 'gone' | 'hot'; card: string; since?: number; temp?: number }, admin = true, now = Date.now()): GpuNoticeText {
  const name = n.card || 'A graphics card';
  if (n.level === 'hot')
    return {
      level: 'hot',
      title: 'Graphics card too hot',
      text: `${name} is ${n.temp !== undefined ? `${Math.round(n.temp)} °C` : 'too hot'}. It can shut itself off.`,
      todo: admin ? 'Check the fan.' : 'Ask the admin to check the fan.',
    };
  const when = whenText(n.since, now);
  return {
    level: 'gone',
    title: 'Graphics card not working',
    text: `${name} dropped out${when ? ` ${when}` : ''}. Models may run on the processor and answer very slowly.`,
    todo: admin ? 'Restart the server to bring it back.' : 'Ask the admin to restart the server to bring it back.',
  };
}

/** The short line inside a turn: "Tesla T4 dropped out at 03:38, so this answer may be very slow." */
export function turnLine(n: { level: 'gone' | 'hot'; card: string; since?: number; temp?: number }, now = Date.now()): string {
  const name = n.card || 'A graphics card';
  if (n.level === 'hot') return `${name} was ${n.temp !== undefined ? `${Math.round(n.temp)} °C` : 'too hot'} during this answer.`;
  const when = whenText(n.since, now);
  return `${name} dropped out${when ? ` ${when}` : ''}, so this answer may be very slow.`;
}

/** One event = one card in one state since one moment: a dismissed event stays dismissed, a new one shows again. */
export const eventKey = (c: Pick<GpuCard, 'id' | 'state' | 'since'>) => `${c.id}:${c.state}:${c.since ?? 0}`;

/** The cards the chat page warns about (gone first, then hot), without the dismissed events. None on a machine
 * without NVIDIA cards, and none once every card is fine again. */
export function noticeCards(h: GpuHealth | null | undefined, dismissed: readonly string[]): GpuCard[] {
  if (!h?.cards?.length) return [];
  const order = { gone: 0, hot: 1, ok: 2 } as const;
  return h.cards.filter((c) => c.state !== 'ok' && !dismissed.includes(eventKey(c))).sort((a, b) => order[a.state] - order[b.state]);
}

/** The dismissed list after one more (only the newest few are kept). */
export const dismiss = (list: readonly string[], key: string, keep = 20): string[] => [...list.filter((k) => k !== key), key].slice(-keep);

/** The GPU warning of a turn: its 'gpu' event, or the R152 line older turns stored as a say/watch line. */
export function turnGpu(events: readonly ChatEvent[]): GpuEv | undefined {
  const ev = events.find((e): e is GpuEv => e.type === 'gpu');
  if (ev) return ev;
  return events.some((e) => isLegacyGpuLine(e)) ? { type: 'gpu', level: 'gone', card: 'A graphics card' } : undefined;
}

/** An old R152 say/watch line about the card (shown as the card instead, so it never stands twice). */
export const isLegacyGpuLine = (e: ChatEvent) => (e.type === 'say' && e.text === LEGACY_GPU_LINE) || (e.type === 'watch' && e.note === LEGACY_GPU_LINE);

/** The small label next to a running turn's status: amber "On the processor — slow", or quietly the GPU it is on. */
export function placeLabel(p: ModelPlace | null | undefined, status = ''): { text: string; slow: boolean } | undefined {
  if (!p) return undefined;
  if (p.where === 'cpu') return { text: 'On the processor — slow', slow: true };
  if (p.where === 'gpu' && p.gpu && !status.toLowerCase().includes(p.gpu.toLowerCase())) return { text: p.gpu, slow: false };
  return undefined;
}
