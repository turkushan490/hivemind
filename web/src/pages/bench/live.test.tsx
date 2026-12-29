// R306: the live lines of the Model test.
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { doingText, livePct, LiveView } from './LiveActivity';
import type { LiveLane, LiveState } from './types';

const noop = () => {};
const lane: LiveLane = { lane: 0, model: 'ollama/big:30b', sizeBytes: 18e9, card: 'RTX 3090', doing: 'writing', doingMs: 12_000, question: { bench: 'code', level: 'hard', asked: 'write a parser', nr: 14, of: 31, ms: 130_000 }, limitMs: 300_000, tokens: 420, tps: 21.5, tail: 'const a = 1;\nreturn a;', quietMs: 300 };
const s: LiveState = { status: 'running', total: 2, done: 1, phase: '', lanes: [lane] };
const html = (x: LiveState) => renderToStaticMarkup(<LiveView s={x} onPause={noop} onStop={noop} onSkip={noop} />);

describe('live activity', () => {
  it('says what it does', () => {
    expect(doingText(lane)).toBe('Writing code: 420 tokens so far, 21.5 tokens/s');
    expect(doingText({ ...lane, doing: 'loading' })).toMatch(/^Loading the model \(1[78].*GB\) on RTX 3090, 12 s/);
    expect(doingText({ ...lane, doing: 'waiting', note: 'a chat is answering' })).toBe('Waiting: a chat is answering, 12 s');
  });
  it('the bar moves per question', () => {
    expect(livePct(s)).toBeCloseTo(((1 + 13 / 31) / 2) * 100, 0);
    expect(livePct({ ...s, total: 0 })).toBe(0);
  });
  it('shows the question, its times, the last lines and the three buttons', () => {
    const out = html(s);
    for (const t of ['Question 14 of 31', '2:10 on this question', 'at most 5:00', 'const a = 1;', 'Pause', 'Skip this model', 'Stop', 'Last sign of life: now']) expect(out).toContain(t);
  });
  it('is honest when nothing is heard for a minute, but not while it waits its turn', () => {
    expect(html({ ...s, lanes: [{ ...lane, quietMs: 75_000 }] })).toContain('No sign of life for 75 s');
    expect(html({ ...s, lanes: [{ ...lane, doing: 'waiting', quietMs: 75_000 }] })).not.toContain('No sign of life');
  });
});
