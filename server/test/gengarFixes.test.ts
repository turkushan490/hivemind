// The Gengar test runs (2026-12-11): the user's model ignored, wrong pictures never led to another model, 57% "good",
// unclear final answers, three parallel jobs for one picture task, other projects opened, "ConfuY" as a model name,
// errors without a reason, VRAM not checked before the picture check loads.
import { describe, expect, it } from 'vitest';
import { comfyName, continueFrom, mergeDependentTasks, pictureSummary } from '../src/agent/chatAgent.js';
import { projectInScope, reasonOf } from '../src/agent/chatTools.js';
import { modelNamedIn, namedSubject, pictureCandidates, runPictureJob, type LoraEntry, type Verdict } from '../src/agent/picturePlan.js';
import { judgeLocal } from '../src/agent/pictureVerdict.js';
import { checkPictureBatch, VramError, type PictureCheckDeps, type PictureCheckOut } from '../src/services/pictureCheck.js';
import type { ChatEvent } from '@hivemind/shared';

const CKPTS = ['waiIllustriousSDXL_v170.safetensors', 'novaOrangeXL_rexV10.safetensors', 'ponyDiffusionV6XL.safetensors'];
const GENGAR: LoraEntry = { name: 'Gengar_Pokemon-000006.safetensors', family: 'sdxl', triggers: ['gengar_char', 'gengar'] };

describe('item 12 — the model the user asked for, and switching', () => {
  it('"by using wai" picks WAI, with the Gengar LoRA (SDXL LoRAs run on Illustrious)', () => {
    expect(modelNamedIn('make it 512 by 512 by using wai', CKPTS)).toBe('waiIllustriousSDXL_v170.safetensors');
    const c = pictureCandidates({ request: 'Gengar, use ComfyUI, make it 512 by 512 by using wai', checkpoints: CKPTS, loras: [GENGAR], preferred: 'waiIllustriousSDXL_v170' });
    expect(c.list[0]).toEqual({ model: 'waiIllustriousSDXL_v170.safetensors', loras: [{ name: GENGAR.name, strength: 0.9 }] });
  });
  it('no model named: an SDXL LoRA still goes on the preferred WAI, not Nova Orange', () => {
    const c = pictureCandidates({ request: 'a Gengar pokemon', checkpoints: CKPTS, loras: [GENGAR], preferred: 'waiIllustriousSDXL_v170' });
    expect(c.list[0].model).toBe('waiIllustriousSDXL_v170.safetensors');
    expect(c.list[1]).toEqual({ model: 'waiIllustriousSDXL_v170.safetensors' }); // then without the LoRA
    expect(c.list.some((s) => s.model === 'novaOrangeXL_rexV10.safetensors')).toBe(true);
  });
  it('generic words never name a model', () => {
    expect(modelNamedIn('a realistic anime xl picture', CKPTS)).toBeUndefined();
  });
  it('2 wrong pictures switch the model, and the new model gets its own tries', async () => {
    const used: string[] = [];
    let n = 0;
    const r = await runPictureJob(
      { prompts: ['gengar'], style: { model: 'wai', loras: [{ name: 'g', strength: 0.9 }] } },
      {
        render: async (_p, st) => {
          used.push(`${st?.model}${st?.loras?.length ? '+lora' : ''}`);
          return { n: ++n, path: `p${n}.png` };
        },
        check: async (pic): Promise<Verdict> => (pic.n >= 3 ? { ok: true, problems: [] } : { ok: false, problems: ['does not look like the references'] }),
        fallback: () => ({ model: 'wai' }),
        note: () => {},
        signal: new AbortController().signal,
      },
    );
    expect(used).toEqual(['wai+lora', 'wai+lora', 'wai']);
    expect(r.good.map((p) => p.n)).toEqual([3]);
    expect(r.switched).toEqual(['wai']);
  });
});

