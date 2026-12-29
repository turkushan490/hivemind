import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { HiveBotEvent } from '@hivemind/shared';
import type { ChatAgentDeps } from '../src/agent/chatAgent.js';
import type { ChatRequest, StreamChunk } from '../src/providers/types.js';
import { WorkMark } from '../src/services/workMark.js';
import { testApp } from './helpers.js';

const run = (pieces: string[]) => {
  const m = new WorkMark();
  return { text: pieces.map((p) => m.push(p)).join('') + m.end(), found: m.found };
};
describe('the [[WORK]] mark', () => {
  it('is taken out, also cut in pieces; other brackets stay', () => {
    expect(run(['[[WORK]] On it.'])).toEqual({ text: 'On it.', found: true });
    expect(run(['[', '[WO', 'RK]', '] On', ' it.'])).toEqual({ text: 'On it.', found: true });
    expect(run(['Sure. [[wo', 'rk]]'])).toEqual({ text: 'Sure. ', found: true });
    expect(run(['a [[note', ']] and ['])).toEqual({ text: 'a [[note]] and [', found: false });
  });
});

describe('talk hands work to the agent', () => {
  let app: FastifyInstance;
  let turn: typeof import('../src/services/hivebotTurn.js');
  let store: typeof import('../src/services/hivebotChatStore.js');
  let talk = '';
  let agentRan = 0;
  beforeAll(async () => {
    ({ app } = await testApp('workmark', [['u1', 'admin']]));
    turn = await import('../src/services/hivebotTurn.js');
    store = await import('../src/services/hivebotChatStore.js');
    const { DEFAULT_CHAT_MODEL_SETTINGS: D } = await import('../src/agent/chatModelSettings.js');
    const three = { easy: 'p/a', normal: 'p/a', hard: 'p/a' };
    const settings = { ...D, locked: three, unlocked: three, planner: { locked: 'p/plan', unlocked: 'p/plan' }, supervisor: { ...D.supervisor!, enabled: false } };
    const stream: ChatAgentDeps['stream'] = async function* (_o, _m, req: ChatRequest) {
      const sys = String(req.messages[0]?.content ?? '');
      let text = 'The mug is ready.';
      if (sys.startsWith('You plan ONE turn')) text = '{"level":"normal","action":"answer","why":"test"}';
      else if (sys.startsWith('You check one moment')) text = '{}';
      else if (sys.includes('answer in 1 to 3 short spoken sentences')) text = talk;
      else if (!sys.includes('plain words only.')) agentRan++;
      for (const p of text.match(/.{1,3}/gs) ?? []) yield { type: 'token', text: p } as StreamChunk;
      yield { type: 'done', inputTokens: 1, outputTokens: 1, genMs: 10 } as StreamChunk;
    };
    turn.setHiveBotDeps(() => ({ settings: () => settings, stream, tools: () => [] }), async () => true);
  });
  afterAll(() => {
    turn?.setHiveBotDeps();
    return app?.close();
  });
  let n = 0;
  const say = async (locked: boolean) => {
    agentRan = 0;
    const { chat } = store.chatForMessage('u1', { device: `d${++n}`, kind: 'pc', guest: locked, firstText: 'Hi' });
    const ev: HiveBotEvent[] = [];
    await turn.hivebotMessage({ caller: { ownerId: 'u1', locked }, chat, isNew: false, text: 'Make me a small mug', mode: 'talk', spoken: true, send: (e) => ev.push(e) });
    return { all: JSON.stringify([ev, store.storedMessages(chat.id)]), last: store.storedMessages(chat.id).at(-1)!, count: store.storedMessages(chat.id).length };
  };
  it('goes on as an agent turn in the same answer; the mark is nowhere', async () => {
    talk = '[[WORK]] On it.';
    const r = await say(false);
    expect(r.all).not.toMatch(/WORK/);
    expect(agentRan).toBe(1);
    expect(r.count).toBe(2);
    expect(r.last.text).toContain('The mug is ready.');
    expect(r.last.meta?.mode).toBe('agent');
  });
  it('plain talk stays talk; a locked chat never works and never shows the mark', async () => {
    talk = 'Good evening.';
    expect((await say(false)).last.meta?.mode).toBe('talk');
    expect(agentRan).toBe(0);
    talk = '[[WORK]] On it.';
    const r = await say(true);
    expect(agentRan).toBe(0);
    expect(r.all).not.toMatch(/WORK/);
  });
});
