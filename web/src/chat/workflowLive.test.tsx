// R197: the live workflow card is drawn from run events alone: blocks in their real order, the running one, ticks with
// time, errors, the For each counter, the step in words, a tapped block's input and output, and the folded runs list.
import type { CanvasGraph, ChatEvent, RunEvent } from '@hivemind/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { applyEvent, type NodeView } from '../run/state';
import { liveModel, stepWords, WorkflowPicture, workflowRuns } from './WorkflowLive';

const M = { providerId: 'p', model: 'qwen3' };
const n = (id: string, type: CanvasGraph['nodes'][number]['type'], label?: string, config = {}) => ({ id, type, label, position: { x: 0, y: 0 }, config });
// Listed out of order on purpose: the card follows the wires.
const graph: CanvasGraph = {
  nodes: [n('out', 'output', 'Final answer'), n('page', 'llm', 'Write page', { model: M }), n('q', 'input', 'Question'), n('each', 'foreach', 'Each page'), n('all', 'collect', 'All pages')],
  edges: [
    { id: 'e1', source: 'q', target: 'each' },
    { id: 'e2', source: 'each', target: 'page' },
    { id: 'e3', source: 'page', target: 'all' },
    { id: 'e4', source: 'all', target: 'out' },
  ],
};
const fold = (evs: Partial<RunEvent>[]) => evs.reduce<Record<string, NodeView>>((v, e) => applyEvent(v, { runId: 'r', ts: 1000, ...e } as RunEvent), {});

describe('the live workflow card', () => {
  it('follows the run events: order, ticks with time, the running block, the loop counter and the step in words', () => {
    const views = fold([
      { type: 'node_done', nodeId: 'q', text: 'index.html\nabout.html', elapsedMs: 5 },
      { type: 'node_start', nodeId: 'each', ts: 1000 },
      { type: 'node_progress', nodeId: 'each', note: 'Item 3 of 5: contact.html' },
      { type: 'node_start', nodeId: 'page', ts: 2000 },
      { type: 'token', nodeId: 'page', text: '<html><body>Contact us' },
    ]);
    const m = liveModel(graph, views, 5000);
    expect(m.blocks.map((b) => b.id)).toEqual(['q', 'each', 'page', 'all', 'out']);
    expect(m.loop).toEqual({ i: 3, n: 5, item: 'contact.html' });
    expect(m.current?.id).toBe('page');
    expect(stepWords(m.current!)).toBe('Writing Write page with qwen3');
    const html = renderToStaticMarkup(<WorkflowPicture model={m} live />);
    expect(html).toMatch(/Item (<!-- -->)?3(<!-- -->)? of (<!-- -->)?5(<!-- -->)?: contact\.html/);
    expect(html).toContain('3 of 5');
    expect(html).toContain('Writing Write page with qwen3');
    expect(html).toContain('Contact us');
    expect(html).toMatch(/data-state="done"[\s\S]*✓/);
    expect(html).toContain('hm-wfl-beam');
    // The motion switches are there (system setting and the app's own).
    expect(html).toContain('prefers-reduced-motion');
    expect(html).toMatch(/html\[data-motion=("|&quot;)off("|&quot;)\]/);
  });
  it('an error is red with its reason; a tapped block shows what went in and came out; no light once it ended', () => {
    const views = fold([
      { type: 'node_done', nodeId: 'q', text: 'one page' },
      { type: 'node_done', nodeId: 'each', text: 'one page' },
      { type: 'error', nodeId: 'page', error: 'Model not found' },
    ]);
    const m = liveModel(graph, views);
    expect(m.failed).toBe(1);
    const html = renderToStaticMarkup(<WorkflowPicture model={m} picked="page" />);
    expect(html).toContain('text-red-300');
    expect(html).toContain('✕ Model not found');
    expect(html).toContain('What went in');
    expect(html).toContain('one page');
    expect(html).not.toContain('<span class="hm-wfl-beam"');
    expect(html).not.toContain('data-testid="workflow-now"');
  });
  it('a turn with several cards of one run keeps the newest status and its ids', () => {
    const evs: ChatEvent[] = [
      { type: 'workflow', id: 'job_1', name: 'Pages', status: 'running', runId: 'run_1', canvasId: 'wf1' },
      { type: 'token', text: 'x' },
      { type: 'workflow', id: 'job_1', name: 'Pages', status: 'done' },
      { type: 'workflow', id: 'wf2', name: 'Only saved', status: 'made', canvasId: 'wf2' },
    ];
    expect(workflowRuns(evs)).toEqual([
      { type: 'workflow', id: 'job_1', name: 'Pages', status: 'done', runId: 'run_1', canvasId: 'wf1' },
      { type: 'workflow', id: 'wf2', name: 'Only saved', status: 'made', canvasId: 'wf2' },
    ]);
  });
});
