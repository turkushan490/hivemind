// R164: follow the AI — the "What it is doing now" box (tabs per stream, collapsible and remembered), a running job
// chip (its log and its words), a running tool chip (the code it types, what it was asked) and what stays after the turn.
import type { ChatEvent } from '@hivemind/shared';
import { JSDOM } from 'jsdom';
import { act } from 'react';
import { describe, expect, it } from 'vitest';
import { codeOfSteps, jobLog, liveStreams, streamOfTool } from './live';

const page = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' }).window;
Object.assign(globalThis, { window: page, document: page.document, localStorage: page.localStorage, HTMLElement: page.HTMLElement, Node: page.Node, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import('react-dom/client');
const { TurnView } = await import('./TurnView');

function mount(events: ChatEvent[], live = true) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => root.render(<TurnView own live={live} events={events} />));
  return { host, rerender: (evs: ChatEvent[], l = live) => act(() => root.render(<TurnView own live={l} events={evs} />)), unmount: () => act(() => root.unmount()) };
}
const chip = (host: HTMLElement, text: RegExp) => [...host.querySelectorAll<HTMLElement>('[data-testid="step-chip"]')].find((c) => text.test(c.textContent ?? ''))!;
const click = (el: HTMLElement) => act(() => el.dispatchEvent(new page.MouseEvent('click', { bubbles: true })));

const now = Date.now();
const JOBS: ChatEvent[] = [
  { type: 'model', model: 'p/big-model', level: 'normal', reason: '' },
  { type: 'job', id: 'job1', name: 'Job 1: fix the menu', status: 'running', at: now - 5000 },
  { type: 'job', id: 'job2', name: 'Job 2: make the game', status: 'running', at: now - 5000 },
  { type: 'status', text: 'Job 1: Writing with big-model…', at: now - 4000 },
  { type: 'tool', name: 'Job 1 · Writing menu.css', status: 'start', at: now - 3000, asked: 'path: menu.css' },
  { type: 'tool', name: 'Job 1 · Writing menu.css', status: 'done', at: now - 2900 },
  { type: 'live', stream: 'job1', kind: 'text', text: 'Now I fix the scroll of the menu.', at: now - 2000 },
  { type: 'live', stream: 'job2', kind: 'thinking', text: 'The game loop needs', at: now - 1500 },
  { type: 'live', stream: 'job2', kind: 'code', tool: 'write_file', file: 'game.js', text: 'function loop() {\n  draw();\n}\n', at: now - 500 },
  { type: 'status', text: 'Job 2: Writing with big-model…', at: now - 400 },
];

describe('R164: the live view helpers', () => {
  it('streams, code per step, a job log', () => {
    expect(streamOfTool('Job 2 · Helper 1 of 3: css')).toBe('job2.helper1');
    expect(streamOfTool('Helper 2 of 2: css')).toBe('helper2');
    expect(streamOfTool('Writing a.js')).toBe('main');
    const s = liveStreams([{ type: 'thinking', text: 'hm' }, { type: 'token', text: 'Hi' }, ...JOBS]);
    expect(s.map((x) => x.name)).toEqual(['Main', 'Job 1', 'Job 2']);
    expect(s[2].segs.map((x) => x.kind)).toEqual(['thinking', 'code']);
    const code = codeOfSteps([
      { type: 'live', stream: 'main', kind: 'code', tool: 'write_file', file: 'a.html', text: '<a>' },
      { type: 'tool', name: 'Writing a.html', status: 'start' },
      { type: 'live', stream: 'main', kind: 'code', tool: 'write_file', file: 'b.html', text: '<b>' },
    ]);
    expect(code.byChip.get('tool:Writing a.html')?.[0].text).toBe('<a>');
    expect(code.pending.get('main')?.[0].file).toBe('b.html');
    expect(jobLog(JOBS, 1).map((l) => l.text)).toEqual(['Writing with big-model…', '▶ Writing menu.css', '✓ Writing menu.css']);
  });
});

describe('R164: what it is doing now', () => {
  it('a box under the status line with a tab per stream; the newest stream is shown; it collapses and remembers it', () => {
    localStorage.removeItem('hm.liveNow.open');
    const v = mount(JOBS);
    const box = v.host.querySelector('[data-testid="live-now"]')!;
    expect(box).toBeTruthy();
    const tabs = [...box.querySelectorAll('[role="tab"]')].map((t) => t.textContent);
    expect(tabs).toEqual(['Job 1', 'Job 2']);
    // Job 2 wrote last: its code is shown, with the file and the line count.
    const text = box.querySelector('[data-testid="live-now-text"]')!.textContent!;
    expect(text).toContain('function loop() {');
    expect(text).toContain('game.js');
    expect(text).toMatch(/3 lines/);
    // Another tab shows that stream.
    click([...box.querySelectorAll<HTMLElement>('[role="tab"]')][0]);
    expect(box.querySelector('[data-testid="live-now-text"]')!.textContent).toContain('Now I fix the scroll of the menu.');
    // Collapsed: remembered.
    const head = box.querySelector<HTMLElement>('button[aria-expanded]')!;
    expect(head.getAttribute('aria-expanded')).toBe('true');
    click(head);
    expect(box.querySelector('[data-testid="live-now-text"]')).toBeNull();
    expect(localStorage.getItem('hm.liveNow.open')).toBe('0');
    v.unmount();
    const again = mount(JOBS);
    expect(again.host.querySelector('[data-testid="live-now-text"]')).toBeNull();
    again.unmount();
    localStorage.removeItem('hm.liveNow.open');
  });
  it('is gone once the turn is over', () => {
    const v = mount([...JOBS, { type: 'done', message: { id: 'a', role: 'assistant', text: 'All done.', createdAt: new Date().toISOString() } }], false);
    expect(v.host.querySelector('[data-testid="live-now"]')).toBeNull();
    v.unmount();
  });
});

