import type { ModelInfo } from '@hivemind/shared';
import { randomUUID } from 'node:crypto';
import { checkResponse, ProviderError, type GeneratedImage, type ImageRequest, type ProviderAdapter, type ProviderConfig } from './types.js';
import { comfyClient } from '../services/usageLog.js';

/** Sensible defaults per model family: distilled/turbo models want few steps and low guidance. */
function defaults(model: string) {
  if (/z-?image|zimage|turbo|distill|lightning|lcm|hyper|4step|8step/i.test(model)) return { steps: 8, cfg: 1, sampler: 'euler', scheduler: 'simple' };
  // Illustrious / NoobAI / Pony SDXL anime models: euler a, ~28 steps, low-ish guidance.
  if (/illustrious|noob|pony|wai/i.test(model)) return { steps: 28, cfg: 5.5, sampler: 'euler_ancestral', scheduler: 'normal' };
  return { steps: 25, cfg: 6, sampler: 'dpmpp_2m', scheduler: 'karras' };
}

/**
 * A plain text-to-image workflow (checkpoint → optional LoRA → prompts → sampler → decode → output). The output is
 * PreviewImage (ComfyUI's temp folder, which it clears on its own restart): HiveMind downloads the picture right
 * away, so pictures don't pile up in ComfyUI's output folder where anyone who reaches ComfyUI could list them.
 * keep (Settings → Access → "Keep a copy in ComfyUI's output folder") uses SaveImage instead.
 */
export function txt2imgWorkflow(req: ImageRequest, seed: number, keep = false) {
  if (isJeveration(req.model)) return jeverationWorkflow(req, seed, keep);
  const d = defaults(req.model);
  // LoRAs chain: checkpoint → LoRA 10 → LoRA 11 → … (each takes the model and clip of the one before).
  const chain = [...(req.lora ? [{ name: req.lora, strength: req.loraStrength }] : []), ...(req.loras ?? [])].filter((l) => l.name?.trim()).slice(0, 8);
  const lora: Record<string, unknown> = {};
  let model: [string, number] = ['4', 0];
  let clip: [string, number] = ['4', 1];
  chain.forEach((l, i) => {
    const id = String(10 + i);
    const w = l.strength ?? 1;
    lora[id] = { class_type: 'LoraLoader', inputs: { model, clip, lora_name: l.name, strength_model: w, strength_clip: w } };
    model = [id, 0];
    clip = [id, 1];
  });
  return {
    '4': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: req.model } },
    ...lora,
    '6': { class_type: 'CLIPTextEncode', inputs: { text: req.prompt, clip } },
    '7': { class_type: 'CLIPTextEncode', inputs: { text: req.negative ?? 'lowres, blurry, bad anatomy, watermark, text', clip } },
    '5': { class_type: 'EmptyLatentImage', inputs: { width: req.width, height: req.height, batch_size: Math.max(1, Math.min(8, Math.floor(req.batch ?? 1))) } },
    '3': {
      class_type: 'KSampler',
      inputs: {
        seed,
        steps: req.steps ?? d.steps,
        cfg: req.cfg ?? d.cfg,
        sampler_name: req.sampler || d.sampler,
        scheduler: req.scheduler || d.scheduler,
        denoise: 1,
        model,
        positive: ['6', 0],
        negative: ['7', 0],
        latent_image: ['5', 0],
      },
    },
    '8': { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['4', 2] } },
    '9': keep ? { class_type: 'SaveImage', inputs: { filename_prefix: savePrefix(req.folder), images: ['8', 0] } } : { class_type: 'PreviewImage', inputs: { images: ['8', 0] } },
  };
}

/**
 * The folder a kept copy goes to in ComfyUI's output: HiveMind/<folder>/image_00001_.png, e.g. HiveMind/DM/characters.
 * Up to 4 levels of letters, digits, spaces, - _ and . (no "..", nothing outside the output folder); none = the
 * old flat "hivemind" prefix.
 */
export function savePrefix(folder?: string): string {
  const parts = (folder ?? '')
    .split(/[\\/]+/)
    .map((p) => p.replace(/[^\w .-]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/^\.+|\.+$/g, '').slice(0, 60))
    .filter(Boolean)
    .slice(0, 4);
  return parts.length ? `HiveMind/${parts.join('/')}/image` : 'hivemind';
}

/** Jeveration checkpoints need the ComfyUI-Jeveration nodes instead of KSampler/VAEDecode. */
export const isJeveration = (model: string) => /jeveration/i.test(model);

/**
 * Jeveration (ComfyUI-Jeveration nodes): one forward pass makes a 512x512 picture, with no steps, guidance, negative
 * prompt or LoRA, and the decoder reads the prompt too. Another shape than square is cut from the middle.
 */
export function jeverationWorkflow(req: ImageRequest, seed: number, keep = false) {
  const S = 512;
  const ratio = req.width > 0 && req.height > 0 ? req.width / req.height : 1;
  const w = ratio < 1 ? Math.round(S * ratio) : S;
  const h = ratio > 1 ? Math.round(S / ratio) : S;
  const crop = w !== S || h !== S;
  const image = crop ? ['11', 0] : ['8', 0];
  return {
    '4': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: req.model } },
    '6': { class_type: 'CLIPTextEncode', inputs: { text: req.prompt, clip: ['4', 1] } },
    '3': { class_type: 'JeverationSampler', inputs: { model: ['4', 0], positive: ['6', 0], seed, batch_size: Math.max(1, Math.min(8, Math.floor(req.batch ?? 1))) } },
    '8': { class_type: 'JeverationDecode', inputs: { vae: ['4', 2], samples: ['3', 0], positive: ['6', 0] } },
    ...(crop && { '11': { class_type: 'ImageCrop', inputs: { image: ['8', 0], width: w, height: h, x: Math.floor((S - w) / 2), y: Math.floor((S - h) / 2) } } }),
    '9': keep ? { class_type: 'SaveImage', inputs: { filename_prefix: savePrefix(req.folder), images: image } } : { class_type: 'PreviewImage', inputs: { images: image } },
  };
}

