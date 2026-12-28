import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { Canvas, visionCases } from '../src/agent/benchPictures.js';
import { benchmarksFor, BENCHMARKS, benchTagsFor } from '../src/agent/modelBench.js';
import { applyRoom, catalogTable, entryOf, pickForTask, rankModels, type CatalogEntry } from '../src/agent/modelCatalog.js';
import { pickSwap } from '../src/agent/chatAgent.js';

// R145: a trusted result of the new test (v2, sure not low); old results no longer rank.
const bench = (scores: Record<string, number>, extra: Record<string, unknown> = {}) =>
  ({ model: '', at: '2026-12-13T00:00:00Z', difficulty: 'normal', loadMs: 1, firstMs: 1, tps: 30, totalMs: 1, pct: 70, v: 2, rating: 70, sure: 'medium', scores: Object.fromEntries(Object.entries(scores).map(([k, v]) => [k, { pct: v, ms: 1, note: '', sample: '' }])), ...extra }) as never;

describe('R91 vision benchmark', () => {
  it('draws real PNG pictures with known pixels', () => {
    const c = new Canvas(10, 4);
    c.rect(2, 1, 3, 2, [255, 0, 0]);
    const png = c.png();
    expect(png.subarray(1, 4).toString()).toBe('PNG');
    expect(png.readUInt32BE(16)).toBe(10);
    const idat = png.indexOf('IDAT');
    const raw = inflateSync(png.subarray(idat + 4, idat + 4 + png.readUInt32BE(idat - 4)));
    // row 1, pixel 2 is red; pixel 0 is white (each row starts with a filter byte)
    const row = 10 * 3 + 1;
    expect([...raw.subarray(row + 1 + 6, row + 1 + 9)]).toEqual([255, 0, 0]);
    expect([...raw.subarray(row + 1, row + 4)]).toEqual([255, 255, 255]);
  });

  it('every difficulty has count / read / subject / not-there cases that judge right and wrong answers', () => {
    for (const d of ['easy', 'normal', 'hard'] as const) {
      const cs = visionCases(d);
      expect(cs).toHaveLength(4);
      expect(cs.every((c) => c.image.length > 100)).toBe(true);
    }
    const [count, read, subject, absent] = visionCases('normal');
    expect(count.judge('5').ok).toBe(true);
    expect(count.judge('There are five red circles.').ok).toBe(true);
    expect(count.judge('4').why).toBe('said 4');
    expect(read.judge('CAT 7319').ok).toBe(true);
    expect(read.judge('CAT 7318').ok).toBe(false);
    expect(subject.judge('green triangle').ok).toBe(true);
    expect(subject.judge('blue triangle').ok).toBe(false);
    expect(absent.judge('green triangle, yellow star').ok).toBe(true);
    expect(absent.judge('green triangle, yellow star, red circle').why).toMatch(/IS there/);
    expect(absent.judge('<think>circle?</think>green triangle').ok).toBe(false);
  });

  it('vision is a benchmark; VL models get only it and the leak test, models that cannot see skip it', () => {
    expect(BENCHMARKS).toContain('vision');
    expect(benchmarksFor('o/qwen2.5vl:7b', [...BENCHMARKS], true)).toEqual(['vision', 'check3d', 'privacy']);
    expect(benchmarksFor('o/qwen3-vl:8b', ['code', 'chat'], true)).toEqual([]);
    expect(benchmarksFor('o/qwen3:8b', [...BENCHMARKS], false)).not.toContain('vision');
    expect(benchmarksFor('o/gemma3:12b', [...BENCHMARKS], true)).toContain('vision');
    expect(benchTagsFor('nobody/none')).toEqual([]);
  });

  it("the catalog's vision need uses the score: the better seer ranks first, a passed test counts as seeing", () => {
    const list: CatalogEntry[] = [
      entryOf('o/weak-vl', { sizeBytes: 5e9 }, { typeTags: ['vision'], userTags: [], bench: bench({ vision: 25 }) }),
      entryOf('o/good-vl', { sizeBytes: 5e9 }, { typeTags: ['vision'], userTags: [], bench: bench({ vision: 100 }) }),
      entryOf('o/untagged', { sizeBytes: 5e9 }, { typeTags: ['chat'], userTags: [], bench: bench({ vision: 75 }) }),
      entryOf('o/blind', { sizeBytes: 5e9 }, { typeTags: ['chat'], userTags: [] }),
    ];
    const ranked = rankModels(list, ['vision', 'fast'], { lock: 'locked' }).map((r) => r.entry.id);
    expect(ranked).toEqual(['o/good-vl', 'o/untagged', 'o/weak-vl']);
    expect(catalogTable(rankModels(list, ['vision'], { lock: 'locked' }), ['vision'])).toMatch(/vision 100%/);
  });
});

