import { describe, expect, it } from 'vitest';
import type { Chat, ChatAttachment, ChatEvent, ChatModelSettings, ChatTurnMessage } from '@hivemind/shared';
import type { ChatRequest, StreamChunk } from '../src/providers/types.js';
import { chatAgentTurn, difficultyOf, type ChatAgentDeps, type LoopChecker } from '../src/agent/chatAgent.js';

const SETTINGS: ChatModelSettings = {
  locked: { easy: 'p/easy', normal: 'p/normal', hard: 'p/hard' },
  unlocked: { easy: 'p/uneasy', normal: 'p/unnormal', hard: 'p/unhard' },
  pictureReader: { locked: 'p/eye', unlocked: 'p/eye' },
};

function chat(lock: Chat['lock'] = 'locked'): Chat {
  const now = new Date().toISOString();
  return { id: 'c1', title: 'Test', lock, preset: 'chat', attachments: [], artifacts: [], createdAt: now, updatedAt: now };
}

function userMsg(text: string): ChatTurnMessage {
  return { id: 'm1', role: 'user', text, createdAt: new Date().toISOString() };
}

/** A fake streaming model: yields the given chunks and records every request it was called with. */
function fakeStream(chunks: StreamChunk[]) {
  const reqs: { modelId: string; req: ChatRequest }[] = [];
  const stream: ChatAgentDeps['stream'] = async function* (_ownerId, modelId, req) {
    reqs.push({ modelId, req });
    for (const c of chunks) yield c;
    yield { type: 'done', inputTokens: 5, outputTokens: 3 };
  };
  return { stream, reqs };
}

function deps(over: Partial<ChatAgentDeps> = {}): ChatAgentDeps {
  return { settings: () => SETTINGS, stream: fakeStream([]).stream, ...over };
}

async function collect(input: Parameters<typeof chatAgentTurn>[0], d: ChatAgentDeps): Promise<ChatEvent[]> {
  const out: ChatEvent[] = [];
  for await (const ev of chatAgentTurn(input, d)) out.push(ev);
  return out;
}

const turn = (text: string, d: ChatAgentDeps, c: Chat = chat(), attachments: ChatAttachment[] = []) =>
  collect({ ownerId: 'u1', chat: c, history: [], message: userMsg(text), attachments, signal: new AbortController().signal }, d);

describe('chat agent — difficulty heuristic', () => {
  it('maps short/simple to easy, technical to hard, the rest to normal', () => {
    expect(difficultyOf('hi').level).toBe('easy');
    expect(difficultyOf('thanks!').level).toBe('easy');
    expect(difficultyOf('Refactor this concurrent algorithm for me').level).toBe('hard');
    expect(difficultyOf('What is the capital of France today?').level).toBe('normal');
    expect(difficultyOf('x'.repeat(700)).level).toBe('hard');
  });
});

describe('chat agent — model by level', () => {
  it('picks the locked model for the question level and explains why', async () => {
    const { stream, reqs } = fakeStream([{ type: 'token', text: 'hello' }]);
    const evs = await turn('hi', deps({ stream }));
    const model = evs.find((e) => e.type === 'model');
    expect(model).toMatchObject({ type: 'model', model: 'p/easy', level: 'easy' });
    expect((model as { reason: string }).reason).toMatch(/locked easy/);
    // The chosen model id reached the provider call.
    expect(reqs[0].modelId).toBe('p/easy');
  });

  it('uses the unlocked set for an unlocked chat', async () => {
    const evs = await turn('Design a distributed caching architecture', deps(), chat('unlocked'));
    expect(evs.find((e) => e.type === 'model')).toMatchObject({ model: 'p/unhard', level: 'hard' });
  });

  it('a model attachment pins the model regardless of level', async () => {
    const att: ChatAttachment[] = [{ kind: 'model', id: 'p/pinned', name: 'Pinned' }];
    const evs = await turn('hi', deps(), chat(), att);
    const model = evs.find((e) => e.type === 'model') as { model: string; reason: string };
    expect(model.model).toBe('p/pinned');
    expect(model.reason).toMatch(/pinned model/);
  });
});