/** Your own ComfyUI: its checkpoints are image models; images are made with a standard workflow. */
export function comfyAdapter(cfg: ProviderConfig): ProviderAdapter & { loras(): Promise<string[]> } {
  const base = cfg.baseUrl.replace(/\/+$/, '');
  const options = async (node: string, input: string): Promise<string[]> => {
    const res = await fetch(`${base}/object_info/${node}`, { signal: AbortSignal.timeout(20_000) });
    await checkResponse(res, `ComfyUI ${node}`);
    const data = (await res.json()) as Record<string, { input: { required: Record<string, [string[]]> } }>;
    return data[node]?.input.required[input]?.[0] ?? [];
  };

  return {
    async listModels(): Promise<ModelInfo[]> {
      const names = await options('CheckpointLoaderSimple', 'ckpt_name');
      return names.map((n) => ({ providerId: cfg.id, model: n, name: n.split('/').pop()!.replace(/\.(safetensors|ckpt|pt)$/i, ''), free: true, kind: 'image' as const }));
    },

    loras: () => options('LoraLoader', 'lora_name'),

    // eslint-disable-next-line require-yield
    async *stream() {
      throw new ProviderError('This is an image model: use it in an Image block');
    },

    async vramFree() {
      const res = await fetch(`${base}/system_stats`, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) return undefined;
      const data = (await res.json()) as { devices?: { vram_free?: number }[] };
      return data.devices?.[0]?.vram_free;
    },

    async health() {
      const res = await fetch(`${base}/system_stats`, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) return { reachable: false };
      const data = (await res.json()) as { devices?: { vram_free?: number; vram_total?: number; name?: string }[] };
      const d = data.devices?.[0];
      return { reachable: true, gpu: { freeBytes: d?.vram_free, totalBytes: d?.vram_total, ...(d?.name && { name: d.name }) } };
    },

    async busy() {
      const res = await fetch(`${base}/queue`, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) return false;
      const q = (await res.json()) as { queue_running?: unknown[]; queue_pending?: unknown[] };
      return (q.queue_running?.length ?? 0) + (q.queue_pending?.length ?? 0) > 0;
    },

    async freeMemory() {
      await fetch(`${base}/free`, { signal: AbortSignal.timeout(20_000), method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ unload_models: true, free_memory: true }) });
    },

    async image(req, signal, onProgress): Promise<GeneratedImage[]> {
      const clientId = comfyClient(`hivemind-${randomUUID()}`);
      // Live step progress over ComfyUI's websocket; the result itself is read from /history.
      let ws: WebSocket | undefined;
      try {
        ws = new WebSocket(`${base.replace(/^http/, 'ws')}/ws?clientId=${encodeURIComponent(clientId)}`);
        ws.onmessage = (m) => {
          if (typeof m.data !== 'string') return;
          const msg = JSON.parse(m.data) as { type: string; data: { value?: number; max?: number } };
          if (msg.type === 'progress' && msg.data.max) onProgress(`Step ${msg.data.value}/${msg.data.max}`);
        };
      } catch {}
      try {
        onProgress('Loading the image model…');
        const res = await fetch(`${base}/prompt`, {
          method: 'POST',
          signal,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ prompt: txt2imgWorkflow(req, Math.floor(Math.random() * 2 ** 31), !!cfg.keepImages), client_id: clientId }),
        });
        if (!res.ok) {
          const body = await res.text();
          throw new ProviderError(`ComfyUI refused the job: ${body.slice(0, 400)}`, res.status);
        }
        const { prompt_id } = (await res.json()) as { prompt_id: string };
        const stop = () => fetch(`${base}/interrupt`, { method: 'POST', signal: AbortSignal.timeout(10_000) }).catch(() => {});
        signal.addEventListener('abort', stop, { once: true });
        const t0 = Date.now();
        while (Date.now() - t0 < 15 * 60_000) {
          if (signal.aborted) throw new Error('Cancelled');
          await new Promise((r) => setTimeout(r, 1000));
          const h = (await (await fetch(`${base}/history/${prompt_id}`, { signal })).json()) as Record<
            string,
            { status?: { status_str?: string; messages?: [string, { exception_message?: string }][] }; outputs?: Record<string, { images?: { filename: string; subfolder: string; type: string }[] }> }
          >;
          const job = h[prompt_id];
          if (!job) continue;
          if (job.status?.status_str === 'error') {
            const why = job.status.messages?.find((m) => m[0] === 'execution_error')?.[1].exception_message ?? 'unknown error';
            throw new ProviderError(`ComfyUI failed: ${why.trim()}`);
          }
          const images = Object.values(job.outputs ?? {}).flatMap((o) => o.images ?? []);
          if (!images.length) continue;
          return Promise.all(
            images.map(async (img) => {
              const q = new URLSearchParams({ filename: img.filename, subfolder: img.subfolder, type: img.type });
              const r = await fetch(`${base}/view?${q}`, { signal });
              await checkResponse(r, 'ComfyUI image download');
              return { data: Buffer.from(await r.arrayBuffer()), ext: img.filename.split('.').pop() || 'png' };
            }),
          );
        }
        throw new ProviderError('ComfyUI took longer than 15 minutes');
      } finally {
        ws?.close();
      }
    },
  };
}
