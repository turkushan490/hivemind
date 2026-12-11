import { describe, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { autoStyle, familyOf, learnFrom, mainFamily, matchLoras, namedSubject, runPictureJob, type JobPicture, type LoraEntry, type Verdict } from '../src/agent/picturePlan.js';
import { findAndDownloadLora } from '../src/agent/loraDownload.js';
import type { PictureStyle } from '../src/agent/chatImages.js';

const CKPTS = ['flux1-dev-fp8.safetensors', 'illustrious/waiIllustriousSDXL_v140.safetensors', 'ponyDiffusionV6XL.safetensors', 'sd15/realisticVision.safetensors'];
const LORAS: LoraEntry[] = [
  { name: 'char/good/Snorlax__-_Pokemon_Illustrious.safetensors', family: 'illustrious', triggers: ['snorlax', 'pokemon (creature)'] },
  { name: 'char/Pikachu_IL.safetensors', family: 'illustrious', triggers: ['pikachu'] },
  { name: 'style/pixel_art_illustrious.safetensors', family: 'illustrious', triggers: ['pixel art'] },
  { name: 'light/light_and_shadow_IL.safetensors', family: 'illustrious', triggers: [] },
  { name: 'pony/ahri_pony.safetensors', family: 'pony', triggers: ['ahri'] },
  { name: 'flux/flux_gandalf.safetensors', family: 'flux', triggers: ['gandalf'] },
];

describe('picking the LoRA and the checkpoint family', () => {
  it('reads the base family from names and metadata', () => {
    expect(familyOf('Snorlax__-_Pokemon_Illustrious.safetensors')).toBe('illustrious');
    expect(familyOf('ponyDiffusionV6XL.safetensors')).toBe('pony');
    expect(familyOf('flux1-dev-fp8.safetensors')).toBe('flux');
    expect(familyOf('juggernautXL_v9.safetensors')).toBe('sdxl');
    expect(familyOf('mystery.safetensors', 'illustriousXL_v01.safetensors')).toBe('illustrious');
    expect(familyOf('x.safetensors', 'sd_v1')).toBe('sd15');
    expect(familyOf('nothing.safetensors')).toBe('other');
  });
  it('the LoRA fits by subject; generic words (pokemon, illustrious) never count', () => {
    expect(matchLoras('make 4 pictures of Snorlax eating', LORAS)[0].lora.name).toMatch(/Snorlax/);
    expect(matchLoras('a pikachu pokemon waving', LORAS).map((m) => m.lora.name)).toEqual(['char/Pikachu_IL.safetensors']);
    expect(matchLoras('a pokemon in illustrious style', LORAS)).toEqual([]);
  });
  it("picks a checkpoint of the LoRA's family over FLUX, with its trigger words and a note why", () => {
    const a = autoStyle({ request: 'pixel art pictures of Snorlax for my game', checkpoints: CKPTS, loras: LORAS });
    expect(a.style?.model).toBe('illustrious/waiIllustriousSDXL_v140.safetensors');
    expect(a.style?.loras).toEqual([
      { name: 'char/good/Snorlax__-_Pokemon_Illustrious.safetensors', strength: 0.9 },
      { name: 'style/pixel_art_illustrious.safetensors', strength: 0.6 },
    ]);
    expect(a.triggers).toContain('snorlax');
    expect(a.note).toMatch(/Snorlax__-_Pokemon_Illustrious.*made for illustrious.*waiIllustriousSDXL_v140.*same family/);
  });
  it('FLUX only for a FLUX LoRA', () => {
    expect(autoStyle({ request: 'gandalf on a hill', checkpoints: CKPTS, loras: LORAS }).style?.model).toBe('flux1-dev-fp8.safetensors');
    expect(autoStyle({ request: 'ahri smiling', checkpoints: CKPTS, loras: LORAS }).style?.model).toBe('ponyDiffusionV6XL.safetensors');
  });
  it('no LoRA fits: the house default is the WAI Illustrious anime model (not FLUX); a reference picture keeps FLUX Klein', () => {
    expect(mainFamily(LORAS, CKPTS)).toBe('illustrious');
    const none = autoStyle({ request: 'a castle at night', checkpoints: CKPTS, loras: LORAS, named: 'Bulbasaur' });
    expect(none.style).toEqual({ model: 'illustrious/waiIllustriousSDXL_v140.safetensors' });
    expect(none.missing).toBe('Bulbasaur');
    expect(none.note).toMatch(/no installed LoRA fits "Bulbasaur".*standard anime model/);
    expect(autoStyle({ request: 'him at the beach', checkpoints: CKPTS, loras: LORAS, reference: true }).style).toBeUndefined();
  });
  it('a photo/realistic request is allowed a realistic checkpoint instead of the anime default', () => {
    // "realistic" asks for a photo, so the anime house default steps aside and the user's main family is used.
    const photo = autoStyle({ request: 'a realistic castle at night', checkpoints: CKPTS, loras: LORAS });
    expect(photo.style?.model).toBe('illustrious/waiIllustriousSDXL_v140.safetensors');
  });
  it('within a family: a plain drawn model for a drawn request (not a few-step realism or NSFW-named one), never an unknown model', () => {
    const real = [
      'irl/Realism By Stable Yogi Illustrious V5.5 CIV DMD2.safetensors',
      'realgood/UnholyDesireMixSinisterAesthetic_V9_Illustrious.safetensors',
      'realgood/indigoFurryMixXL_cknoobEPS11.safetensors',
      'realgood/waiIllustriousSDXL_v170.safetensors',
      'sam3.1_multiplex_fp16.safetensors',
    ];
    const loras: LoraEntry[] = [
      { name: 'char/Snorlax.safetensors', family: 'other', triggers: [] },
      { name: 'char/good/Snorlax__-_Pokemon_Illustrious.safetensors', family: 'illustrious', triggers: [] },
      { name: 'Manster_Manlyster_Art_Style.safetensors', family: 'other', triggers: [] },
    ];
    const a = autoStyle({ request: 'make 4 pixel art pictures of Snorlax', checkpoints: real, loras, sfw: true });
    expect(a.style).toEqual({ model: 'realgood/waiIllustriousSDXL_v170.safetensors', loras: [{ name: 'char/good/Snorlax__-_Pokemon_Illustrious.safetensors', strength: 0.9 }] });
  });
  it('finds the named subject of a request', () => {
    expect(namedSubject('make 4 pictures of Snorlax eating')).toBe('Snorlax');
    expect(namedSubject('Make me a picture of Hatsune Miku singing')).toBe('Hatsune Miku');
    expect(namedSubject('make a cat picture')).toBeUndefined();
  });
});

/** A fake ComfyUI + vision model that records when each render and check starts and ends. */
function fakeStudio(verdicts: (pic: JobPicture, style?: PictureStyle) => Verdict, renderMs = 20, checkMs = 30) {
  const log: string[] = [];
  const renders: { prompt: string; style?: PictureStyle }[] = [];
  let n = 0;
  const notes: string[] = [];
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  return {
    log,
    renders,
    notes,
    deps: {
      signal: new AbortController().signal,
      note: (t: string) => notes.push(t),
      render: async (prompt: string, style?: PictureStyle) => {
        const pic = { n: ++n, path: `p${n}.png`, prompt };
        renders.push({ prompt, ...(style && { style: JSON.parse(JSON.stringify(style)) as PictureStyle }) });
        log.push(`render ${pic.n} start`);
        await wait(renderMs);
        log.push(`render ${pic.n} end`);
        return pic;
      },
      check: async (pic: JobPicture) => {
        log.push(`check ${pic.n} start`);
        await wait(checkMs);
        log.push(`check ${pic.n} end`);
        return verdicts(pic, renders[pic.n - 1].style);
      },
    },
  };
}
const STYLE: PictureStyle = { model: 'ill.safetensors', loras: [{ name: 'snorlax.safetensors', strength: 0.9 }] };

describe('making pictures: test first, check while the next renders', () => {
  it('a failing test picture changes the settings before any other picture is made', async () => {
    // Too weak a LoRA: it does not look like Snorlax until the LoRA is stronger.
    const s = fakeStudio((_p, st) => ((st?.loras?.[0].strength ?? 0) >= 1 ? { ok: true, problems: [] } : { ok: false, problems: ['does not look like Snorlax (wrong shape)'] }));
    const r = await runPictureJob({ prompts: ['snorlax eating', 'snorlax sleeping', 'snorlax yawning'], style: STYLE, triggers: ['snorlax'] }, s.deps);
    expect(s.renders[0].style?.loras?.[0].strength).toBe(0.9);
    expect(s.renders[1].style?.loras?.[0].strength).toBe(1.05);
    // The batch only started after the test picture passed (picture 2), and with the settings that worked.
    expect(s.log.indexOf('render 3 start')).toBeGreaterThan(s.log.indexOf('check 2 end'));
    expect(s.renders.slice(1).every((x) => x.style?.loras?.[0].strength === 1.05)).toBe(true);
    expect(s.notes.find((t) => /is wrong/.test(t))).toMatch(/The test picture \(picture 1, try 1 of 3\) is wrong: does not look like Snorlax.*character LoRA stronger \(1.05\)/);
    expect(r.good.map((p) => p.n)).toEqual([2, 3, 4]);
    expect(r.replaced.map((p) => p.n)).toEqual([1]);
  });
  it('gives up after 3 failed test pictures instead of making the whole batch wrong', async () => {
    const s = fakeStudio(() => ({ ok: false, problems: ['a person in a costume'] }));
    const r = await runPictureJob({ prompts: ['a', 'b', 'c', 'd'], style: STYLE }, s.deps);
    expect(s.renders).toHaveLength(3);
    expect(r.testFailed).toBe(true);
    expect(s.notes.at(-1)).toMatch(/failed 3 times — not making the other 3/);
  });
  it('checks picture N while ComfyUI renders N+1', async () => {
    const s = fakeStudio(() => ({ ok: true, problems: [] }), 25, 40);
    await runPictureJob({ prompts: ['a', 'b', 'c', 'd'], style: STYLE }, s.deps);
    // After the test picture: render 3 starts before the check of 2 is done.
    expect(s.log.indexOf('render 3 start')).toBeLessThan(s.log.indexOf('check 2 end'));
    expect(s.log.indexOf('check 2 start')).toBeLessThan(s.log.indexOf('render 3 end'));
  });
  it('stops at the asked number of good pictures; a wrong one is made again with what was learned', async () => {
    const s = fakeStudio((p) => (p.n === 3 ? { ok: false, problems: ['a second smaller Snorlax on its belly'] } : { ok: true, problems: [] }));
    const r = await runPictureJob({ prompts: ['eat', 'sleep', 'yawn'], style: STYLE, triggers: ['snorlax'] }, s.deps);
    expect(r.good).toHaveLength(3);
    expect(s.renders).toHaveLength(4);
    // Picture 3 failed (a double): its remake (4) and every picture after the lesson carry the fix.
    expect(s.renders[3].prompt).toBe('snorlax, yawn, solo, single character');
    expect(s.renders[3].style?.negative).toMatch(/duplicate.*extra limbs/);
    expect(r.learned[0]).toMatch(/picture 3: a second smaller Snorlax on its belly → prompt \+ "solo, single character"/);
    expect(r.bad).toEqual([]);
  });
  it('checker and ComfyUI do not both fit on the GPU: render a batch, then check the whole batch in one go', async () => {
    const s = fakeStudio((p) => (p.n === 3 ? { ok: false, problems: ['not Snorlax'] } : { ok: true, problems: [] }));
    const batches: number[][] = [];
    const r = await runPictureJob(
      { prompts: ['a', 'b', 'c', 'd'], style: STYLE },
      {
        ...s.deps,
        together: async () => false,
        checkAll: async (pics) => {
          batches.push(pics.map((p) => p.n));
          s.log.push(`checkAll ${pics.map((p) => p.n).join(',')}`);
          return pics.map((p) => (p.n === 3 ? { ok: false, problems: ['not Snorlax'] } : { ok: true, problems: [] }));
        },
      },
    );
    // Test picture 1 alone, then 2-4 rendered before any of them is checked, then the remake of 3 (picture 5).
    expect(batches).toEqual([[2, 3, 4], [5]]);
    expect(s.log.indexOf('render 4 end')).toBeLessThan(s.log.indexOf('checkAll 2,3,4'));
    expect(s.log.indexOf('render 5 start')).toBeGreaterThan(s.log.indexOf('checkAll 2,3,4'));
    expect(r.good.map((p) => p.n)).toEqual([1, 2, 5, 4]);
    expect(s.notes).toContain('Rendering 3 pictures…');
    expect(s.notes.some((t) => /Picture 3 is wrong \(not Snorlax\) — remaking it/.test(t))).toBe(true);
    expect(s.notes).toContain('Rendering 1 picture…');
  });
  it('both fit: the batch check is not used, each picture is checked while the next one renders', async () => {
    const s = fakeStudio(() => ({ ok: true, problems: [] }), 25, 40);
    let batch = 0;
    await runPictureJob({ prompts: ['a', 'b', 'c'], style: STYLE }, { ...s.deps, together: async () => true, checkAll: async (p) => (batch++, p.map(() => ({ ok: true, problems: [] }))) });
    expect(batch).toBe(0);
    expect(s.log.indexOf('render 3 start')).toBeLessThan(s.log.indexOf('check 2 end'));
  });
  it('what one job learned is used by the next job of the turn from its first picture', async () => {
    const fix = { prompt: new Set<string>(), negative: new Set<string>() };
    learnFrom(['it is a person in a costume'], STYLE, fix);
    const s = fakeStudio(() => ({ ok: true, problems: [] }));
    await runPictureJob({ prompts: ['snorlax'], style: STYLE, fix }, s.deps);
    expect(s.renders[0].prompt).toBe('snorlax, accurate character design, no humans');
  });
});

describe('getting a missing LoRA (only through ComfyUI: LoRA Manager, into loras/HiveMind)', () => {
  const civitai = (base = 'Illustrious') =>
    Response.json({
      items: [
        { id: 1, name: 'Bulbasaur (Pony)', stats: { thumbsUpCount: 900 }, modelVersions: [{ id: 11, baseModel: 'Pony', trainedWords: ['bulbasaur'], files: [{ name: 'bulba_pony.safetensors', type: 'Model', metadata: { format: 'SafeTensor' }, downloadUrl: 'https://civitai.com/dl/1' }] }] },
        { id: 2, name: 'Bulbasaur - Pokemon', stats: { thumbsUpCount: 300 }, modelVersions: [{ id: 99, baseModel: base, trainedWords: ['bulbasaur'], files: [{ name: 'bulba.pt', type: 'Model', metadata: { format: 'PickleTensor' }, downloadUrl: 'https://civitai.com/dl/2pt' }, { name: 'bulba_il.safetensors', type: 'Model', metadata: { format: 'SafeTensor' }, sizeKB: 1, downloadUrl: 'https://civitai.com/dl/2' }] }] },
      ],
    });
  const lm = (o: { hf?: boolean; refuse?: boolean } = {}) => {
    const calls: { method: string; url: string; body?: Record<string, unknown> }[] = [];
    const f = (async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      calls.push({ method: init?.method ?? 'GET', url: u, ...(init?.body && { body: JSON.parse(String(init.body)) }) });
      if (u.startsWith('https://civitai.com/api/v1/models')) return o.hf ? Response.json({ items: [] }) : civitai();
      if (u.startsWith('https://huggingface.co/api/models'))
        return Response.json(o.hf ? [{ id: 'someone/Bulbasaur-IL', likes: 10, tags: ['base_model:Illustrious'], cardData: { instance_prompt: 'bulbasaur' }, siblings: [{ rfilename: 'bulbasaur.safetensors' }] }] : []);
      if (u.endsWith('/api/lm/loras/roots')) return Response.json({ success: true, roots: ['/ComfyUI/models/loras'] });
      if (u.endsWith('/api/lm/download-model')) return o.refuse ? Response.json({ success: false, error: 'Early access' }, { status: 401 }) : Response.json({ success: true });
      if (u.endsWith('/api/lm/download-model-source')) return Response.json({ success: true, path: '/ComfyUI/models/loras/HiveMind/bulbasaur.safetensors' });
      if (u.includes('/api/lm/download-progress/')) return Response.json({ success: true, progress: 100 });
      if (u.startsWith('https://civitai.com/dl/')) throw new Error('HiveMind must never download the file itself');
      return new Response('no', { status: 404 });
    }) as typeof fetch;
    return { f, calls };
  };
  it('hands the Civitai version to LoRA Manager: model_root from its roots, relative_path HiveMind, never a folder of ours', async () => {
    const { f, calls } = lm();
    const got = await findAndDownloadLora({ subject: 'Bulbasaur', family: 'illustrious', comfyUrl: 'http://comfy:9000/', sfw: true, fetch: f });
    expect(got).toMatchObject({ name: 'HiveMind/bulba_il.safetensors', page: 'https://civitai.com/models/2', family: 'illustrious', triggers: ['bulbasaur'], source: 'civitai' });
    const post = calls.find((c) => c.method === 'POST' && c.url === 'http://comfy:9000/api/lm/download-model');
    expect(post?.body).toMatchObject({ model_id: 2, model_version_id: 99, model_root: '/ComfyUI/models/loras', relative_path: 'HiveMind', use_default_paths: false });
    expect(String(post?.body?.download_id)).toMatch(/^hivemind-99-/);
    expect(calls.some((c) => c.url.startsWith('https://civitai.com/dl/'))).toBe(false);
  });
  it('a Hugging Face LoRA goes through LoRA Manager too (download-model-source, same HiveMind folder)', async () => {
    const { f, calls } = lm({ hf: true });
    const got = await findAndDownloadLora({ subject: 'Bulbasaur', family: 'illustrious', comfyUrl: 'http://comfy:9000', sfw: true, fetch: f });
    expect(got).toMatchObject({ name: 'HiveMind/bulbasaur.safetensors', source: 'huggingface' });
    expect(calls.find((c) => c.url.endsWith('/api/lm/download-model-source'))?.body).toMatchObject({ platform: 'huggingface', repo: 'someone/Bulbasaur-IL', filename: 'bulbasaur.safetensors', model_root: '/ComfyUI/models/loras', relative_path: 'HiveMind' });
  });
  it('a refused download says plainly why', async () => {
    const { f } = lm({ refuse: true });
    await expect(findAndDownloadLora({ subject: 'Bulbasaur', family: 'illustrious', comfyUrl: 'http://comfy:9000', sfw: true, fetch: f })).rejects.toThrow(/Early access.*Civitai API key/);
  });
  it('nothing of the right family: no download', async () => {
    const { f, calls } = lm();
    expect(await findAndDownloadLora({ subject: 'Bulbasaur', family: 'flux', comfyUrl: 'http://comfy:9000', sfw: true, fetch: f })).toBeUndefined();
    expect(calls.some((c) => c.url.includes('/api/lm/'))).toBe(false);
  });
  it('no ComfyUI set: a clear error, no folder fallback', async () => {
    await expect(findAndDownloadLora({ subject: 'Bulbasaur', family: 'illustrious', sfw: true, fetch: lm().f })).rejects.toThrow(/No ComfyUI picture server/);
  });
});
