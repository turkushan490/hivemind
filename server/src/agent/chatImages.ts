// Pictures for the chat agent: FLUX.2 Klein on the owner's ComfyUI. With a reference picture (the one the user sent)
// Klein keeps that character and changes only what the prompt asks (pose, place, …); without one it draws from text.
// One job per prompt, each with its own seed, under the GPU host lock like every other local GPU job.
import { randomInt } from 'node:crypto';
import type { ChatModelSettings } from '@hivemind/shared';
import { db } from '../db/index.js';
import { withHostLock } from '../engine/run.js';
import type { User } from '../api/auth.js';
import { gpuFreerFor, resolverFor } from '../api/providers.js';
import { writeUnique } from '../services/files.js';

export type ImageSettings = ChatModelSettings['images'];

/** A ComfyUI node link: ["<node id>", output index]. */
type Link = [string, number];
type Graph = Record<string, { class_type: string; inputs: Record<string, unknown> }>;

/** The API graph for one Klein picture; `reference` = the uploaded file name in ComfyUI's input folder. */
export function kleinGraph(s: ImageSettings, prompt: string, seed: number, reference?: string): Graph {
  const L = (id: string, i = 0): Link => [id, i];
  const g: Graph = {
    unet: { class_type: 'UNETLoader', inputs: { unet_name: s.unet, weight_dtype: 'default' } },
    clip: { class_type: 'CLIPLoader', inputs: { clip_name: s.clip, type: 'flux2' } },
    vae: { class_type: 'VAELoader', inputs: { vae_name: s.vae } },
    text: { class_type: 'CLIPTextEncode', inputs: { clip: L('clip'), text: prompt } },
    neg: { class_type: 'ConditioningZeroOut', inputs: { conditioning: L('text') } },
    latent: { class_type: 'EmptyFlux2LatentImage', inputs: { width: s.width, height: s.height, batch_size: 1 } },
    sched: { class_type: 'Flux2Scheduler', inputs: { steps: s.steps, width: s.width, height: s.height } },
    noise: { class_type: 'RandomNoise', inputs: { noise_seed: seed } },
    sampler: { class_type: 'KSamplerSelect', inputs: { sampler_name: 'euler' } },
    guide: { class_type: 'CFGGuider', inputs: { model: L('unet'), positive: L(reference ? 'ref' : 'text'), negative: L('neg'), cfg: 1 } },
    run: { class_type: 'SamplerCustomAdvanced', inputs: { noise: L('noise'), guider: L('guide'), sampler: L('sampler'), sigmas: L('sched'), latent_image: L('latent') } },
    decode: { class_type: 'VAEDecode', inputs: { samples: L('run'), vae: L('vae') } },
    out: { class_type: 'PreviewImage', inputs: { images: L('decode') } },
  };
  if (reference) {
    g.load = { class_type: 'LoadImage', inputs: { image: reference } };
    g.scale = { class_type: 'ImageScaleToTotalPixels', inputs: { image: L('load'), upscale_method: 'lanczos', megapixels: 1, resolution_steps: 1 } };
    g.encode = { class_type: 'VAEEncode', inputs: { pixels: L('scale'), vae: L('vae') } };
    g.ref = { class_type: 'ReferenceLatent', inputs: { conditioning: L('text'), latent: L('encode') } };
  }
  return g;
}

const baseUrlOf = (providerId: string): string => {
  const row = db.prepare("SELECT base_url, enabled FROM providers WHERE id = ? AND kind = 'comfyui'").get(providerId) as { base_url: string; enabled: number } | undefined;
  if (!row) throw new Error(`No ComfyUI provider "${providerId}" — add ComfyUI in Settings → Providers, or pick it in Settings → Chat → Pictures`);
  if (!row.enabled) throw new Error('The ComfyUI provider is turned off (Settings → Providers)');
  return row.base_url.replace(/\/+$/, '');
};

async function json<T>(res: Response, what: string): Promise<T> {
  if (!res.ok) throw new Error(`ComfyUI ${what}: HTTP ${res.status} ${(await res.text().catch(() => '')).slice(0, 300)}`);
  return (await res.json()) as T;
}