describe('R91 free VRAM', () => {
  const list: CatalogEntry[] = [
    entryOf('o/big:27b', { sizeBytes: 17e9 }, { typeTags: ['chat', 'tools'], userTags: [], bench: bench({ planning: 95, tools: 95 }) }),
    entryOf('o/small:4b', { sizeBytes: 3e9 }, { typeTags: ['chat', 'tools'], userTags: [], bench: bench({ planning: 80, tools: 85 }) }),
    entryOf('o/cpu:4b', { sizeBytes: 3e9 }, { cpu: true, typeTags: ['chat'], userTags: [] }),
  ];
  it('marks GPU models: loaded, fits the free VRAM, or would wait', () => {
    const r = applyRoom(list, { freeGB: 6, loaded: new Set() });
    expect(r.map((e) => e.room)).toEqual(['wait', 'fits', undefined]);
    expect(applyRoom(list, { freeGB: 1, loaded: new Set(['o/big:27b']) })[0].room).toBe('loaded');
    // The server cannot tell: no mark, no guess.
    expect(applyRoom(list, { loaded: new Set() })[1].room).toBeUndefined();
  });
  it('a fast task prefers the model that fits now; the note says the other would wait', () => {
    const room = applyRoom(list, { freeGB: 6, loaded: new Set() });
    const free = pickForTask(list, 'plan', { lock: 'locked' });
    expect('model' in free && free.model).toBe('o/big:27b');
    const now = pickForTask(room, 'plan', { lock: 'locked' });
    expect('model' in now && now.model).toBe('o/small:4b');
    expect(catalogTable(rankModels(room, ['planning'], { lock: 'locked' }), ['planning'])).toMatch(/big:27b.*would wait for the GPU \/ run on CPU/);
    const asked = pickForTask(room, 'plan', { lock: 'locked', want: 'big:27b' });
    expect('note' in asked && asked.note).toMatch(/⏳ would wait for the GPU/);
  });
});

describe('R91 pick_model swaps for every task', () => {
  const cur = { model: 'o/fast:4b', coder: undefined as string | undefined, viewer: 'o/vl:7b' };
  const base = { userPicked: false, userViewer: false, current: cur, noTools: false };
  it('plan / writing swap the step model, with a note', () => {
    const s = pickSwap('plan', 'o/big:27b', base);
    expect(s.target).toBe('model');
    expect(s.note).toMatch(/Swapped the model for plan fast:4b → big:27b/);
    expect(pickSwap('writing', 'o/writer:12b', base).target).toBe('model');
  });
  it('vision swaps the viewer, code swaps the coder in a team', () => {
    expect(pickSwap('vision', 'o/vl2:8b', base)).toMatchObject({ target: 'viewer', note: expect.stringMatching(/vl:7b → vl2:8b/) });
    expect(pickSwap('code', 'o/coder:14b', { ...base, current: { ...cur, coder: 'o/fast:4b' } }).target).toBe('coder');
  });
  it("the user's own pick always wins; no swap to a model without tool calls", () => {
    const mine = pickSwap('plan', 'o/big:27b', { ...base, userPicked: true });
    expect(mine.target).toBeUndefined();
    expect(mine.note).toMatch(/your pick wins/);
    expect(pickSwap('vision', 'o/vl2:8b', { ...base, userViewer: true }).target).toBeUndefined();
    expect(pickSwap('plan', 'o/notools', { ...base, noTools: true }).note).toMatch(/cannot call tools/);
    expect(pickSwap('plan', 'o/fast:4b', base).target).toBeUndefined();
  });
});
