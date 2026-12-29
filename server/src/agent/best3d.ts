// R303: who does the 3D work best, by the Model test: "3D building" for the model that writes the shape, "3D checking"
// for the one that looks at the result. Same rules as "Use the best one": only models without content limits (the owner
// allows qwen3.6 for building), at least half right, better than the one now; fitting is checked by the caller.
import { isOpenModel, MODEL_3D } from './chatModelSettings.js';
import { isComplete } from './benchScore.js';
import type { BenchResult } from './modelBench.js';

export type Work3d = 'build' | 'look';
export const BENCH_3D = { build: 'build3d', look: 'check3d' } as const;
/** The score, only of a test that was done to the end: 4 of 6 jobs right is no 100 (R301 G1). */
export const score3d = (r: BenchResult | undefined, work: Work3d): number | undefined => {
  const s = r?.scores[BENCH_3D[work]];
  return s && !s.notRun && (s.cases?.length ?? 0) >= 2 && isComplete(s.cases) ? s.pct : undefined;
};
export function best3d(ids: readonly string[], results: Map<string, BenchResult>, work: Work3d, current?: string): { id: string; pct: number; was?: number }[] {
  const was = current ? score3d(results.get(current), work) : undefined;
  return ids
    .filter((id) => id !== current && (isOpenModel(id) || (work === 'build' && id === MODEL_3D)) && !/-desk(?:[-:]|$)/i.test(id))
    .map((id) => ({ id, pct: score3d(results.get(id), work) ?? 0, ...(was !== undefined && { was }) }))
    .filter((c) => c.pct >= 50 && c.pct > (was ?? 0))
    .sort((a, b) => b.pct - a.pct);
}