describe('item 14 — no verdict is never "good"', () => {
  it('a check without a verdict is kept as unchecked, not good', async () => {
    let n = 0;
    const r = await runPictureJob(
      { prompts: ['gengar'] },
      { render: async () => ({ n: ++n, path: 'x.png' }), check: async () => ({ problems: [] }), note: () => {}, signal: new AbortController().signal },
    );
    expect(r.good).toEqual([]);
    expect(r.unchecked.map((p) => p.n)).toEqual([1]);
  });
  it('with no references, a low text-only score is in doubt (the vision model decides), not wrong', () => {
    const v = judgeLocal({ clipText: 0.2, tags: { gengar: 0.9 } }, {});
    expect(v.ok).toBeUndefined();
    expect(v.doubt).toBe(true);
    expect(v.problems).toEqual(['no reference pictures to compare with']);
  });
  it('with references, below the doubt mark stays wrong', () => {
    expect(judgeLocal({ clipRefs: [0.5], clipText: 0.2 }, {}).ok).toBe(false);
  });
});

describe('item 13 — a clear final answer', () => {
  const verdicts = new Map([
    [1, { ok: false, problems: ['missing "red eyes"'], score: 51 }],
    [2, { ok: false, problems: ['does not look like the references'], score: 57 }],
  ]);
  it('none passed: every score, the closest, and a question (another model / keep best / stop)', () => {
    const s = pictureSummary(
      { good: [], bad: [{ pic: { n: 2 }, problems: ['x'] }], replaced: [{ n: 1 }], unchecked: [], learned: ['picture 1: missing "red eyes" → prompt + "red eyes"'], switched: [] },
      verdicts,
      new Map(),
      1,
    );
    // R50: the per-picture lines are the gallery card now (s.list keeps them); the text says the outcome.
    expect(s.list).toMatch(/Picture 1 — 51%, ✕ wrong: missing "red eyes" → next try: prompt \+ "red eyes"/);
    expect(s.text).toMatch(/None passed the check.*closest is picture 2 \(57%\)/);
    expect(s.ask).toMatch(/another model or LoRA, keep the best one, or stop\?/);
    expect(s.best).toEqual({ n: 2, score: 57 });
  });
  it('a good one: says which to use and that the others were remade', () => {
    const v = new Map(verdicts).set(3, { ok: true, problems: [], score: 86 });
    const s = pictureSummary(
      { good: [{ n: 3 }], bad: [], replaced: [{ n: 1 }, { n: 2 }], unchecked: [], learned: [], switched: ['novaOrangeXL_rexV10.safetensors'] },
      v,
      new Map([[3, { model: 'novaOrangeXL_rexV10.safetensors' }]]),
      1,
    );
    expect(s.ask).toBeUndefined();
    expect(s.list).toMatch(/Picture 3 — 86%, ✓ good/);
    // R50/R51: all passed — no "Use" line (the card shows the pictures, the closing names the best one).
    expect(s.text).not.toMatch(/\*\*Use:\*\*|Picture 3 — /);
    expect(s.text).toMatch(/Switched model after wrong pictures: novaOrangeXL_rexV10/);
  });
  it('Continue after wrong pictures remakes them instead of "nothing left to make"', () => {
    const events: ChatEvent[] = [
      { type: 'image', path: 'p1.png', name: 'picture-1.png' },
      { type: 'watch', level: 'warn', note: 'Picture 1: 51% alike (wrong), does not look like the references' },
      { type: 'image', path: 'p2.png', name: 'picture-2.png' },
      { type: 'watch', level: 'warn', note: 'Picture 2: 50% alike (wrong), does not look like the references' },
    ];
    const c = continueFrom({ text: 'a gengar' }, { id: 't', role: 'assistant', text: '```prompt\ngengar\n```', createdAt: '', events });
    expect(c.madeImages).toBe(0);
  });
});

