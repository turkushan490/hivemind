// The Model test keeps to its times: the lines on top, the "When" choice in the dialog, Change times while it waits.
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BenchHeader, WaitingNote } from './BenchHeader';
import { PrivacyPanel } from './PrivacyPanel';
import { TimedRun } from './ui';
import { statusLine, whenText, windowLine } from './calc';
import { TestDialog } from './TestDialog';
import type { State } from './types';

const noop = () => {};
const local = (day: number, h: number, m = 0) => new Date(2026, 11, day, h, m).getTime();
const iso = (t: number) => new Date(t).toISOString();
const win = { from: '03:00', to: '07:00', own: true, open: false, nextOpen: iso(local(23, 3)), closesAt: iso(local(23, 7)) };
const base: State = { status: 'paused', total: 46, done: 0, current: '', phase: '', startedAt: null, finishedAt: null, difficulty: 'normal', benchmarks: [], results: [], skipped: [], window: win };
const html = (el: React.ReactElement) => renderToStaticMarkup(el);

describe('test times on the page', () => {
  it('says when it starts', () => {
    expect(whenText(win.nextOpen, '03:00', local(22, 14))).toBe('tonight at 03:00');
    expect(whenText(iso(local(22, 15)), '15:00', local(22, 10))).toBe('today at 15:00');
    expect(whenText(iso(local(23, 13)), '13:00', local(22, 14))).toBe('tomorrow at 13:00');
  });

  it('waiting, running until, paused until', () => {
    const now = local(22, 14);
    expect(windowLine({ ...base, pausedBy: 'window', planned: true, waitUntil: win.nextOpen }, now)).toBe('Waiting: starts tonight at 03:00, 46 models to go');
    expect(windowLine({ ...base, status: 'running', timed: true }, now)).toBe('Running until 07:00');
    expect(windowLine({ ...base, pausedBy: 'window', done: 14 }, now)).toBe('Paused until 03:00: 14 of 46 done');
    expect(windowLine({ ...base, pausedBy: 'user', done: 14 }, now)).toBeNull();
    expect(statusLine({ ...base, pausedBy: 'window', done: 14 }, [], now)).toContain('Paused until 03:00: 14 of 46 done.');
    expect(statusLine({ ...base, pausedBy: 'user', done: 14 }, [], now)).toContain('Test paused after 14 of 46');
  });

  it('a test that waits for its times has Change times and Stop, not Continue', () => {
    const waiting = html(<BenchHeader st={{ ...base, pausedBy: 'window', planned: true, timed: true }} rows={[]} busy={false} onTest={noop} onPause={noop} onContinue={noop} onStop={noop} onPanel={noop} onNightly={noop} onTimes={noop} />);
    expect(waiting).toContain('Change times');
    expect(waiting).toContain('Stop');
    expect(waiting).not.toContain('Continue');
    const byUser = html(<BenchHeader st={{ ...base, pausedBy: 'user', done: 3 }} rows={[]} busy={false} onTest={noop} onPause={noop} onContinue={noop} onStop={noop} onPanel={noop} onNightly={noop} onTimes={noop} />);
    expect(byUser).toContain('Continue (3 of 46 done)');
  });

  it('the dialog offers "Only between" (on, with the saved times) or "Start now"', () => {
    const dlg = html(<TestDialog models={[]} gpus={[]} busy={false} times={{ from: '22:00', to: '06:00' }} onRun={noop} onClose={noop} />);
    expect(dlg).toContain('Only between');
    expect(dlg).toContain('value="22:00"');
    expect(dlg).toContain('value="06:00"');
    expect(dlg).toContain('Start now');
  });

  it('Compare and Test all keep to the times: "waits until 03:00" and "Run now anyway"', () => {
    const sent: boolean[] = [];
    const closed = html(<PrivacyPanel busy={false} times={win} onTestAll={noop} onClose={noop} />);
    expect(closed).toContain('waits until 03:00');
    expect(closed).toContain('Run now anyway');
    const open = html(<PrivacyPanel busy={false} times={{ ...win, open: true }} onTestAll={noop} onClose={noop} />);
    expect(open).not.toContain('Run now anyway');
    // The button itself sends a timed run, the other one a run right now.
    const buttons = (TimedRun({ label: 'Test these', times: win, onRun: (t) => sent.push(t) }).props.children as React.ReactElement<{ onClick(): void; children: React.ReactElement<{ onClick(): void }>[] }>[]);
    buttons[0].props.onClick();
    (buttons[1].props as unknown as { children: React.ReactElement<{ onClick(): void }>[] }).children[1].props.onClick();
    expect(sent).toEqual([true, false]);
  });

  it('a waiting test says until when and can be started anyway', () => {
    const note = html(<WaitingNote st={{ ...base, pausedBy: 'window', planned: true, timed: true }} busy={false} onNow={noop} />);
    expect(note).toContain('Waits until 03:00.');
    expect(note).toContain('Run now anyway');
  });
});
