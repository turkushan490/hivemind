// R302: a workflow that looks at pictures is a real one (search or sent-in pictures → a vision block → text), and a
// workflow written as text is sent back to the real tool.
import type { CanvasGraph, Chat, ChatEvent } from '@hivemind/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AgentTool } from '../src/agent/chatAgent.js';
import { workflowAsText } from '../src/agent/shownWork.js';
import { fakeProvider, testApp } from './helpers.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const searched: string[] = [];
vi.mock('../src/services/imageSearch.js', async (orig) => ({
  ...(await orig<object>()),
  searchImages: async (q: string) => (searched.push(q), ['http://x/1.png', 'http://x/2.png', 'http://x/3.png']),
  downloadImages: async (urls: string[], n: number) => urls.slice(0, n).map((url) => ({ url, data: PNG, ext: 'png' })),
}));

export const SENTENCE = 'make a workflow in the chat for looking at Nidoking images and then making plain text describing the image';
const YAML = 'Here it is:\n```yaml\nworkflow:\n  name: Nidoking\nsteps:\n  - name: search\n    tool: image_search\n  - name: describe\n    tool: vision\n```';

let app: FastifyInstance;
let runs: typeof import('../src/events/runs.js');
let builder: typeof import('../src/builder/index.js');
let agent: typeof import('../src/agent/chatAgent.js');
beforeAll(async () => {
  ({ app } = await testApp('r302'));
  runs = await import('../src/events/runs.js');
  builder = await import('../src/builder/index.js');
  agent = await import('../src/agent/chatAgent.js');
});
afterAll(() => app.close());

const design = { nodes: [{ id: 'q', type: 'input' }, { id: 's', type: 'search', searchFor: 'pictures', count: 9 }, { id: 'v', type: 'llm', model: 'p|m', prompt: 'Describe: {{input}}' }, { id: 'out', type: 'output' }], edges: [['q', 's'], ['s', 'v'], ['v', 'out']] };
const toGraph = () => builder.toGraph(design as never, [{ providerId: 'p', model: 'm', sizeBytes: 5e9, vision: true }] as never).graph;
const runGraph = async (graph: CanvasGraph, question: string) => {
  const p = fakeProvider(() => 'A purple Pokémon with a horn.');
  const id = runs.startRun({ ownerId: 'u1', canvasId: null, graph, question, resolve: async () => p } as never);
  for (let i = 0; i < 300; i++) {
    const r = await app.inject({ url: `/api/runs/${id}`, headers: { authorization: 'Bearer hm_u1' } });
    if (r.statusCode === 200 && !['running', 'queued'].includes(r.json().status)) return { run: r.json(), calls: p.calls };
    await new Promise((x) => setTimeout(x, 10));
  }
  throw new Error('the run did not finish');
};

describe('a workflow that looks at pictures', () => {
  it('the designer has the picture search, at most as many as one model call can see', () => {
    const g = toGraph();
    expect(g.nodes.find((n) => n.type === 'search')!.config).toMatchObject({ searchFor: 'pictures', count: 4 });
    expect(builder.pictureLookers(g)).toEqual(['v']);
    expect(builder.toBuilderCanvas(g).nodes.find((n) => n.type === 'search')).toMatchObject({ searchFor: 'pictures' });
  });
  it('runs: finds pictures, the vision model gets them, the text comes out', async () => {
    const { run, calls } = await runGraph(toGraph(), 'Nidoking');
    expect(run).toMatchObject({ status: 'done', final: 'A purple Pokémon with a horn.' });
    expect(searched.at(-1)).toBe('Nidoking');
    expect(JSON.stringify(calls[0].messages.map((m) => m.images?.length ?? 0))).toMatch(/3/);
  });
  it('sent-in pictures are used, nothing is searched', async () => {
    const { run } = await runGraph(toGraph(), 'Nidoking');
    const link = /!\[[^\]]*\]\(hm-file:[^)]+\)/.exec(JSON.stringify(run))![0];
    const n = searched.length;
    const { calls } = await runGraph(toGraph(), `What is this?\n${link}`);
    expect(searched).toHaveLength(n);
    expect(calls[0].messages.flatMap((m) => m.images ?? [])).toHaveLength(1);
  });
});

