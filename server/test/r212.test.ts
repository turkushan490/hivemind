// R212: the agent chooses its memory size, inside what the model and the server can do.
import { expect, it } from 'vitest';
import { limitsFromInfo, memoryCap, memoryFor, memoryTool, nextMemory } from '../src/agent/memorySize.js';

const GB = 1024 ** 3;
const info = { 'x.context_length': 262144, 'x.block_count': 40, 'x.attention.head_count': 16, 'x.attention.head_count_kv': 2, 'x.attention.key_length': 256, 'x.attention.value_length': 256, 'x.full_attention_interval': 4 };
const signal = new AbortController().signal;

it('reads the limits of a model', () => {
  expect(limitsFromInfo(info)).toEqual({ max: 262144, perToken: 20480 });
  expect(limitsFromInfo({})).toBeUndefined();
});
it('stays inside the model and the free memory', () => {
  expect(memoryCap({ max: 262144, perToken: 20480, free: 25 * GB })).toBe(262144);
  expect(memoryCap({ max: 1_000_000, perToken: 200_000, free: 28 * GB })).toBe(107374);
  expect(memoryCap({ max: 262144, perToken: 20480, free: 2 * GB })).toBe(32768);
  expect(memoryCap(undefined)).toBe(65536);
  expect(memoryFor(400 * 1024, 1_000_000)).toBe(409600);
  expect(nextMemory(65536, 262144)).toBe(131072);
  expect(nextMemory(65536, 65536)).toBe(65536);
});
it('goes up and down, and says why it can not go further', async () => {
  let now = 32768;
  let used = 10_000;
  const t = memoryTool({ limits: async () => ({ max: 262144, perToken: 20480, free: 25 * GB }), now: () => now, used: () => used, set: (n) => (now = n) });
  expect((await t.run({ size_k: 128 }, signal)).text).toContain('32K to 128K');
  expect(now).toBe(131072);
  const top = (await t.run({ size_k: 400 }, signal)).text;
  expect(top).toContain('128K to 256K');
  expect(top).toContain('at most 256K');
  used = 50_000;
  await t.run({ size_k: 32 }, signal);
  expect(now).toBe(65536);
  expect((await t.run({ size_k: 'big' }, signal)).failed).toBe(true);
});
