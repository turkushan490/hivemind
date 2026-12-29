// R302: HiveBot characters work like the chat agent. The owner's sentence makes, saves and runs the workflow in one turn
// for every character; marks never show; a promise is kept; language, titles, context, restart and the robot's reboot.
import type { CanvasGraph, HiveBotEvent } from '@hivemind/shared';
import { RESTART_STOP } from '@hivemind/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ChatAgentDeps } from '../src/agent/chatAgent.js';
import type { ChatRequest, StreamChunk } from '../src/providers/types.js';
import { TOOL_CHARACTERS } from '../src/services/hivebotTools.js';
import { againIn } from '../src/services/voiceLanguages.js';
import { personaForWork, stripEvent, stripMarks, WorkMark } from '../src/services/workMark.js';
import { bearer, chain, node, testApp } from './helpers.js';

const SENTENCE = 'make a workflow in the chat for looking at Nidoking images and then making plain text describing the image';
let app: FastifyInstance;
let db: Awaited<ReturnType<typeof testApp>>['db'];
let turn: typeof import('../src/services/hivebotTurn.js');
let store: typeof import('../src/services/hivebotChatStore.js');
let check: typeof import('../src/services/hivebotCheck.js');
const admin = { id: 'u1', username: 'user_u1', role: 'admin' as const };

/** What the stand-in models say. */
let talk = 'Fine.';
let checkSays = '{}';
let agentSays: (n: number, req: ChatRequest) => string | { tool: string; args: object } = () => 'Done.';
let plan = '{"why":"x","level":"normal","action":"answer","intents":["answer"]}';
let seen: { who: 'talk' | 'agent' | 'check' | 'plan' | 'line'; sys: string; req: ChatRequest }[] = [];
let agentN = 0;
let ranQuestions: string[] = [];

const stream: ChatAgentDeps['stream'] = async function* (_o, _m, req) {
  const sys = String(req.messages[0]?.content ?? '');
  const who = sys.startsWith('You plan ONE turn') ? 'plan' : sys.startsWith('You check one moment') ? 'check' : sys.includes('answer in 1 to 3 short spoken sentences') ? 'talk' : sys.includes('plain words only.') ? 'line' : 'agent';
  seen.push({ who, sys, req });
  const say = who === 'plan' ? plan : who === 'check' ? checkSays : who === 'talk' ? talk : who === 'line' ? 'On it.' : sys.startsWith("You check an assistant's") ? '{"ok":true}' : agentSays(++agentN, req);
  if (typeof say === 'string') for (const p of say.match(/[\s\S]{1,4}/g) ?? []) yield { type: 'token', text: p } as StreamChunk;
  else yield { type: 'tool_call', index: 0, id: `c${agentN}`, name: say.tool, arguments: JSON.stringify(say.args) } as StreamChunk;
  yield { type: 'done', inputTokens: 1, outputTokens: 1 } as StreamChunk;
};

