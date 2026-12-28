// R297: a running background workflow is a sign of life, and a step that made nothing gets no ✓.
import type { ChatEvent } from '@hivemind/shared';
import { JSDOM } from 'jsdom';
import { act } from 'react';
import { expect, it } from 'vitest';

const page = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' }).window;
Object.assign(globalThis, { window: page, document: page.document, localStorage: page.localStorage, HTMLElement: page.HTMLElement, Node: page.Node, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import('react-dom/client');
const { TurnView } = await import('./TurnView');
const { LiveNowBox } = await import('./LiveStream');
const { endedRuns, eventLine } = await import('./live');

const show = (el: React.ReactElement) => {
  const host = document.createElement('div');
  const root = createRoot(host);
  act(() => root.render(el));
  const text = host.textContent!;
  act(() => root.unmount());
  return text;
};
const now = Date.now();

it('says the workflow runs instead of "no sign of life", until it ended', () => {
  const events: ChatEvent[] = [
    { type: 'status', text: 'Working', at: now },
    { type: 'workflow', id: 'job_1', name: 'Poem test', status: 'running', runId: 'run_1' },
  ];
  const box = () => show(<LiveNowBox events={events} now={now + 60_000} />);
  expect(box()).toContain('The workflow "Poem test" is running.');
  expect(box()).not.toContain('No sign of life');
  endedRuns.add('run_1');
  expect(box()).toContain('No sign of life for 1 min');
  events.push({ type: 'workflow', id: 'job_2', name: 'Other', status: 'running', runId: 'run_2' }, { type: 'workflow', id: 'job_2', name: 'Other', status: 'done' });
  expect(box()).toContain('No sign of life');
});

it('a step that made nothing shows a dash, one that did shows ✓', () => {
  const step = (nothing?: boolean): ChatEvent[] => [
    { type: 'tool', name: 'Making workflow Poem test', status: 'start', at: now },
    { type: 'tool', name: 'Making workflow Poem test', status: 'done', at: now, ...(nothing && { nothing }) },
  ];
  const none = show(<TurnView own live events={step(true)} />);
  expect(none).toContain('nothing done yet');
  expect(none).not.toContain('✓');
  expect(show(<TurnView own live events={step()} />)).toContain('✓');
  expect(eventLine(step(true)[1])).toMatch(/^– /);
});
