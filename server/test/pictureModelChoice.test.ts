// The picture model is chosen per request from everything installed (no fixed FLUX default), and a model that fails
// is swapped for the next fitting one by itself — with the workflow of its family.
import { describe, expect, it } from 'vitest';
import { kleinGraph, type PictureStyle } from '../src/agent/chatImages.js';
import { pictureCandidates, runPictureJob, type JobPicture, type LoraEntry, type Verdict } from '../src/agent/picturePlan.js';
import { DEFAULT_CHAT_MODEL_SETTINGS, normalizeChatModelSettings } from '../src/agent/chatModelSettings.js';
import { txt2imgWorkflow } from '../src/providers/comfyui.js';

const CKPTS = ['waiIllustriousSDXL_v170.safetensors', 'illustrious/noobaiXL_v11.safetensors', 'ponyDiffusionV6XL.safetensors', 'sd15/realisticVision.safetensors'];
const UNETS = ['flux-2-klein-9b-fp8.safetensors'];
const CLIPS = ['qwen_3_8b_fp8mixed.safetensors', 't5xxl_fp16.safetensors'];
const VAES = ['flux2-vae.safetensors', 'sdxl_vae.safetensors'];
const LORAS: LoraEntry[] = [
  { name: 'char/Snorlax_Pokemon_Illustrious.safetensors', family: 'illustrious', triggers: ['snorlax'] },
  { name: 'pony/ahri_pony.safetensors', family: 'pony', triggers: ['ahri'] },
];
const base = { checkpoints: CKPTS, unets: UNETS, clips: CLIPS, vaes: VAES, loras: LORAS, preferred: 'waiIllustriousSDXL_v170' };

describe('picking the picture model', () => {
  it('picks WAI Illustrious by default, not FLUX', () => {
    const c = pictureCandidates({ ...base, request: 'a cozy cabin in the snow at night' });
    expect(c.list[0]).toEqual({ model: 'waiIllustriousSDXL_v170.safetensors' });
    expect(c.list.some((s) => s.arch === 'flux2')).toBe(true);
    expect(c.list.at(-1)?.arch).toBe('flux2');
  });

  it('a fitting LoRA forces its family (pony LoRA → pony checkpoint)', () => {
    const c = pictureCandidates({ ...base, request: 'Ahri sitting on a rooftop' });
    expect(c.list[0].model).toBe('ponyDiffusionV6XL.safetensors');
    expect(c.list[0].loras?.[0].name).toBe('pony/ahri_pony.safetensors');
  });

  it('an illustrious LoRA keeps working on the next illustrious checkpoint', () => {
    const c = pictureCandidates({ ...base, request: 'snorlax sleeping under a tree' });
    const snorlax = 'char/Snorlax_Pokemon_Illustrious.safetensors';
    expect(c.list[0]).toEqual({ model: 'waiIllustriousSDXL_v170.safetensors', loras: [{ name: snorlax, strength: 0.9 }] });
    // Next: the same model without the LoRA (a LoRA can be what makes it look wrong), then the other illustrious one with it.
    expect(c.list[1]).toEqual({ model: 'waiIllustriousSDXL_v170.safetensors' });
    expect(c.list.find((s) => s.model === 'illustrious/noobaiXL_v11.safetensors')?.loras?.[0].name).toBe(snorlax);
  });

  it('a reference picture to keep → FLUX.2 first, with its own encoder and VAE', () => {
    const c = pictureCandidates({ ...base, request: 'the same girl at the beach', reference: true });
    expect(c.list[0]).toEqual({ model: 'flux-2-klein-9b-fp8.safetensors', arch: 'flux2', clip: 'qwen_3_8b_fp8mixed.safetensors', vae: 'flux2-vae.safetensors' });
  });

  it('agent choice off → always the preferred model first', () => {
    const c = pictureCandidates({ ...base, request: 'Ahri sitting on a rooftop', agentChooses: false });
    expect(c.list[0].model).toBe('waiIllustriousSDXL_v170.safetensors');
    // pony and illustrious are close SDXL families: the LoRA stays.
    expect(c.list[0].loras?.[0].name).toBe('pony/ahri_pony.safetensors');
  });

  it('uses the right workflow per family', () => {
    const flux = kleinGraph({ ...DEFAULT_CHAT_MODEL_SETTINGS.images, unet: 'flux-2-klein-9b-fp8.safetensors' }, 'a cat', 1);
    expect(flux.unet.class_type).toBe('UNETLoader');
    expect(flux.clip.inputs.type).toBe('flux2');
    const sdxl = txt2imgWorkflow({ model: 'waiIllustriousSDXL_v170.safetensors', prompt: 'a cat', width: 1024, height: 1024 }, 1) as Record<string, { class_type: string }>;
    expect(Object.values(sdxl).some((n) => n.class_type === 'CheckpointLoaderSimple')).toBe(true);
  });
});

