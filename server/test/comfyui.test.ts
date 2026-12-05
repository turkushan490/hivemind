import { describe, expect, it, vi } from 'vitest';
import { comfyAdapter, savePrefix, txt2imgWorkflow } from '../src/providers/comfyui.js';

describe('ComfyUI workflow', () => {
  it('chains several LoRAs in order and uses euler a for Illustrious models', () => {
    const g = txt2imgWorkflow(
      { model: 'realgood/waiIllustriousSDXL_v170.safetensors', prompt: 'snorlax', width: 1216, height: 832, lora: 'char/a.safetensors', loraStrength: 0.85, loras: [{ name: 'style/light.safetensors', strength: 1.5 }, { name: 'style/detail.safetensors' }] },
      1,
    ) as any;
    expect(g['10'].inputs).toMatchObject({ model: ['4', 0], clip: ['4', 1], lora_name: 'char/a.safetensors', strength_model: 0.85 });
    expect(g['11'].inputs).toMatchObject({ model: ['10', 0], clip: ['10', 1], lora_name: 'style/light.safetensors', strength_clip: 1.5 });
    expect(g['12'].inputs).toMatchObject({ model: ['11', 0], lora_name: 'style/detail.safetensors', strength_model: 1 });
    expect(g['3'].inputs).toMatchObject({ model: ['12', 0], sampler_name: 'euler_ancestral', scheduler: 'normal', steps: 28, cfg: 5.5 });
    expect(g['6'].inputs.clip).toEqual(['12', 1]);
  });
  it('uses SDXL defaults, and few steps for turbo / Z-Image models', () => {
    const sdxl = txt2imgWorkflow({ model: 'irl/epicrealismXL.safetensors', prompt: 'a cat', width: 1024, height: 1024 }, 1) as any;
    expect(sdxl['3'].inputs).toMatchObject({ steps: 25, cfg: 6, sampler_name: 'dpmpp_2m', scheduler: 'karras' });
    expect(sdxl['10']).toBeUndefined();
    const turbo = txt2imgWorkflow({ model: 'zimaga/z-anime-distill-4step-aio-fp8.safetensors', prompt: 'a cat', width: 768, height: 768 }, 1) as any;
    expect(turbo['3'].inputs).toMatchObject({ steps: 8, cfg: 1 });
    expect(turbo['5'].inputs).toMatchObject({ width: 768, height: 768 });
  });

  it('puts a LoRA between the checkpoint and the prompts', () => {
    const w = txt2imgWorkflow({ model: 'm.safetensors', prompt: 'x', width: 512, height: 512, lora: 'style.safetensors', loraStrength: 0.7 }, 1) as any;
    expect(w['10'].inputs).toMatchObject({ lora_name: 'style.safetensors', strength_model: 0.7 });
    expect(w['3'].inputs.model).toEqual(['10', 0]);
    expect(w['6'].inputs.clip).toEqual(['10', 1]);
  });

  it('builds the Jeveration graph (its own sampler and decoder, no KSampler or negative prompt)', () => {
    const model = 'jeveration/jeveration_t2i_int8_convrot.safetensors';
    const sq = txt2imgWorkflow({ model, prompt: 'a dwarf', negative: 'blurry', width: 512, height: 512, batch: 4, steps: 30 }, 7) as any;
    const types = Object.values(sq).map((n: any) => n.class_type);
    expect(types).toEqual(expect.arrayContaining(['CheckpointLoaderSimple', 'CLIPTextEncode', 'JeverationSampler', 'JeverationDecode', 'PreviewImage']));
    expect(types).not.toContain('KSampler');
    expect(types).not.toContain('EmptyLatentImage');
    expect(types.filter((t) => t === 'CLIPTextEncode')).toHaveLength(1);
    expect(sq['3'].inputs).toEqual({ model: ['4', 0], positive: ['6', 0], seed: 7, batch_size: 4 });
    expect(sq['8'].inputs).toEqual({ vae: ['4', 2], samples: ['3', 0], positive: ['6', 0] });
    expect(sq['11']).toBeUndefined();
    expect(sq['9'].inputs.images).toEqual(['8', 0]);
    // 320x400 is cut upright from the middle of the 512x512 picture.
    const tall = txt2imgWorkflow({ model, prompt: 'x', width: 320, height: 400, batch: 20 }, 1, true) as any;
    expect(tall['11'].inputs).toEqual({ image: ['8', 0], width: 410, height: 512, x: 51, y: 0 });
    expect(tall['9']).toEqual({ class_type: 'SaveImage', inputs: { filename_prefix: 'hivemind', images: ['11', 0] } });
    expect(tall['3'].inputs.batch_size).toBe(8);
  });

  it('keeps copies in HiveMind/<folder>/ in ComfyUI output, cleaned up', () => {
    const req = { model: 'm.safetensors', prompt: 'x', width: 512, height: 512, folder: 'DM/characters' };
    expect((txt2imgWorkflow(req, 1, true) as any)['9'].inputs.filename_prefix).toBe('HiveMind/DM/characters/image');
    const jev = txt2imgWorkflow({ ...req, model: 'jeveration/j.safetensors', folder: 'DungeonMind: portraits' }, 1, true) as any;
    expect(jev['9'].inputs.filename_prefix).toBe('HiveMind/DungeonMind portraits/image');
    expect(savePrefix('../../etc//x\\y')).toBe('HiveMind/etc/x/y/image');
    expect(savePrefix('a/b/c/d/e')).toBe('HiveMind/a/b/c/d/image');
    expect(savePrefix('  ')).toBe('hivemind');
    expect(savePrefix(undefined)).toBe('hivemind');
  });

  it('uses PreviewImage (ComfyUI temp) unless the keep-a-copy option is on', () => {
    const req = { model: 'm.safetensors', prompt: 'x', width: 512, height: 512 };
    expect((txt2imgWorkflow(req, 1) as any)['9']).toEqual({ class_type: 'PreviewImage', inputs: { images: ['8', 0] } });
    expect((txt2imgWorkflow(req, 1, true) as any)['9']).toEqual({ class_type: 'SaveImage', inputs: { filename_prefix: 'hivemind', images: ['8', 0] } });
  });

  it('the adapter sends PreviewImage, and SaveImage when the provider keeps images', async () => {
    const jobs: any[] = [];
    vi.stubGlobal('WebSocket', class { close() {} } as any);
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url.endsWith('/prompt')) {
        jobs.push(JSON.parse(String(init!.body)).prompt);
        return Response.json({ prompt_id: 'p1' });
      }
      if (url.includes('/history/p1')) return Response.json({ p1: { status: { status_str: 'success' }, outputs: { '9': { images: [{ filename: 'hm_1.png', subfolder: '', type: 'temp' }] } } } });
      if (url.includes('/view?')) return new Response(Buffer.from('png'));
      return new Response('', { status: 404 });
    });
    const make = (keepImages?: boolean) =>
      comfyAdapter({ id: 'c', kind: 'comfyui', preset: 'comfyui', baseUrl: 'http://comfy.test', keepImages }).image!({ model: 'm', prompt: 'x', width: 512, height: 512 }, new AbortController().signal, () => {});
    expect(await make()).toHaveLength(1);
    await make(true);
    expect(jobs.map((j) => j['9'].class_type)).toEqual(['PreviewImage', 'SaveImage']);
    vi.unstubAllGlobals();
  });
});
