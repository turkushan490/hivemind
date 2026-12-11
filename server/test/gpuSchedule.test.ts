import { describe, expect, it } from 'vitest';
import { hostWaitingFor, withHostLock } from '../src/engine/run.js';

/** Fix list 25: work on one GPU is grouped by model instead of swapping the GPU for every item. */
describe('GPU schedule grouped by model', () => {
  it('jobs of the model that is loaded go first; the rest keeps its order', async () => {
    const key = `test-gpu-${Math.random()}`;
    const order: string[] = [];
    let open!: () => void;
    const first = withHostLock(key, () => new Promise<void>((r) => (open = r)), { model: 'comfyui', label: 'picture 1' });
    await new Promise((r) => setTimeout(r, 5));
    const job = (label: string, model: string) => withHostLock(key, async () => void order.push(label), { model, label });
    const all = [job('check 1', 'checker'), job('picture 2', 'comfyui'), job('check 2', 'checker'), job('picture 3', 'comfyui')];
    await new Promise((r) => setTimeout(r, 5));
    expect(hostWaitingFor(key, 'checker')).toBe(true);
    expect(hostWaitingFor(key, 'coder')).toBe(false);
    open();
    await Promise.all([first, ...all]);
    // ComfyUI is loaded: its pictures first, then the checker once for both checks.
    expect(order).toEqual(['picture 2', 'picture 3', 'check 1', 'check 2']);
    expect(hostWaitingFor(key, 'checker')).toBe(false);
  });
  it('a more urgent job still goes first, whatever is loaded', async () => {
    const key = `test-gpu-${Math.random()}`;
    const order: string[] = [];
    let open!: () => void;
    const first = withHostLock(key, () => new Promise<void>((r) => (open = r)), { model: 'comfyui' });
    await new Promise((r) => setTimeout(r, 5));
    const a = withHostLock(key, async () => void order.push('picture'), { model: 'comfyui' });
    const b = withHostLock(key, async () => void order.push('urgent'), { model: 'chat', priority: 1 });
    open();
    await Promise.all([first, a, b]);
    expect(order).toEqual(['urgent', 'picture']);
  });
});
