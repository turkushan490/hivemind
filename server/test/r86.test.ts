// R86 (agent loop hardening, agent-study items 2–8) and R85 (a character LoRA dropped for its family → one of the right
// family is installed, or the user picks with buttons). Fake models and fake data only.
import { describe, expect, it } from 'vitest';
import type { Chat, ChatEvent, ChatModelSettings, ChatTurnMessage } from '@hivemind/shared';
import { turnEnding } from '@hivemind/shared';
import type { ChatRequest } from '../src/providers/types.js';
import { chatAgentTurn, stuckChoice, type AgentTool, type ChatAgentDeps } from '../src/agent/chatAgent.js';
import { DEFAULT_CHAT_MODEL_SETTINGS } from '../src/agent/chatModelSettings.js';
import { ANOTHER_APPROACH, APPROACH_GUIDANCE, ARG_ERROR, CallLoops, checkArgs, Mistakes, Reflections, repairedArgs, trimToolOutput } from '../src/agent/agentLoop.js';
import { droppedCharacters, type LoraEntry } from '../src/agent/picturePlan.js';

const SETTINGS: ChatModelSettings = {
  ...DEFAULT_CHAT_MODEL_SETTINGS,
  locked: { easy: 'p/m', normal: 'p/m', hard: 'p/m' },
  unlocked: { easy: 'p/m', normal: 'p/m', hard: 'p/m' },
  pictureReader: { locked: 'p/eye', unlocked: 'p/eye' },
  pictureChecker: { locked: 'p/eye', unlocked: 'p/eye' },
  planner: { locked: 'p/plan', unlocked: 'p/plan' },
  fastStep: { locked: '', unlocked: '' },
};
const at = new Date().toISOString();
const chat = (id: string): Chat => ({ id, title: 't', lock: 'unlocked', preset: 'agent', attachments: [], artifacts: [], createdAt: at, updatedAt: at });
const user = (text: string): ChatTurnMessage => ({ id: `u-${Math.random()}`, role: 'user', text, createdAt: at });
async function run(id: string, text: string, d: Partial<ChatAgentDeps>, history: ChatTurnMessage[] = []): Promise<ChatEvent[]> {
  const out: ChatEvent[] = [];
  for await (const e of chatAgentTurn({ ownerId: 'u1', chat: chat(id), history, message: user(text), attachments: [{ kind: 'mode', id: 'normal', name: 'Normal' }], signal: new AbortController().signal }, { settings: () => SETTINGS, stream: d.stream!, ...d } as ChatAgentDeps)) out.push(e);
  return out;
}
const notes = (evs: ChatEvent[]) => evs.filter((e): e is Extract<ChatEvent, { type: 'watch' }> => e.type === 'watch').map((e) => e.note);
const done = (evs: ChatEvent[]) => evs.find((e) => e.type === 'done') as Extract<ChatEvent, { type: 'done' }>;
const REPAIR = /^You fix the arguments of ONE failed tool call/;

/** A fake agent model: the planner plans an agent turn, the repair call answers `repair`, steps follow `steps`. */
function fake(steps: ({ name: string; arguments: string } | string)[], repair = '{}') {
  const reqs: ChatRequest[] = [];
  let step = 0;
  const stream: ChatAgentDeps['stream'] = async function* (_o, id, req) {
    reqs.push(req);
    const sys = String(req.messages[0]?.content ?? '');
    if (id === 'p/plan') yield { type: 'token', text: '{"level":"normal","action":"answer"}' };
    else if (REPAIR.test(sys)) yield { type: 'token', text: repair };
    else if (req.tools?.length) {
      const s = steps[Math.min(step++, steps.length - 1)];
      if (typeof s === 'string') yield { type: 'token', text: s };
      else yield { type: 'tool_call', index: 0, id: `c${step}`, name: s.name, arguments: s.arguments };
    } else yield { type: 'token', text: 'Here is what I did.' };
    yield { type: 'done' };
  };
  return { stream, reqs };
}
const tool = (name: string, run: AgentTool['run'], parameters: Record<string, unknown> = { type: 'object', properties: {} }): AgentTool => ({ def: { type: 'function', function: { name, parameters } }, label: () => name, run });