describe('R164: a running step opens its own live text', () => {
  it('a running job chip: its steps in order with times, then its words — never only a timer', () => {
    const v = mount(JOBS);
    const c = chip(v.host, /Job 1: fix the menu/);
    expect(c.getAttribute('role')).toBe('button');
    expect(c.getAttribute('tabindex')).toBe('0');
    click(c);
    expect(c.getAttribute('aria-expanded')).toBe('true');
    const panel = v.host.querySelector('[data-testid="step-live"]')!;
    const t = panel.textContent!;
    expect(t).toContain('Writing with big-model…');
    expect(t).toContain('▶ Writing menu.css');
    expect(t).toMatch(/\+\d/); // times
    expect(panel.querySelector('[data-testid="step-live-text"]')!.textContent).toContain('Now I fix the scroll of the menu.');
    expect(panel.querySelector('[data-testid="live-last"]')!.textContent).toMatch(/Last: .* ago/);
    v.unmount();
  });
  it('a quiet job says plainly how long nothing came', () => {
    const quiet = JOBS.map((e) => ({ ...e, ...(e.at !== undefined && { at: e.at - 60_000 }) })) as ChatEvent[];
    const v = mount(quiet);
    click(chip(v.host, /Job 1: fix the menu/));
    expect(v.host.querySelector('[data-testid="step-live"]')!.textContent).toMatch(/No sign of life for 1 min/);
    v.unmount();
  });
  it('a running tool chip shows the code it typed and what it was asked; before it runs, the typing is a step of its own', () => {
    const code = '<!doctype html>\n<h1>Snorlax</h1>\n';
    const typing: ChatEvent[] = [
      { type: 'status', text: 'Writing with big-model…', at: now - 2000 },
      { type: 'live', stream: 'main', kind: 'code', step: 2, tool: 'write_file', file: 'index.html', text: code, at: now - 1000 },
    ];
    const v = mount(typing);
    const pending = chip(v.host, /Writing index\.html/);
    expect(pending.textContent).toContain('✍');
    click(pending);
    expect(v.host.querySelector('[data-testid="step-live-text"]')!.textContent).toContain('<h1>Snorlax</h1>');
    // The tool call runs: its chip holds the same code, and says what it was asked.
    const running: ChatEvent[] = [...typing, { type: 'tool', name: 'Writing index.html', status: 'start', at: now - 500, asked: 'project: p · path: index.html · content: 2 lines' }];
    v.rerender(running);
    const c = chip(v.host, /^🛠️ Writing index\.html/);
    click(c);
    const panel = v.host.querySelector('[data-testid="step-live"]')!;
    expect(panel.textContent).toContain('Asked: project: p · path: index.html');
    expect(panel.querySelector('[data-testid="step-live-text"]')!.textContent).toContain('<h1>Snorlax</h1>');
    // After the turn the chip keeps what was typed.
    v.rerender([...running, { type: 'tool', name: 'Writing index.html', status: 'done', detail: 'Wrote index.html (2 lines)', at: now }, { type: 'done', message: { id: 'a', role: 'assistant', text: 'Done.', createdAt: new Date().toISOString() } }], false);
    const after = v.host.querySelector('[data-testid="step-live"]');
    expect(after?.textContent ?? '').toContain('<h1>Snorlax</h1>');
    expect(after?.textContent ?? '').toContain('Wrote index.html (2 lines)');
    v.unmount();
  });
});

describe('R167 — the status line is said once', () => {
  it('the box does not repeat the status shown above it, and says the last other thing instead', () => {
    const events: ChatEvent[] = [
      { type: 'tool', name: 'Writing a.css', status: 'done', at: now - 9000 },
      { type: 'status', text: 'Step 2: reads the results… 5s', at: now - 6000 },
      { type: 'status', text: 'Step 2: reads the results… 10s', at: now - 1000 },
    ];
    const { host, unmount } = mount(events);
    expect(host.textContent!.match(/reads the results/g)).toHaveLength(1);
    expect(host.querySelector('[data-testid="live-last"]')!.textContent).toMatch(/Last: ✓ Writing a\.css/);
    expect(host.textContent).not.toMatch(/No sign of life/);
    unmount();
  });
});
