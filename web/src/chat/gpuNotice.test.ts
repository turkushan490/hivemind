import { describe, expect, it } from 'vitest';
import type { ChatEvent, GpuHealth } from '@hivemind/shared';
import { dismiss, eventKey, LEGACY_GPU_LINE, noticeCards, noticeText, placeLabel, turnGpu, whenText, turnLine } from './gpuNotice';
import { shape } from './TurnView';

const now = new Date(2026, 11, 23, 9, 15).getTime();
const at338 = new Date(2026, 11, 23, 3, 38).getTime();
const health = (cards: GpuHealth['cards'], admin = true): GpuHealth => ({ cards, hotAt: 90, coolAt: 85, admin });
const T4_GONE = { id: 'GPU-a', name: 'Tesla T4', state: 'gone' as const, since: at338 };
const T4_HOT = { id: 'GPU-a', name: 'Tesla T4', state: 'hot' as const, since: at338, temp: 93 };
const RTX_OK = { id: 'GPU-b', name: 'RTX 3080', state: 'ok' as const, since: at338, temp: 50 };

describe('R154: the words of the GPU notice', () => {
  it('gone: title, one plain sentence with the time, what to do', () => {
    expect(noticeText({ level: 'gone', card: 'Tesla T4', since: at338 }, true, now)).toEqual({
      level: 'gone',
      title: 'Graphics card not working',
      text: 'Tesla T4 dropped out at 03:38. Models may run on the processor and answer very slowly.',
      todo: 'Restart the server to bring it back.',
    });
  });
  it('hot: the temperature and what to do', () => {
    const t = noticeText({ level: 'hot', card: 'Tesla T4', temp: 93.4 }, true, now);
    expect(t.title).toBe('Graphics card too hot');
    expect(t.text).toBe('Tesla T4 is 93 °C. It can shut itself off.');
    expect(t.todo).toBe('Check the fan.');
  });
  it('a user who is no admin is told to ask the admin; no time known: no time said', () => {
    const t = noticeText({ level: 'gone', card: 'A graphics card' }, false, now);
    expect(t.text).toBe('A graphics card dropped out. Models may run on the processor and answer very slowly.');
    expect(t.todo).toMatch(/^Ask the admin/);
  });
  it('another day says the date', () => {
    expect(whenText(new Date(2026, 11, 22, 3, 38).getTime(), now)).toBe('on 22 Dec at 03:38');
    expect(whenText(at338, now)).toBe('at 03:38');
  });
});

describe('R154: which cards the chat page warns about', () => {
  it('nothing without NVIDIA cards, nothing when all are fine', () => {
    expect(noticeCards(null, [])).toEqual([]);
    expect(noticeCards(health([]), [])).toEqual([]);
    expect(noticeCards(health([RTX_OK]), [])).toEqual([]);
  });
  it('gone before hot; a dismissed event stays away, a new event of the same card comes back', () => {
    const hotOther = { ...T4_HOT, id: 'GPU-c', name: 'RTX 2060' };
    expect(noticeCards(health([hotOther, RTX_OK, T4_GONE]), []).map((c) => c.name)).toEqual(['Tesla T4', 'RTX 2060']);
    const d = dismiss([], eventKey(T4_GONE));
    expect(noticeCards(health([T4_GONE]), d)).toEqual([]);
    // Back, then gone again later: a new event.
    expect(noticeCards(health([{ ...T4_GONE, since: at338 + 3600_000 }]), d)).toHaveLength(1);
    // Hot is another event than gone.
    expect(noticeCards(health([T4_HOT]), d)).toHaveLength(1);
  });
  it('the dismissed list keeps only the newest few', () => {
    let l: string[] = [];
    for (let i = 0; i < 30; i++) l = dismiss(l, `k${i}`);
    expect(l).toHaveLength(20);
    expect(l.at(-1)).toBe('k29');
  });
});

describe('R154: the warning card in a turn', () => {
  it('a gpu event is the card', () => {
    const ev: ChatEvent = { type: 'gpu', level: 'gone', card: 'Tesla T4', since: at338 };
    expect(turnGpu([ev, { type: 'token', text: 'Hi' }])).toBe(ev);
  });
  it('an old turn with the R152 line (said and watched) shows the card once and the line nowhere', () => {
    const events: ChatEvent[] = [
      { type: 'say', text: LEGACY_GPU_LINE },
      { type: 'watch', level: 'warn', note: LEGACY_GPU_LINE },
      { type: 'say', text: 'Starting now.' },
      { type: 'token', text: 'Hello' },
    ];
    expect(turnGpu(events)).toMatchObject({ type: 'gpu', level: 'gone', card: 'A graphics card' });
    const s = shape(events);
    expect(s.says).toEqual(['Starting now.']);
    expect(s.notices).toEqual([]);
  });
  it('no GPU trouble: no card', () => {
    expect(turnGpu([{ type: 'say', text: 'Starting now.' }])).toBeUndefined();
  });
});

describe('R154: where the running model is', () => {
  it('on the processor although it belongs on a GPU: the amber label', () => {
    expect(placeLabel({ where: 'cpu' })).toEqual({ text: 'On the processor — slow', slow: true });
  });
  it('on a known GPU: its name, quietly — not when the status already says it', () => {
    expect(placeLabel({ where: 'gpu', gpu: 'RTX 3080' }, 'Thinking…')).toEqual({ text: 'RTX 3080', slow: false });
    expect(placeLabel({ where: 'gpu', gpu: 'RTX 3080' }, 'Loading on the RTX 3080…')).toBeUndefined();
  });
  it('unknown, or a GPU without a name, or a model on the processor on purpose (unknown): nothing', () => {
    expect(placeLabel({ where: 'unknown' })).toBeUndefined();
    expect(placeLabel({ where: 'gpu' })).toBeUndefined();
    expect(placeLabel(null)).toBeUndefined();
  });
});

describe('R154: the short line inside a turn', () => {
  it('names the card, when, or the temperature', () => {
    const now = new Date(2026, 11, 23, 12, 0).getTime();
    expect(turnLine({ level: 'gone', card: 'Tesla T4', since: new Date(2026, 11, 23, 3, 38).getTime() }, now)).toBe('Tesla T4 dropped out at 03:38, so this answer may be very slow.');
    expect(turnLine({ level: 'gone', card: '' }, now)).toBe('A graphics card dropped out, so this answer may be very slow.');
    expect(turnLine({ level: 'hot', card: 'Tesla T4', temp: 92.6 }, now)).toBe('Tesla T4 was 93 °C during this answer.');
  });
});