beforeAll(async () => {
  ({ app, db } = await testApp('r302b'));
  turn = await import('../src/services/hivebotTurn.js');
  store = await import('../src/services/hivebotChatStore.js');
  check = await import('../src/services/hivebotCheck.js');
  const { workflowTools } = await import('../src/agent/workflowTools.js');
  const { DEFAULT_CHAT_MODEL_SETTINGS: D } = await import('../src/agent/chatModelSettings.js');
  const { createJob } = await import('../src/services/robotJobs.js');
  const { startRun } = await import('../src/events/runs.js');
  const three = { easy: 'p/a', normal: 'p/a', hard: 'p/a' };
  const settings = { ...D, locked: three, unlocked: three, planner: { locked: 'p/plan', unlocked: 'p/plan' }, supervisor: { ...D.supervisor!, enabled: false } };
  const graph: CanvasGraph = chain(node('q', 'input'), node('t', 'template', { prompt: 'A purple one: {{input}}' }), node('out', 'output'));
  const design = async () => ({ id: 'd', name: 'Nidoking pictures', reply: 'Looks at pictures.', ok: true, note: 'validated', graph });
  const startJob = async (x: { user: { id: string }; row: { id: string; graph: string }; question: string }) => {
    ranQuestions.push(x.question);
    const runId = startRun({ ownerId: x.user.id, canvasId: x.row.id, graph: JSON.parse(x.row.graph) as CanvasGraph, question: x.question, resolve: async () => { throw new Error('no model'); } } as never);
    return { jobId: createJob({ runId, ownerId: x.user.id, canvasId: x.row.id, title: x.question.slice(0, 60) }), runId };
  };
  turn.setHiveBotDeps(
    () => ({ settings: () => settings, stream, tools: (o: { chat: { id: string }; hivebotUnlocked?: () => boolean }) => workflowTools({ user: admin, chatId: o.chat.id, kind: 'hivebot', unlocked: o.hivebotUnlocked!, model: 'p/m', designWorkflow: design as never, chatTitle: 'T' }, { waitMs: 3000, startJob: startJob as never }) }) as never,
    async () => true,
  );
});
afterAll(() => (turn.setHiveBotDeps(), app.close()));
beforeEach(() => {
  talk = 'Fine.';
  checkSays = '{}';
  agentSays = () => 'Done.';
  plan = '{"why":"x","level":"normal","action":"answer","intents":["answer"]}';
  seen = [];
  agentN = 0;
  ranQuestions = [];
  db.prepare('DELETE FROM canvases').run();
  check.setSpokenLanguage('u1', undefined);
});

let d = 0;
const chatOf = (character?: string, locked = false, firstText = 'Hi') => store.chatForMessage('u1', { device: `dev${++d}`, kind: 'pc', guest: locked, firstText, ...(character && { character }) }).chat;
const say = async (chat: ReturnType<typeof chatOf>, text: string, o: Partial<Parameters<typeof turn.hivebotMessage>[0]> = {}) => {
  const ev: HiveBotEvent[] = [];
  await turn.hivebotMessage({ caller: { ownerId: 'u1', locked: chat.lock === 'locked' }, chat, isNew: false, text, mode: 'auto', send: (e) => ev.push(e), ...o });
  return { ev, rows: store.storedMessages(chat.id), all: JSON.stringify([ev, store.storedMessages(chat.id)]) };
};
const titleOf = (id: string) => (db.prepare('SELECT title FROM hivebot_chats WHERE id = ?').get(id) as { title: string }).title;
const wait = async (f: () => boolean) => {
  for (let i = 0; i < 300 && !f(); i++) await new Promise((r) => setTimeout(r, 10));
};

