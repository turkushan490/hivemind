// R298: a workflow made in a chat uses the right model per block, a change only changes what was asked, and HiveBot
// chats stay in the list at night.
import type { CanvasGraph, CanvasNode } from '@hivemind/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { CatalogEntry } from '../src/agent/modelCatalog.js';
import { chain, node, testApp } from './helpers.js';

let app: FastifyInstance;
let db: Awaited<ReturnType<typeof testApp>>['db'];
let wm: typeof import('../src/agent/workflowModels.js');
beforeAll(async () => {
  ({ app, db } = await testApp('r298'));
  wm = await import('../src/agent/workflowModels.js');
});
afterAll(() => app.close());
afterEach(() => vi.unstubAllGlobals());

const model = (name: string, scores: CatalogEntry['scores'] = {}, o: Partial<CatalogEntry> = {}): CatalogEntry => ({
  id: `p/${name}`, sizeGB: 6, where: 'gpu', tps: 50, typeTags: ['chat'], userTags: [], scores, strengths: [], weaknesses: [], ...o,
});
const ref = (name: string) => ({ providerId: 'p', model: name });
const on = (g: CanvasGraph, id: string) => g.nodes.find((n) => n.id === id)!.config.model?.model;
const flow = (...m: (string | undefined)[]) => chain(node('q', 'input'), ...m.map((x, i) => node(`b${i}`, 'llm', x ? { model: ref(x) } : {}, `Block ${i}`)), node('out', 'output'));
const LOCK = { lock: 'unlocked' as const };

const LIMITED = model('plain:9b', { chat: 99, instructions: 99, code: 99, planning: 99 });
const WRITER = model('writer-abliterated:8b', { chat: 90, instructions: 88, code: 40, planning: 60 });
const CODER = model('coder-abliterated:9b', { chat: 70, instructions: 70, code: 92, planning: 85 });
const SEER = model('seer-abliterated:8b', { chat: 60, instructions: 60, vision: 88 }, { typeTags: ['chat', 'vision'] });
const HUGE = model('huge-abliterated:35b', { chat: 99, instructions: 99, code: 99, planning: 99 }, { sizeGB: 22 });
const ALL = [LIMITED, WRITER, CODER, SEER, HUGE];

describe('which model a block gets', () => {
  it('never one with content limits or one too big for the fast card, whatever the designer wrote', () => {
    const p = wm.planModels(flow('plain:9b', 'huge-abliterated:35b'), ALL, { ...LOCK, cardGB: 10 });
    expect(on(p.graph, 'b0')).toBe('writer-abliterated:8b');
    expect(on(p.graph, 'b1')).toBe('writer-abliterated:8b');
    expect(p.lines[0]).toBe('Block 0: writer-abliterated:8b (writing 89%)');
  });
  it('the best one for the kind of work: code, pictures, writing', () => {
    const works = new Map([['b0', 'code'], ['b1', 'vision'], ['b2', 'writing']] as const);
    const p = wm.planModels(flow('writer-abliterated:8b', 'writer-abliterated:8b', undefined), ALL, { ...LOCK, cardGB: 10, works: new Map(works) });
    expect(['b0', 'b1', 'b2'].map((b) => on(p.graph, b))).toEqual(['coder-abliterated:9b', 'seer-abliterated:8b', 'writer-abliterated:8b']);
  });
  it('nearly as good: one model for all blocks, and the one of the chat when it is good enough', () => {
    const a = model('a-abliterated', { chat: 84, instructions: 84, code: 80 });
    const b = model('b-abliterated', { chat: 80, instructions: 80, code: 85 });
    const works = new Map([['b0', 'code' as const], ['b1', 'writing' as const]]);
    const p = wm.planModels(flow(undefined, undefined), [a, b], { ...LOCK, works });
    expect(on(p.graph, 'b0')).toBe(on(p.graph, 'b1'));
    expect(on(wm.planModels(flow(undefined, undefined), [a, b], { ...LOCK, works, chatModel: 'p/a-abliterated' }).graph, 'b0')).toBe('a-abliterated');
    expect(on(wm.planModels(flow(undefined, undefined), [a, b], { ...LOCK, works, chatModel: 'p/b-abliterated' }).graph, 'b1')).toBe('b-abliterated');
  });
  it('a model the user named stays, and he hears it when it breaks a rule', () => {
    const named = wm.namedModels('Write it with plain:9b, then translate.', ALL);
    expect(named).toEqual(['p/plain:9b']);
    const p = wm.planModels(flow('plain:9b', 'writer-abliterated:8b'), ALL, { ...LOCK, cardGB: 10, named });
    expect(on(p.graph, 'b0')).toBe('plain:9b');
    expect(p.notes.join()).toMatch(/plain:9b was asked for and is used, but it has content limits; writer-abliterated:8b/);
    expect(wm.namedModels('explain:9b the writer-abliterated:8bit case', ALL)).toEqual([]);
  });
  it('models side by side stay different; the ones that are not allowed make place', () => {
    const g = chain(node('q', 'input'), node('d', 'debate', { models: [ref('plain:9b'), ref('coder-abliterated:9b')] }), node('out', 'output'));
    const ids = wm.planModels(g, ALL, { ...LOCK, cardGB: 10 }).graph.nodes[1].config.models!.map((m) => m.model);
    expect(ids).toEqual(['writer-abliterated:8b', 'coder-abliterated:9b']);
  });
  it('nothing known, or only models with limits: no crash and still a model', () => {
    const g = flow('plain:9b');
    expect(wm.planModels(g, [], LOCK)).toEqual({ graph: g, lines: [], notes: [] });
    expect(on(wm.planModels(flow(undefined), [LIMITED], LOCK).graph, 'b0')).toBe('plain:9b');
    expect(wm.planModels(flow(undefined), [model('new-abliterated')], LOCK).lines).toEqual(['Block 0: new-abliterated (writing, not tested yet)']);
  });
  it('a model kept for unlocked chats never comes in a locked one', () => {
    const own = { ...WRITER, userTags: ['unlocked-only'] };
    expect(on(wm.planModels(flow(undefined), [own, CODER], { lock: 'locked' }).graph, 'b0')).toBe('coder-abliterated:9b');
    expect(on(wm.planModels(flow(undefined), [own, CODER], LOCK).graph, 'b0')).toBe('writer-abliterated:8b');
  });
  it('the designer: another model only when both are tested and it plans clearly better', () => {
    const o = { ...LOCK, cardGB: 10 };
    expect(wm.designerModel(ALL, 'p/writer-abliterated:8b', o)).toBe('p/coder-abliterated:9b');
    expect(wm.designerModel(ALL, 'p/coder-abliterated:9b', o)).toBe('p/coder-abliterated:9b');
    expect(wm.designerModel(ALL, 'p/seer-abliterated:8b', o)).toBe('p/seer-abliterated:8b');
    expect(wm.designerModel([], 'p/x', o)).toBe('p/x');
  });
  it('a saved workflow with a model that is gone: said, with what would fit', () => {
    expect(wm.goneModels(flow('old:7b', 'writer-abliterated:8b'), ALL, { ...LOCK, cardGB: 10 })).toEqual(['"Block 0" uses old:7b, which is not installed any more (writer-abliterated:8b would fit)']);
    expect(wm.goneModels(flow('old:7b'), [], LOCK)).toEqual([]);
  });
});