describe('R86 item 2 — loop detector across steps', () => {
  it('counts the same call over the whole turn, not only in a row', () => {
    const l = new CallLoops();
    expect(l.hit('read_file', { path: 'a' })).toBeUndefined();
    expect(l.hit('read_file', { path: 'b' })).toBeUndefined();
    expect(l.hit('read_file', { path: 'a' })).toBeUndefined();
    expect(l.hit('todo', { x: 1 })).toBeUndefined();
    expect(l.hit('read_file', { path: 'a' })).toMatch(/read_file was called with exactly the same arguments 3 times/);
  });
  it('in a turn: a → b → a → b → a stops that path with the reason', async () => {
    const m = fake([
      { name: 'read_file', arguments: '{"path":"a"}' },
      { name: 'read_file', arguments: '{"path":"b"}' },
      { name: 'read_file', arguments: '{"path":"a"}' },
      { name: 'read_file', arguments: '{"path":"b"}' },
      { name: 'read_file', arguments: '{"path":"a"}' },
      'Done.',
    ]);
    let ran = 0;
    const evs = await run('r86a', 'build a site', { stream: m.stream, tools: () => [tool('read_file', async () => (ran++, { text: 'file text' }))] });
    expect(notes(evs).some((n) => /^Loop: read_file was called with exactly the same arguments 3 times/.test(n))).toBe(true);
    expect(ran).toBeLessThanOrEqual(4);
  });
});

describe('R86 item 3 — mistake counter that asks the user', () => {
  it('counts by reason, resets on success, and gives the buttons + guidance', () => {
    const m = new Mistakes();
    expect(m.add('tool_failed', 'disk full')).toBe(false);
    m.ok();
    expect(m.add('invalid_tool_call', 'bad json')).toBe(false);
    expect(m.add('tool_failed', 'x')).toBe(false);
    expect(m.add('tool_failed', 'disk full')).toBe(true);
    expect(m.reason()).toBe('3 mistakes in a row (2 tool calls that failed, 1 invalid tool call)');
    expect(m.question()).toMatch(/latest error: disk full\. How should I go on\?/);
    const plan = m.plan(4, ['write_file failed']);
    expect(plan.options.map((o) => o.label)).toEqual([ANOTHER_APPROACH, 'Stop']);
    // "Try another approach" next turn applies one guidance line (the stuck-plan path).
    expect(stuckChoice(plan, ANOTHER_APPROACH, false)?.do).toBe(APPROACH_GUIDANCE);
  });
  it('in a turn: three unknown tools in a row → it stops and asks, with the reason', async () => {
    const m = fake([{ name: 'make_site', arguments: '{}' }]);
    const evs = await run('r86b', 'build a site', { stream: m.stream, tools: () => [tool('write_file', async () => ({ text: 'ok' }))] });
    expect(notes(evs).some((n) => /3 mistakes in a row \(3 invalid tool calls\)/.test(n))).toBe(true);
    const meta = done(evs).message.meta!;
    expect(meta.buttons).toEqual([ANOTHER_APPROACH, 'Stop']);
    expect(meta.stuckPlan?.cause).toMatch(/There is no tool "make_site"/);
  });
});

describe('R86 item 4 — tool call checked against its schema', () => {
  const def = { type: 'function' as const, function: { name: 'make_pictures', parameters: { type: 'object', properties: { prompts: { type: 'array' }, count: { type: 'integer' }, size: { type: 'string', enum: ['square', 'wide'] } }, required: ['prompts'] } } };
  it('makes plain fixes and reports the rest with the expected schema', () => {
    expect(checkArgs(def, { prompts: 'a cat', count: '2' })).toEqual({ args: { prompts: ['a cat'], count: 2 } });
    const bad = checkArgs(def, { size: 'tall' });
    expect(bad.error).toMatch(/"prompts" is missing; "size" must be one of "square", "wide"/);
    expect(bad.error).toMatch(/Expected \{prompts: array, count\?: integer, size\?: string \(one of "square", "wide"\)\}/);
  });
  it('a call written as text runs, and a schema error goes through one repair call', async () => {
    const got: unknown[] = [];
    const m = fake(['```tool_call\n{"name":"write_file","arguments":{"content":"<h1>x</h1>"}}\n```', 'Done: index.html is written.'], '{"path":"index.html"}');
    const params = { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] };
    const evs = await run('r86c', 'build a site', { stream: m.stream, tools: () => [tool('write_file', async (a) => (got.push(a), { text: 'Wrote index.html' }), params)] });
    expect(notes(evs).some((n) => /wrote its tool call as text/.test(n))).toBe(true);
    expect(got).toEqual([{ content: '<h1>x</h1>', path: 'index.html' }]);
    expect(notes(evs).some((n) => /one small repair call fixed them/.test(n))).toBe(true);
  });
});

