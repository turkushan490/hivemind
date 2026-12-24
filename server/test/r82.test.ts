// R82: a small supervisor always runs before a turn ends (and after ~2 min without progress). Tested with a fake
// supervisor model: done / not done / timeout / garbage, the to-do contract, and its settings.
import { describe, expect, it } from 'vitest';
import type { Chat, ChatEvent, ChatModelSettings, ChatTurnMessage } from '@hivemind/shared';
import type { ChatRequest } from '../src/providers/types.js';
import { chatAgentTurn, type AgentTool, type ChatAgentDeps } from '../src/agent/chatAgent.js';
import { DEFAULT_CHAT_MODEL_SETTINGS, normalizeChatModelSettings } from '../src/agent/chatModelSettings.js';
import { SUPERVISOR_SCHEMA } from '../src/agent/schemas.js';
import { doneWhat, parseVerdict, supervise, supervisorLine, supervisorMessages, supervisorModels, todoContractOk } from '../src/agent/supervisor.js';

const SUP = 'ollama-cpu/qwen3.5:4b';
const SETTINGS: ChatModelSettings = {
  ...DEFAULT_CHAT_MODEL_SETTINGS,
  locked: { easy: 'p/4b', normal: 'p/9b', hard: 'p/8b' },
  unlocked: { easy: 'p/4b', normal: 'p/9b', hard: 'p/8b' },
  pictureReader: { locked: 'p/eye', unlocked: 'p/eye' },
  pictureChecker: { locked: 'p/eye', unlocked: 'p/eye' },
  planner: { locked: 'p/plan', unlocked: 'p/plan' },
  fastStep: { locked: '', unlocked: '' },
};
const at = new Date().toISOString();
const chat = (): Chat => ({ id: 'c82', title: 'Supervisor test', lock: 'locked', preset: 'agent', attachments: [], artifacts: [], createdAt: at, updatedAt: at });
const user = (text: string): ChatTurnMessage => ({ id: `u-${Math.random()}`, role: 'user', text, createdAt: at });
const listTool = (): AgentTool[] => [
  { def: { type: 'function', function: { name: 'list_projects', parameters: { type: 'object', properties: {} } } }, label: () => 'Looking at your projects', run: async () => ({ text: '2 projects: Gengar site, Fox game.' }) },
];

async function run(text: string, d: Partial<ChatAgentDeps>): Promise<ChatEvent[]> {
  const out: ChatEvent[] = [];
  const deps = { settings: () => SETTINGS, tools: listTool, supervisorTimeoutMs: 300, ...d } as ChatAgentDeps;
  for await (const ev of chatAgentTurn({ ownerId: 'u1', chat: chat(), history: [], message: user(text), attachments: [], signal: new AbortController().signal }, deps)) out.push(ev);
  return out;
}
const sup = (evs: ChatEvent[]) => evs.filter((e): e is Extract<ChatEvent, { type: 'supervisor' }> => e.type === 'supervisor');
const done = (evs: ChatEvent[]) => (evs.find((e) => e.type === 'done') as Extract<ChatEvent, { type: 'done' }>).message;

/** The planner, an agent that lists the projects then answers, and a supervisor that answers `verdicts` in turn. */
function fake(verdicts: (string | 'hang')[], o: { agentAnswers?: string[]; toolEveryTime?: boolean } = {}) {
  let supCalls = 0;
  let agentCalls = 0;
  const supReqs: ChatRequest[] = [];
  const agentReqs: ChatRequest[] = [];
  const answers = o.agentAnswers ?? ['You have 2 projects: Gengar site and Fox game.'];
  const stream: ChatAgentDeps['stream'] = async function* (_o, modelId, req: ChatRequest, signal) {
    if (modelId === 'p/plan') yield { type: 'token', text: '{"level":"normal","action":"answer","intents":["list"],"steps":["list the projects"],"why":"list"}' };
    else if (modelId.startsWith('ollama-cpu/')) {
      supReqs.push(req);
      const v = verdicts[Math.min(supCalls++, verdicts.length - 1)];
      if (v === 'hang') {
        await new Promise((res) => signal.addEventListener('abort', res, { once: true }));
        throw new Error('aborted');
      }
      yield { type: 'token', text: v };
    } else if (req.tools?.length) {
      agentCalls++;
      agentReqs.push(req);
      if (agentCalls === 1 || (o.toolEveryTime && agentCalls % 2 === 1)) yield { type: 'tool_call', index: 0, id: `t${agentCalls}`, name: 'list_projects', arguments: agentCalls === 1 ? '{}' : `{"page":${agentCalls}}` };
      else yield { type: 'token', text: answers[Math.min(agentCalls - 2, answers.length - 1)] };
    } else yield { type: 'token', text: '{"ok":true,"problems":[]}' };
    yield { type: 'done' };
  };
  return { stream, supReqs, agentReqs, calls: () => ({ sup: supCalls, agent: agentCalls }) };
}

