import type { HiveTestRun, HiveTestState } from '@hivemind/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { HiveTestView } from './HiveTest';

const run: HiveTestRun = {
  id: 'r1', version: '1.0.265', startedAt: '2026-12-31T01:00:00Z', waitedMs: 0, report: 'Test HiveMind: 1 right',
  results: [
    { id: 'a', title: 'A sum', mark: 'right', models: [], ms: 1000 },
    { id: 'b', title: 'A creature', mark: 'wrong', why: 'the tail floats', judgedBy: 'house/eyes', models: [], ms: 1000, pictures: ['test-hivemind/r1/b-1.png'] },
    { id: 'c', title: 'A plate', mark: 'open', why: 'out of time after 15 minutes', models: [], ms: 1000 },
  ],
};
const st = (o: Partial<HiveTestState> = {}): HiveTestState => ({ user: true, running: false, phase: '', runs: [], night: { on: false, time: '01:00' }, questions: [{ id: 'a', title: 'A sum', ask: 'What is 1 + 1?', right: '2' }], ...o });
const html = (o?: Partial<HiveTestState>) => renderToStaticMarkup(<HiveTestView st={st(o)} send={() => {}} />);

describe('the Test HiveMind tab', () => {
  it('without a test user there is only the button that makes one, with what it can do', () => {
    const out = html({ user: false });
    expect(out).toContain('Make test user');
    expect(out).toContain('no password');
    expect(out).not.toContain('Remove test user');
    expect(out).not.toContain('every night');
  });
  it('ready: start, remove, and a night time that is off', () => {
    const out = html();
    expect(out).toContain('>Test HiveMind</button>');
    expect(out).toContain('Remove test user');
    expect(out).not.toContain('checked');
  });
  it('running: what it does, how far it is, and Stop', () => {
    const out = html({ running: true, phase: 'question 2 of 9: A plate', current: { ...run, results: run.results.slice(0, 1) } });
    expect(out).toContain('question 2 of 9: A plate');
    expect(out).toContain('aria-valuenow="1"');
    expect(out).toContain('>Stop</button>');
    expect(out).not.toContain('Remove test user');
  });
  it('a report: the three marks apart, judged by AI, the picture and Copy', () => {
    const out = html({ runs: [run] });
    expect(out).toContain('1 right, 1 wrong, 1 not finished');
    for (const x of ['the tail floats', 'judged by AI', 'test-hivemind%2Fr1%2Fb-1.png', 'out of time after 15 minutes', 'Copy report']) expect(out).toContain(x);
  });
});