describe('R86 item 5 — narrow repair call for a failed argument', () => {
  it('knows an argument error and reads the repaired arguments', () => {
    expect(ARG_ERROR.test('Unknown LoRA "snorlx". Installed: snorlax_il')).toBe(true);
    expect(ARG_ERROR.test('ComfyUI is busy')).toBe(false);
    expect(repairedArgs('{"lora":"snorlax_il"}', { lora: 'snorlx', prompt: 'p' })).toEqual({ lora: 'snorlax_il', prompt: 'p' });
    expect(repairedArgs('{"lora":"snorlx"}', { lora: 'snorlx' })).toBeUndefined();
    expect(repairedArgs('no json', { lora: 'x' })).toBeUndefined();
  });
  it('in a turn: unknown LoRA → one repair call (only the tool, schema, args, error) → runs again once', async () => {
    const tries: string[] = [];
    const m = fake([{ name: 'use_lora', arguments: '{"lora":"snorlx","prompt":"a snorlax"}' }, 'Done.'], '{"lora":"snorlax_il"}');
    const evs = await run('r86d', 'build a site', {
      stream: m.stream,
      tools: () => [
        tool('use_lora', async (a) => {
          tries.push(String(a.lora));
          if (a.lora !== 'snorlax_il') throw new Error(`Unknown LoRA "${String(a.lora)}". Installed: snorlax_il`);
          return { text: 'ok' };
        }),
      ],
    });
    expect(tries).toEqual(['snorlx', 'snorlax_il']);
    const repair = m.reqs.find((r) => REPAIR.test(String(r.messages[0]?.content)))!;
    expect(repair.messages).toHaveLength(2);
    expect(String(repair.messages[1].content)).toMatch(/TOOL: use_lora[\s\S]*FAILED ARGUMENTS: \{"lora":"snorlx","prompt":"a snorlax"\}[\s\S]*ERROR: Unknown LoRA/);
    expect(evs.some((e) => e.type === 'tool' && e.status === 'error')).toBe(false);
  });
});

describe('R86 item 6 — old tool output trimmed before every model call', () => {
  it('keeps the last N results whole and cuts older big ones to a preview line', () => {
    const big = 'x'.repeat(5000);
    const msgs = [{ role: 'user' as const, content: 'go' }, ...Array.from({ length: 6 }, (_, i) => ({ role: 'tool' as const, content: `${i}${big}`, toolName: 'read_file' }))];
    const out = trimToolOutput(msgs, { keep: 4 });
    expect(out[1].content).toMatch(/^0x{199} …\(older read_file result trimmed: 5001 chars\)$/);
    expect(out[2].content).toMatch(/trimmed/);
    expect(out.slice(3).every((m) => m.content.length === 5001)).toBe(true);
    expect(msgs[1].content).toHaveLength(5001);
  });
  it('in a turn: the model never gets the big old results whole', async () => {
    const steps = Array.from({ length: 6 }, (_, i) => ({ name: 'read_file', arguments: `{"path":"f${i}"}` }));
    const m = fake([...steps, 'Done.']);
    await run('r86e', 'build a site', { stream: m.stream, tools: () => [tool('read_file', async () => ({ text: 'y'.repeat(3000) }))] });
    const last = m.reqs.filter((r) => r.tools?.length).at(-1)!;
    const toolMsgs = last.messages.filter((x) => x.role === 'tool');
    expect(toolMsgs.length).toBeGreaterThan(4);
    expect(toolMsgs.filter((x) => /trimmed/.test(x.content))).toHaveLength(toolMsgs.length - 4);
  });
});