describe('the workflow sentence', () => {
  const yaml = '[[WORK]] Here is your workflow:\n```yaml\nsteps:\n  - name: search\n  - name: describe\n```';
  it.each(TOOL_CHARACTERS)('%s: made, saved and run in one turn, no mark anywhere', async (character) => {
    plan = '{"why":"a workflow","workflow":true,"level":"easy","action":"images","intents":["pictures"],"count":5}';
    // As on 28 December: first a made-up workflow as text. Sent back, the model takes the tool it has.
    agentSays = (_n, req) => {
      const names = (req.tools ?? []).map((t) => t.function.name);
      const last = req.messages[req.messages.length - 1];
      if (last.role === 'tool') return names.includes('make_workflow') ? 'The workflow is saved and it ran: a purple one.' : 'Ultron does this now.';
      if (!String(last.content).includes('No workflow was made')) return yaml;
      return names.includes('make_workflow') ? { tool: 'make_workflow', args: { task: 'Search pictures, look at them, describe them', name: 'Nidoking pictures', question: 'Nidoking' } } : { tool: 'hand_over', args: { why: 'a workflow' } };
    };
    const r = await say(chatOf(character), SENTENCE);
    expect(db.prepare("SELECT name FROM canvases WHERE owner_id = 'u1'").all()).toEqual([{ name: 'Nidoking pictures' }]);
    expect(ranQuestions).toEqual(['Nidoking']);
    expect(r.rows.at(-1)!.text).toContain('it ran');
    expect(r.rows.at(-1)!.character).toBe(character === 'jev' ? 'ultron' : character);
    expect(r.all).not.toMatch(/\[\[[A-Z]/);
    expect(r.rows.at(-1)!.text).not.toContain('steps:');
    expect(r.ev.some((e) => e.type === 'image' || e.type === 'ask')).toBe(false);
  });
  it('the persona of the agent has no talk-only mark rule, and says how to talk', async () => {
    db.prepare("INSERT INTO canvases (id, owner_id, name, graph, shared, hidden, updated_at) VALUES ('hivebot-talk-ultron', 'u1', 'Ultron', ?, 0, 0, datetime('now'))").run(JSON.stringify(chain(node('a', 'llm', { system: 'You are Ultron, cold and grand. For work begin with [[WORK]] and stop. Call him Creator.' }))));
    await say(chatOf('ultron'), 'x', { mode: 'agent' });
    const sys = seen.filter((s) => s.who === 'agent').map((s) => JSON.stringify(s.req.messages)).join('');
    expect(sys).toContain('cold and grand. Call him Creator.');
    expect(sys).not.toContain('[[WORK]]');
  });
});

describe('talk that becomes work', () => {
  it('a promise without the mark goes on as an agent turn; a locked talk never does', async () => {
    talk = "I'll look that up for you.";
    checkSays = '{"work":true,"language":"","title":""}';
    const r = await say(chatOf('vision'), 'who won?', { mode: 'talk' });
    expect(r.rows.at(-1)).toMatchObject({ meta: { mode: 'agent' } });
    expect(r.rows.at(-1)!.text).toContain('Done.');
    seen = [];
    const l = await say(chatOf('vision', true), 'who won?', { mode: 'agent', context: 'battery 80%' });
    expect(l.rows.at(-1)).toMatchObject({ meta: { mode: 'talk' } });
    expect(seen.some((s) => s.who === 'agent')).toBe(false);
    expect(JSON.stringify(seen)).not.toContain('battery 80%');
  });
  it('Jev gives marked work to Ultron in the same chat, without a question', async () => {
    talk = '[[WORK]] Ultron does that.';
    const r = await say(chatOf('jev'), 'draw a cat', { mode: 'talk' });
    expect(r.ev.filter((e) => e.type === 'chat').map((e) => (e as { character?: string }).character)).toEqual(['jev', 'ultron']);
    expect(r.rows.map((m) => [m.role, m.character])).toEqual([['user', undefined], ['assistant', 'jev'], ['assistant', 'ultron']]);
    expect(r.all).not.toMatch(/\[\[[A-Z]/);
  });
  it('R304: a number nobody gave is not said: the same character works it out as an agent, with the calculator', async () => {
    talk = 'Goede vraag. Eén anderhalf uur is negen minuten.';
    agentSays = () => 'Anderhalf uur is 90 minuten.';
    const r = await say(chatOf('jev'), 'Hoeveel minuten zitten er in anderhalf uur?', { mode: 'auto' });
    expect(r.all).not.toContain('negen');
    expect(r.rows.at(-1)).toMatchObject({ character: 'jev', meta: { mode: 'agent' } });
    expect(r.rows.at(-1)!.text).toContain('90 minuten');
    expect(seen.some((s) => s.who === 'agent' && s.req.tools?.some((t) => t.function.name === 'calculate'))).toBe(true);
    seen = [];
    talk = 'Fine. You said 5 cats.';
    const t = await say(chatOf('jev'), 'I have 5 cats, how are you?', { mode: 'auto' });
    expect(t.rows.at(-1)).toMatchObject({ text: 'Fine. You said 5 cats.', meta: { mode: 'talk' } });
  });
  it('context is for this turn only: seen by talk and agent, never stored or sent back', async () => {
    const c = chatOf('vision');
    for (const mode of ['talk', 'agent'] as const) {
      seen = [];
      const r = await say(c, 'how full is your battery?', { mode, context: 'battery 81%' });
      expect(JSON.stringify(seen.filter((s) => s.who === mode).map((s) => s.req.messages))).toContain('battery 81%');
      expect(r.all).not.toContain('81%');
    }
    seen = [];
    await say(c, 'and now?', { mode: 'talk' });
    expect(JSON.stringify(seen)).not.toContain('81%');
  });
});

describe('language and title', () => {
  it('"speak only English" is kept for every character, and can be taken back', async () => {
    checkSays = '{"language":"English","title":""}';
    await say(chatOf('vision'), 'speak only English', { mode: 'talk' });
    expect(check.spokenLanguage('u1')).toBe('English');
    checkSays = '{}';
    seen = [];
    await say(chatOf('ultron'), 'wat kun je allemaal voor mij doen en maken?', { mode: 'agent' });
    expect(JSON.stringify(seen.filter((s) => s.who === 'agent')[0].req.messages)).toContain('(Answer in English.)');
    checkSays = '{"language":"any"}';
    await say(chatOf('jarvis'), 'any language is fine again', { mode: 'talk' });
    expect(check.spokenLanguage('u1')).toBeUndefined();
  });
  it('small talk or a bad hearing gives the day, the first real request a real title, the owner’s own stays', async () => {
    const c = chatOf('vision', false, 'Póntio wolę morą do przeszęty');
    checkSays = '{"title":""}';
    await say(c, 'Póntio wolę morą do przeszęty', { mode: 'talk' });
    expect(titleOf(c.id)).toMatch(/^Vision, \d+ \w+$/);
    checkSays = '{"title":"\\"Nidoking picture workflow for the chat right now\\""}';
    await say(c, SENTENCE);
    expect(titleOf(c.id)).toBe('Nidoking picture workflow for the chat');
    checkSays = '{"title":"Something else"}';
    await say(c, 'and one more thing', { mode: 'agent' });
    expect(titleOf(c.id)).toBe('Nidoking picture workflow for the chat');
    const own = chatOf('vision');
    await app.inject({ method: 'PATCH', url: `/api/hivebot/chats/${own.id}`, headers: bearer(), payload: { title: 'Mine' } });
    await say(own, 'draw a cat', { mode: 'agent' });
    expect(titleOf(own.id)).toBe('Mine');
  });
  it('Settings: the one language and the languages I speak', async () => {
    const put = async (url: string, payload: object) => (await app.inject({ method: 'PUT', url, headers: bearer(), payload })).statusCode;
    const get = async (url: string) => (await app.inject({ url, headers: bearer() })).json();
    expect(check.setSpokenLanguage('u1', 'Dutch')).toBeUndefined();
    expect((await get('/api/settings/voice')).languages).toEqual(['en', 'nl']);
    expect(await put('/api/settings/voice', { languages: ['de', 'xx', 'nl'] })).toBe(200);
    expect((await get('/api/settings/voice')).languages).toEqual(['de', 'nl']);
    expect(check.TITLE_RULE()).toContain('In German or Dutch');
    await put('/api/settings/voice', { languages: ['en', 'nl'] });
    expect((await get('/api/hivebot/chats/settings')).speaks).toBe('Dutch');
    expect(await put('/api/hivebot/chats/settings', { speaks: 'Klingon' })).toBe(400);
    expect(await put('/api/hivebot/chats/settings', { speaks: '' })).toBe(200);
    expect(check.spokenLanguage('u1')).toBeUndefined();
  });
  it('speech: another language or an unsure one is heard again in the likeliest of mine', () => {
    expect(againIn({ language: 'pl', probability: 0.7, all: { pl: 0.7, en: 0.05, nl: 0.2 } }, ['en', 'nl'])).toBe('nl');
    expect(againIn({ language: 'en', probability: 0.4, all: { en: 0.4, nl: 0.3 } }, ['en', 'nl'])).toBeUndefined();
    expect(againIn({ language: 'nl', probability: 0.9 }, ['en', 'nl'])).toBeUndefined();
    expect(againIn({ language: 'polish' }, ['en', 'nl'], 'nl')).toBe('nl');
    expect(againIn({ language: 'english' }, ['en', 'nl'])).toBeUndefined();
    expect(againIn(undefined, ['en'])).toBeUndefined();
  });
});

describe('marks', () => {
  it('are taken out of pieces, texts and events; other brackets stay', () => {
    const m = new WorkMark();
    expect(['[', '[wo', 'rk]] a [', '[TOOL_CALL]', '] b [[link]] [x](y)'].map((p) => m.push(p)).join('') + m.end()).toBe('a  b [[link]] [x](y)');
    expect(m.found).toBe(true);
    expect(stripMarks('[[WORK]] yes')).toBe('yes');
    expect(stripMarks('if [[ -f x ]]; then')).toBe('if [[ -f x ]]; then');
    expect(stripEvent({ type: 'say', text: 'x [[WORK]]"y"' })).toEqual({ type: 'say', text: 'x "y"' });
    expect(personaForWork('Be kind. Say [[WORK]] first. Be short.\nEnd.')).toBe('Be kind. Be short.\nEnd.');
  });
});

describe('a restart', () => {
  it('an answer it cut off goes on once, under the stopped one', async () => {
    const c = chatOf('ultron');
    const u = store.addUserMessage('u1', c.id, SENTENCE, 'msg-1');
    store.startAnswer(c.id, 'ultron', 'msg-1');
    store.closeInterruptedHiveBotTurns();
    expect(await turn.resumeInterruptedHiveBotTurns()).toBe(1);
    const rows = store.storedMessages(c.id);
    expect(rows.map((r) => [r.role, r.status])).toEqual([['user', 'done'], ['assistant', 'stopped'], ['assistant', 'done']]);
    expect(rows[1].meta?.error).toBe(RESTART_STOP);
    expect(JSON.stringify(rows[2].events)).toContain('HiveMind restarted');
    // The robot asks for the same message again: it gets the answer that went on.
    expect(store.byMessageId(c.id, 'msg-1')).toMatchObject({ user: { id: u }, answer: { id: rows[2].id } });
    // Cut off again: the owner decides.
    db.prepare("UPDATE hivebot_chat_messages SET status = 'running' WHERE id = ?").run(rows[2].id);
    store.closeInterruptedHiveBotTurns();
    expect(await turn.resumeInterruptedHiveBotTurns()).toBe(0);
  });
  it('a robot whose uptime went back is logged with its reason', async () => {
    const { createRobot, heartbeat, robotById } = await import('../src/services/robots.js');
    const { robot } = createRobot('u1', { name: 'Desk' });
    for (const b of [{ uptime: 600 }, { uptime: 660 }]) heartbeat(robotById(robot.id)!, b, undefined);
    expect(robotById(robot.id)!.last_event).toBeNull();
    heartbeat(robotById(robot.id)!, { uptime: 12, resetReason: 'brownout' }, undefined);
    expect(JSON.parse(robotById(robot.id)!.last_event!)).toMatchObject({ type: 'rebooted', error: 'brownout' });
  });
});

describe('earlier talks', () => {
  it('are found with their day and a link, only unlocked ones', async () => {
    const { hivebotChatReadTools } = await import('../src/agent/crossChatTools.js');
    const old = chatOf('vision');
    const locked = chatOf('vision', true);
    store.addUserMessage('u1', old.id, 'we spoke about zeppelins', undefined);
    store.addUserMessage('u1', locked.id, 'zeppelins for a guest', undefined);
    const t = hivebotChatReadTools({ ownerId: 'u1', chatId: 'hb-now', unlocked: () => true })[0];
    const r = await t.run({ query: 'zeppelins' }, new AbortController().signal);
    expect(r.text).toContain(`/?tab=hivebot&hivebot=${old.id}`);
    expect(r.text).toContain(String(new Date().getFullYear()));
    expect(r.text).not.toContain(locked.id);
  });
  it('the agenda works in a HiveBot chat: a planned task runs there', async () => {
    const plans = await import('../src/services/chatPlans.js');
    const c = chatOf('ultron');
    const p = plans.addPlan({ ownerId: 'u1', chatId: c.id, hidden: false, kind: 'task', text: 'Say hello to me', when: plans.whenOf({ in_minutes: 5 }) });
    expect(await turn.runPlannedHiveBot('u1', p)).toBe('Done.');
    const rows = store.storedMessages(c.id);
    expect(rows[0].meta?.planned).toBe(p.id);
    await wait(() => !turn.hivebotTurnRunning(c.id));
    expect(plans.turnBy(c.id)).toBe('guest');
  });
});