describe('the supervisor and the level', () => {
  it('sees what the workflow run gave', async () => {
    const { supervisorMessages } = await import('../src/agent/supervisor.js');
    const said = String(supervisorMessages({ goal: 'g', plan: [], todo: [], did: ['make_workflow: x'], result: `Job 1:\n${'line '.repeat(60)}De zee is blauw` })[1].content);
    expect(said).toContain('De zee is blauw');
  });
  it('looking up and pictures are never for the easy model', () => {
    const fb = agent.heuristicPlan('hello', false);
    const level = (intents: string[], more = {}) => agent.parsePlan(JSON.stringify({ level: 'easy', action: 'answer', intents, ...more }), fb).level;
    expect([level(['answer']), level(['search']), level(['answer'], { web: true }), level(['picture'], { action: 'images' }), level([], { workflow: true })]).toEqual(['easy', 'normal', 'normal', 'normal', 'normal']);
  });
});

describe('a workflow written as text', () => {
  it.each([
    [YAML, true],
    ['{"name":"x","nodes":[{"id":"a"}]}', true],
    ['name: CI\non: push\njobs:\n  build:\n    runs-on: ubuntu\n    steps:\n      - uses: actions/checkout\n      - run: npm test', false],
    ['The steps: first you search, then you look.', false],
    ['Steps:\nBoil the water and add tea.', false],
  ])('%#', (t, yes) => expect(workflowAsText(t)).toBe(yes));

  it('goes back to make_workflow in a normal chat; the plan says workflow, no picture is made', async () => {
    const made: unknown[] = [];
    const tool = (name: string, run: AgentTool['run']): AgentTool => ({ def: { type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {} } } }, label: () => name, run });
    let n = 0;
    const stream = async function* (_o: string, _m: string, req: { messages: { role: string; content: string }[] }) {
      const s = String(req.messages[0]?.content ?? '');
      if (s.startsWith('You plan ONE turn')) yield { type: 'token', text: '{"why":"a workflow","workflow":true,"intents":["pictures"],"level":"easy","action":"images","count":4}' };
      else if (s.startsWith("You check an assistant's")) yield { type: 'token', text: '{"ok":true}' };
      else if (++n === 1) yield { type: 'token', text: YAML };
      else if (n === 2) yield { type: 'tool_call', index: 0, id: 'c1', name: 'make_workflow', arguments: '{"task":"look at pictures and describe them","question":"Nidoking"}' };
      else yield { type: 'token', text: 'The workflow is saved and ran.' };
      yield { type: 'done', inputTokens: 10 };
    };
    const three = { easy: 'p/a', normal: 'p/a', hard: 'p/a' };
    const evs: ChatEvent[] = [];
    for await (const e of agent.chatAgentTurn(
      { ownerId: 'u1', chat: { id: 'c1', title: 'T', lock: 'locked', preset: 'agent', attachments: [], artifacts: [], createdAt: '', updatedAt: '' } as unknown as Chat, history: [], message: { id: 'm1', role: 'user', text: SENTENCE, createdAt: '' }, attachments: [], signal: new AbortController().signal } as never,
      { settings: () => ({ locked: three, unlocked: three, planner: { locked: 'p/plan', unlocked: 'p/plan' } }), stream, tools: () => [tool('make_workflow', async (a) => (made.push(a), { text: 'Saved workflow as "Nidoking".' })), tool('make_pictures', async () => { throw new Error('no pictures'); })] } as never,
    ))
      evs.push(e);
    expect(made).toHaveLength(1);
    expect(JSON.stringify(evs)).toMatch(/No workflow was made yet/);
    const done = evs.find((e) => e.type === 'done') as Extract<ChatEvent, { type: 'done' }>;
    expect(done.message.text).toContain('saved and ran');
    expect(done.message.text).not.toContain('steps:');
    expect(evs.some((e) => e.type === 'image')).toBe(false);
  });
});