describe('a change only changes what was asked', () => {
  const at = (n: CanvasNode, x: number, y: number): CanvasNode => ({ ...n, position: { x, y } });
  const before: CanvasGraph = {
    ...flow('writer-abliterated:8b', 'coder-abliterated:9b'),
    nodes: [at(node('q', 'input'), 0, 0), at(node('b0', 'llm', { model: ref('m0'), prompt: 'Poem', temperature: 0.9 }, 'Poem'), 300, 40), at(node('b1', 'llm', { model: ref('m1'), prompt: 'Dutch' }, 'Dutch'), 600, 80), at(node('out', 'output'), 900, 0)],
  };
  it('blocks it did not name are put back as they were; the changed one keeps its place and hidden settings', () => {
    const after = { ...before, nodes: before.nodes.map((n) => ({ ...n, label: `${n.label} x`, position: { x: 1, y: 1 }, config: n.type === 'llm' ? { model: ref('other'), prompt: 'New' } : {} })) };
    const g = wm.onlyAsked(before, after, ['b0']);
    expect(g.nodes[2]).toEqual(before.nodes[2]);
    expect(g.nodes[1]).toMatchObject({ label: 'Poem x', position: { x: 300, y: 40 }, config: { prompt: 'New', temperature: 0.9 } });
  });
  it('a forgotten block comes back with its wires; a named one is really gone; a new one stands by its neighbours', () => {
    const cut: CanvasGraph = { nodes: before.nodes.filter((n) => n.id !== 'b1'), edges: [before.edges[0], { id: 'x', source: 'b0', target: 'out' }] };
    const back = wm.onlyAsked(before, cut, []);
    expect(back.nodes.map((n) => n.id).sort()).toEqual(['b0', 'b1', 'out', 'q']);
    expect(back.edges.some((e) => e.source === 'b0' && e.target === 'b1')).toBe(true);
    expect(wm.onlyAsked(before, cut, ['b1']).nodes.some((n) => n.id === 'b1')).toBe(false);
    const more = wm.onlyAsked(before, { nodes: [...before.nodes, node('n', 'llm')], edges: [...before.edges, { id: 'y', source: 'b0', target: 'n' }] }, ['n']);
    expect(more.nodes.at(-1)!.position).toEqual({ x: 300, y: 260 });
  });
});

