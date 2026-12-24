// The work card: steps with state and time, "now: …, because …", a row per tool call, folded watchdog lines, and
// nothing shown twice.
import type { ChatEvent } from '@hivemind/shared';
import { JSDOM } from 'jsdom';
import { act } from 'react';
import { describe, expect, it } from 'vitest';
import { nowLine, planOf } from './live';

const page = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' }).window;
Object.assign(globalThis, { window: page, document: page.document, localStorage: page.localStorage, HTMLElement: page.HTMLElement, Node: page.Node, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import('react-dom/client');
const { TurnView } = await import('./TurnView');

function mount(events: ChatEvent[], live = true) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => root.render(<TurnView own live={live} events={events} />));
  return { host, get: (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`), unmount: () => act(() => root.unmount()) };
}
const click = (el: Element) => act(() => void el.dispatchEvent(new page.MouseEvent('click', { bubbles: true })));
const times = (t: string, what: string) => t.split(what).length - 1;

const T = Date.now() - 60_000;
const own = (...s: ['todo' | 'doing' | 'done' | 'dropped', string][]) => ({ type: 'plan' as const, own: true as const, steps: s.map(([status, text]) => ({ status, text })) });
const TURN: ChatEvent[] = [
  { type: 'model', model: 'p/some-model', level: 'normal', reason: '' },
  { type: 'say', text: "I'm going to: 1) Write the page 2) Test it", of: 'plan', at: T },
  { type: 'plan', steps: [{ text: 'Write the page', status: 'todo' }, { text: 'Test it', status: 'todo' }], at: T },
  { type: 'tool', name: 'Updating its to-do list', status: 'start', at: T },
  { type: 'tool', name: 'Updating its to-do list', status: 'done', at: T + 100 },
  { ...own(['doing', 'Write the page'], ['todo', 'Test it']), at: T + 1000 },
  { type: 'agent', phase: 'tools', step: 1, at: T + 1000 },
  { type: 'tool', name: 'Writing index.html', status: 'start', at: T + 2000 },
  { type: 'say', text: 'Writing index.html…', of: 'tool', at: T + 2000 },
  { type: 'tool', name: 'Writing index.html', status: 'done', at: T + 5000 },
  { type: 'watch', level: 'warn', note: 'Its answer only said what it will do next', at: T + 6000 },
  { type: 'supervisor', ok: false, note: 'the test is missing', at: T + 7000 },
  { type: 'say', text: 'Something only said here.', at: T + 7000 },
  { ...own(['done', 'Write the page'], ['doing', 'Test it']), at: T + 11_000 },
  { type: 'tool', name: 'Writing index.html', status: 'start', at: T + 12_000 },
];

describe('the work card', () => {
  it('numbered steps with their state and time', () => {
    expect(planOf(TURN)).toEqual([
      { text: 'Write the page', status: 'done', start: T + 1000, end: T + 11_000 },
      { text: 'Test it', status: 'doing', start: T + 11_000 },
    ]);
    // The planner's own list has no states: none are made up.
    expect(planOf(TURN.slice(0, 3)).map((s) => s.status)).toEqual(['planned', 'planned']);
    const v = mount(TURN);
    const rows = [...v.get('work-steps')!.querySelectorAll('li')];
    expect(rows.map((r) => r.dataset.state)).toEqual(['done', 'doing']);
    expect(rows[0].textContent).toMatch(/^1\..*Write the page.*10 s$/);
    v.unmount();
  });
  it('one row per tool call, also for the same call again', () => {
    const v = mount(TURN);
    const rows = [...v.host.querySelectorAll('[data-testid="step-chip"]')].map((r) => r.textContent!);
    expect(rows.filter((r) => r.includes('Writing index.html'))).toHaveLength(2);
    expect(rows[1]).toMatch(/✓.*3\.0 s/);
    expect(rows[2]).toMatch(/…⏱/);
    v.unmount();
  });
  it('two equal calls at the same time: the first end belongs to the first call', () => {
    const v = mount([
      { type: 'tool', name: 'Reading a.js', status: 'start', at: T },
      { type: 'tool', name: 'Reading a.js', status: 'start', at: T + 1 },
      { type: 'tool', name: 'Reading a.js', status: 'error', detail: 'gone', at: T + 1001 },
    ]);
    const rows = [...v.host.querySelectorAll('[data-testid="step-chip"]')].map((r) => r.textContent!);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain('✕ gone');
    expect(rows[1]).toContain('⏱');
    v.unmount();
  });
  it('the plan, tool lines and status are not said a second time; other lines stay', () => {
    const v = mount(TURN);
    const t = v.host.textContent!;
    expect(t).not.toContain("I'm going to");
    expect(times(t, 'Write the page')).toBe(1);
    expect(t).toContain('Something only said here.');
    // An older answer has no plan event: its lines stay as they were.
    const old = mount([{ type: 'say', text: "I'm going to: 1) Write the page" }], false);
    expect(old.host.textContent).toContain("I'm going to");
    old.unmount();
    v.unmount();
  });
  it('watchdog and supervisor lines are folded away and open on a click', () => {
    const v = mount(TURN);
    const notes = v.get('work-notes')!;
    expect(notes.textContent).toMatch(/Watchdog and supervisor \(2, 2 warnings\)/);
    expect(v.host.textContent).not.toContain('the test is missing');
    click(notes.querySelector('button')!);
    expect(notes.textContent).toContain('the test is missing');
    v.unmount();
  });
  it('a long turn shows its newest rows, the rest on a click', () => {
    const many = Array.from({ length: 20 }, (_, i): ChatEvent[] => [
      { type: 'tool', name: `Reading f${i}.js`, status: 'start', at: T + i },
      { type: 'tool', name: `Reading f${i}.js`, status: 'done', at: T + i },
    ]).flat();
    const v = mount(many, false);
    expect(v.host.querySelectorAll('[data-testid="step-chip"]')).toHaveLength(8);
    click([...v.host.querySelectorAll('button')].find((b) => b.textContent!.includes('12 earlier'))!);
    expect(v.host.querySelectorAll('[data-testid="step-chip"]')).toHaveLength(20);
    v.unmount();
  });
  it('no card for an answer that did nothing but talk', () => {
    const v = mount([{ type: 'token', text: 'Hi!' }], false);
    expect(v.get('work-card')).toBeNull();
    v.unmount();
  });
});

describe('now: …, because …', () => {
  const at = T;
  it('what runs, and the step it is for', () => {
    expect(nowLine(TURN)).toEqual({ what: 'writing index.html', why: 'step 2 is "Test it"', since: T + 12_000 });
  });
  it.each<[string, string, string | undefined]>([
    ['Waiting for the GPU — another job is using it…', 'waiting for the GPU', 'another job is using it'],
    ['Step 4: waiting — the picture checker is using the GPU; m goes on when it is done… 20s · 1 min 02 s in total', 'waiting', 'the picture checker is using the GPU'],
    ['Waiting for 2 background jobs (pictures) to finish before going on…', 'waiting for 2 picture jobs', 'it checks the pictures and goes on when they are ready'],
    ['Loading big-27b (16.0 GB) and reading the conversation (~4,200 tokens)… 12s — big models can take a few minutes, please wait', 'loading big-27b', 'the model was not in memory yet'],
    ['Step 3: big-27b has sent nothing back for 41 s — it got ~9,100 tokens to read; a tool call that is not streamed shows up only once it is complete · 2 min 01 s in total', 'waiting for big-27b', 'it has ~9,100 tokens to read first'],
  ])('it says why it waits: %s', (text, what, why) => {
    expect(nowLine([{ type: 'agent', phase: 'waiting', at }, { type: 'status', text, at }])).toMatchObject({ what, why });
  });
  it('a step done again says why; without a known reason none is made up', () => {
    expect(nowLine([{ type: 'redo', note: 'it only promised the next steps — doing them now' }, { type: 'agent', phase: 'thinking', at }])).toMatchObject({ what: 'thinking', why: 'it only promised the next steps' });
    expect(nowLine([{ type: 'agent', phase: 'thinking', at }])).toEqual({ what: 'thinking', since: at });
    expect(nowLine([])).toBeUndefined();
  });
});
