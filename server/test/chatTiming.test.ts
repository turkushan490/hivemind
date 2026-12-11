import { describe, expect, it } from 'vitest';
import type { ChatEvent } from '@hivemind/shared';
import { createStamper, turnTiming } from '@hivemind/shared';
import { DISAGREE_CHOICES, disagreeQuestion, verdictEvent, type PictureVerdict } from '../src/agent/chatAgent.js';
import { comfyTimes } from '../src/agent/chatImages.js';
import { runPictureJob, type JobPicture } from '../src/agent/picturePlan.js';

const S = 1000;

/**
 * The Gengar turn with fake clocks: the agent starts the picture job, the picture arrives, the checker loads on the
 * GPU (ComfyUI lets go), checks, unloads; then the writing model loads again before the next action.
 */
function gengarTurn() {
  const t0 = 1_765_400_000_000;
  const script: [number, ChatEvent][] = [
    [0, { type: 'model', model: 'ollama/TwIL-8B', level: 'normal', reason: '' }],
    [0, { type: 'agent', phase: 'planning' }],
    [2 * S, { type: 'agent', phase: 'tools', step: 1 }],
    [2 * S, { type: 'tool', name: 'make_pictures', status: 'start' }],
    [3 * S, { type: 'tool', name: 'make_pictures', status: 'done' }],
    [3 * S, { type: 'job', id: 'job1', name: '1 picture', status: 'running' }],
    [3 * S, { type: 'agent', phase: 'pictures', step: 2 }],
    [4 * S, { type: 'watch', level: 'info', note: 'job1: ⏱ freed the GPU for ComfyUI (unloaded the chat models) in 4.0 s' }],
    [20 * S, { type: 'watch', level: 'info', note: 'job1: ⏱ picture 1: queue + model load 9.0 s · render 6.0 s · download 0.4 s' }],
    [20 * S, { type: 'image', path: 'chats/c/picture-1.png', name: 'picture-1.png' }],
    [21 * S, { type: 'watch', level: 'info', note: 'job1: Swapping the GPU to the checker — ComfyUI lets go of it…' }],
    [55 * S, { type: 'watch', level: 'info', note: 'job1: Checked in one batch on the GPU: load 30s, 3.0s per picture, then unloaded (1s)' }],
    [55 * S, { type: 'verdict', n: 1, path: 'chats/c/picture-1.png', ok: false, score: 51, problems: ['does not look enough like the references'] }],
    [56 * S, { type: 'job', id: 'job1', name: '1 picture', status: 'done' }],
    // Nothing for 41 s: the writing model loads again after ComfyUI and the checker had the GPU.
    [97 * S, { type: 'agent', phase: 'loading', step: 3 }],
    [97 * S, { type: 'status', text: 'Loading TwIL-8B… big models can take a few minutes, please wait' }],
    [110 * S, { type: 'token', text: 'Picture 1 is wrong' }],
    [111 * S, { type: 'done', message: { id: 'm', role: 'assistant', text: 'x', createdAt: '' } as never }],
  ];
  const stamp = createStamper();
  const events: ChatEvent[] = [];
  for (const [ms, ev] of script) for (const e of [...stamp(ev, t0 + ms), ev]) events.push(e);
  return { events, t0 };
}

