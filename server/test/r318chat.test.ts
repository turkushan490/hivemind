// R318 in a chat turn: a site made by the fast one first, measured by the browser test; the better one only when needed.
import { beforeAll, describe, expect, it } from 'vitest';
import type { ChatEvent, ChatModelSettings, PickCase, WorkBest } from '@hivemind/shared';
import { choose } from '../src/agent/bestModel.js';
import { DEFAULT_CHAT_MODEL_SETTINGS } from '../src/agent/chatModelSettings.js';
import { personBegins } from '../src/services/personFirst.js';
import { testApp } from './helpers.js';

let agent: typeof import('../src/agent/chatAgent.js');
beforeAll(async () => {
  await testApp('r318chat', [['m1', 'admin']]);
  agent = await import('../src/agent/chatAgent.js');
});
const cases = (right: number): PickCase[] => Array.from({ length: 5 }, (_, i) => ({ ok: i < right, level: 'normal', points: i < right ? 10 : 0, max: 10 }));
const FAST = 'p/fast-uncensored';
const SLOW = 'p/slow-uncensored';

async function play(problems: number[], o: { ask?: string; pinned?: boolean; settings?: Partial<ChatModelSettings>; role?: (work: string, current: string) => string | undefined } = {}) {
  const real: unknown[][] = [];
  const wrote: string[] = [];
  const asked: string[] = [];
  let undone = 0;
  let model = '';
  const fn = (name: string, run: () => Promise<object>) => ({ def: { type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {} } } }, label: () => name, run });
  const site = '/api/projects/site/abc12/index.html';
  const tools = [
    fn('write_file', async () => (wrote.push(model), { text: `Wrote index.html to site ${wrote.length}`, link: site })),
    fn('test_site', async () => {
      const n = problems.shift() ?? 0;
      return { text: n ? `PROBLEMS (${n}) — fix every one\n- broken` : 'Browser checks: no problems found.', link: site };
    }),
  ];
  let calls = 0;
  const stream = async function* (_o: string, id: string, req: { tools?: unknown[]; messages: { role: string; content: unknown }[]; json?: unknown }) {
    asked.push(id);
    if (req.json) yield { type: 'token', text: '{"level":"normal","action":"answer","intents":["code"]}' };
    else if (req.tools?.length) {
      model = id;
      const last = req.messages.at(-1)!;
      const text = String(last.content);
      const next = last.role !== 'tool' ? 'write_file' : /^Wrote/.test(text) ? 'test_site' : undefined;
      if (next) yield { type: 'tool_call', index: 0, id: `c${++calls}`, name: next, arguments: JSON.stringify({ project: 'abc12', path: 'index.html', content: `<p>${calls}</p>` }) };
      else yield { type: 'token', text: `The site stands, by ${id}, after ${calls} calls.` };
    } else yield { type: 'token', text: `The site stands, by ${id}, after ${calls} calls.` };
    yield { type: 'done' };
  };
  const c = choose('code', 'normal', [{ id: SLOW, cases: cases(5), tps: 10, loadMs: 1000 }, { id: FAST, cases: cases(4), tps: 300, loadMs: 1000 }]);
  const settings = { ...DEFAULT_CHAT_MODEL_SETTINGS, locked: { easy: 'p/m', normal: 'p/m', hard: 'p/m' }, unlocked: { easy: 'p/m', normal: 'p/m', hard: 'p/m' }, planner: { locked: 'p/plan', unlocked: 'p/plan' }, supervisor: { ...DEFAULT_CHAT_MODEL_SETTINGS.supervisor!, enabled: false }, ...o.settings };
  const at = new Date().toISOString();
  const evs: ChatEvent[] = [];
  const deps = {
    settings: () => settings,
    stream,
    tools: () => tools,
    pollMs: 5,
    benchPick: async () => ({ model: c.pick!.id, why: c.pick!.why, choice: { ...c, pick: { ...c.pick!, level: 'normal' } } }),
    noteReal: (...a: unknown[]) => real.push(a),
    keepProject: () => () => void undone++,
    ...(o.role && { roleModel: async (_u: string, work: string, _l: string, current: string) => ((id) => (id ? ({ ...c.pick!, id, work } as unknown as WorkBest) : undefined))(o.role!(work, current)) }),
  };
  const chat = { id: `r318-${Math.random()}`, lock: 'locked', mode: 'auto', title: 't', attachments: [], artifacts: [] };
  const message = { id: 'u1', role: 'user', text: o.ask ?? 'Make a small site about tea.', createdAt: at };
  const attachments = o.pinned ? [{ kind: 'model', id: 'p/mine', name: 'mine' }] : [];
  for await (const e of agent.chatAgentTurn({ ownerId: 'm1', chat, history: [], message, attachments, signal: new AbortController().signal } as never, deps as never)) evs.push(e);
  return { real, wrote: [...new Set(wrote)], asked, undone: () => undone, notes: evs.flatMap((e) => (e.type === 'watch' ? [e.note] : [])).join('\n') };
}

describe('R318: the fast one first, measured', { timeout: 40_000 }, () => {
  it('fully right: the better one never runs', async () => {
    const r = await play([0]);
    expect(r.wrote).toEqual([FAST]);
    expect(r.real).toEqual([[FAST, 'code', 'normal', 100, 'good']]);
    expect(r.notes).toContain('Tried fast-uncensored (fast): measured right');
  });
  it('not right: the better one does it, and its better result stays', async () => {
    const r = await play([2, 2, 0]);
    expect(r.wrote).toEqual([FAST, SLOW]);
    expect(r.real).toEqual([[FAST, 'code', 'normal', 60, 'worse'], [SLOW, 'code', 'normal', 100]]);
    expect(r.undone()).toBe(0);
  });
  it('the better one did no better: the files of the fast one come back', async () => {
    const r = await play([1, 1, ...Array(12).fill(3)]);
    expect(r.wrote).toEqual([FAST, SLOW]);
    expect(r.real[0]).toEqual([FAST, 'code', 'normal', 80, 'good']);
    expect(r.undone()).toBe(1);
    expect(r.notes).toContain('fast-uncensored was as good, kept');
  });
  it('someone else waits for the card: no try, the better one does it', async () => {
    const [a, b] = [personBegins(), personBegins()];
    const r = await play([0]).finally(() => (a(), b()));
    expect(r.wrote).toEqual([SLOW]);
  });
  it('a model chosen by hand stays', async () => {
    expect((await play([0], { pinned: true })).wrote).toEqual(['p/mine']);
  });
});

describe('R318: the planner', { timeout: 40_000 }, () => {
  const role = (work: string) => (work === 'planning' ? 'p/quick-uncensored' : undefined);
  it('the default one gives way to the best, the one of the owner stays', async () => {
    expect((await play([0], { role })).asked[0]).toBe('p/plan');
    expect((await play([0], { role, settings: { planner: DEFAULT_CHAT_MODEL_SETTINGS.planner } })).asked[0]).toBe('p/quick-uncensored');
  });
});
