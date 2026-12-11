import { describe, expect, it } from 'vitest';
import { checkPictureBatch, type PictureCheckDeps, type PictureCheckOut, type PictureCheckResult } from '../src/services/pictureCheck.js';
import { commonTags, judgeLocal, promptFromTags, verdictLine } from '../src/agent/pictureVerdict.js';
import { learnFrom } from '../src/agent/picturePlan.js';
import { picturePaths } from '../src/nodes/picture.js';
import { pictureType } from '../src/services/imageSearch.js';

/** A fake worker: counts loads/unloads the way the real one works (one process per batch). */
function fakeWorker(o: { fail?: boolean; busy?: string } = {}) {
  const ev: string[] = [];
  const deps: PictureCheckDeps = {
    gpuTurn: async () => {
      if (o.busy) return { kind: 'busy', holder: o.busy };
      ev.push('lock');
      return { kind: 'gpu', release: async () => void ev.push('release') };
    },
    run: async (job) => {
      ev.push(`load ${job.device}`);
      try {
        if (o.fail) throw new Error('CUDA out of memory');
        for (const p of job.pictures) ev.push(`check ${p}`);
        return { results: job.pictures.map(() => ({ tags: { cat: 0.9 } })), timing: { device: job.device, loadS: 3, perPictureS: job.pictures.map(() => 0.4), unloadS: 0.1 } } satisfies PictureCheckOut;
      } finally {
        ev.push('unload');
      }
    },
    log: () => {},
  };
  return { deps, ev };
}
const signal = new AbortController().signal;

describe('picture check — one batch, then always unloaded', () => {
  it('a list of pictures is one GPU turn, one load, all pictures, one unload', async () => {
    const w = fakeWorker();
    const out = await checkPictureBatch({ pictures: ['a.png', 'b.png', 'c.png', 'd.png'] }, w.deps, { signal });
    expect('results' in out && out.results).toHaveLength(4);
    expect(w.ev).toEqual(['lock', 'load cuda', 'check a.png', 'check b.png', 'check c.png', 'check d.png', 'unload', 'release']);
  });

  it('unloads and gives the GPU back on an error too', async () => {
    const w = fakeWorker({ fail: true });
    await expect(checkPictureBatch({ pictures: ['a.png', 'b.png'] }, w.deps, { signal })).rejects.toThrow(/out of memory/);
    expect(w.ev).toEqual(['lock', 'load cuda', 'unload', 'release']);
  });

  it('a busy GPU loads nothing (the user is asked); the CPU only when chosen, without the GPU lock', async () => {
    const busy = fakeWorker({ busy: 'ComfyUI is running 1 job that is not ours' });
    expect(await checkPictureBatch({ pictures: ['a.png'] }, busy.deps, { signal })).toEqual({ busy: 'ComfyUI is running 1 job that is not ours' });
    expect(busy.ev).toEqual([]);
    const cpu = fakeWorker();
    await checkPictureBatch({ pictures: ['a.png'], cpu: true }, cpu.deps, { signal });
    expect(cpu.ev).toEqual(['load cpu', 'check a.png', 'unload']);
  });
});

describe('picture check — verdicts and prompts', () => {
  const MEW = 'mew_(pokemon)';
  const refs: PictureCheckResult[] = [
    { tags: { [MEW]: 0.9, 'pokemon_(creature)': 0.8, no_humans: 0.9, long_tail: 0.7, blue_eyes: 0.6, simple_background: 0.9 }, characters: [MEW] },
    { tags: { [MEW]: 0.85, 'pokemon_(creature)': 0.8, no_humans: 0.9, long_tail: 0.6, flying: 0.5 }, characters: [MEW] },
    { tags: { [MEW]: 0.8, 'pokemon_(creature)': 0.7, no_humans: 0.8, long_tail: 0.8, blue_eyes: 0.5 }, characters: [MEW] },
  ];

  it('the tags most references share, character first, meta tags left out — and an Illustrious-style prompt', () => {
    const common = commonTags(refs);
    expect(common[0]).toMatchObject({ tag: MEW, character: true, share: 1 });
    const tags = common.map((c) => c.tag);
    expect(tags).toEqual(expect.arrayContaining(['long_tail', 'no_humans', 'blue_eyes']));
    expect(tags).not.toContain('simple_background');
    expect(tags).not.toContain('flying');
    const prompt = promptFromTags('mew flying in the sky', common);
    expect(prompt.startsWith('masterpiece, best quality, amazing quality, mew \\(pokemon\\), mew flying in the sky, ')).toBe(true);
    expect(prompt).toMatch(/long tail/);
  });

  it('high CLIP + all key tags passes; low fails with what is missing; in between is in doubt', () => {
    const common = commonTags(refs);
    const good = judgeLocal({ clipRefs: [0.86, 0.84, 0.8], clipText: 0.31, tags: { [MEW]: 0.9, 'pokemon_(creature)': 0.8, no_humans: 0.9, long_tail: 0.7, blue_eyes: 0.6 } }, { common });
    expect(good.ok).toBe(true);
    expect(good.score).toBeGreaterThanOrEqual(80);
    const bad = judgeLocal({ clipRefs: [0.4, 0.38], clipText: 0.16, tags: { '1girl': 0.9 } }, { common });
    expect(bad.ok).toBe(false);
    expect(bad.problems).toContain('missing "long tail"');
    expect(bad.add).toContain('long tail');
    const mid = judgeLocal({ clipRefs: [0.72, 0.7, 0.69], clipText: 0.26, tags: { [MEW]: 0.9, 'pokemon_(creature)': 0.8, no_humans: 0.9 } }, { common });
    expect(mid.doubt).toBe(true);
    expect(mid.ok).toBeUndefined();
    expect(verdictLine(1, mid)).toMatch(/^Picture 1: \d+% alike \(in doubt\), missing "long tail".* → adding 'long tail'/);
  });

  it('NSFW is only a problem in a safe-for-work chat; text and broken anatomy are faults', () => {
    // With references (a score that says "alike"): text without references is never a pass (R24), so the test has them.
    const r = { clipRefs: [0.86, 0.84, 0.8], clipText: 0.33, tags: { cat: 0.9 }, rating: 'explicit' };
    expect(judgeLocal(r, {}).ok).toBe(true);
    const sfw = judgeLocal(r, { sfw: true });
    expect(sfw.ok).toBe(false);
    expect(sfw.problems.join()).toMatch(/nsfw/);
    const fault = judgeLocal({ clipText: 0.33, tags: { cat: 0.9, watermark: 0.8 } }, {});
    expect(fault.ok).not.toBe(true);
    expect(fault.problems).toContain('text or a watermark in the picture');
  });

  it('a missing tag from the check goes into the next prompt', () => {
    const fix = { prompt: new Set<string>(), negative: new Set<string>() };
    learnFrom(['missing "long tail"', 'missing "mew (pokemon)"'], undefined, fix);
    expect([...fix.prompt]).toEqual(expect.arrayContaining(['long tail', 'mew \\(pokemon\\)']));
  });

  it('the Check picture block finds the pictures wired in; downloads must be real pictures', () => {
    expect(picturePaths('![image](hm-file:runs/r1/a.png)\n![image](hm-file:runs/r1/b.png)\n\nPrompt: x')).toEqual(['runs/r1/a.png', 'runs/r1/b.png']);
    expect(picturePaths('chats/c1/reference-1.jpg\nnot a picture.txt')).toEqual(['chats/c1/reference-1.jpg']);
    expect(pictureType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0, 0, 0]))).toBe('png');
    expect(pictureType(Buffer.from('<html><body>nope</body></html>'))).toBeUndefined();
  });
});
