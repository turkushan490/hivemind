import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { onQueueJump, withHostLock } from '../src/engine/run.js';
import {
  CLASS_PRIORITY,
  MIN_MOVE_MS,
  TALK_END_MS,
  endTalk,
  gpuDecisions,
  gpuPriority,
  idleSweep,
  makeRoom,
  modelCallStarted,
  noteDecision,
  noteTalk,
  pausedNote,
  pickUnloads,
  resetGpuPriority,
  setGpuClock,
  setGpuPrioritySource,
  talkActive,
  warmMayWait,
  withGpuClass,
  type CardTarget,
} from '../src/services/gpuPriority.js';

const GB = 1024 ** 3;
const MIN = 60_000;
let now = 1_000_000_000;
const tick = (ms: number) => (now += ms);

/** A fake GPU Ollama: models with their VRAM; unload drops one. */
function fakeCard(base: string, models: Record<string, number>, free?: number): CardTarget & { gone: string[]; models: Record<string, number> } {
  const card = {
    base,
    models: { ...models },
    gone: [] as string[],
    loaded: async () => Object.entries(card.models).map(([model, vramBytes]) => ({ model, vramBytes })),
    unload: async (m: string) => {
      card.gone.push(m);
      delete card.models[m];
    },
    ...(free !== undefined && { free: async () => free + card.gone.reduce((s, m) => s + (models[m] ?? 0), 0) }),
    pinned: (m: string) => m.startsWith('hivemind-desk'),
  };
  return card;
}
const use = (base: string, model: string, cls?: Parameters<typeof modelCallStarted>[2]) => modelCallStarted(base, model, cls)();

beforeEach(() => {
  resetGpuPriority();
  setGpuClock(() => now);
});
afterEach(() => {
  resetGpuPriority();
  onQueueJump(undefined);
});

describe('GPU classes', () => {
  it('conversation > watched chat > background > workflow > night; explicit priorities win', () => {
    const order = ['conversation', 'watched', 'background', 'workflow', 'night'] as const;
    for (let i = 1; i < order.length; i++) expect(CLASS_PRIORITY[order[i - 1]]).toBeLessThan(CLASS_PRIORITY[order[i]]);
    expect(withGpuClass('conversation', () => gpuPriority())).toBe(CLASS_PRIORITY.conversation);
    expect(withGpuClass('conversation', () => gpuPriority({ explicit: 150 }))).toBe(150);
    expect(gpuPriority({ fallback: 100 })).toBe(100);
  });
  it('the class follows the work through awaits', async () => {
    const p = await withGpuClass('background', async () => {
      await new Promise((r) => setTimeout(r, 1));
      return gpuPriority();
    });
    expect(p).toBe(CLASS_PRIORITY.background);
  });
  it('conversation first off: old behaviour, and nothing is unloaded for it', async () => {
    setGpuPrioritySource(() => ({ conversationFirst: false, idleMin: 3 }));
    expect(withGpuClass('conversation', () => gpuPriority({ fallback: 50 }))).toBe(50);
    const card = fakeCard('http://ollama', { 'qwen:4b': 4 * GB });
    tick(10 * MIN);
    expect(await makeRoom(card, { model: 'talk:8b', bytes: 5 * GB }, 'conversation')).toEqual([]);
    expect(card.gone).toEqual([]);
  });
});

