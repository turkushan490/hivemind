import { expect, it } from 'vitest';
import { SAYS_NOTHING, trackCalls, waitLine } from '../src/services/cardWait.js';
import { nowLine } from '../../web/src/chat/live.js';

it('both cards in use: it says by whom, and the page shows it', () => {
  const text = waitLine('ollama/x/big-vl:30b', 12 * 60_000, [{ name: 'RTX 3080', comfy: 3 }, { name: 'Tesla T4', answering: ['coder:35b'] }]);
  expect(text).toBe('Waiting for the GPU — all graphics cards are in use: the RTX 3080 works for ComfyUI (3 jobs), the Tesla T4 answers someone else with coder:35b; waiting for 12 min, it goes on by itself…');
  const now = nowLine([{ type: 'agent', phase: 'waiting', at: 1 }, { type: 'status', text, at: 2 }]);
  expect(now?.what).toBe('waiting for the GPU');
  expect(now?.why).toMatch(/RTX 3080 works for ComfyUI/);
});
it('a free card: it loads; in the card: it reads; others on the same model; the turn of HiveMind itself', () => {
  expect(waitLine('o/m:1', 20_000, [{ name: 'A', comfy: 1 }, { name: 'B' }])).toMatch(/^Loading m:1… 20 s/);
  expect(waitLine('o/m:1', 20_000, [{ name: 'B', ours: { before: 0 } }])).toMatch(/^m:1 is reading/);
  expect(waitLine('o/m:1', 20_000, [{ name: 'B', ours: { before: 2 } }])).toMatch(/^Waiting for the GPU — m:1 on the B answers 2 others/);
  expect(waitLine('o/m:1', 20_000, [], 'Waiting for the GPU — training is using it…')).toBe('Waiting for the GPU — training is using it; waiting for 20 s, it goes on by itself…');
});
it('a call is silent until it brings something', async () => {
  let go!: () => void;
  const gate = new Promise<void>((r) => (go = r));
  const t = trackCalls({ async *stream(..._: unknown[]) { yield { type: 'loading' as const }; await gate; yield { type: 'token' as const, text: 'a' }; yield { type: 'token' as const, text: 'b' }; } });
  expect(t.waiting(0)).toBeUndefined();
  const it1 = t.deps.stream('u', 'o/m', {} as never, new AbortController().signal)[Symbol.asyncIterator]();
  await it1.next();
  expect(t.waiting(0)?.model).toBe('o/m');
  go();
  await it1.next();
  expect(t.waiting(0)).toBeUndefined();
  await it1.return?.(undefined);
  expect(t.waiting(0)).toBeUndefined();
});
it('only lines without news are replaced', () => {
  expect(SAYS_NOTHING.test('Step 3: big-27b has sent nothing back for 41 s — it got ~9,100 tokens to read')).toBe(true);
  expect(SAYS_NOTHING.test('big-27b is reading the conversation (~4,200 tokens)… 12s')).toBe(true);
  expect(SAYS_NOTHING.test('Drawing picture 2')).toBe(false);
});
