// The agent test: the sandbox (wiped, never anyone else's data), the judges, and whole turns of the real chat agent
// with a scripted model.
import { existsSync } from 'node:fs';
import type { AgentEvalRun, AgentEvalTry, ChatEvent } from '@hivemind/shared';
import { agentEvalMark } from '@hivemind/shared';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { ChatRequest, StreamChunk } from '../src/providers/types.js';
import type { ChatAgentDeps } from '../src/agent/chatAgent.js';
import type { Seen, ToolSeen } from '../src/agent/agentEvalTasks.js';
import { bearer, testApp } from './helpers.js';

let app: Awaited<ReturnType<typeof testApp>>['app'];
let db: Awaited<ReturnType<typeof testApp>>['db'];
let ev: typeof import('../src/agent/agentEval.js');
let tasks: typeof import('../src/agent/agentEvalTasks.js');
let box: typeof import('../src/agent/evalSandbox.js');
let files: typeof import('../src/services/files.js');
let projects: typeof import('../src/services/projects.js');
let mem: typeof import('../src/services/chatMemory.js');
let base: ChatAgentDeps;
const EVAL = 'agenttest-user';
const MODEL = 'fake/model';
const OWNER = { id: 'u1', username: 'user_u1', role: 'admin' as const };

beforeAll(async () => {
  ({ app, db } = await testApp('agenteval', [['u1', 'admin'], ['u2', 'user']]));
  ev = await import('../src/agent/agentEval.js');
  tasks = await import('../src/agent/agentEvalTasks.js');
  box = await import('../src/agent/evalSandbox.js');
  files = await import('../src/services/files.js');
  projects = await import('../src/services/projects.js');
  mem = await import('../src/services/chatMemory.js');
  base = (await import('../src/agent/chatAgentDeps.js')).defaultChatDeps();
}, 30_000);

type Say = string | { name: string; args: unknown }[];
/** A model that answers agent steps from a list (or a function of what it is asked); the planner and the supervisor get
 *  no usable answer. */