describe('talk during background work', () => {
  it("a conversation goes ahead of an agent job's next step; the job finishes its call and goes on after", async () => {
    const key = `gpu-${Math.random()}`;
    const order: string[] = [];
    const jumps: string[] = [];
    onQueueJump((went, held) => void jumps.push(pausedNote(held.label!, went.label!)));
    let finishCall!: () => void;
    // The agent job's current model call holds the GPU.
    const call1 = withHostLock(key, () => new Promise<void>((r) => (finishCall = r)).then(() => void order.push('agent call 1')), { label: 'the 3D job', priority: CLASS_PRIORITY.background });
    await new Promise((r) => setTimeout(r, 2));
    const call2 = withHostLock(key, async () => void order.push('agent call 2'), { label: 'the 3D job', priority: CLASS_PRIORITY.background });
    await new Promise((r) => setTimeout(r, 2));
    const talk = withHostLock(key, async () => void order.push('talk'), { label: 'your talk with Jarvis', priority: CLASS_PRIORITY.conversation });
    finishCall();
    await Promise.all([call1, call2, talk]);
    expect(order).toEqual(['agent call 1', 'talk', 'agent call 2']);
    expect(jumps).toEqual(["Paused the 3D job's next step for your talk with Jarvis"]);
  });
  it('talk while a picture renders: the render is never stopped, the talk is next', async () => {
    const key = `gpu-${Math.random()}`;
    const order: string[] = [];
    let done!: () => void;
    const render = withHostLock(key, () => new Promise<void>((r) => (done = r)).then(() => void order.push('picture')), { label: 'Picture', model: 'comfyui', priority: CLASS_PRIORITY.background });
    await new Promise((r) => setTimeout(r, 2));
    const wf = withHostLock(key, async () => void order.push('workflow'), { priority: 100, model: 'comfyui' });
    const talk = withHostLock(key, async () => void order.push('talk'), { priority: CLASS_PRIORITY.conversation });
    done();
    await Promise.all([render, wf, talk]);
    expect(order).toEqual(['picture', 'talk', 'workflow']);
  });
});

describe('choosing what to unload', () => {
  const base = 'http://ollama';
  it('idle unload only when needed: nobody waits → idle models stay', async () => {
    const card = fakeCard(base, { 'qwen3.5:4b': 4 * GB });
    use(base, 'qwen3.5:4b');
    tick(5 * MIN);
    expect(await idleSweep(card, {})).toEqual([]);
    expect(card.gone).toEqual([]);
    const notes = await idleSweep(card, { waiting: 'the 3D job' });
    expect(card.gone).toEqual(['qwen3.5:4b']);
    expect(notes[0]).toBe('Unloaded qwen3.5:4b: unused for 5 min, needed for the 3D job');
    expect(gpuDecisions()[0].text).toBe(notes[0]);
  });
  it('a recent model is not unloaded by the idle sweep', async () => {
    const card = fakeCard(base, { 'a:1b': 2 * GB });
    use(base, 'a:1b');
    tick(1 * MIN);
    expect(await idleSweep(card, { waiting: 'x' })).toEqual([]);
  });
  it('never a model with a call in flight', async () => {
    const card = fakeCard(base, { 'busy:7b': 6 * GB, 'idle:4b': 4 * GB });
    const end = modelCallStarted(base, 'busy:7b');
    use(base, 'idle:4b');
    tick(30 * MIN);
    await makeRoom(card, { model: 'talk:8b', bytes: 8 * GB }, 'conversation');
    expect(card.gone).toEqual(['idle:4b']);
    end();
  });
  it('pinned (desk) and CPU-only models stay', () => {
    tick(60 * MIN);
    const picks = pickUnloads(
      base,
      [{ model: 'hivemind-desk-cpu:latest', vramBytes: 4 * GB }, { model: 'embed:latest', vramBytes: 0 }, { model: 'old:4b', vramBytes: 4 * GB }],
      { idleOnly: true },
      { pinned: (m) => m.startsWith('hivemind-desk'), idleMin: 3 },
    );
    expect(picks.map((p) => p.model)).toEqual(['old:4b']);
  });
  it('idle ones before recent ones, least recently used first, only as many as needed', async () => {
    const card = fakeCard(base, { 'recent:4b': 4 * GB, 'idle-old:4b': 4 * GB, 'idle-newer:4b': 4 * GB }, 1 * GB);
    use(base, 'idle-old:4b');
    tick(2 * MIN);
    use(base, 'idle-newer:4b');
    tick(4 * MIN);
    use(base, 'recent:4b');
    tick(MIN_MOVE_MS);
    // Needs ~6.1 GB with margin: one idle model is not enough, two are.
    const notes = await makeRoom(card, { model: 'talk:4b', bytes: 4 * GB }, 'conversation');
    expect(card.gone).toEqual(['idle-old:4b', 'idle-newer:4b']);
    expect(notes).toHaveLength(2);
    expect(card.models['recent:4b']).toBeDefined();
  });
  it('a watched chat may only push out idle models; a conversation may push out recent ones too', async () => {
    const a = fakeCard(base, { 'recent:8b': 8 * GB }, 2 * GB);
    use(base, 'recent:8b');
    tick(MIN_MOVE_MS + 1000);
    expect(await makeRoom(a, { model: 'new:4b', bytes: 4 * GB }, 'watched')).toEqual([]);
    expect(await makeRoom(a, { model: 'new:4b', bytes: 4 * GB }, 'background')).toEqual([]);
    expect(await makeRoom(a, { model: 'new:4b', bytes: 4 * GB }, 'conversation')).toEqual(['Unloaded recent:8b: used least recently, needed for a conversation']);
  });
  it('nothing happens when the model is loaded already', async () => {
    const card = fakeCard(base, { 'talk:latest': 4 * GB, 'old:1b': 1 * GB });
    tick(30 * MIN);
    expect(await makeRoom(card, { model: 'talk', bytes: 4 * GB }, 'conversation')).toEqual([]);
    expect(card.gone).toEqual([]);
  });
});