describe('R86 item 7 — typed endings', () => {
  it('done / needs_user / stuck / budget / stopped / error, each with a reason', () => {
    expect(turnEnding({ text: 'hi', events: [] })).toEqual({ kind: 'done', reason: 'answered' });
    expect(turnEnding({ events: [{ type: 'tool', name: 'x', status: 'done' }] }).reason).toBe('finished (1 tool step)');
    expect(turnEnding({ meta: { buttons: ['A', 'B'] }, events: [{ type: 'ask', question: 'Which one?', buttons: ['A', 'B'] }] })).toEqual({ kind: 'needs_user', reason: 'Which one?' });
    expect(turnEnding({ meta: { stuck: true, buttons: ['x'] }, events: [{ type: 'watch', level: 'warn', note: 'Not finished: it ran out of steps — ▶ Continue picks it up' }] })).toEqual({ kind: 'stuck', reason: 'it ran out of steps' });
    expect(turnEnding({ events: [{ type: 'watch', level: 'info', note: 'Used all 30 tool steps — it writes a summary' }] }).kind).toBe('budget');
    expect(turnEnding({ meta: { userStopped: true, stoppedBy: 'user' } })).toEqual({ kind: 'stopped', reason: 'you pressed Stop' });
    expect(turnEnding({ meta: { error: 'p/m gave an empty answer' } })).toEqual({ kind: 'error', reason: 'p/m gave an empty answer' });
  });
});

describe('R86 item 8 — one shared reflection cap', () => {
  it('3 redo rounds for all verify loops together, then the reason once', () => {
    const r = new Reflections();
    expect(r.take('site test')).toBe(true);
    expect(r.take('picture remake')).toBe(true);
    expect(r.take('site fix')).toBe(true);
    expect(r.take('picture check')).toBe(false);
    expect(r.capNote()).toBe('picture check: the turn already used its 3 redo rounds (site test, picture remake, site fix), so it stops redoing');
    expect(r.take('site test')).toBe(false);
    expect(r.capNote()).toBeUndefined();
  });
  it('in a turn: a site whose test keeps failing is sent back at most 3 times, then the cap is said', async () => {
    const m = fake([{ name: 'write_file', arguments: '{"path":"index.html","content":"x"}' }, 'Done, the site works.', { name: 'test_site', arguments: '{"project":"p"}' }, 'Done, the site works.']);
    let n = 0;
    const evs = await run('r86f', 'build a site', {
      stream: m.stream,
      tools: () => [tool('write_file', async () => ({ text: 'Wrote index.html' })), tool('test_site', async () => ({ text: `PROBLEMS (${++n}): console error` }))],
    });
    const redo = notes(evs).filter((x) => /sending the agent back to (test|fix)/.test(x));
    expect(redo.length).toBeLessThanOrEqual(3);
    // It never ends silently: the reason the site is not done is said.
    expect(notes(evs).some((x) => /^Not finished: the last browser test still found problems/.test(x))).toBe(true);
  });
});

