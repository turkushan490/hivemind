// R125 (2026-12-19): in an unlocked chat Auto took gemma4:26b (99%): it refuses, and over two cards it did 18 tok/s.
import { describe, expect, it } from 'vitest';
import { autoMaySwap, firstGpuRoom, swapCandidates } from '../src/agent/chatAgentDeps.js';
import { isOpenModel } from '../src/agent/chatModelSettings.js';
import type { BenchResult } from '../src/agent/modelBench.js';

const GB = 1024 ** 3;
const OMNI = 'ollama/zfujicute/OmniCoder-Qwen3.5-9B-Claude-4.6-Opus-Uncensored-v2-GGUF:latest';
const TWIL = 'ollama/hf.co/mradermacher/TwIL-8B-Abliterated-Uncensored-i1-GGUF:Q4_K_M';
const G12 = 'ollama/hf.co/google/gemma-4-12B-it-qat-q4_0-gguf:Q4_0';
const G26 = 'ollama/gemma4:26b';
// R145: Auto only trusts results of the new test (v2, sure not low); the code score comes from its cases.
const r = (pct: number, code: number, error?: string) =>
  ({ model: '', at: '2026-12-22', difficulty: 'hard', loadMs: null, firstMs: null, tps: null, totalMs: 0, v: 2, pct, rating: pct, sure: 'medium', scores: { code: { pct: code, ms: 0, note: '', sample: '', cases: [{ name: 'code', ok: code === 100, why: '', level: 'hard', points: code, max: 100 }] } }, ...(error && { error }) }) as BenchResult;
const bench = new Map([[G26, r(99, 100)], [G12, r(97, 100)], [TWIL, r(95, 67)], ['ollama/heretic-9b:latest', r(89, 0)], [OMNI, r(80, 100)], ['ollama/bad-abliterated', r(98, 100, 'crashed')]]);
const ids = [...bench.keys()];
const routes = [
  { cpu: false, uuid: 'GPU-fast', freeBytes: 9.57 * GB },
  { cpu: false, freeBytes: 25.4 * GB },
  { cpu: false, uuid: 'GPU-slow', freeBytes: 15.9 * GB },
  { cpu: true },
];

describe('R125/R126: Auto, in every chat', () => {
  it('only takes models without content limits', () => {
    expect(swapCandidates(ids, bench, 'chat', OMNI).map((c) => c.id)).toEqual([TWIL]);
    expect(swapCandidates(ids, bench, 'code', OMNI)).toEqual([]);
  });
  it('replaces a Settings model that has limits, also without 10 points more', () => {
    expect(swapCandidates(ids, bench, 'chat', G26)[0]?.id).toBe(TWIL);
  });
  it('knows the models by name', () => {
    for (const m of [OMNI, TWIL, 'ollama/heretic-9b:latest', 'ollama/hivemind-desk-unlocked:latest']) expect(isOpenModel(m)).toBe(true);
    for (const m of [G26, G12, 'ollama/qwen3.5:9b', 'ollama/mistral-small3.2:24b']) expect(isOpenModel(m)).toBe(false);
  });
});

describe('R125: the fast card alone', () => {
  it('room on two cards together does not count', () => {
    const room = firstGpuRoom(routes);
    expect(room).toBe(9.57 * GB);
    expect(autoMaySwap({ id: OMNI, bytes: 5.2 * GB }, { id: G26, bytes: 17.4 * GB }, room)).toBe(false);
    expect(autoMaySwap({ id: OMNI, bytes: 5.2 * GB }, { id: G12, bytes: 6.7 * GB }, room)).toBe(true);
    expect(autoMaySwap({ id: OMNI, bytes: 5.2 * GB }, { id: TWIL, bytes: 5 * GB }, room)).toBe(true);
    expect(firstGpuRoom([{ cpu: true }])).toBeUndefined();
  });
});
