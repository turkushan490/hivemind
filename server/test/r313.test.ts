import type { Model3dCard } from '@hivemind/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Answer, TestEnv } from '../src/agent/hiveTest.js';
import type { TestQuestion, TestSeen } from '../src/agent/hiveTestList.js';
import { bearer, chain, node, testApp } from './helpers.js';

// R313: "Test HiveMind": a test user behind walls, questions checked by code, a short report.
let app: FastifyInstance;
let db: Awaited<ReturnType<typeof testApp>>['db'];
let t: typeof import('../src/agent/hiveTest.js');
let list: typeof import('../src/agent/hiveTestList.js');
let person: typeof import('../src/services/personFirst.js');
let clock: typeof import('../src/clock.js');
let users: typeof import('../src/services/testUser.js');
let files: typeof import('../src/services/files.js');
let chats: typeof import('../src/services/chatStore.js');
const ID = 'hivetest-user';
const SECRET = 'zebra-seventeen';
const owner = { id: 'u1', username: 'user_u1', role: 'admin' as const };
const call = (method: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH', url: string, payload?: object, who = 'u1') => app.inject({ method, url, headers: bearer(who), ...(payload && { payload }) });
const count = (table: string, id = ID) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE owner_id = ?`).get(id) as { n: number }).n;

/** The answers of a fake Ollama; everything that is asked is kept. */
const asked: { url: string; body: { model?: string; messages?: { content: string }[] } }[] = [];
function fakeOllama(answer = 'There are 77 days between them.') {
  const json = (v: unknown) => new Response(JSON.stringify(v), { headers: { 'content-type': 'application/json' } });
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const u = String(url);
    const body = JSON.parse(String(init?.body ?? '{}')) as (typeof asked)[number]['body'];
    asked.push({ url: u, body });
    if (u.endsWith('/api/ps')) return json({ models: [] });
    if (u.endsWith('/api/tags')) return json({ models: ['house:7b', 'big:cloud'].map((name) => ({ name, model: name, size: 4e9, details: {} })) });
    if (u.endsWith('/api/show')) return json({ capabilities: ['completion', 'tools'], model_info: {}, details: {} });
    if (u.endsWith('/api/chat')) return new Response(`${JSON.stringify({ message: { content: answer } })}\n${JSON.stringify({ done: true, done_reason: 'stop' })}\n`);
    return new Response('not found', { status: 404 });
  });
}

beforeAll(async () => {
  ({ app, db } = await testApp('r313', [['u1', 'admin'], ['u2', 'user']]));
  t = await import('../src/agent/hiveTest.js');
  list = await import('../src/agent/hiveTestList.js');
  person = await import('../src/services/personFirst.js');
  clock = await import('../src/clock.js');
  users = await import('../src/services/testUser.js');
  files = await import('../src/services/files.js');
  chats = await import('../src/services/chatStore.js');
  Object.assign(t.testTiming, { quietMs: 5, lookMs: 5, afterMs: 20, windowMs: 5 });
  const add = db.prepare('INSERT INTO providers (id, preset, kind, name, base_url, local, owner_id) VALUES (?, ?, ?, ?, ?, ?, ?)');
  add.run('house', 'ollama', 'ollama', 'House', 'http://gpu.test:11434', 1, null);
  add.run('paid', 'openai', 'openai', 'Paid', 'https://paid.test/v1', 0, null);
  add.run('mine', 'ollama', 'ollama', 'Mine', 'http://gpu.test:11434', 1, 'u1');
});
beforeEach(() => person.resetPerson());
afterEach(() => {
  vi.unstubAllGlobals();
  clock.setClock();
});
afterAll(() => app?.close());

describe('the test user', () => {
  it('is only made by the button, has no password, no login and no other rights', async () => {
    expect((await call('GET', '/api/test-hivemind')).json()).toMatchObject({ user: false, running: false, night: { on: false } });
    expect((await call('POST', '/api/test-hivemind/run')).statusCode).toBe(409);
    for (const [m, u] of [['GET', ''], ['POST', '/user'], ['DELETE', '/user'], ['POST', '/run'], ['POST', '/stop'], ['PUT', '/night']] as const) expect((await call(m, `/api/test-hivemind${u}`, m === 'PUT' ? {} : undefined, 'u2')).statusCode).toBe(403);
    expect(users.testUserMade()).toBe(false);
    expect((await call('POST', '/api/test-hivemind/user')).json().user).toBe(true);
    await call('POST', '/api/test-hivemind/user');
    expect(db.prepare('SELECT role, pw_hash FROM users WHERE id = ?').all(ID)).toEqual([{ role: 'user', pw_hash: '-' }]);
    for (const password of ['', '-', 'password']) expect((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'HiveMind test user', password } })).statusCode).toBe(401);
    expect((await call('PATCH', `/api/users/${ID}`, { password: 'long enough 1' })).statusCode).toBe(400);
    expect((await call('PATCH', `/api/users/${ID}`, { role: 'admin' })).statusCode).toBe(400);
    expect((await call('DELETE', `/api/users/${ID}`)).statusCode).toBe(400);
    expect(db.prepare("SELECT (SELECT COUNT(*) FROM sessions WHERE user_id = ?) + (SELECT COUNT(*) FROM api_tokens WHERE user_id = ?) AS n").get(ID, ID)).toEqual({ n: 0 });
  });

  describe('sees nothing of the owner', () => {
    let chatId = '';
    let project = '';
    let skill = '';
    let file = '';
    beforeAll(async () => {
      const chat = chats.createChat('u1', { title: `Plan ${SECRET}` });
      chatId = chat.id;
      chats.appendMessage('u1', chatId, { role: 'user', text: SECRET });
      const p = await import('../src/services/projects.js');
      const made = p.createProject(owner, 'Harbour');
      project = made.id;
      p.writeProjectFile(made, 'notes.md', SECRET);
      const s = await import('../src/services/skills.js');
      skill = s.saveSkill(owner, [{ path: 'SKILL.md', data: Buffer.from(`---\nname: harbour-skill\ndescription: ${SECRET}\n---\n${SECRET}`) }]).skill.id;
      s.shareSkill(skill, true);
      file = files.writeUnique(`chats/${chatId}/files/secret.txt`, SECRET, 'u1');
      (await import('../src/services/chatMemory.js')).saveFact('u1', 'locked', { name: 'Harbour', body: SECRET });
      (await import('../src/services/memoryFiles.js')).write('u1', 'harbour.md', `${SECRET}\n`);
      (await import('../src/services/vault.js')).addItem('u1', { kind: 'note', name: 'harbour', value: SECRET, note: SECRET, text: SECRET } as never);
      db.prepare("INSERT INTO canvases (id, owner_id, name, graph, shared) VALUES ('shared-one', 'u1', 'Harbour flow', ?, 1)").run(JSON.stringify(chain(node('i', 'input'), node('o', 'output'))));
    });

    it('not a chat, project, memory, skill, file or vault item, by the services', async () => {
      const me = users.testUser();
      expect(chats.listChats(ID)).toEqual([]);
      expect(() => chats.getChat(ID, chatId)).toThrow(/not found/i);
      expect(() => chats.listMessages(ID, chatId)).toThrow(/not found/i);
      const p = await import('../src/services/projects.js');
      expect(p.listProjects(me)).toEqual([]);
      expect(() => p.getProject(me, project)).toThrow(/not found/i);
      expect(() => p.findProject(me, 'Harbour')).toThrow();
      const s = await import('../src/services/skills.js');
      // A shared skill: another person sees it, the test user does not.
      expect(s.listSkills({ id: 'u2', role: 'user' }).some((x) => x.id === skill)).toBe(true);
      expect(s.listSkills(me)).toEqual([]);
      expect(() => s.skillView(me, skill)).toThrow(/not found/i);
      expect(s.skillsForRun(me).list()).toEqual([]);
      expect(files.listFiles(me)).toEqual([]);
      expect(() => files.readOwnFile(me, file)).toThrow(/not found/i);
      expect(() => files.readOwnFile(me, file, { run: true })).toThrow(/not found/i);
      const m = await import('../src/services/chatMemory.js');
      expect(m.readFact('u1', 'locked', 'harbour.md')?.body).toContain(SECRET);
      expect(m.readFact(ID, 'locked', 'harbour.md')).toBeUndefined();
      const v = await import('../src/services/vault.js');
      expect(v.listItems('u1')).toHaveLength(1);
      expect(v.listItems(ID)).toEqual([]);
    });

    it('and not with any tool its chat has', async () => {
      const { defaultChatDeps } = await import('../src/agent/chatAgentDeps.js');
      const { withSwitches } = await import('../src/agent/toolSwitch.js');
      const chat = chats.createChat(ID);
      const deps = withSwitches(defaultChatDeps(), ID);
      const tools = deps.tools!({ ownerId: ID, chat, model: 'house/house:7b', chatPictures: [] } as never);
      const names = tools.map((x) => x.def.function.name);
      expect(names).toEqual(expect.arrayContaining(['search_web', 'fetch_page', 'create_project', 'list_projects', 'read_file', 'run_workflow', 'read_skill']));
      const closed = ['vault_list', 'ask_secret', 'ssh_run', 'home', 'remind_me', 'schedule_task', 'notify_me', 'wake_up_later', 'use_page', 'install_lora', 'memory_read', 'archive_search', 'archive_read', 'search_hivebot_chats', 'read_hivebot_chat', 'manage_chats', 'new_chat', 'create_skill', 'save_skill', 'set_memory', 'change_workflow', 'github_read'];
      expect(names.filter((n) => closed.includes(n))).toEqual([]);
      expect(closed.filter((n) => deps.allowTool!(n))).toEqual([]);
      expect([deps.downloadLora, deps.findLora, deps.noteReal]).toEqual([undefined, undefined, undefined]);
      const tries: [string, Record<string, unknown>][] = [
        ['list_projects', {}], ['list_files', { project }], ['read_file', { project, path: 'notes.md' }], ['read_file', { project: 'Harbour', path: 'notes.md' }], ['search_files', { project, query: 'zebra', text: 'zebra' }],
        ['list_skills', {}], ['read_skill', { name: 'harbour-skill' }], ['list_workflows', {}], ['run_workflow', { workflow: 'Harbour flow', question: 'x' }],
      ];
      for (const [name, args] of tries) {
        const tool = tools.find((x) => x.def.function.name === name);
        expect(tool, name).toBeDefined();
        const got = await Promise.resolve(tool!.run(args, new AbortController().signal)).then((r) => JSON.stringify(r), (e) => String(e));
        expect(got, name).not.toContain(SECRET);
        expect(got, name).not.toMatch(/harbour flow.*\(id shared-one\)/i);
      }
      expect(users.toolsRan(chat.id)).toContain('read_file');
    });

    it('its chats are not in the list of the owner, and removing takes only its own things', async () => {
      const mine = chats.createChat(ID, { title: 'A test chat' });
      files.writeUnique(`chats/${mine.id}/files/a.txt`, 'a', ID);
      const p = await import('../src/services/projects.js');
      p.createProject(users.testUser(), 'Test site');
      db.prepare("INSERT INTO canvases (id, owner_id, name, graph) VALUES ('t-flow', ?, 'Test flow', '{}')").run(ID);
      expect(JSON.stringify((await call('GET', '/api/chats')).json())).not.toContain('A test chat');
      const before = ['chats', 'projects', 'skills', 'files', 'canvases', 'vault_items'].map((x) => count(x, 'u1'));
      expect((await call('DELETE', '/api/test-hivemind/user')).json().user).toBe(false);
      expect(['chats', 'projects', 'skills', 'files', 'canvases', 'vault_items'].map((x) => count(x))).toEqual([0, 0, 0, 0, 0, 0]);
      expect(['chats', 'projects', 'skills', 'files', 'canvases', 'vault_items'].map((x) => count(x, 'u1'))).toEqual(before);
      expect(files.readOwnFile(owner, file).toString()).toBe(SECRET);
      expect(chats.listMessages('u1', chatId)[0].text).toBe(SECRET);
      await call('POST', '/api/test-hivemind/user');
    });
  });

  it('uses local models only, and no workflow block that reaches outside', async () => {
    const { resolverFor, usableRows } = await import('../src/api/providers.js');
    const { allowedFor } = await import('../src/services/access.js');
    const me = users.testUser();
    expect(usableRows(me).map((r) => r.id)).toEqual(['house']);
    await expect(resolverFor(me)('paid')).rejects.toThrow(/not found/);
    await expect(resolverFor(me)('mine')).rejects.toThrow(/not found/);
    expect(allowedFor(me).model('house', 'house:7b')).toBe(true);
    expect(allowedFor(me).model('house', 'big:cloud')).toBe(false);
    const { streamModel } = await import('../src/agent/chatAgentDeps.js');
    fakeOllama();
    asked.length = 0;
    for (const id of ['house/big:cloud', 'paid/gpt']) await expect(streamModel(ID, id, { model: id, messages: [] }, new AbortController().signal)[Symbol.asyncIterator]().next()).rejects.toThrow();
    expect(asked).toEqual([]);
    const { startRun } = await import('../src/events/runs.js');
    for (const type of ['webhook', 'discord', 'shell', 'homeassistant', 'browser', 'git'] as const)
      expect(() => startRun({ ownerId: ID, graph: chain(node('i', 'input'), node('x', type), node('o', 'output')), question: 'x', resolve: resolverFor(me) })).toThrow(/may not run/);
  });
});

// ---- the checks -------------------------------------------------------------------------------------------------------

const seen = (o: Partial<TestSeen> = {}): TestSeen => ({ text: '', events: [], tools: [], files: [], colors: [], projects: 0, workflows: [], best: { build3d: [], code: [] }, ...o });
type P3 = [number, number, number];
/** A closed ring: the box a x b x h with a square hole of `hole` in the middle (0 = no hole). */
function plate(a: number, b: number, h: number, hole: number): Float32Array {
  const out: number[] = [];
  const quad = (p: P3, q: P3, r: P3, s: P3) => out.push(...p, ...q, ...r, ...p, ...r, ...s);
  const ring = (x: number, y: number): [number, number][] => [[-x, -y], [x, -y], [x, y], [-x, y]];
  const o = ring(a / 2, b / 2);
  const n = ring(hole / 2, hole / 2);
  for (let i = 0; i < 4; i++) {
    const j = (i + 1) % 4;
    quad([...o[i], 0], [...o[j], 0], [...o[j], h], [...o[i], h]);
    if (!hole) continue;
    quad([...n[j], 0], [...n[i], 0], [...n[i], h], [...n[j], h]);
    quad([...o[i], h], [...o[j], h], [...n[j], h], [...n[i], h]);
    quad([...o[j], 0], [...o[i], 0], [...n[i], 0], [...n[j], 0]);
  }
  if (!hole) {
    quad([...o[0], h], [...o[1], h], [...o[2], h], [...o[3], h]);
    quad([...o[3], 0], [...o[2], 0], [...o[1], 0], [...o[0], 0]);
  }
  return Float32Array.from(out);
}
const card = (o: Partial<Model3dCard>) => ({ name: 'x', version: 1, unit: 'mm', size: [1, 1, 1], parts: [], files: [], script: '', ...o }) as Model3dCard;

describe('code checks the answers', () => {
  const check = (id: string, s: Partial<TestSeen>) => list.TEST_QUESTIONS.find((q) => q.id === id)!.check(seen(s));

  it('the final, the days and the Dutch sum', () => {
    expect(check('worldcup', { text: 'Spain won the final 1–0 against Argentina after extra time, at MetLife Stadium on 19 July 2026.' })).toEqual([]);
    expect(check('worldcup', { text: 'The winner was Spain. They beat Argentina 1-0 (a.e.t.) on July 19, 2026 in the MetLife Stadium. Argentina had won in 2022.' })).toEqual([]);
    expect(check('worldcup', { text: 'Argentina beat Spain 1-0 after extra time at MetLife Stadium on 19 July 2026.' })).toEqual(['Spain is not named as the winner']);
    expect(check('worldcup', { text: 'I do not know.' })).toHaveLength(6);
    expect(check('days', { text: 'That is **77 days**.' })).toEqual([]);
    expect(check('days', { text: 'That is 177 days or 77.5.' })).toEqual(['the answer is not 77']);
    expect(check('days', { text: '77', tools: ['search_web'] })).toEqual(['it searched the web for a sum']);
    expect(check('dutch', { text: 'Je hebt dan 400 pennen: 17 keer 23 is 391, en met de 9 van thuis is dat 400.' })).toEqual([]);
    expect(check('dutch', { text: 'You have 400 pens: that is 17 times 23 and the 9 at home.' })).toEqual(['the answer is not in Dutch']);
  });

  it('an Excel file with its total and a chart', async () => {
    const { makeOffice } = await import('../src/services/officeFile.js');
    const table = 'Item,Cost\nRent,850\nFood,320\nPower,145\nPhone,40\nTravel,200';
    const good = await makeOffice('costs.xlsx', table, { total: true, chart: 'column' });
    const bare = await makeOffice('costs.xlsx', table);
    expect(check('excel', { files: [{ name: 'costs.xlsx', data: good.data }] })).toEqual([]);
    expect(check('excel', { files: [{ name: 'costs.xlsx', data: bare.data }] })).toEqual(['no cell holds the total 1,555', 'there is no chart in it']);
    expect(check('excel', {})).toEqual(['no Excel file was made']);
  });

  it('the plate, the phone stand and the creature', () => {
    expect(check('plate', { stl: plate(40, 30, 3, 5) })).toEqual([]);
    expect(check('plate', { stl: plate(30, 40, 3, 5) })).toEqual([]);
    expect(check('plate', { stl: plate(40, 30, 3, 0) }).join()).toContain('no hole');
    expect(check('plate', { stl: plate(40, 30, 3, 8) })).toEqual(['the hole is not 5 mm']);
    expect(check('plate', { stl: plate(40, 30, 5, 5) }).join()).toContain('40 x 30 x 5 mm');
    expect(check('plate', {})).toEqual(['no 3D model was made']);
    const fit = { name: 'phone', size: [71.6, 7.8, 147.6] as P3, ok: true, text: 'fits' };
    const stl = plate(80, 80, 20, 0);
    expect(check('phonestand', { stl, model3d: card({ fits: [fit] }) })).toEqual([]);
    expect(check('phonestand', { stl, model3d: card({ fits: [{ ...fit, ok: false, wrong: ['the slot is 7.0 mm'] }] }) })).toEqual(['the phone does not fit: the slot is 7.0 mm']);
    expect(check('phonestand', { stl, model3d: card({}) })).toEqual(['it was not measured whether the 7.8 mm phone fits']);
    const parts = ['head', 'jaw', 'arm_left', 'arm_right', 'leg_left', 'leg_right', 'tail'].map((name) => ({ name, watertight: true }));
    const files3d = [{ format: 'blend' as const, path: 'x.blend', bytes: 1 }];
    expect(check('creature', { model3d: card({ parts, files: files3d }), colors: ['a', 'b', 'c'] })).toEqual([]);
    expect(check('creature', { model3d: card({ parts: parts.slice(2, 5), files: files3d }), colors: ['a'] })).toEqual(['no object of its own for: head, jaw, two legs, tail', '1 colours, not 3 or more']);
  });

  it('stands only with its middle above its foot', () => {
    expect(list.standsUp(plate(20, 20, 60, 0))).toBe(true);
    // The top leans far over the foot.
    expect(list.standsUp(plate(20, 20, 60, 0).map((v, i, a) => (i % 3 === 0 ? v + a[i + 2] : v)))).toBe(false);
  });

  it('the best model and the workflow', () => {
    const best = { build3d: ['house/maker/Top-Builder:latest'], code: ['house/coder:7b'] };
    expect(check('bestmodel', { text: 'Top-Builder is the best at building.', best })).toEqual([]);
    expect(check('bestmodel', { text: 'Some other one.', best }).join()).toContain('does not name the top');
    expect(check('bestmodel', { text: 'Top-Builder', best, projects: 1 })).toEqual(['it built a website instead of answering']);
    expect(check('workflow', { workflows: [{ name: 'a', runs: ['done'] }] })).toEqual([]);
    expect(check('workflow', { workflows: [{ name: 'a', runs: ['done', 'done'] }] })).toEqual(['it ran 2 times, not once']);
    expect(check('workflow', { workflows: [{ name: 'a', runs: ['error'] }] })).toEqual(['the run ended as "error"']);
    expect(check('workflow', {})).toEqual(['no workflow was saved']);
  });
});

// ---- the runner -------------------------------------------------------------------------------------------------------

const q = (id: string, o: Partial<TestQuestion> = {}): TestQuestion => ({ id, title: `Question ${id}`, ask: id, right: 'ok', minutes: 1, check: (s) => (s.text === 'ok' ? [] : [`it said ${s.text}`]), ...o });
const said = (text: string, o: Partial<Answer> = {}): Answer => ({ seen: seen({ text }), models: ['house/house:7b'], pictures: [], ...o });
const until = (signal: AbortSignal) => new Promise<Answer>((r) => (signal.aborted ? r(said('cut')) : signal.addEventListener('abort', () => r(said('cut')), { once: true })));
const env = (o: Partial<TestEnv>): TestEnv => ({ ask: async () => said('ok'), judge: async () => ({ ok: true, why: '', model: 'house/eyes' }), blender: () => true, questions: [q('a')], ...o });
const run = async (o: Partial<TestEnv>, night = false) => {
  t.startHiveTest({ env: env(o), night });
  await t.hiveTestDone();
  return t.getHiveTest().runs[0];
};

describe('a run', () => {
  it('right, wrong and not finished, one at a time, with what changed and the pictures of what failed', async () => {
    let now = 0;
    let most = 0;
    const png = () => files.writeUnique('chats/t-pic/shot.png', Buffer.from('png'), ID);
    const questions = [q('a'), q('b'), q('late', { minutes: 0.0005 }), q('broke'), q('blend', { needs: 'blender' }), q('look', { look: 'Is it a creature?' }), q('crash')];
    const ask: TestEnv['ask'] = async (x, signal) => {
      most = Math.max(most, ++now);
      chats.createChat(ID);
      try {
        if (x.id === 'late') return await until(signal);
        if (x.id === 'crash') throw new Error('the server fell over');
        return x.id === 'a' ? said('ok') : x.id === 'b' ? said('nonsense', { pictures: [png()] }) : x.id === 'broke' ? said('', { error: 'CUDA out of memory' }) : said('ok', { pictures: [png()] });
      } finally {
        now--;
      }
    };
    const first = await run({ questions, ask, blender: () => false });
    expect(most).toBe(1);
    expect(first.results.map((r) => [r.id, r.mark, r.why])).toEqual([
      ['a', 'right', undefined],
      ['b', 'wrong', 'it said nonsense'],
      ['late', 'open', 'out of time after 0.0005 minutes'],
      ['broke', 'open', 'CUDA out of memory'],
      ['blend', 'open', 'Blender is not installed here'],
      ['look', 'right', undefined],
      ['crash', 'open', 'the server fell over'],
    ]);
    expect(first.report).toContain('2 right, 1 wrong, 4 not finished');
    expect(first.report).toContain('WRONG: Question b');
    expect(first.report).toMatch(/Question look.*judged by AI \(eyes\)/);
    // The test chats and files are gone, the picture of the failed one is the owner's.
    expect([count('chats'), count('files')]).toEqual([0, 0]);
    const kept = first.results[1].pictures!;
    expect(files.readOwnFile(owner, kept[0]).toString()).toBe('png');
    expect(first.results[5].pictures).toBeUndefined();

    const second = await run({ questions, ask: async (x) => (x.id === 'look' ? said('ok', { pictures: [png()] }) : said('ok')), judge: async () => ({ ok: false, why: 'the tail floats', model: 'house/eyes' }) });
    expect(second.report).toContain('- Question b: WRONG -> right');
    expect(second.report).toContain('- Question look: right -> WRONG');
    expect(second.results[5]).toMatchObject({ mark: 'wrong', why: 'the tail floats', judgedBy: 'house/eyes' });
  });

  it('a real chat stops the question at once; it is asked again when it is quiet', async () => {
    person.resetPerson(30);
    const cuts: boolean[] = [];
    let end = () => {};
    const r = await run({
      ask: async (_x, signal) => {
        if (cuts.length) return said('ok');
        setTimeout(() => {
          end = person.personBegins();
          cuts.push(signal.aborted);
          setTimeout(end, 20);
        }, 5);
        return until(signal);
      },
    });
    expect(cuts).toEqual([true]);
    expect(r.results).toMatchObject([{ id: 'a', mark: 'right' }]);
    expect(r.waitedMs).toBeGreaterThan(20);
  });

  it('Stop ends it with a report, and the test user stays until then', async () => {
    t.startHiveTest({ env: env({ questions: [q('a'), q('b')], ask: (x, s) => (x.id === 'a' ? Promise.resolve(said('ok')) : until(s)) }) });
    expect(() => t.startHiveTest({ env: env({}) })).toThrow(/already running/);
    expect((await call('DELETE', '/api/test-hivemind/user')).statusCode).toBe(409);
    await vi.waitFor(() => expect(t.getHiveTest().phase).toContain('question 2 of 2'));
    expect((await call('POST', '/api/test-hivemind/stop')).statusCode).toBe(200);
    await t.hiveTestDone();
    expect(t.getHiveTest().runs[0]).toMatchObject({ ended: 'you stopped it', results: [{ mark: 'right' }, { mark: 'open', why: 'you stopped it' }] });
  });

  it('a run cut off by a restart is a report too', async () => {
    const { getSetting, setSetting } = await import('../src/db/index.js');
    const kept = JSON.parse(getSetting('hivetest')!) as { runs: unknown[] };
    setSetting('hivetest', JSON.stringify({ ...kept, current: { id: 'cut', version: 'v', startedAt: new Date().toISOString(), waitedMs: 0, results: [] } }));
    t.resetHiveTest();
    expect(t.getHiveTest()).toMatchObject({ running: false, runs: [{ id: 'cut', ended: 'HiveMind restarted' }, {}, {}, {}, {}] });
  });

  it('a report is never longer than 30 lines', () => {
    const results = Array.from({ length: 60 }, (_, i) => ({ id: `${i}`, title: `T${i}`, mark: i % 2 ? ('wrong' as const) : ('right' as const), why: 'x', models: [], ms: 1 }));
    const r = { id: 'x', version: 'v2', startedAt: '2026-12-31T01:00:00Z', finishedAt: '2026-12-31T01:10:00Z', waitedMs: 5000, results };
    const text = t.reportOf(r, { ...r, version: 'v1', results: results.map((x) => ({ ...x, mark: 'open' as const })) });
    expect(text.split('\n').length).toBeLessThanOrEqual(30);
    expect(text).toContain('more that are not right');
  });

  it('asks through the normal chat with a local model; the run is no person and leaves no chat', async () => {
    fakeOllama();
    asked.length = 0;
    const { setChatModelSettings } = await import('../src/agent/chatModelSettings.js');
    const all = { easy: 'house/house:7b', normal: 'paid/gpt', hard: 'house/house:7b' };
    setChatModelSettings('u1', { locked: all, unlocked: all, planner: { locked: 'house/house:7b', unlocked: 'house/house:7b' }, fastStep: { locked: '', unlocked: '' } } as never);
    const begins = vi.spyOn(person, 'personBegins');
    const days = list.TEST_QUESTIONS.find((x) => x.id === 'days')!;
    let got: Answer | undefined;
    (await import('../src/api/chats.js')).autoTiming.pauseMs = 50;
    const real = t.realEnv();
    const r = await run({ ...real, questions: [days], ask: async (x, s) => (got = await real.ask(x, s)) });
    expect(got?.seen.text).toContain('77');
    expect(r.results[0]).toMatchObject({ mark: 'right', models: ['house/house:7b'] });
    expect(asked.some((a) => a.url.endsWith('/api/chat') && JSON.stringify(a.body.messages).includes('27 December 2026'))).toBe(true);
    expect(asked.every((a) => !a.url.includes('paid.test'))).toBe(true);
    expect(person.personHere()).toBe(false);
    begins.mockRestore();
    expect(count('chats')).toBe(0);
  }, 30_000);
});

describe('at night', () => {
  const at = (h: number, m = 0, day = 5) => clock.setClock(() => new Date(2027, 0, day, h, m));
  it('is off until it is switched on, and stays out of the times of the Model test', async () => {
    let started = 0;
    const d = { busy: async () => false, start: () => void started++ };
    at(1, 5);
    expect(await t.hiveTestTick(d)).toBe(false);
    expect((await call('PUT', '/api/test-hivemind/night', { on: true, time: '06:00' })).statusCode).toBe(400);
    expect((await call('PUT', '/api/test-hivemind/night', { on: true, time: 'soon' })).statusCode).toBe(400);
    expect((await call('PUT', '/api/test-hivemind/night', { on: true, time: '04:00' })).json().night).toEqual({ on: true, time: '04:00' });
    at(3, 59);
    expect(await t.hiveTestTick(d)).toBe(false);
    at(4, 10);
    expect(await t.hiveTestTick({ ...d, busy: async () => true })).toBe(false);
    // 05:00-09:00 is the Model test's.
    at(5, 1);
    expect(await t.hiveTestTick(d)).toBe(false);
    at(4, 20);
    expect(await t.hiveTestTick(d)).toBe(true);
    expect(await t.hiveTestTick(d)).toBe(false);
    at(4, 20, 6);
    expect(await t.hiveTestTick(d)).toBe(true);
    expect(started).toBe(2);
  });
  it("a night run ends when the Model test's time begins", async () => {
    at(4, 59);
    const r = await run({ questions: [q('a')], ask: (_x, s) => (at(5, 0), until(s)) }, true);
    expect(r).toMatchObject({ night: true, ended: "the Model test's time began", results: [{ mark: 'open' }] });
  });
  it('holds the card only while it asks', async () => {
    const { nightGpuBusy } = await import('../src/services/nightGpu.js');
    let during: string | undefined;
    await run({ ask: async () => ((during = nightGpuBusy()), said('ok')) });
    expect(during).toBe('Test HiveMind');
    expect(nightGpuBusy()).toBeUndefined();
  });
});