describe('chat agent — streaming', () => {
  it('streams tokens and thinking, then ends with done carrying the full answer', async () => {
    const { stream } = fakeStream([
      { type: 'thinking', text: 'hmm' },
      { type: 'token', text: 'Hello' },
      { type: 'token', text: ', world' },
    ]);
    const evs = await turn('What is the weather like in Paris?', deps({ stream }));
    const types = evs.map((e) => e.type);
    expect(types).toEqual(['model', 'thinking', 'token', 'token', 'done']);
    const done = evs.at(-1);
    expect(done).toMatchObject({ type: 'done' });
    expect((done as { message: ChatTurnMessage }).message.text).toBe('Hello, world');
    expect((done as { message: ChatTurnMessage }).message.meta?.model).toBe('p/normal');
  });
});

describe('chat agent — loop guard', () => {
  it('stops a repeating stream with a loop event, then finishes', async () => {
    // A guard that flags the third identical push as a loop.
    let last = '';
    let same = 0;
    const loopGuard = (): LoopChecker => ({
      push(text) {
        if (text === last) same++;
        else {
          same = 0;
          last = text;
        }
        return same >= 2 ? { loop: true, note: `repeated "${text}"` } : { loop: false };
      },
      tool: () => ({ loop: false }),
    });
    const { stream } = fakeStream([
      { type: 'token', text: 'na' },
      { type: 'token', text: 'na' },
      { type: 'token', text: 'na' },
      { type: 'token', text: 'na' },
    ]);
    const evs = await turn('loop please', deps({ stream, loopGuard }));
    const loop = evs.find((e) => e.type === 'loop');
    expect(loop).toBeDefined();
    expect((loop as { note: string }).note).toMatch(/repeated/);
    // It stops cleanly: a single done after the loop, and not every token made it through.
    expect(evs.filter((e) => e.type === 'done')).toHaveLength(1);
    expect(evs.filter((e) => e.type === 'token').length).toBeLessThan(4);
  });
});

describe('chat agent — attachment injection', () => {
  it('reaches the model input as system context', async () => {
    const { stream, reqs } = fakeStream([{ type: 'token', text: 'ok' }]);
    const att: ChatAttachment[] = [{ kind: 'skill', id: 's1', name: 'Potato peeler' }];
    const d = deps({ stream, attachmentText: async (_o, a) => `Instructions for ${a.name}` });
    await turn('use my skill', d, chat(), att);
    const system = reqs[0].req.messages.find((m) => m.role === 'system')!;
    expect(system.content).toContain('[skill] Potato peeler');
    expect(system.content).toContain('Instructions for Potato peeler');
  });
});

describe('chat agent — talk & build', () => {
  it('emits workflow, artifact and verify events and marks the message verified', async () => {
    const d = deps({
      designWorkflow: async () => ({ id: 'wf1', name: 'My flow', reply: 'Built it.', graph: { nodes: [], edges: [] }, ok: true, note: 'validated' }),
    });
    const evs = await turn('build me a workflow that answers questions', d);
    expect(evs.map((e) => e.type)).toEqual(['model', 'tool', 'tool', 'workflow', 'artifact', 'token', 'verify', 'done']);
    expect(evs.find((e) => e.type === 'workflow')).toMatchObject({ id: 'wf1', name: 'My flow', status: 'made' });
    expect(evs.find((e) => e.type === 'artifact')).toMatchObject({ artifact: { kind: 'workflow', id: 'wf1' } });
    expect(evs.find((e) => e.type === 'verify')).toMatchObject({ ok: true });
    const done = evs.at(-1) as { message: ChatTurnMessage };
    expect(done.message.meta?.verified).toBe(true);
    expect(done.message.meta?.workflows).toEqual([{ id: 'wf1', name: 'My flow' }]);
  });
});

describe('chat agent — errors & abort', () => {
  it('reports a provider failure as an error event', async () => {
    const stream: ChatAgentDeps['stream'] = async function* () {
      throw new Error('provider down');
    };
    const evs = await turn('hi', deps({ stream }));
    expect(evs.at(-1)).toMatchObject({ type: 'error', message: 'provider down' });
  });

  it('stops before starting when already aborted', async () => {
    const ac = new AbortController();
    ac.abort();
    const out: ChatEvent[] = [];
    for await (const ev of chatAgentTurn({ ownerId: 'u1', chat: chat(), history: [], message: userMsg('hi'), attachments: [], signal: ac.signal }, deps())) out.push(ev);
    expect(out).toEqual([{ type: 'error', message: 'Stopped before starting.' }]);
  });
});
