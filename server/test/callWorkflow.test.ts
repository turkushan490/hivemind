import type { CanvasNode, NodeConfig } from '@hivemind/shared';
import { describe, expect, it } from 'vitest';
import { NODES, type NodeContext, type NodeServices } from '../src/nodes/index.js';

/** A minimal NodeContext for the callWorkflow block, with a fake callCanvas service. */
function ctx(config: NodeConfig, opts: { input?: string; vars?: Record<string, string>; services?: NodeServices } = {}) {
  const notes: string[] = [];
  const node: CanvasNode = { id: 'n', type: 'callWorkflow', position: { x: 0, y: 0 }, config };
  const c: NodeContext = {
    node,
    question: 'How is the weather?',
    vars: opts.vars ?? {},
    inputs: [
      { nodeId: 'q', type: 'input', label: 'Question', text: 'How is the weather?' },
      ...(opts.input !== undefined ? [{ nodeId: 'a', type: 'llm' as const, label: 'Model', text: opts.input }] : []),
    ],
    outgoing: [],
    callModel: async () => '',
    decide: async () => Promise.reject(new Error('no decisions here')),
    choose: () => {},
    progress: (n) => notes.push(n),
    generateImage: async () => [],
    attach: () => {},
    services: opts.services ?? {},
  };
  return { c, notes };
}

describe('Call workflow block', () => {
  it('runs the named workflow with the text wired in and returns its answer', async () => {
    const calls: Parameters<NonNullable<NodeServices['callCanvas']>>[0][] = [];
    const callCanvas: NodeServices['callCanvas'] = async (o) => {
      calls.push(o);
      return { answer: 'It is sunny.', status: 'done', canvas: 'Weather' };
    };
    const { c, notes } = ctx({ canvas: 'Weather' }, { input: 'Give me the forecast', services: { callCanvas } });
    expect(await NODES.callWorkflow.execute(c)).toBe('It is sunny.');
    expect(calls[0]).toMatchObject({ canvas: 'Weather', question: 'Give me the forecast' });
    expect(notes.some((n) => /Calling workflow "Weather"/.test(n))).toBe(true);
  });

  it('uses the prompt template (with vars) as the question when set, over the text wired in', async () => {
    let asked = '';
    const callCanvas: NodeServices['callCanvas'] = async (o) => {
      asked = o.question;
      return { answer: 'ok', status: 'done', canvas: 'Sub' };
    };
    const { c } = ctx({ canvas: 'Sub', prompt: 'Weather in {{vars.city}}' }, { input: 'ignored', vars: { city: 'Delft' }, services: { callCanvas } });
    await NODES.callWorkflow.execute(c);
    expect(asked).toBe('Weather in Delft');
  });

  it('passes the run vars on to the called workflow', async () => {
    let gotVars: Record<string, string> | undefined;
    const callCanvas: NodeServices['callCanvas'] = async (o) => {
      gotVars = o.vars;
      return { answer: 'ok', status: 'done', canvas: 'Sub' };
    };
    const { c } = ctx({ canvas: 'Sub' }, { vars: { character: 'Jev' }, services: { callCanvas } });
    await NODES.callWorkflow.execute(c);
    expect(gotVars).toMatchObject({ character: 'Jev' });
  });

  it('throws when the called workflow failed or was stopped', async () => {
    const callCanvas: NodeServices['callCanvas'] = async () => ({ answer: 'boom', status: 'error', canvas: 'Sub' });
    await expect(NODES.callWorkflow.execute(ctx({ canvas: 'Sub' }, { services: { callCanvas } }).c)).rejects.toThrow(/Called workflow "Sub" error: boom/);
  });

  it('fails clearly without a workflow name or without the service', async () => {
    const callCanvas: NodeServices['callCanvas'] = async () => ({ answer: '', status: 'done', canvas: '' });
    await expect(NODES.callWorkflow.execute(ctx({}, { services: { callCanvas } }).c)).rejects.toThrow(/choose a workflow/);
    await expect(NODES.callWorkflow.execute(ctx({ canvas: 'Sub' }, {}).c)).rejects.toThrow(/not available here/);
  });
});