describe('R85 — a character LoRA of another family is replaced, never just dropped', () => {
  const WAI = 'waiIllustriousSDXL_v170.safetensors';
  const PONY = 'duchaitenPonyReal_v20.safetensors';
  const SNORLAX_PONY: LoraEntry = { name: 'char/Snorlax.safetensors', family: 'pony', triggers: ['snorlax'] };
  const SOPHOCLES_IL: LoraEntry = { name: 'char/Sophocles_IL.safetensors', family: 'illustrious', triggers: ['sophocles'] };
  it('finds the dropped character (and an installed one of the right family)', () => {
    const req = 'sophocles and snorlax at the beach, made with wai';
    expect(droppedCharacters({ request: req, loras: [SNORLAX_PONY, SOPHOCLES_IL], model: WAI, used: [SOPHOCLES_IL.name] })).toEqual([{ subject: 'Snorlax', lora: SNORLAX_PONY.name, loraFamily: 'pony', family: 'illustrious' }]);
    const il: LoraEntry = { name: 'char/snorlax_pokemon_IL.safetensors', family: 'illustrious', triggers: ['snorlax'] };
    expect(droppedCharacters({ request: req, loras: [SNORLAX_PONY, SOPHOCLES_IL, il], model: WAI, used: [SOPHOCLES_IL.name] })[0].installed).toEqual(il);
    expect(droppedCharacters({ request: req, loras: [SNORLAX_PONY], model: PONY, used: [SNORLAX_PONY.name] })).toEqual([]);
  });

  function pictureTurn(id: string, downloadLora?: ChatAgentDeps['downloadLora'], history: ChatTurnMessage[] = []) {
    const styles: { model: string; loras?: { name: string }[] }[] = [];
    const stream: ChatAgentDeps['stream'] = async function* (_o, modelId) {
      yield { type: 'token', text: modelId === 'p/plan' ? '{"level":"normal","action":"images","count":1,"why":"pictures"}' : '```prompt\nsophocles and snorlax at the beach\n```' };
      yield { type: 'done' };
    };
    const makeImages: ChatAgentDeps['makeImages'] = async (o) => {
      styles.push(o.style as { model: string });
      o.prompts.forEach((pr, i) => o.onImage({ path: `chats/${id}/picture-${i + 1}.png`, name: 'x.png', prompt: pr }));
    };
    const imageCatalog: ChatAgentDeps['imageCatalog'] = async () => ({ checkpoints: [PONY, WAI], loras: [SNORLAX_PONY, SOPHOCLES_IL] });
    return { styles, run: () => run(id, 'sophocles and snorlax at the beach, with wai', { stream, makeImages, imageCatalog, ...(downloadLora && { downloadLora }) }, history) };
  }

  it('installs an Illustrious Snorlax LoRA and draws with both, saying so', async () => {
    const asked: string[] = [];
    const t = pictureTurn('r85a', async (_u, o) => (asked.push(`${o.subject}/${o.family}`), { name: 'char/snorlax_il.safetensors', page: 'https://civitai.com/models/1', sizeBytes: 2 ** 20 * 200, triggers: ['snorlax'], family: 'illustrious', source: 'civitai' }), [{ id: 'u0', role: 'user', text: 'If a LoRA is missing, download one', createdAt: '2026-12-11T00:00:00.000Z' }]);
    const evs = await t.run();
    expect(asked).toEqual(['Snorlax/illustrious']);
    expect(notes(evs).some((n) => /installed Snorlax LoRA is pony; .* needs an illustrious one/.test(n))).toBe(true);
    expect(t.styles[0].model).toBe(WAI);
    expect((t.styles[0].loras ?? []).map((l) => l.name)).toEqual(expect.arrayContaining([SOPHOCLES_IL.name, 'char/snorlax_il.safetensors']));
  });

  it('none found → asks with buttons: the Pony model with the Snorlax LoRA, or keep wai without it', async () => {
    const t = pictureTurn('r85b', async () => undefined);
    const evs = await t.run();
    const ask = evs.filter((e): e is Extract<ChatEvent, { type: 'ask' }> => e.type === 'ask').pop()!;
    expect(ask.question).toMatch(/no illustrious LoRA for Snorlax/);
    expect(ask.buttons).toEqual(['Use duchaitenPonyReal_v20 with the Snorlax LoRA', 'Keep waiIllustriousSDXL_v170 without a Snorlax LoRA']);
    expect(done(evs).message.meta?.buttons).toEqual(ask.buttons);
  });
});

describe('R87 — say WHY it waits', () => {
  it("reads ComfyUI's queue: another app's video runs, ours waits #1", async () => {
    const { queueWhy } = await import('../src/agent/chatImages.js');
    const video = [7, 'v1', { 1: { class_type: 'MiniMaxH3' }, 2: { class_type: 'VHS_VideoCombine' } }, { client_id: 'other-app' }, []];
    const ours = [8, 'p1', { 1: { class_type: 'KSampler' } }, { client_id: 'hivemind-chat' }, []];
    const w = queueWhy({ queue_running: [video], queue_pending: [ours] }, 'p1');
    expect(w).toMatchObject({ running: 1, pending: 1, foreign: 1, video: true, ours: 1 });
    expect(w.line).toBe('ComfyUI is busy with another job — a video, not from HiveMind; ours is #1 in the queue');
    expect(queueWhy({ queue_running: [ours] }, 'p1').line).toBe('ComfyUI is free; ours is running now');
  });
});