describe('item 17 — dependent parts are one job', () => {
  it('site + check the pictures + Gengar style → one task', () => {
    expect(mergeDependentTasks(['make a website with six Gengar images in the project folder', 'verify the images are really Gengar', 'make the website Gengar styled'])).toHaveLength(1);
  });
  it('two independent fixes stay two', () => {
    // R169: the files of one new site are one job, in the order asked; a fix in an existing file stays its own job
    expect(mergeDependentTasks(['Create index.html file', 'Create style.css file', 'Create app.js file'])).toEqual(['Create index.html file; Create style.css file; Create app.js file']);
    expect(mergeDependentTasks(['fix the menu in nav.js', 'fix the score in game.js'])).toHaveLength(2);
    expect(mergeDependentTasks(['fix the menu scrolling', 'make the game work'])).toEqual(['fix the menu scrolling', 'make the game work']);
  });
  it('a check is folded into the task it checks', () => {
    expect(mergeDependentTasks(['fix the menu', 'make the game work', 'test the game on a phone'])).toEqual(['fix the menu', 'make the game work; test the game on a phone']);
  });
});

describe('items 21–23', () => {
  it('only projects the request names, attached ones, or ones in the chat are in scope', () => {
    const scope = { text: 'make a website with six Gengar images in the project folder GengarSite', ids: ['att1'] };
    expect(projectInScope({ id: 'x1', name: 'GengarSite' }, scope)).toBe(true);
    expect(projectInScope({ id: 'att1', name: 'whatever' }, scope)).toBe(true);
    expect(projectInScope({ id: 'x2', name: 'Mew_Pokemon_Site' }, scope)).toBe(false);
    expect(projectInScope({ id: 'x3', name: 'main site make' }, scope)).toBe(false);
  });
  it('"ConfuY" is ComfyUI, never a subject or a model', () => {
    expect(comfyName('Check online what Gengar looks like and use ConfuY, make it 512 by 512')).toContain('use ComfyUI');
    expect(namedSubject('Use ComfyUI and WAI for a Gengar')).toBe('Gengar');
  });
  it('an error always says why', () => {
    expect(reasonOf(new Error(''))).toBe('Error without a message');
    expect(reasonOf(Object.assign(new Error(''), { name: 'TimeoutError' }))).toBe('TimeoutError without a message');
    expect(reasonOf(undefined)).toBe('it failed without saying why');
  });
});

describe('item 18 — the picture check checks free VRAM first', () => {
  const ok: PictureCheckOut = { results: [], timing: { device: 'cuda', loadS: 0, perPictureS: [], unloadS: 0 } };
  const deps = (runs: (() => Promise<PictureCheckOut>)[]) => {
    const log: string[] = [];
    const d: PictureCheckDeps = {
      gpuTurn: async () => {
        log.push('lock');
        return { kind: 'gpu', release: async () => void log.push('release') };
      },
      run: async (job) => {
        log.push(`run need ${job.needMb}`);
        return runs.shift()!();
      },
      freeGpu: async () => void log.push('free'),
      log: () => {},
    };
    return { d, log };
  };
  it('not enough free memory → everything else lets go, one more try, then it runs', async () => {
    const { d, log } = deps([() => Promise.reject(new VramError('5000 MB free', 5000)), () => Promise.resolve(ok)]);
    const out = await checkPictureBatch({ pictures: ['/a.png'] }, d, { signal: new AbortController().signal });
    expect('busy' in out).toBe(false);
    expect(log).toEqual(['lock', 'run need 7000', 'free', 'run need 7000', 'release']);
  }, 10_000);
  it('still not enough → "busy" with the reason (the user is asked), the lock is released', async () => {
    const { d, log } = deps([() => Promise.reject(new VramError('5000 MB free', 5000)), () => Promise.reject(new VramError('5200 MB free', 5200))]);
    const out = await checkPictureBatch({ pictures: ['/a.png'], want: { tags: true, caption: false } }, d, { signal: new AbortController().signal });
    expect(out).toEqual({ busy: expect.stringMatching(/not enough free GPU memory/) });
    expect(log).toEqual(['lock', 'run need 5500', 'free', 'run need 5500', 'release']);
  }, 10_000);
});