describe('R82 supervisor — parsing and calling', () => {
  it('reads the JSON verdict, also inside other text or with string booleans', () => {
    expect(parseVerdict('{"done":true,"missing":[],"next":""}')).toEqual({ done: true, missing: [], next: '' });
    expect(parseVerdict('ok: {"done":"false","missing":"pictures","next":"make them","askUser":"null"}')).toEqual({ done: false, missing: ['pictures'], next: 'make them' });
    expect(parseVerdict('<think>hmm</think>{"done":false,"missing":["x"],"next":"y","askUser":"Which style?"}')?.askUser).toBe('Which style?');
  });
  it('garbage is no verdict', () => {
    for (const g of ['', 'yes it is done', '{"ok":true}', '{done:true', '[1,2]']) expect(parseVerdict(g), g).toBeUndefined();
  });
  it('the prompt is short: goal, plan, to-do, tools — no history', () => {
    const m = supervisorMessages({ goal: 'make 4 fox pictures', plan: ['pictures: 4 made and checked'], todo: [{ text: 'make pictures', status: 'todo' }], did: ['make_pictures: 0 pictures'], answer: 'Here are the prompts' });
    expect(m).toHaveLength(2);
    expect(m[1].content).toMatch(/GOAL: make 4 fox pictures/);
    expect(m[1].content).toMatch(/TO-DO: 1\. \[ \] make pictures/);
    expect(m[1].content).toMatch(/TOOLS DONE: make_pictures: 0 pictures/);
    expect(String(m[1].content).length).toBeLessThan(1500);
  });
  it('a timeout gives no verdict and never throws', async () => {
    const r = await supervise((_m, _r, s) => new Promise((_, rej) => s.addEventListener('abort', () => rej(new Error('x')))), ['a', 'b'], { goal: 'g', plan: [], todo: [], did: [] }, { timeoutMs: 30 });
    expect(r.verdict).toBeUndefined();
    expect(r.failed).toBe('timeout');
    expect(supervisorLine(r)).toMatch(/skipped \(no answer/);
  });
  it('a model that is not there falls back to the next one; garbage stops', async () => {
    const asked: string[] = [];
    const r = await supervise(
      async (m) => {
        asked.push(m);
        if (m === 'a') throw new Error('model not found');
        return '{"done":true,"missing":[],"next":""}';
      },
      ['a', 'b'],
      { goal: 'g', plan: [], todo: [], did: [] },
    );
    expect(asked).toEqual(['a', 'b']);
    expect(r.verdict?.done).toBe(true);
    expect(r.model).toBe('b');
    const g = await supervise(async () => 'I think so', ['a', 'b'], { goal: 'g', plan: [], todo: [], did: [] });
    expect(g.failed).toBe('garbage');
  });
  it('asks the CPU Ollama in JSON mode without thinking', async () => {
    let req: ChatRequest | undefined;
    await supervise(async (_m, r) => ((req = r), '{"done":true}'), [SUP], { goal: 'g', plan: [], todo: [], did: [] });
    expect(req).toMatchObject({ json: SUPERVISOR_SCHEMA, think: false, cpu: true });
  });
});

describe('R82 supervisor — settings', () => {
  it('defaults: qwen3.5:4b locked, the abliterated 4b unlocked, on the CPU, desk model as fallback', () => {
    const s = normalizeChatModelSettings({});
    expect(supervisorModels(s, 'locked')).toEqual(['ollama-cpu/qwen3.5:4b', 'ollama-cpu/hivemind-desk-cpu:latest']);
    expect(supervisorModels(s, 'unlocked')[0]).toBe('ollama-cpu/huihui_ai/qwen3-abliterated:4b-instruct-2507-q4_K_M');
    expect(supervisorModels(s, 'unlocked')[1]).toBe('ollama-cpu/hivemind-desk-unlocked:latest');
  });
  it('GPU moves the Ollama models to the GPU Ollama; off gives none; other providers stay', () => {
    const g = normalizeChatModelSettings({ supervisor: { on: 'gpu' } });
    expect(supervisorModels(g, 'locked')[0]).toBe('ollama/qwen3.5:4b');
    expect(supervisorModels(normalizeChatModelSettings({ supervisor: { enabled: false } }), 'locked')).toEqual([]);
    expect(supervisorModels(normalizeChatModelSettings({ supervisor: { locked: 'colibri/small' } }), 'locked')[0]).toBe('colibri/small');
  });
  it('an old settings row without a supervisor gets the default (on)', () => {
    expect(normalizeChatModelSettings({ planner: { locked: 'x', unlocked: 'y' } }).supervisor?.enabled).toBe(true);
  });
});

describe('R82 supervisor — the to-do contract and the line', () => {
  it('open steps may stay only when the answer asks or says why', () => {
    const open = [{ text: 'test the site', status: 'todo' as const }];
    expect(todoContractOk([], 'Done.')).toBe(true);
    expect(todoContractOk(open, 'Everything is done.')).toBe(false);
    expect(todoContractOk(open, 'Shall I test the site too?')).toBe(true);
    expect(todoContractOk(open, 'I skipped the test because the browser is not installed.')).toBe(true);
  });
  it('the done line counts pictures or steps', () => {
    expect(doneWhat({ pictures: 4, picturesAsked: 4, todo: [] })).toBe('4/4 pictures');
    expect(doneWhat({ todo: [{ text: 'a', status: 'done' }, { text: 'b', status: 'done' }, { text: 'c', status: 'dropped' }] })).toBe('2/2 steps');
  });
});

describe('R82 supervisor — in a turn (fake supervisor model)', () => {
  it('done: a small "✓ done" line, the turn ends normally, timing has a supervisor phase', async () => {
    const f = fake(['{"done":true,"missing":[],"next":""}']);
    const evs = await run('list my projects', { stream: f.stream });
    expect(sup(evs)).toHaveLength(1);
    expect(sup(evs)[0]).toMatchObject({ ok: true, model: SUP });
    expect(sup(evs)[0].note).toMatch(/^✓ done/);
    expect(evs.some((e) => e.type === 'agent' && e.phase === 'supervisor')).toBe(true);
    expect(done(evs).text).toMatch(/2 projects/);
    expect(done(evs).text).not.toMatch(/Not finished/);
    // Short input: the goal and what the tools really did.
    expect(String(f.supReqs[0].messages[1].content)).toMatch(/GOAL: list my projects[\s\S]*TOOLS DONE: list_projects: 2 projects/);
    // R82 runs right after the R80 done check and sees its result.
    expect(String(f.supReqs[0].messages[1].content)).toMatch(/code Done check: /);
  });

  it('not done: one targeted push, the agent does it, the next look says done', async () => {
    const f = fake(['{"done":false,"missing":["the Fox game link"],"next":"Give the link of the Fox game"}', '{"done":true,"missing":[],"next":""}'], {
      agentAnswers: ['You have 2 projects.', 'You have 2 projects: Gengar site and Fox game (link: /p/fox).'],
    });
    const evs = await run('list my projects', { stream: f.stream });
    const lines = sup(evs);
    expect(lines[0].ok).toBe(false);
    expect(lines[0].note).toMatch(/missing the Fox game link → asked the agent to give the link of the Fox game/);
    expect(evs.some((e) => e.type === 'redo' && /supervisor/.test(e.note))).toBe(true);
    expect(lines[lines.length - 1].note).toMatch(/^✓ done/);
    expect(f.calls().sup).toBe(2);
    expect(done(evs).text).toMatch(/link: \/p\/fox/);
    expect(done(evs).text).not.toMatch(/Not finished/);
  });

  it('still not done after the push: an honest "Not finished" with ▶ Continue and the supervisor\'s question', async () => {
    const f = fake(['{"done":false,"missing":["the Fox game link"],"next":"Give the link","askUser":"Which project do you want the link of?"}']);
    const evs = await run('list my projects', { stream: f.stream });
    expect(f.calls().sup).toBe(2);
    expect(done(evs).text).toMatch(/\*\*Not finished:\*\* the Fox game link\. Press ▶ Continue/);
    const ask = evs.filter((e): e is Extract<ChatEvent, { type: 'ask' }> => e.type === 'ask').pop();
    expect(ask?.question).toBe('Which project do you want the link of?');
    expect(ask?.buttons.length).toBeGreaterThan(0);
    expect(sup(evs).pop()?.note).toMatch(/asking you/);
  });

  it('still not done after it worked on it: it finds out why and fixes it itself (up to 3 pushes), then useful buttons', async () => {
    // 2026-12-21: it stopped after one push on "a model or LoRA supporting 'cloarpainting' style" and waited on the user.
    const f = fake(['{"done":false,"missing":["pictures in the cloarpainting style"],"next":"make the pictures"}'], {
      toolEveryTime: true,
      agentAnswers: ['Looked at the styles.', '-', 'Tried the closest model.', '-', 'Checked the errors again.', '-', 'No colour-painting model here.', '-', 'Still no match.'],
    });
    const evs = await run('list my projects', { stream: f.stream });
    expect(f.calls().sup).toBeGreaterThanOrEqual(3);
    const pushes = [...new Set(f.agentReqs.flatMap((r) => r.messages.map((m) => String(m.content ?? ''))).filter((t) => t.startsWith('Supervisor:')))];
    expect(pushes.length).toBeGreaterThanOrEqual(2); // the 3rd only when the step budget has room
    expect(pushes[0]).not.toMatch(/find out WHY/);
    expect(pushes[1]).toMatch(/still not done after 2 tries.*find out WHY.*closest match/s);
    const ask = evs.filter((e): e is Extract<ChatEvent, { type: 'ask' }> => e.type === 'ask').pop();
    expect(ask?.question).toMatch(/^Not done after [2-4] tries: pictures in the cloarpainting style/);
    // The task is not a picture task here, so leaving the pictures out is a real option (never when pictures ARE the task).
    expect(ask?.buttons).toEqual(['Find out why and fix it', 'Do it without pictures', 'Stop here and tell me what you have']);
    expect(done(evs).meta?.stuckPlan?.options[0].do).toMatch(/use the closest match/);
  });

  it('a push answered without any tool call ends the pushing (no endless loop)', async () => {
    const f = fake(['{"done":false,"missing":["x"],"next":"y"}']);
    await run('list my projects', { stream: f.stream });
    expect(f.calls().sup).toBe(2);
  });

  it('timeout: never blocks — the code checks decide and the turn ends normally', async () => {
    const f = fake(['hang']);
    const t0 = Date.now();
    const evs = await run('list my projects', { stream: f.stream, supervisorTimeoutMs: 80 });
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(sup(evs)[0].ok).toBe(false);
    expect(sup(evs)[0].note).toMatch(/skipped \(no answer/);
    expect(done(evs).text).toMatch(/2 projects/);
    expect(done(evs).text).not.toMatch(/Not finished/);
  });

  it('garbage: skipped, the turn ends normally', async () => {
    const f = fake(['Looks fine to me!']);
    const evs = await run('list my projects', { stream: f.stream });
    expect(sup(evs)[0].note).toMatch(/skipped \(its answer was not readable\)/);
    expect(f.calls().sup).toBe(1);
    expect(done(evs).text).not.toMatch(/Not finished/);
  });

  it('off in Settings: no supervisor call, no line', async () => {
    const f = fake(['{"done":false,"missing":["x"],"next":"y"}']);
    const evs = await run('list my projects', { stream: f.stream, settings: () => ({ ...SETTINGS, supervisor: { ...SETTINGS.supervisor!, enabled: false } }) });
    expect(f.calls().sup).toBe(0);
    expect(sup(evs)).toHaveLength(0);
  });
});
