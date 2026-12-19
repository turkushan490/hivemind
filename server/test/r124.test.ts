// R124 (2026-12-19): Auto swapped a 9B on the RTX 3080 for gemma4:26b (99% in the Model test), which only fits the T4.
import { describe, expect, it } from 'vitest';
import { autoMaySwap } from '../src/agent/chatAgentDeps.js';
import { gpuLabel } from '../src/services/routerStatus.js';

const GB = 1024 ** 3;
const omni = { id: 'ollama/OmniCoder-9B-Uncensored', bytes: 5.6 * GB };
const plain = { id: 'ollama/qwen3.5:9b', bytes: 6 * GB };

describe('R124: autoMaySwap', () => {
  it('only a model that fits the first GPU, alone or together with another', () => {
    expect(autoMaySwap(plain, { id: 'ollama/gemma4:26b', bytes: 17.4 * GB }, 9.4 * GB)).toBe(false);
    expect(autoMaySwap(plain, { id: 'ollama/gemma4:26b', bytes: 17.4 * GB }, 24.9 * GB)).toBe(true);
    expect(autoMaySwap(plain, { id: 'ollama/gemma-4-12B', bytes: 7.2 * GB }, 9.4 * GB)).toBe(true);
    expect(autoMaySwap(plain, { id: 'ollama/gemma-4-12B', bytes: 7.2 * GB }, 3 * GB)).toBe(false);
    expect(autoMaySwap(plain, { id: 'ollama/gemma-4-12B', bytes: 7.2 * GB })).toBe(false);
  });
  it('a model no bigger is fine, a much smaller one or an unknown size is not', () => {
    expect(autoMaySwap(omni, { id: 'ollama/TwIL-8B-Abliterated', bytes: 5.3 * GB })).toBe(true);
    expect(autoMaySwap(omni, { id: 'ollama/qwen3-abliterated:4b', bytes: 2.5 * GB }, 9 * GB)).toBe(false);
    expect(autoMaySwap(omni, { id: 'ollama/x-abliterated' }, 9 * GB)).toBe(false);
  });
  it('a desk model is never taken', () => {
    expect(autoMaySwap(plain, { id: 'ollama/hivebot-desk:latest', bytes: 5.5 * GB }, 9 * GB)).toBe(false);
  });
});

it('R124: the label of a route over two GPUs', () => {
  expect(gpuLabel('GPU 0 (NVIDIA GeForce RTX 3080) + GPU 1 (Tesla T4)')).toBe('RTX 3080 + Tesla T4');
  expect(gpuLabel('GPU 1 (Tesla T4)')).toBe('Tesla T4');
});
