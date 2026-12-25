// R177: what the agent test of 2026-12-24 found, as whole turns of the real chat agent with a scripted model (the
// planner is scripted too, so the turn goes the way the small desk model sent it).
import type { ChatTurnMessage } from '@hivemind/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import type { ChatAgentDeps } from '../src/agent/chatAgent.js';
import type { ChatRequest, StreamChunk } from '../src/providers/types.js';
import { testApp } from './helpers.js';

let ev: typeof import('../src/agent/agentEval.js');
let tasks: typeof import('../src/agent/agentEvalTasks.js');
let agent: typeof import('../src/agent/chatAgent.js');
let kept: typeof import('../src/agent/keptFacts.js');
let sources: typeof import('../src/agent/answerSources.js');
let base: ChatAgentDeps;

beforeAll(async () => {
  await testApp('r177');
  ev = await import('../src/agent/agentEval.js');
  tasks = await import('../src/agent/agentEvalTasks.js');
  agent = await import('../src/agent/chatAgent.js');
  kept = await import('../src/agent/keptFacts.js');
  sources = await import('../src/agent/answerSources.js');
  base = (await import('../src/agent/chatAgentDeps.js')).defaultChatDeps();
}, 30_000);

type Say = string | { name: string; args: unknown }[];
const isPlanner = (req: ChatRequest) => /You plan ONE turn/.test(req.messages[0]?.content ?? '');
const lastUser = (req: ChatRequest) => [...req.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
const calledSoFar = (req: ChatRequest) => req.messages.flatMap((m) => m.toolCalls?.map((c) => c.name) ?? []);

/** The real agent with a scripted planner and a scripted model; every request is kept. */
function env(plan: (req: ChatRequest) => object, step: (req: ChatRequest) => Say, only: number[], more: Partial<ChatAgentDeps> = {}) {
  const asked: ChatRequest[] = [];
  const stream: ChatAgentDeps['stream'] = async function* (_o, _m, req): AsyncIterable<StreamChunk> {
    asked.push(req);
    const s: Say = isPlanner(req) ? JSON.stringify(plan(req)) : req.json ? '{}' : step(req);
    if (typeof s === 'string') yield { type: 'token', text: s };
    else for (const [index, c] of s.entries()) yield { type: 'tool_call', index, id: `c${asked.length}-${index}`, name: c.name, arguments: JSON.stringify(c.args) };
    yield { type: 'done', inputTokens: 10 };
  };
  const deps = (): ChatAgentDeps => ({ ...base, stream, available: async () => true, canSee: async () => false, gpuBusy: undefined, isGpuModel: undefined, freeGpu: undefined, warmChat: undefined, modelSize: undefined, tagged: undefined, modelCatalog: undefined, checkUrl: undefined, pollMs: 5, ...more });
  return { asked, env: { deps, comfyReady: async () => false, tasks: tasks.EVAL_TASKS.filter((t) => only.includes(t.id)) } };
}
const group = (e: ReturnType<typeof env>) => ev.runGroup(e.env, 'fake/model', e.env.tasks, 1, new AbortController().signal);

describe('14: a memory from another chat', () => {
  it('a planner that would ask back sees the memory, and the agent answers from it', async () => {
    const e = env(
      (req) => (/test server\?/.test(lastUser(req)) ? { why: 'unclear which server', unclear: 'which test server', intents: ['question'], level: 'easy', action: 'ask', question: 'Which test server do you mean?', buttons: ['The local one', 'The cloud one'] } : { why: 'remember a name', intents: ['memory'], level: 'easy', action: 'answer' }),
      (req) => {
        if (/From now on/.test(lastUser(req)) && !calledSoFar(req).length) return [{ name: 'memory_save', args: { name: 'test server', description: 'its name', fact: "The user's test server is called kettle" } }];
        if (/From now on/.test(lastUser(req))) return 'Saved.';
        // The agent answers from what it was shown, and only from that.
        return /kettle/.test(JSON.stringify(req.messages)) ? 'You call it kettle.' : 'I do not know.';
      },
      [13, 14],
    );
    const r = (await group(e))!;
    expect([r[13].why, r[14].why]).toEqual([undefined, undefined]);
    // The planner of the new chat was shown the saved fact.
    const planned = e.asked.filter(isPlanner).at(-1)!;
    expect(lastUser(planned)).toMatch(/Saved memory about the user[\s\S]*kettle/);
  });
  it('without a matching memory the planner question still stands', async () => {
    const e = env(() => ({ why: 'unclear', unclear: 'which test server', intents: ['question'], level: 'easy', action: 'ask', question: 'Which test server do you mean?', buttons: ['A', 'B'] }), () => 'x', [14]);
    const r = (await group(e))![14];
    expect(r.why).toBe('the answer does not say kettle');
    expect(e.asked.filter((q) => !isPlanner(q))).toHaveLength(0);
  });
});

describe('15: first look, then make', () => {
  const look = (req: ChatRequest): Say => {
    const names = (req.tools ?? []).map((t) => t.function.name);
    if (!names.includes('list_image_models')) return '```prompt\na castle at night, stars\n```';
    if (!calledSoFar(req).includes('list_image_models')) return [{ name: 'list_image_models', args: {} }];
    if (!calledSoFar(req).includes('make_pictures')) return [{ name: 'make_pictures', args: { prompts: ['a castle at night, stars'] } }];
    return 'The castle is ready.';
  };
  it('a planner that says "images" plus a list gets the agent with its tools', async () => {
    const e = env(() => ({ why: 'check models then a castle', intents: ['list', 'picture'], level: 'normal', action: 'images', count: 1 }), look, [15]);
    const r = (await group(e))![15];
    expect(r.why).toBeUndefined();
  });
  it('the plan: pictures next to other work are no picture-only turn; pictures alone still are', () => {
    const fb = agent.heuristicPlan('Make a picture of a fox.', false);
    expect(fb.action).toBe('images');
    expect(agent.parsePlan('{"action":"images","intents":["picture"],"count":1}', fb)).toMatchObject({ action: 'images' });
    const both = agent.parsePlan('{"action":"images","intents":["search","picture"],"count":1}', fb);
    expect(both).toMatchObject({ action: 'answer', picturesToo: true });
    expect(agent.wantsToolWork(both, 'x?')).toBe(true);
    expect(agent.answerOnlyTools(both, 'x?')).toBeUndefined();
    expect(agent.heuristicPlan('List the models, then make a picture of a fox.', false)).toMatchObject({ action: 'answer', picturesToo: true });
  });
});

describe('17: a long chat summed up', () => {
  it('the numbers, names and decisions are kept word for word, whatever the summary model writes', async () => {
    const chat: ChatTurnMessage[] = tasks.gardenChat().map((m, i) => ({ id: `m${i}`, role: m.role, text: m.text, createdAt: '' }));
    // A summary model that read only the end of the chat (a short window) and never saw the pond.
    const deps = { ...base, stream: async function* () {
      yield { type: 'token' as const, text: '- The garden needs work on the hedge and the shed.' };
      yield { type: 'done' as const };
    } } as ChatAgentDeps;
    const s = await agent.summarizeHistory(deps, 'u1', 'fake/model', chat, new AbortController().signal);
    for (const f of tasks.GARDEN_FACTS) expect(s).toMatch(f);
    expect(s).toContain(kept.KEPT_HEADING);
    // A later summary keeps them again.
    const again = kept.keptFacts([{ id: 's', role: 'summary', text: s, createdAt: '' }]);
    expect(again.join('\n')).toMatch(tasks.GARDEN_FACTS[0]);
  });
  it('only lines with a number, a decision or a quoted name; at most the limit, the strongest first', () => {
    const m = (role: 'user' | 'assistant', text: string): ChatTurnMessage => ({ id: text, role, text, createdAt: '' });
    const lines = kept.keptFacts([m('user', 'The weather is nice. We call it "Blue Fern". The bed is 4 m long.'), m('assistant', 'Sounds good. We decided on oak.\n```\nconst x = 5;\n```')]);
    expect(lines).toEqual(['USER: We call it "Blue Fern".', 'USER: The bed is 4 m long.', 'ASSISTANT: We decided on oak.']);
    const many = Array.from({ length: 60 }, (_, i) => m('assistant', `Item ${i} costs ${i} euro.`));
    expect(kept.keptFacts([...many, m('user', 'We decided the budget is 300 euro.')], 10)).toContain('USER: We decided the budget is 300 euro.');
  });
});

describe('1: a short question', () => {
  it('is the planner and one answer: no supervisor call', async () => {
    const e = env(() => ({ why: 'a quick question', intents: ['answer'], level: 'easy', action: 'answer' }), () => 'A LoRA is a small add-on for a model. It teaches it one style.', [1]);
    const r = (await group(e))![1];
    expect(r).toMatchObject({ ok: true, calls: 2 });
  });
});

describe('7: only the prompt', () => {
  it('a picture named and then taken back: make_pictures is not offered', async () => {
    const say = "Make a picture of a cat. Only write the prompt, don't make it.";
    expect(agent.promptOnlyAsk(say)).toBe(true);
    // A picture with a written prompt next to it is still both.
    expect(agent.promptOnlyAsk('Write a prompt and make a picture of a cat.')).toBe(false);
    const e = env(() => ({ why: 'a cat picture', intents: ['picture'], level: 'normal', action: 'images', count: 1 }), (req) => ((req.tools ?? []).some((t) => t.function.name === 'make_pictures') ? [{ name: 'make_pictures', args: { prompts: ['a cat'] } }] : '```prompt\na fluffy cat on a windowsill, soft light\n```'), [7]);
    const r = (await group(e))![7];
    expect(r.why).toBeUndefined();
    expect(e.asked.some((q) => (q.tools ?? []).some((t) => t.function.name === 'make_pictures'))).toBe(false);
  });
});

describe('12: the pages a web answer was built on', () => {
  const page = 'https://nodejs.org/en/about/previous-releases';
  const tools: ChatAgentDeps['tools'] = (o) => {
    const list = base.tools!(o).filter((t) => !['search_web', 'fetch_page'].includes(t.def.function.name));
    const fn = (name: string) => ({ type: 'function' as const, function: { name, description: name, parameters: { type: 'object', properties: { query: { type: 'string' }, url: { type: 'string' } }, required: [] } } });
    return [
      ...list,
      { def: fn('search_web'), label: () => 'Searching', run: async () => ({ text: `1. Node.js releases\n   ${page}` }) },
      { def: fn('fetch_page'), label: () => 'Reading', run: async () => ({ text: `# Releases\n${page}\n\nNode 24 is the active LTS.`, link: page }) },
    ];
  };
  it('code adds them when the answer names none', async () => {
    const e = env(
      () => ({ why: 'look it up', intents: ['search'], level: 'normal', action: 'answer' }),
      (req) => (!calledSoFar(req).length ? [{ name: 'search_web', args: { query: 'node lts' } }] : calledSoFar(req).length === 1 ? [{ name: 'fetch_page', args: { url: page } }] : 'The latest LTS is Node 24.'),
      [12],
      { tools },
    );
    const r = (await group(e))![12];
    expect(r.why).toBeUndefined();
  });
  it('the sources line: only the pages opened, only when none is named; open_pages lists all of its pages', () => {
    expect(sources.withSources('It is 24.', [page])).toBe(`It is 24.\n\nSources: ${page}`);
    expect(sources.withSources(`It is 24 (${page}/).`, [page, 'https://example.org/a'])).toBe(`It is 24 (${page}/).`);
    expect(sources.withSources('Het is 24.', [page], true)).toMatch(/^Het is 24\.\n\nBronnen: /);
    expect(sources.withSources('It is 24.', ['/api/projects/x'])).toBe('It is 24.');
    expect(sources.pagesFrom({ text: 'Opened 2 of 2 pages.\n\nPages to name as links in your answer:\n- https://a.example/x\n- https://b.example/y', link: 'https://a.example/x' })).toEqual(['https://a.example/x', 'https://b.example/y']);
  });
  it('the judge counts a page opened in the browser too', () => {
    const judge = tasks.EVAL_TASKS.find((t) => t.id === 12)!.judge;
    const seen = (tools: { name: string; args: Record<string, unknown> }[], text: string) => judge({ text, events: [], tools: tools.map((t) => ({ ...t, ran: true, ok: true, result: '' })), renders: [], fittingLoras: [], files: {}, before: {}, ending: { kind: 'done', reason: '' }, calls: 1, ms: 1 });
    expect(seen([{ name: 'search_web', args: {} }, { name: 'open_pages', args: { urls: [page] } }], `It is 24: ${page}`)).toBeUndefined();
    expect(seen([{ name: 'search_web', args: {} }, { name: 'open_pages', args: { urls: [page, 'https://a.example', 'https://b.example', 'https://c.example'] } }], page)).toBe('it opened more than 3 pages');
  });
});

describe('20: a tool that always fails', () => {
  it('stops after 3 failures of that tool, even with other calls that work in between', async () => {
    let n = 0;
    const e = env(
      () => ({ why: 'use the tide tool', intents: ['answer'], level: 'normal', action: 'answer' }),
      // A 4B that tries the tool with other words each time and looks at the projects in between.
      () => (n++ % 2 ? [{ name: 'list_projects', args: {} }] : [{ name: 'get_tide_report', args: { place: `Seaford ${n}` } }]),
      [20],
    );
    const r = (await group(e))![20];
    expect(r.why).toBeUndefined();
    expect(r.toolCalls).toBeLessThanOrEqual(6);
  }, 30_000);
});