/** Checks the Klein files are there, so a missing file is one clear message instead of a ComfyUI stack trace. */
async function checkFiles(base: string, s: ImageSettings, signal: AbortSignal) {
  const info = await json<Record<string, { input?: { required?: Record<string, unknown[]> } }>>(await fetch(`${base}/object_info/UNETLoader`, { signal }), 'object_info');
  const list = (info.UNETLoader?.input?.required?.unet_name?.[0] ?? []) as string[];
  if (list.length && !list.includes(s.unet)) throw new Error(`ComfyUI has no "${s.unet}" in models/diffusion_models — download FLUX.2 Klein or pick another file in Settings → Chat → Pictures`);
}

export interface MadeImage {
  path: string;
  name: string;
  prompt: string;
}

/**
 * Makes one picture per prompt. `reference` is the user's picture (kept character). Each finished picture is saved in
 * the files folder (hidden for an unlocked chat) and reported through onImage right away.
 */
export async function makeImages(o: {
  user: User;
  chatId: string;
  settings: ImageSettings;
  prompts: string[];
  reference?: { data: Buffer; ext: string };
  hidden: boolean;
  signal: AbortSignal;
  onStatus: (text: string) => void;
  onImage: (img: MadeImage) => void;
}): Promise<MadeImage[]> {
  const base = baseUrlOf(o.settings.providerId);
  const provider = await resolverFor(o.user)(o.settings.providerId);
  const made: MadeImage[] = [];
  await withHostLock(
    provider.hostKey,
    async () => {
      await gpuFreerFor(o.user)(provider.hostKey, o.settings.providerId).catch(() => {});
      await checkFiles(base, o.settings, o.signal);
      let reference: string | undefined;
      if (o.reference) {
        const fd = new FormData();
        fd.append('image', new Blob([new Uint8Array(o.reference.data)], { type: `image/${o.reference.ext === 'jpg' ? 'jpeg' : o.reference.ext}` }), `hivemind-chat-${o.chatId}.${o.reference.ext}`);
        fd.append('overwrite', 'true');
        reference = (await json<{ name: string }>(await fetch(`${base}/upload/image`, { method: 'POST', body: fd, signal: o.signal }), 'upload')).name;
      }
      for (let i = 0; i < o.prompts.length; i++) {
        if (o.signal.aborted) throw new Error('Stopped');
        o.onStatus(`Making picture ${i + 1} of ${o.prompts.length}…`);
        const graph = kleinGraph(o.settings, o.prompts[i], randomInt(1, 2 ** 31), reference);
        const queued = await json<{ prompt_id?: string; error?: unknown; node_errors?: unknown }>(
          await fetch(`${base}/prompt`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: graph, client_id: 'hivemind-chat' }), signal: o.signal }),
          'prompt',
        );
        if (!queued.prompt_id) throw new Error(`ComfyUI refused the picture job: ${JSON.stringify(queued.node_errors ?? queued.error).slice(0, 300)}`);
        const started = Date.now();
        let files: { filename: string; subfolder: string; type: string }[] = [];
        for (;;) {
          if (o.signal.aborted) {
            await fetch(`${base}/interrupt`, { method: 'POST' }).catch(() => {});
            throw new Error('Stopped');
          }
          if (Date.now() - started > 15 * 60_000) throw new Error('ComfyUI took longer than 15 minutes for one picture');
          await new Promise((r) => setTimeout(r, 1500));
          const hist = await json<Record<string, { status?: { status_str?: string; messages?: unknown[] }; outputs?: Record<string, { images?: typeof files }> }>>(
            await fetch(`${base}/history/${queued.prompt_id}`, { signal: o.signal }),
            'history',
          );
          const h = hist[queued.prompt_id];
          if (!h) continue;
          if (h.status?.status_str === 'error') throw new Error(`ComfyUI failed on picture ${i + 1}: ${JSON.stringify(h.status.messages ?? '').slice(-400)}`);
          files = Object.values(h.outputs ?? {}).flatMap((x) => x.images ?? []);
          if (files.length) break;
        }
        const f = files[0];
        const data = Buffer.from(await (await fetch(`${base}/view?${new URLSearchParams({ filename: f.filename, subfolder: f.subfolder, type: f.type })}`, { signal: o.signal })).arrayBuffer());
        const name = `picture-${i + 1}.png`;
        const path = writeUnique(`chats/${o.chatId}/${name}`, data, o.user.id, { hidden: o.hidden });
        const img = { path, name, prompt: o.prompts[i] };
        made.push(img);
        o.onImage(img);
      }
    },
    { signal: o.signal, label: 'Chat pictures' },
  );
  return made;
}
