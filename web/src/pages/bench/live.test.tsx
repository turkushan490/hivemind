// R306: the live lines of the Model test.
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { doingText, livePct, LiveView } from './LiveActivity';
import { NightPanel } from './NightPanel';
import type { LiveLane, LiveState, Night } from './types';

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
  it('R307: one row per card, and an idle card says why, without Skip', () => {
    const out = html({ ...s, lanes: [{ ...lane, model: '', gpuName: 'RTX 3080', card: undefined, question: undefined, doing: 'waiting', note: 'finished, free for your chats', tail: '' }, { ...lane, lane: 1, card: 'Tesla T4', etaMs: 3_600_000 }] });
    expect(out).not.toContain('idle');
    expect(out).toMatch(/about [^<]+ left on this card/);
    expect(out).toContain('RTX 3080:</span> finished, free for your chats');
    expect(out).toContain('Tesla T4');
    expect(out.match(/Skip this model/g)).toHaveLength(1);
  });
});

describe('the questions of the night', () => {
  const n: Night = { known: true, left: 0, nightsLeft: 0, newer: [{ model: 'ollama/old:7b', why: 'its result is from the old test' }], ask: [{ model: 'ollama/bad:7b', why: 'it failed: runner crashed' }], off: ['ollama/never:7b'], tonight: { from: '05:00', to: '09:00', open: false, testsEndText: '07:54', agentMin: 66, modelMin: 60, benchOn: true, agentOn: true } };
  const panel = (isAdmin: boolean) => renderToStaticMarkup(<NightPanel n={n} isAdmin={isAdmin} busy={false} onAnswer={noop} onTest={noop} />);
  it('asks with a reason and three answers, has a switch per model that is off, and a button for a newer test', () => {
    const out = panel(true);
    for (const t of ['it failed: runner crashed. Test again?', '>Yes<', '>No<', 'Never at night', 'Test never:7b at night again', 'Newer test available for 1 model', 'Test again…']) expect(out).toContain(t);
  });
  it('only an admin answers', () => expect(panel(false)).not.toContain('>Yes<'));
});