describe('timings on every step (Gengar case, fake clock)', () => {
  it('stamps start, end and duration on steps, tools and jobs', () => {
    const { events, t0 } = gengarTurn();
    const tool = events.find((e) => e.type === 'tool' && e.status === 'done')!;
    expect(tool).toMatchObject({ startedAt: t0 + 2 * S, endedAt: t0 + 3 * S, durationMs: S });
    const job = events.find((e) => e.type === 'job' && e.status === 'done')!;
    expect(job.durationMs).toBe(53 * S);
    // The swap to the checker lasted until the check line: 34 s.
    const swap = events.find((e) => e.type === 'watch' && /Swapping the GPU/.test(e.note))!;
    expect(swap.durationMs).toBe(34 * S);
    // Every non-token event has a time.
    expect(events.filter((e) => e.type !== 'token').every((e) => typeof e.at === 'number')).toBe(true);
  });
  it('shows the silent wait after the job as an idle line that names the model it waits for', () => {
    const { events } = gengarTurn();
    const idle = events.find((e) => e.type === 'watch' && /idle/.test(e.note))!;
    expect(idle.type === 'watch' && idle.note).toBe('⏱ idle 41 s after the job finished: waiting for TwIL-8B to load');
    expect(idle.durationMs).toBe(41 * S);
  });
  it('sums the turn up: total, per phase, the biggest wait', () => {
    const t = turnTiming(gengarTurn().events)!;
    expect(t.totalMs).toBe(111 * S);
    expect(t.phases[0]).toEqual({ phase: 'pictures', ms: 94 * S });
    expect(t.phases.find((p) => p.phase === 'pictures (background)')?.ms).toBe(53 * S);
    expect(t.biggestWait).toEqual({ what: '⏱ idle 41 s after the job finished: waiting for TwIL-8B to load', ms: 41 * S });
  });
  it('keeps the time a background event really happened (queued before it was sent)', () => {
    const stamp = createStamper();
    const ev: ChatEvent = { type: 'image', path: 'p.png', name: 'p.png', at: 5 };
    stamp(ev, 99);
    expect(ev.at).toBe(5);
  });
  it('reads the render time from ComfyUI history messages', () => {
    expect(comfyTimes([['execution_start', { timestamp: 100 }], ['execution_cached', {}], ['execution_success', { timestamp: 6100 }]])).toEqual({ start: 100, end: 6100 });
    expect(comfyTimes(undefined)).toEqual({});
  });
});

describe('the picture verdict in the chat', () => {
  it('says score, good/wrong, what is wrong and what it changes', () => {
    const pic = { n: 2, path: 'p2.png' };
    expect(verdictEvent(pic, { ok: true, problems: [], score: 84 })).toMatchObject({ type: 'verdict', n: 2, path: 'p2.png', ok: true, score: 84, next: 'kept' });
    expect(verdictEvent(pic, { ok: false, problems: ['wrong colours'], score: 51 })).toMatchObject({ ok: false, problems: ['wrong colours'], next: 'made again with a better prompt' });
    expect(verdictEvent(pic, { ok: false, problems: ['x'] }, 'next try: character LoRA stronger (1.05)').next).toBe('next try: character LoRA stronger (1.05)');
  });
  it('asks when the vision model says it is the character and the score is low', () => {
    const vs = new Map<number, PictureVerdict>([
      [1, { ok: true, problems: [], score: 64, seen: 'Gengar, purple ghost', by: 'vision', disagree: true }],
      [2, { ok: true, problems: [], score: 88 }],
    ]);
    expect(disagreeQuestion(vs)).toBe('The check and the vision model disagree — picture 1: the vision model says it is right (Gengar, purple ghost), but the score is low (64%). Keep it or remake?');
    expect(disagreeQuestion(new Map([[2, { ok: true, problems: [] }]]))).toBeUndefined();
    expect(DISAGREE_CHOICES).toEqual(['Keep it', 'Remake', 'Remake with …']);
    expect(verdictEvent({ n: 1, path: 'p.png' }, vs.get(1)!)).toMatchObject({ disagree: true, next: 'kept for now — you decide: keep it or remake' });
  });
  it('the picture job tells what the next try changes for a wrong picture', async () => {
    let n = 0;
    const learned: string[] = [];
    await runPictureJob(
      { prompts: ['gengar'], style: { model: 'ill.safetensors', loras: [{ name: 'gengar.safetensors', strength: 0.9 }] }, testTries: 2 },
      {
        signal: new AbortController().signal,
        note: () => {},
        learned: (p: JobPicture, change: string) => learned.push(`${p.n}: ${change}`),
        render: async (prompt) => ({ n: ++n, path: `p${n}.png`, prompt }),
        check: async (p) => (p.n === 1 ? { ok: false, problems: ['does not look like Gengar (wrong shape)'] } : { ok: true, problems: [] }),
      },
    );
    expect(learned).toHaveLength(1);
    expect(learned[0]).toMatch(/^1: .*stronger/);
  });
});