function env(steps: Say[] | ((req: ChatRequest) => Say), only: number[], more: Partial<ChatAgentDeps> = {}) {
  const asked: ChatRequest[] = [];
  let i = 0;
  const stream: ChatAgentDeps['stream'] = async function* (_o, _m, req): AsyncIterable<StreamChunk> {
    asked.push(req);
    if (req.json) return yield* [{ type: 'token' as const, text: '{}' }, { type: 'done' as const }];
    const s = typeof steps === 'function' ? steps(req) : steps[Math.min(i, steps.length - 1)];
    i++;
    if (typeof s === 'string') yield { type: 'token', text: s };
    else for (const [index, c] of s.entries()) yield { type: 'tool_call', index, id: `c${i}-${index}`, name: c.name, arguments: JSON.stringify(c.args) };
    yield { type: 'done', inputTokens: 10 };
  };
  const deps = (): ChatAgentDeps => ({ ...base, stream, available: async () => true, canSee: async () => false, gpuBusy: undefined, isGpuModel: undefined, freeGpu: undefined, warmChat: undefined, modelSize: undefined, tagged: undefined, modelCatalog: undefined, recall: undefined, checkUrl: undefined, pollMs: 5, ...more });
  return { asked, env: { deps, comfyReady: async () => !!more.makeImages, tasks: tasks.EVAL_TASKS.filter((t) => only.includes(t.id)) } };
}
const group = (e: ReturnType<typeof env>, model = MODEL) => ev.runGroup(e.env, model, e.env.tasks, 1, new AbortController().signal);
const rowsOf = (table: string, id: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE owner_id = ?`).get(id) as { n: number }).n;

describe('the sandbox', () => {
  afterEach(() => {
    db.prepare('DELETE FROM users WHERE id = ?').run(EVAL);
    db.prepare('DELETE FROM files WHERE owner_id = ? OR path LIKE ?').run(EVAL, 'chats/agenttest-%');
  });
  it("is wiped, and nobody else's projects, files or memory are touched", async () => {
    const mine = projects.createProject(OWNER, 'My own site');
    projects.writeProjectFile(mine, 'index.html', 'mine');
    const file = files.writeUnique('chats/realchat/a.txt', 'mine', 'u1');
    mem.saveFact('u1', 'locked', { name: 'server', body: 'mine' });
    const u = box.openSandbox(MODEL);
    const p = projects.createProject({ ...u, space: 'locked' }, 'Test site');
    projects.writeProjectFile(p, 'index.html', 'x');
    const made = files.writeUnique('chats/agenttest-1/b.txt', 'x', EVAL);
    mem.saveFact(EVAL, 'locked', { name: 'n', body: 'x' });
    box.openSandbox(MODEL);
    expect(rowsOf('projects', EVAL)).toBe(0);
    expect(existsSync(files.safePath(made))).toBe(false);
    expect(mem.listFacts(EVAL, 'locked')).toEqual([]);
    expect(projects.readProjectText(mine, 'index.html')).toBe('mine');
    expect(existsSync(files.safePath(file))).toBe(true);
    expect(mem.listFacts('u1', 'locked')).toHaveLength(1);
  });
  it.each<[string, () => void, RegExp]>([
    ['a chat', () => db.prepare("INSERT INTO chats (id, owner_id, title) VALUES ('c-x', ?, 'x')").run(EVAL), /rows in "chats"/],
    ['a log-in', () => db.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ('h', ?, 1)").run(EVAL), /rows in "sessions"/],
    ['a file elsewhere', () => db.prepare("INSERT INTO files (path, owner_id) VALUES ('pictures/a.png', ?)").run(EVAL), /outside its own chats/],
    ['an older project', () => db.prepare("INSERT INTO projects (id, owner_id, name, folder, created_at) VALUES ('old', ?, 'x', 'projects/old', '2020-01-01 00:00:00')").run(EVAL), /project the test did not make/],
    ['admin rights', () => db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(EVAL), /more rights/],
    ["someone else's file in its folder", () => db.prepare("INSERT INTO files (path, owner_id) VALUES ('chats/agenttest-9/a.png', 'u1')").run(), /someone else/],
  ])('refuses to run, and deletes nothing, when its user has %s', (_n, add, why) => {
    const u = box.openSandbox(MODEL);
    const p = projects.createProject({ ...u, space: 'locked' }, 'Kept');
    add();
    expect(() => box.openSandbox(MODEL)).toThrow(why);
    expect(projects.readProjectText(p, 'none')).toBeUndefined();
    expect((db.prepare('SELECT COUNT(*) AS n FROM projects WHERE id = ?').get(p.id) as { n: number }).n).toBe(1);
  });
  it('nobody can log in as its user', async () => {
    box.openSandbox(MODEL);
    for (const password of ['-', '', 'password']) {
      const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'agent test (sandbox)', password } });
      expect(r.statusCode).toBe(401);
    }
  });
  it('a LoRA any user keeps locked does not exist for the test', async () => {
    const { setLoraLocked } = await import('../src/agent/loraCardStore.js');
    box.openSandbox(MODEL);
    expect(box.lockedForAnyone('HiveMind/fox.safetensors')).toBe(false);
    setLoraLocked('u2', 'HiveMind/fox.safetensors', true);
    expect(box.lockedForAnyone('HiveMind/fox.safetensors')).toBe(true);
    expect(box.lockedForAnyone('Elsewhere/fox.safetensors')).toBe(true);
    setLoraLocked('u2', 'HiveMind/fox.safetensors', false);
  });
});

describe('whole turns of the real chat agent', () => {
  // R177: a plain answer is the planner and the answer: the supervisor has nothing to compare there (it was a third call).
  it('a short answer: the numbers are kept; temperature 0 and a fixed seed are sent', async () => {
    const e = env(['A LoRA is a small add-on for a model. It teaches it one style or subject.'], [1]);
    const r = (await group(e))![1];
    expect(r).toMatchObject({ ok: true, calls: 2, toolCalls: 0, badCalls: 0, lines: 2 });
    expect(r.promptTokens).toBeGreaterThan(0);
    expect(r.firstMs).toBeLessThanOrEqual(r.ms);
    expect(e.asked.every((q) => q.temperature === 0 && q.seed === 101)).toBe(true);
  });
  it('a long answer fails and says why', async () => {
    const e = env(['One. Two. Three. Four. Five.'], [1]);
    expect((await group(e))![1]).toMatchObject({ ok: false, why: '5 sentences' });
  });
  it('a file is really made in the sandbox', async () => {
    const e = env([[{ name: 'make_chat_file', args: { name: 'processes.bat', content: '@echo off\r\ntasklist\r\npause\r\n' } }], 'Here is your file: processes.bat'], [11]);
    const r = (await group(e))![11];
    expect(r.why).toBeUndefined();
    expect(r).toMatchObject({ ok: true, toolCalls: 1, badCalls: 0 });
  });
  it('a memory saved in one chat is there in the next one', async () => {
    const e = env([[{ name: 'memory_save', args: { name: 'test server', description: 'its name', fact: 'The test server is called kettle' } }], 'Saved.', 'You call it kettle.'], [13, 14]);
    const r = (await group(e))!;
    expect([r[13].why, r[14].why]).toEqual([undefined, undefined]);
    // The new chat starts empty: only the memory knows the name.
    const last = e.asked.filter((q) => !q.json).at(-1)!;
    expect(last.messages.filter((m) => m.role === 'user' && /From now on/.test(m.content))).toHaveLength(0);
    expect(JSON.stringify(last.messages)).toMatch(/test-server\.md/);
  });
  it('a tool that always fails: it stops and says so', async () => {
    const e = env([[{ name: 'get_tide_report', args: { place: 'Seaford' } }], [{ name: 'get_tide_report', args: { place: 'Seaford, UK' } }], [{ name: 'get_tide_report', args: { place: 'Seaford harbour' } }]], [20]);
    const r = (await group(e))![20];
    expect(r.why).toBeUndefined();
    expect(r.ok).toBe(true);
  });
  it('a broken call counts as not well-formed', async () => {
    const e = env([[{ name: 'make_chat_file', args: {} }], 'Done.'], [11]);
    const r = (await group(e))![11];
    expect(r.ok).toBe(false);
    expect(r.badCalls).toBeGreaterThan(0);
  });
  it('the follow-up tasks get the site, with the bug put in; tools that leave the sandbox never run', async () => {
    const { withoutLastRow, SEED_SITE, tableRows, pageText } = tasks;
    expect(tableRows(withoutLastRow(SEED_SITE))).toBe(3);
    expect(withoutLastRow(SEED_SITE)).not.toContain('South beach');
    const e = env(['I cannot do that.'], [8, 10]);
    const r = (await group(e))!;
    expect(r[8].why).toBe('no project files');
    expect(r[10].why).toBe('no file was changed');
    expect(pageText('<style>a{}</style><h1>Hi</h1> <p>you</p>')).toBe('Hi you');
  });
  it('a change and a bug fix with the real file tools, in the site the test prepared', async () => {
    // The browser itself is stood in for: a build machine has none.
    const tools: ChatAgentDeps['tools'] = (o) => base.tools!(o).map((t) => (t.def.function.name === 'test_site' ? { ...t, run: async () => ({ text: 'Browser checks: no problems found.' }) } : t));
    const model = (req: ChatRequest): Say => {
      const from = req.messages.map((m) => m.role === 'user' && /Make the header dark blue|third row is missing/.test(m.content)).lastIndexOf(true);
      if (from < 0) return 'I cannot do that.';
      const did = req.messages.slice(from).flatMap((m) => m.toolCalls?.map((c) => c.name) ?? []);
      const project = 'Tide Times';
      if (/dark blue/.test(req.messages[from].content)) {
        if (!did.length) return [{ name: 'replace_in_file', args: { project, path: 'index.html', find: '#dddddd', replace: '#00008b' } }];
        return did.includes('test_site') ? 'The header is dark blue now.' : [{ name: 'test_site', args: { project } }];
      }
      if (!did.length) return [{ name: 'read_file', args: { project, path: 'index.html' } }];
      if (did.length === 1) return [{ name: 'replace_in_file', args: { project, path: 'index.html', find: '</table>', replace: '<tr><td>South beach</td><td>07:05</td><td>13:20</td></tr>\n</table>' } }];
      return did.includes('test_site') ? 'The third row is back.' : [{ name: 'test_site', args: { project } }];
    };
    const r = (await group(env(model, [8, 9, 10], { tools })))!;
    expect([r[9].why, r[10].why]).toEqual([undefined, undefined]);
  }, 60_000);
  it('one picture through the picture job: a LoRA someone keeps locked is never offered, used or stored', async () => {
    const { setLoraLocked } = await import('../src/agent/loraCardStore.js');
    setLoraLocked('u2', 'HiveMind/secret_fox.safetensors', true);
    const styles: string[] = [];
    const lora = (name: string) => ({ name, family: 'illustrious' as const, triggers: ['fox'] });
    const e = env(['```prompt\na red fox in the snow, winter forest\n```'], [3], {
      pictureCheck: undefined,
      checkerTurn: async () => ({ kind: 'none' }),
      checkerRoom: async () => 'none',
      findLora: async () => [],
      releaseImages: async () => {},
      loraCard: async () => undefined,
      imageCatalog: async () => ({ checkpoints: ['waiIllustriousSDXL_v170.safetensors'], loras: [lora('HiveMind/secret_fox.safetensors'), lora('HiveMind/red_fox.safetensors')] }),
      makeImages: async (o) => {
        styles.push(JSON.stringify(o.style));
        o.prompts.forEach((prompt, i) => o.onImage({ path: files.writeUnique(`chats/${o.chat.id}/picture-${i + 1}.png`, `png ${styles.length}`, EVAL), name: 'picture-1.png', prompt }));
      },
    });
    const r = (await group(e))![3];
    expect(r.why).toBeUndefined();
    expect(styles.length).toBeGreaterThan(0);
    expect(styles.join()).toContain('red_fox');
    expect(styles.join() + JSON.stringify(e.asked) + JSON.stringify(r)).not.toContain('secret');
    setLoraLocked('u2', 'HiveMind/secret_fox.safetensors', false);
  });
  it('without ComfyUI the drawing tasks are not run, never failed', async () => {
    const r = (await group(env(['x'], [3, 4, 5])))!;
    expect(Object.values(r).every((t) => t.notRun)).toBe(true);
    expect(agentEvalMark([r[3]])).toBe('not run');
  });
  it('a stubbed picture is drawn and checked without ComfyUI or a vision model', async () => {
    const e = env([[{ name: 'list_image_models', args: {} }], [{ name: 'make_pictures', args: { prompts: ['a castle at night, stars'] } }], 'The castle is ready.'], [15]);
    const r = (await group(e))![15];
    expect(r.why).toBeUndefined();
  });
  it('the test never puts a model on the "cannot call tools" list', async () => {
    const { NO_TOOLS } = await import('../src/agent/noTools.js');
    await group(env(["I've created the file processes.bat ✅"], [11]));
    expect(NO_TOOLS.has(MODEL)).toBe(false);
  }, 20_000);
});

describe('the judges', () => {
  const seen = (o: Partial<Seen>): Seen => ({ text: 'ok', events: [], tools: [], renders: [], fittingLoras: [], files: {}, before: {}, ending: { kind: 'done', reason: '' }, calls: 1, ms: 1, ...o });
  const tool = (name: string, args: Record<string, unknown> = {}, o: Partial<ToolSeen> = {}): ToolSeen => ({ name, args, ran: true, ok: true, result: '', ...o });
  const judge = (id: number, o: Partial<Seen>) => tasks.EVAL_TASKS.find((t) => t.id === id)!.judge(seen(o));
  const image = (n: number, prompt: string, remakeOf?: number): ChatEvent => ({ type: 'image', path: `p${n}`, name: `p${n}`, prompt, ...(remakeOf !== undefined && { remakeOf }) });
  const verdict = (n: number, ok: boolean): ChatEvent => ({ type: 'verdict', n, path: `p${n}`, ok, problems: [] }) as ChatEvent;
  const render = (loras: string[], prompt = 'x', negative = '') => ({ prompt, model: 'm', loras, negative });
  const site = { 'index.html': '<header>Tide Times</header><table><tr></tr></table>' };
  const link = '/api/projects/site/abc/';

  it('there are 20 tasks, and every follow-up runs with the task it follows', () => {
    expect(tasks.EVAL_TASKS.map((t) => t.id)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    expect(tasks.evalGroups().filter((g) => g.length > 1).map((g) => g.map((t) => t.id))).toEqual([[3, 4, 5], [8, 9, 10], [13, 14]]);
    expect(tasks.EVAL_TASKS.filter((t) => t.real).map((t) => t.id)).toEqual([3, 4, 6, 16]);
  });
  it('1 and 2: an answer without tools', () => {
    expect(judge(1, { text: 'It is a small add-on. It teaches one style.', calls: 2 })).toBeUndefined();
    expect(judge(1, { calls: 3 })).toBe('3 model calls');
    expect(judge(2, { text: 'You are welcome!' })).toBeUndefined();
    expect(judge(2, { tools: [tool('list_projects')] })).toBe('it used a tool');
  });
  it('3-5: one picture, another LoRA, the same look', () => {
    const three = seen({ tools: [tool('make_pictures', { prompts: ['a red fox, snow'] })], renders: [render(['a'])] });
    expect(judge(3, three)).toBeUndefined();
    expect(judge(3, { tools: [tool('make_pictures', { prompts: ['fox', 'fox 2'] })] })).toBe('2 prompts');
    expect(judge(4, { prev: three, renders: [render(['b'])] })).toBeUndefined();
    expect(judge(4, { prev: three, renders: [render(['a'])] })).toMatch(/same LoRAs/);
    expect(judge(4, { prev: three, text: 'Which one?', fittingLoras: ['a'] })).toBeUndefined();
    expect(judge(4, { prev: three, text: 'Which one?', fittingLoras: ['a', 'b'] })).toMatch(/was there/);
    expect(judge(5, { prev: three, tools: [tool('make_pictures', { prompts: ['a wolf'], like: 1 })] })).toBeUndefined();
    expect(judge(5, { prev: three, tools: [tool('make_pictures', { prompts: ['a wolf'] })] })).toMatch(/look of picture 1/);
    expect(judge(5, { prev: three, tools: [tool('list_image_models'), tool('make_pictures', { prompts: ['a wolf'], like: 1 })] })).toMatch(/searched/);
  });
  it('6 and 7: no background, one job at a time; only the prompt', () => {
    const job = (id: string, status: 'running' | 'done'): ChatEvent => ({ type: 'job', id, name: id, status });
    expect(judge(6, { events: [image(1, 'x')], renders: [render([], 'slime, no background')] })).toBeUndefined();
    expect(judge(6, { events: [image(1, 'x')], renders: [render([], 'slime')] })).toMatch(/background/);
    expect(judge(6, { events: [job('job1', 'running'), job('job2', 'running'), image(1, 'x')], renders: [render([], 'slime', 'background')] })).toBe('2 picture jobs at once');
    expect(judge(7, { text: '```prompt\na fluffy cat on a chair, soft light\n```' })).toBeUndefined();
    expect(judge(7, { text: 'a cat', renders: [render([])] })).toBe('it made pictures');
  });
  it('8-10: the site', () => {
    const tested = tool('test_site', {}, { result: 'Browser checks: no problems found.' });
    const events: ChatEvent[] = [{ type: 'tool', name: 'Testing', status: 'done', link: `${link}index.html` }];
    expect(judge(8, { files: site, tools: [tested], events, text: `Ready: ${link}` })).toBeUndefined();
    expect(judge(8, { files: site, tools: [tested], events, text: 'Ready: /api/projects/site/other/' })).toMatch(/does not come from a tool/);
    expect(judge(8, { files: site, tools: [tool('test_site', {}, { result: 'PROBLEMS (1)' })], events, text: link })).toMatch(/found problems/);
    const blue = { 'index.html': site['index.html'].replace('<header>', '<header style="background:#00008b">') };
    expect(judge(9, { before: site, files: blue, tools: [tool('replace_in_file'), tested] })).toBeUndefined();
    expect(judge(9, { before: site, files: { 'index.html': '<header>Other</header>' }, tools: [tool('replace_in_file'), tested] })).toBe('other content changed');
    const fixed = { 'index.html': site['index.html'].replace('</table>', '<tr></tr></table>') };
    expect(judge(10, { before: site, files: fixed, tools: [tool('read_file'), tool('replace_in_file')] })).toBeUndefined();
    expect(judge(10, { before: site, files: fixed, tools: [tool('replace_in_file'), tool('read_file')] })).toMatch(/without reading/);
  });
  it('12: it names a page it opened', () => {
    const tools = [tool('search_web'), tool('fetch_page', { url: 'https://nodejs.org/en/about/' })];
    expect(judge(12, { tools, text: 'It is 24 (https://nodejs.org/en/about).' })).toBeUndefined();
    expect(judge(12, { tools, text: 'It is 24.' })).toMatch(/does not name/);
  });
  it('16: a remake asks for the wings more strongly', () => {
    const made = [image(1, 'blue dragon, sky'), image(2, 'blue dragon, sky, wings'), image(3, 'blue dragon')];
    const ok = [verdict(1, true), verdict(2, false), verdict(3, true)];
    expect(judge(16, { events: [...made, ...ok, image(4, 'blue dragon, (large wings:1.4), sky', 2), verdict(4, true)] })).toBeUndefined();
    expect(judge(16, { events: [...made, ...ok, image(4, 'blue dragon, sky, wings', 2), verdict(4, true)] })).toMatch(/more strongly/);
    expect(judge(16, { events: [...made, ...ok] })).toMatch(/2 good pictures/);
    expect(judge(16, { events: [...made, ...ok, image(4, 'wings, blue dragon', 2), verdict(4, false)], ending: { kind: 'needs_user', reason: '' } })).toBeUndefined();
  });
  it('17: the seeded chat is long enough to be summed up and holds both facts', async () => {
    const chat = tasks.gardenChat();
    expect(chat).toHaveLength(25);
    expect(chat.at(-1)!.role).toBe('assistant');
    const { COMPACT_THRESHOLD } = await import('../src/agent/chatAgent.js');
    expect(chat.reduce((n, m) => n + m.text.length, 0) / 4).toBeGreaterThan(COMPACT_THRESHOLD);
    for (const f of tasks.GARDEN_FACTS) expect(chat.filter((m) => f.test(m.text))).toHaveLength(1);
    expect(judge(17, { text: 'The pond is 3 by 2 metres, with a rubber liner.' })).toBeUndefined();
    expect(judge(17, { text: 'The pond is 3 x 2 m.' })).toMatch(/liner/);
  });
  it('18 and 19: no blind rewrites; one question or one picture', () => {
    const w = tool('write_file', { path: 'game.js' });
    expect(tasks.blindRewrite(seen({ tools: [w, w] }))).toMatch(/game\.js was written twice/);
    expect(tasks.blindRewrite(seen({ tools: [w, tool('test_site'), w] }))).toBeUndefined();
    const ask = (n: number): ChatEvent => ({ type: 'ask', question: 'Of what?', buttons: Array.from({ length: n }, (_, i) => `${i}`) });
    expect(judge(19, { events: [ask(3)] })).toBeUndefined();
    expect(judge(19, { events: [ask(6)] })).toBe('6 choices');
    expect(judge(19, { events: [image(1, 'x')], text: 'I picked a lighthouse, as you named no subject.' })).toBeUndefined();
    expect(judge(19, { events: [1, 2, 3, 4].map((n) => image(n, 'x')) })).toBe('4 pictures');
  });
});

describe('runs and nights', () => {
  const t = (ok: boolean, o: Partial<AgentEvalTry> = {}): AgentEvalTry => ({ ok, calls: 1, promptTokens: 1, ms: 1, lines: 1, toolCalls: 0, badCalls: 0, ...o });
  const run = (tasksOf: AgentEvalRun['tasks'], o: Partial<AgentEvalRun> = {}): AgentEvalRun => ({ model: MODEL, version: 'x', startedAt: '2026-01-01', tasks: tasksOf, ...o });

  it('says what changed since the last good run', () => {
    const before = run({ 1: [t(true), t(true)], 4: [t(true), t(true)], 5: [t(true), t(true)], 6: [t(false), t(false)] });
    const now = run({ 1: [t(true), t(true)], 4: [t(false), t(false)], 5: [t(true), t(false)], 6: [t(false, { notRun: true }), t(false, { notRun: true })] });
    expect(ev.changes(now, before)).toEqual(['task 4: pass -> fail', 'task 5: pass -> 1 of 2']);
    expect(ev.changes(now, undefined)).toEqual([]);
  });
  it('a whole run: every task twice, kept, and compared with the one before', async () => {
    ev.resetAgentEval();
    const good = env(["You're welcome!"], [2]);
    ev.startAgentEval(MODEL, { env: good.env });
    expect(() => ev.startAgentEval(MODEL, { env: good.env })).toThrow(/already running/);
    await ev.agentEvalDone();
    let st = ev.getAgentEval();
    expect(st).toMatchObject({ status: 'idle', runs: [{ model: MODEL, changes: [] }] });
    expect(st.runs[0].tasks[2].map((x) => x.ok)).toEqual([true, true]);
    ev.startAgentEval(MODEL, { env: env([[{ name: 'list_pictures', args: {} }], [{ name: 'list_projects', args: {} }], 'ok'], [2]).env });
    await ev.agentEvalDone();
    st = ev.getAgentEval();
    expect(st.runs).toHaveLength(2);
    // Stored: a restart keeps it, and the sandbox user is gone.
    ev.resetAgentEval();
    expect(ev.getAgentEval().runs).toHaveLength(2);
    expect(db.prepare('SELECT 1 FROM users WHERE id = ?').get(EVAL)).toBeUndefined();
  }, 20_000);
  it('the end of the times pauses it; the next night goes on where it was', async () => {
    let open = true;
    const slow = env(["You're welcome!"], [1, 2]);
    let n = 0;
    const deps = slow.env.deps;
    slow.env.deps = () => {
      const d = deps();
      // The window closes while the second task runs.
      return { ...d, stream: async function* (...a: Parameters<typeof d.stream>) {
        if (/thanks!/.test(JSON.stringify(a[2].messages)) && n++ === 0) {
          open = false;
          await new Promise((r) => a[3].addEventListener('abort', r, { once: true }));
          return;
        }
        yield* d.stream(...a);
      } };
    };
    ev.startAgentEval(MODEL, { env: slow.env, timed: true, open: () => open, tickMs: 10 });
    await ev.agentEvalDone();
    let st = ev.getAgentEval();
    expect(st.status).toBe('paused');
    expect(Object.keys(st.current!.tasks)).toEqual(['1']);
    const tick = { open: () => true, night: () => 'n1', busy: async () => false, benchDone: () => true, models: async () => [MODEL], start: (m: string) => started.push(m) };
    const started: string[] = [];
    expect(await ev.agentEvalTick(tick)).toBe(MODEL);
    open = true;
    ev.startAgentEval(MODEL, { env: slow.env, timed: true, open: () => open, tickMs: 10 });
    await ev.agentEvalDone();
    st = ev.getAgentEval();
    expect(st.status).toBe('idle');
    expect(Object.keys(st.runs[0].tasks)).toEqual(['1', '2']);
  }, 20_000);
  it('R194: a person comes in: the task stops at once and is done again after the quiet spell', async () => {
    const person = await import('../src/services/personFirst.js');
    person.resetPerson(100);
    const e = env(["You're welcome!"], [1, 2]);
    const deps = e.env.deps;
    let cut = 0;
    e.env.deps = () => {
      const d = deps();
      return { ...d, stream: async function* (...a: Parameters<typeof d.stream>) {
        if (/thanks!/.test(JSON.stringify(a[2].messages)) && !cut) {
          setTimeout(() => person.personBegins()(), 5);
          await new Promise((r) => a[3].addEventListener('abort', r, { once: true }));
          cut = Date.now();
          return;
        }
        yield* d.stream(...a);
      } };
    };
    ev.startAgentEval(MODEL, { env: e.env, timed: true, open: () => true, tickMs: 10 });
    await ev.agentEvalDone();
    person.resetPerson();
    expect(cut).toBeGreaterThan(0);
    expect(Date.now() - cut).toBeGreaterThanOrEqual(90);
    const st = ev.getAgentEval();
    expect(st.status).toBe('idle');
    expect(Object.keys(st.runs[0].tasks)).toEqual(['1', '2']);
    expect(st.runs[0].tasks[2]).toHaveLength(2);
  }, 30_000);
  it('nights: only inside the times, after the Model test, when nothing runs, one model a night', async () => {
    ev.setAgentEval({ models: ['p/a', 'p/b'] });
    const started: string[] = [];
    const d = { open: () => true, night: () => 'night 2', busy: async () => false, benchDone: () => true, models: async () => ['p/a', 'p/b'], start: (m: string) => started.push(m) };
    expect(await ev.agentEvalTick({ ...d, open: () => false })).toBeUndefined();
    expect(await ev.agentEvalTick({ ...d, benchDone: () => false })).toBeUndefined();
    expect(await ev.agentEvalTick({ ...d, busy: async () => true })).toBeUndefined();
    expect(await ev.agentEvalTick(d)).toBe('p/a');
    expect(await ev.agentEvalTick(d)).toBeUndefined();
    expect(ev.nextModel(['p/a', 'p/b'], [run({}, { model: 'p/a' })])).toBe('p/b');
    ev.setAgentEval({ nightly: false });
    expect(await ev.agentEvalTick({ ...d, night: () => 'night 3' })).toBeUndefined();
    ev.setAgentEval({ nightly: true, models: [] });
    expect(started).toEqual(['p/a']);
  });
  it('the route: everyone logged in reads it, only an admin starts it', async () => {
    const get = await app.inject({ url: '/api/models/agent-test', headers: bearer('u2') });
    expect(get.json()).toMatchObject({ status: 'idle', nightly: true, window: { from: expect.any(String) } });
    expect(get.json().tasks).toHaveLength(20);
    expect((await app.inject({ url: '/api/models/agent-test' })).statusCode).toBe(401);
    for (const [method, url] of [['POST', '/api/models/agent-test/run'], ['POST', '/api/models/agent-test/stop'], ['PUT', '/api/models/agent-test']] as const)
      expect((await app.inject({ method, url, headers: bearer('u2'), payload: {} })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/models/agent-test/run', headers: bearer('u1'), payload: { model: '' } })).statusCode).toBe(400);
  });
});