describe('from the words to the workflow (a made-up Ollama)', () => {
  let asked: { model: string; messages: { content: string }[] }[] = [];
  const answer = (reply: unknown) => {
    asked = [];
    vi.stubGlobal('fetch', async (url: string, init?: { body?: string }) => {
      const u = String(url);
      const json = (v: unknown) => new Response(JSON.stringify(v), { headers: { 'content-type': 'application/json' } });
      if (u.endsWith('/api/tags')) return json({ models: [{ name: 'plain:9b', size: 6e9, details: {} }, { name: 'tale-abliterated:8b', size: 5e9, details: {} }] });
      if (u.endsWith('/api/ps')) return json({ models: [] });
      if (u.endsWith('/api/show')) return json({ capabilities: ['completion'], model_info: {} });
      if (u.endsWith('/api/chat')) {
        asked.push(JSON.parse(init!.body!));
        return new Response(`${JSON.stringify({ message: { content: JSON.stringify(reply) }, done: false })}\n${JSON.stringify({ message: { content: '' }, done: true, done_reason: 'stop' })}\n`);
      }
      return new Response('no', { status: 404 });
    });
  };
  const block = (id: string, o: object) => ({ id, type: 'llm', label: id, ...o });
  const canvas = (...b: object[]) => ({ nodes: [{ id: 'q', type: 'input' }, ...b, { id: 'out', type: 'output' }], edges: [] as [string, string][] });
  const design = async (o: { message: string; current?: CanvasGraph; repairOf?: string }) => {
    const { defaultChatDeps } = await import('../src/agent/chatAgentDeps.js');
    return defaultChatDeps().designWorkflow!({ ownerId: 'u1', modelId: 'ol/tale-abliterated:8b', signal: new AbortController().signal, lock: 'unlocked', ...o });
  };
  beforeAll(() => {
    db.prepare("INSERT INTO providers (id, preset, kind, name, base_url, local) VALUES ('ol', 'ollama', 'ollama', 'Ollama', 'http://ol.test:11434', 1)").run();
  });

  it('the designer sees only the allowed models with their facts; a model with limits is replaced and it is said', async () => {
    answer({ reply: 'A poem.', canvas: canvas(block('Poem', { model: 'ol|plain:9b', prompt: 'Poem about {{question}}', work: 'writing' })) });
    const d = await design({ message: 'Write a poem' });
    const system = asked[0].messages[0].content;
    expect(system).toContain('ol|tale-abliterated:8b');
    expect(system).toContain('not tested');
    expect(system).not.toContain('ol|plain:9b');
    expect(on(d.graph as CanvasGraph, 'Poem')).toBe('tale-abliterated:8b');
    expect(d.models).toEqual(['Poem: tale-abliterated:8b (writing, not tested yet)']);
  });
  it('a change to a saved workflow: the other blocks and every model stay, unless he asks for another model', async () => {
    const saved = chain(node('q', 'input'), node('Poem', 'llm', { model: { providerId: 'ol', model: 'plain:9b' }, prompt: 'Poem', temperature: 0.7 }, 'Poem'), node('Dutch', 'llm', { model: { providerId: 'ol', model: 'plain:9b' }, prompt: 'Dutch' }, 'Dutch'), node('out', 'output'));
    const written = { ...canvas(block('Poem', { model: 'ol|tale-abliterated:8b', prompt: 'Poem in six lines' }), block('Dutch', { model: 'ol|tale-abliterated:8b', prompt: 'Rewritten without asking' })), edges: [['q', 'Poem'], ['Poem', 'Dutch'], ['Dutch', 'out']] };
    answer({ reply: 'Six lines now.', changed: ['Poem'], canvas: written });
    const g = (await design({ message: 'Make the poem six lines', current: saved })).graph as CanvasGraph;
    expect(g.nodes.find((n) => n.id === 'Dutch')).toEqual(JSON.parse(JSON.stringify(saved.nodes[2])));
    expect(g.nodes.find((n) => n.id === 'Poem')!.config).toEqual({ model: { providerId: 'ol', model: 'plain:9b' }, prompt: 'Poem in six lines', temperature: 0.7 });
    answer({ reply: 'Better model.', changed: ['Poem'], newModels: true, canvas: written });
    const h = (await design({ message: 'Give the poem block a better model', current: saved })).graph as CanvasGraph;
    expect([on(h, 'Poem'), on(h, 'Dutch')]).toEqual(['tale-abliterated:8b', 'plain:9b']);
  });
});

describe('HiveBot chats at night', () => {
  it('stay in the list unless the owner chose the archive', async () => {
    const night = await import('../src/services/hivebotNight.js');
    expect(night.hiveBotNightSettings('nobody').mode).toBe('memory');
    night.setHiveBotNight('u1', { mode: 'archive' });
    expect(night.hiveBotNightSettings('u1').mode).toBe('archive');
  });
});