describe('switching when a model fails', () => {
  const job = (o: { failModel?: string; wrongModel?: string }) => {
    const used: string[] = [];
    const notes: string[] = [];
    const byPic = new Map<number, string>();
    const candidates: PictureStyle[] = [{ model: 'a.safetensors' }, { model: 'b.safetensors' }, { model: 'flux-2.safetensors', arch: 'flux2' }];
    let i = 0;
    let n = 0;
    const deps = {
      render: async (_p: string, st: PictureStyle | undefined): Promise<JobPicture> => {
        used.push(st!.model);
        if (st!.model === o.failModel) throw new Error(`There is no checkpoint "${st!.model}" on ComfyUI`);
        byPic.set(++n, st!.model);
        return { n, path: `p${n}.png` };
      },
      check: async (pic: JobPicture): Promise<Verdict> => (byPic.get(pic.n) === o.wrongModel ? { ok: false, problems: ['does not look like the references'] } : { ok: true, problems: [] }),
      note: (t: string) => notes.push(t),
      fallback: (why: string) => {
        const next = candidates[++i];
        if (next) notes.push(`${why} — switching to ${next.model}`);
        return next;
      },
      signal: new AbortController().signal,
    };
    return { used, notes, deps, first: candidates[0] };
  };

  it('a missing model switches to the next candidate by itself', async () => {
    const s = job({ failModel: 'a.safetensors' });
    const r = await runPictureJob({ prompts: ['x'], style: s.first }, s.deps);
    expect(r.good).toHaveLength(1);
    expect(s.used).toEqual(['a.safetensors', 'b.safetensors']);
    expect(s.notes.some((t) => t.includes('switching to b.safetensors'))).toBe(true);
  });

  it('two wrong pictures in a row switch the model', async () => {
    const s = job({ wrongModel: 'a.safetensors' });
    const r = await runPictureJob({ prompts: ['x', 'y'], style: s.first }, s.deps);
    expect(r.testFailed).toBeFalsy();
    expect(s.used.slice(0, 3)).toEqual(['a.safetensors', 'a.safetensors', 'b.safetensors']);
    expect(r.style?.model).toBe('b.safetensors');
  });

  it('no candidate left → the error comes through', async () => {
    const s = job({ failModel: 'a.safetensors' });
    await expect(runPictureJob({ prompts: ['x'], style: s.first }, { ...s.deps, fallback: () => undefined })).rejects.toThrow(/no checkpoint/);
  });
});

describe('settings migration', () => {
  it('an old fixed FLUX images block becomes WAI Illustrious + the agent choosing, other roles kept', () => {
    const old = {
      pictureChecker: { locked: 'ollama/jev-27b-vl', unlocked: 'ollama/jev-27b-vl' },
      planner: { locked: 'ollama-cpu/desk', unlocked: 'ollama-cpu/desk' },
      images: { providerId: 'comfyui', unet: 'flux-2-klein-9b-fp8.safetensors', clip: 'qwen_3_8b_fp8mixed.safetensors', vae: 'flux2-vae.safetensors', steps: 4, width: 832, height: 1216 },
    };
    const s = normalizeChatModelSettings(old);
    expect(s.images.preferred).toBe('waiIllustriousSDXL_v170');
    expect(s.images.agentChooses).toBe(true);
    expect(s.pictureChecker.unlocked).toBe('ollama/jev-27b-vl');
    expect(s.planner.locked).toBe('ollama-cpu/desk');
    expect(s.pictureCheck).toEqual({ enabled: true, pass: 80, doubt: 60 });
  });
});