describe('conversations end, and no ping-pong', () => {
  const base = 'http://ollama';
  it('the talk model of an ended conversation goes first when background work waits', async () => {
    noteTalk('chat1', 'your talk with Jarvis');
    use(base, 'talk:4b', 'conversation');
    use(base, 'other:4b');
    expect(talkActive()).toBe(true);
    const card = fakeCard(base, { 'talk:4b': 4 * GB, 'other:4b': 4 * GB });
    // Still talking: nothing idle yet.
    expect(await idleSweep(card, { waiting: 'the 3D job' })).toEqual([]);
    tick(TALK_END_MS + 1000);
    expect(talkActive()).toBe(false);
    const notes = await idleSweep(card, { waiting: 'the 3D job' });
    expect(card.gone).toEqual(['talk:4b']);
    expect(notes[0]).toBe('Unloaded talk:4b: its conversation ended, needed for the 3D job');
  });
  it('closing the conversation ends it at once', () => {
    noteTalk('c', 'talk');
    endTalk('c');
    expect(talkActive()).toBe(false);
  });
  it('a model just moved is not moved again (no ping-pong), and keepWarm waits for it', async () => {
    const card = fakeCard(base, { 'm:4b': 4 * GB });
    tick(10 * MIN);
    await idleSweep(card, { waiting: 'x' });
    expect(card.gone).toEqual(['m:4b']);
    // keepWarm would bring it back (24h keep-alive): it waits.
    expect(warmMayWait(base, 'm:4b')).toBe(true);
    // It came back anyway and nobody used it since: not unloaded again within MIN_MOVE_MS.
    card.models['m:4b'] = 4 * GB;
    tick(MIN_MOVE_MS / 2);
    expect(await idleSweep(card, { waiting: 'y' })).toEqual([]);
    tick(MIN_MOVE_MS);
    expect(warmMayWait(base, 'm:4b')).toBe(false);
    expect(warmMayWait(base, 'm:4b', true)).toBe(true);
    expect(warmMayWait(base, 'never-unloaded:1b', true)).toBe(false);
  });
});

describe('two cards', () => {
  it("each card makes room on its own: one card's idle model is not unloaded for the other", async () => {
    const a = fakeCard('http://gpu-a', { 'x:4b': 4 * GB });
    const b = fakeCard('http://gpu-b', { 'y:4b': 4 * GB });
    use('http://gpu-a', 'x:4b');
    use('http://gpu-b', 'y:4b');
    tick(10 * MIN);
    await idleSweep(a, { waiting: 'job on a' });
    expect(a.gone).toEqual(['x:4b']);
    expect(b.gone).toEqual([]);
  });
});

describe('decisions', () => {
  it('keeps the last 20, newest first', () => {
    for (let i = 0; i < 25; i++) noteDecision(`d${i}`);
    const d = gpuDecisions();
    expect(d).toHaveLength(20);
    expect(d[0].text).toBe('d24');
  });
});
