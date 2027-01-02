// Pictures for the chat agent on the owner's ComfyUI: a checkpoint (SDXL / Illustrious / Pony…) with LoRAs, or a FLUX.2
// diffusion model (unet + text encoder + VAE) — each with the workflow of its family. With a reference picture (the one
// the user sent) FLUX.2 Klein keeps that character and changes only what the prompt asks (pose, place, …).
// One job per prompt, each with its own seed, under the GPU host lock like every other local GPU job.
import { comfyOutOfMemory, makeRoomForComfy } from '../services/comfyRoom.js';
import { talkActive } from '../services/gpuPriority.js';
import { randomInt } from 'node:crypto';
import type { ChatModelSettings } from '@hivemind/shared';
import { db } from '../db/index.js';
import { hostQueue, withHostLock } from '../engine/run.js';
import type { User } from '../api/auth.js';
import { gpuFreerFor, resolverFor } from '../api/providers.js';
import { writeUnique } from '../services/files.js';
import { allowedFor } from '../services/access.js';
import { txt2imgWorkflow } from '../providers/comfyui.js';
import { familyOf, matchLoras, type LoraEntry } from './picturePlan.js';
import { comfyClient } from '../services/usageLog.js';
/** R188b: room a picture job asks for on ComfyUI's card (an SDXL / FLUX.2 Klein render). */
const PICTURE_ROOM = 8 * 1024 ** 3;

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

export const baseUrlOf = (providerId: string): string => {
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

/**
 * A picture style the agent picked itself: a checkpoint (SDXL, Illustrious, Pony…) with LoRAs chained after it,
 * instead of the default Klein model. Pictures are then drawn from text only (no reference picture).
 */
export interface PictureStyle {
  /** A checkpoint name, or (arch 'flux2') a diffusion model in models/diffusion_models. */
  model: string;
  /** Which workflow draws it: an SDXL/SD checkpoint graph (default) or the FLUX.2 unet + text encoder + VAE graph. */
  arch?: 'checkpoint' | 'flux2';
  /** FLUX.2 only: its text encoder and VAE files. */
  clip?: string;
  vae?: string;
  loras?: { name: string; strength?: number }[];
  negative?: string;
  width?: number;
  height?: number;
  steps?: number;
  cfg?: number;
}

/**
 * R143: the size the user asked for in their words: "512x512", "512 by 512", "1024×768", or "square". undefined: none.
 * (The user asked for 512x512 and got 1216x832: a size only reached ComfyUI when the planner also named a model.)
 */
export function askedSize(text: string | undefined): { width: number; height: number } | undefined {
  const t = text ?? '';
  const m = t.match(/\b(\d{2,4})\s*(?:x|×|\*|by|bij)\s*(\d{2,4})\b/i);
  if (m) {
    const [w, h] = [Number(m[1]), Number(m[2])];
    if (w >= 16 && h >= 16 && w <= 8192 && h <= 8192) return { width: w, height: h };
  }
  return /\bsquare\b|\bvierkant/i.test(t) ? { width: 1024, height: 1024 } : undefined;
}

/**
 * R143: the size to render at for an asked size: the asked SHAPE, at the size the model draws well. SDXL-type models
 * draw badly under ~1 megapixel, so "512x512" is 1024x1024 there (SD 1.5: 512x512 as asked). Multiples of 64.
 */
export function sizeFor(asked: { width: number; height: number }, sd15 = false): { width: number; height: number } {
  const area = sd15 ? 512 * 512 : 1024 * 1024;
  const r = asked.width / asked.height;
  const at64 = (x: number) => Math.max(256, Math.min(2048, Math.round(x / 64) * 64));
  const have = asked.width * asked.height;
  // Big enough already (and not huge): kept as asked.
  if (have >= area * 0.75 && have <= area * 2.5) return { width: at64(asked.width), height: at64(asked.height) };
  return { width: at64(Math.sqrt(area * r)), height: at64(Math.sqrt(area / r)) };
}

async function optionsOf(base: string, node: string, input: string, signal?: AbortSignal): Promise<string[]> {
  const info = await json<Record<string, { input?: { required?: Record<string, unknown[]> } }>>(await fetch(`${base}/object_info/${node}`, { signal: signal ?? AbortSignal.timeout(20_000) }), 'object_info');
  return (info[node]?.input?.required?.[input]?.[0] ?? []) as string[];
}

export interface ImageModels {
  checkpoints: string[];
  loras: string[];
  /** Diffusion models (UNETLoader), text encoders and VAEs: for FLUX-style models that are not one checkpoint file. */
  unets?: string[];
  clips?: string[];
  vaes?: string[];
}

/** The checkpoints, diffusion models and LoRAs on the owner's ComfyUI that this user may use (from object_info). */
export async function listImageModels(user: User, providerId: string): Promise<ImageModels> {
  const base = baseUrlOf(providerId);
  const access = allowedFor(user);
  const soft = (p: Promise<string[]>) => p.catch(() => [] as string[]);
  const [checkpoints, loras, unets, clips, vaes] = await Promise.all([
    optionsOf(base, 'CheckpointLoaderSimple', 'ckpt_name'),
    optionsOf(base, 'LoraLoader', 'lora_name'),
    soft(optionsOf(base, 'UNETLoader', 'unet_name')),
    soft(optionsOf(base, 'CLIPLoader', 'clip_name')),
    soft(optionsOf(base, 'VAELoader', 'vae_name')),
  ]);
  return {
    checkpoints: access.everything ? checkpoints : checkpoints.filter((c) => access.model(providerId, c)),
    loras: access.everything ? loras : loras.filter((l) => access.lora(providerId, l)),
    unets: access.everything ? unets : unets.filter((c) => access.model(providerId, c)),
    clips,
    vaes,
  };
}

/** A LoRA name as the model wrote it → the exact name on ComfyUI (the folder may be left out, case may differ). */
export function exactLora(name: string, loras: string[]): string | undefined {
  if (loras.includes(name)) return name;
  const base = (n: string) => n.split(/[\\/]/).pop()!.toLowerCase().replace(/\.safetensors$/, '');
  const want = base(name);
  return loras.find((l) => base(l) === want) ?? loras.find((l) => l.toLowerCase().includes(want) && want.length >= 5);
}

/** A LoRA's stored training info: base model hints and its most used training tags. */
interface LoraMeta {
  hints: string[];
  tags: string[];
}
const metaCache = new Map<string, LoraMeta>();

async function loraMeta(providerId: string, name: string): Promise<LoraMeta> {
  const key = `${providerId}|${name}`;
  const hit = metaCache.get(key);
  if (hit) return hit;
  const res = await fetch(`${baseUrlOf(providerId)}/view_metadata/loras?${new URLSearchParams({ filename: name })}`, { signal: AbortSignal.timeout(20_000) }).catch(() => undefined);
  const meta = res?.ok ? ((await res.json().catch(() => ({}))) as Record<string, string>) : {};
  const counts = new Map<string, number>();
  try {
    for (const tags of Object.values(JSON.parse(meta.ss_tag_frequency || '{}') as Record<string, Record<string, number>>))
      for (const [t, n] of Object.entries(tags)) counts.set(t.trim(), (counts.get(t.trim()) ?? 0) + n);
  } catch {
    /* no tag list */
  }
  const out = {
    hints: [meta.ss_sd_model_name, meta.ss_base_model_version, meta['modelspec.architecture']].filter((x): x is string => typeof x === 'string' && !!x),
    tags: [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 25).map(([t]) => t),
  };
  if (res?.ok) metaCache.set(key, out);
  return out;
}

/**
 * Every LoRA with its base family and trigger words: the family from the file name (folders included), else from its
 * metadata (fetched only for LoRAs the name says nothing about, or that a request names — then cached).
 */
export async function loraEntries(user: User, providerId: string, request = ''): Promise<Omit<ImageModels, 'loras'> & { loras: LoraEntry[] }> {
  const { checkpoints, loras, unets, clips, vaes } = await listImageModels(user, providerId);
  const named = new Set(matchLoras(request, loras.map((name) => ({ name, family: 'other' as const, triggers: [] }))).map((m) => m.lora.name));
  const entries: LoraEntry[] = [];
  // Eight at a time: the first call reads the headers of many files on ComfyUI, later calls use the cache.
  for (let i = 0; i < loras.length; i += 8)
    entries.push(
      ...(await Promise.all(
        loras.slice(i, i + 8).map(async (name) => {
          const fromName = familyOf(name);
          const need = named.has(name) || (fromName === 'other' && metaCache.size < 400);
          const meta = need ? await loraMeta(providerId, name) : metaCache.get(`${providerId}|${name}`);
          return { name, family: fromName !== 'other' ? fromName : familyOf(...(meta?.hints ?? [])), triggers: meta?.tags.slice(0, 8) ?? [] };
        }),
      )),
    );
  return { checkpoints, unets, clips, vaes, loras: entries };
}

/** What a LoRA was trained on (base model) and its most used training tags: the trigger words to put in the prompt. */
export async function loraInfo(user: User, providerId: string, asked: string): Promise<string> {
  const { loras } = await listImageModels(user, providerId);
  const name = exactLora(asked, loras);
  if (!name) throw new Error(`There is no LoRA "${asked}" — use list_image_models to find the exact name`);
  const meta = await loraMeta(providerId, name);
  const family = familyOf(name, ...meta.hints);
  return `${name}
Base model: ${meta.hints[0] ?? 'unknown'} (family: ${family} — use a ${family} checkpoint)
${meta.tags.length ? `Most used training tags (use the fitting ones as trigger words): ${meta.tags.join(', ')}` : 'No training tags stored: use the character or style name as the trigger word.'}`;
}

/** ComfyUI lets go of the GPU (after a picture job that kept its checkpoint loaded between pictures). */
export async function freeComfy(providerId: string): Promise<void> {
  await fetch(`${baseUrlOf(providerId)}/free`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ unload_models: true, free_memory: true }), signal: AbortSignal.timeout(20_000) }).catch(() => {});
}

/** How many jobs ComfyUI runs or has waiting (anyone's): undefined when it cannot be asked. */
export async function comfyQueue(providerId: string): Promise<number | undefined> {
  const res = await fetch(`${baseUrlOf(providerId)}/queue`, { signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
  if (!res?.ok) return undefined;
  const q = (await res.json().catch(() => ({}))) as { queue_running?: unknown[]; queue_pending?: unknown[] };
  return (q.queue_running?.length ?? 0) + (q.queue_pending?.length ?? 0);
}

/** R87: what ComfyUI is busy with, from its /queue answer, and where our job (by prompt id or our client id) stands. */
export interface QueueWhy {
  running: number;
  pending: number;
  /** Jobs (running or waiting) that are not from HiveMind. */
  foreign: number;
  /** A job that is not ours makes a video. */
  video: boolean;
  /** Our job's place: 0 = running, n = n-th waiting; undefined = not in the queue. */
  ours?: number;
  /** One line for the user: "ComfyUI is busy with another job — a video, not from HiveMind; ours is #2 in the queue". */
  line: string;
}

const HIVEMIND_CLIENT = /^hivemind/i;
const VIDEO_NODE = /video|vhs_|wan|hunyuan|ltxv|minimax|mochi|cogvideo|animatediff|svd/i;

/** R87: read ComfyUI's /queue answer (each entry: [number, prompt_id, graph, extra_data {client_id}, outputs]). */
export function queueWhy(q: { queue_running?: unknown[]; queue_pending?: unknown[] }, promptId?: string): QueueWhy {
  const entry = (e: unknown) => {
    const a = Array.isArray(e) ? e : [];
    const graph = (a[2] && typeof a[2] === 'object' ? a[2] : {}) as Record<string, { class_type?: string }>;
    const client = String((a[3] as { client_id?: unknown } | undefined)?.client_id ?? '');
    return { id: String(a[1] ?? ''), number: typeof a[0] === 'number' ? a[0] : 0, ours: (!!promptId && a[1] === promptId) || false, hive: HIVEMIND_CLIENT.test(client), video: Object.values(graph).some((n) => VIDEO_NODE.test(String(n?.class_type ?? ''))) };
  };
  const running = (q.queue_running ?? []).map(entry);
  const pending = (q.queue_pending ?? []).map(entry).sort((x, y) => x.number - y.number);
  const all = [...running, ...pending];
  const others = all.filter((e) => !e.hive);
  const video = others.some((e) => e.video);
  const idx = pending.findIndex((e) => e.ours);
  const ours = running.some((e) => e.ours) ? 0 : idx >= 0 ? idx + 1 : undefined;
  const busy = running.filter((e) => !e.ours);
  const what = !busy.length
    ? 'ComfyUI is free'
    : busy.some((e) => !e.hive)
      ? `ComfyUI is busy with another job — ${busy.some((e) => !e.hive && e.video) ? 'a video' : 'a picture or other work'}, not from HiveMind`
      : 'ComfyUI is busy with another HiveMind picture job';
  const place = ours === 0 ? 'ours is running now' : ours ? `ours is #${ours} in the queue` : pending.length ? `${pending.length} job${pending.length > 1 ? 's' : ''} waiting` : '';
  return { running: running.length, pending: pending.length, foreign: others.length, video, ...(ours !== undefined && { ours }), line: [what, place].filter(Boolean).join('; ') };
}

/** R87: ComfyUI's queue with the reason, or undefined when it cannot be asked. */
export async function comfyQueueWhy(providerId: string, promptId?: string): Promise<QueueWhy | undefined> {
  const res = await fetch(`${baseUrlOf(providerId)}/queue`, { signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
  if (!res?.ok) return undefined;
  return queueWhy((await res.json().catch(() => ({}))) as { queue_running?: unknown[]; queue_pending?: unknown[] }, promptId);
}

export interface MadeImage {
  path: string;
  name: string;
  prompt: string;
  /** The seed it was drawn with (R33: stored in its recipe). */
  seed?: number;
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
  style?: PictureStyle;
  hidden: boolean;
  /** Keep the checkpoint in ComfyUI after this call (more single pictures follow; freeComfy at the end). */
  keepLoaded?: boolean;
  /** The picture checker fits on the GPU next to ComfyUI and checks while this renders: leave it loaded. */
  shareGpu?: boolean;
  /** Where the pictures go (default: the chat's folder). */
  dir?: string;
  /** Its place in the queue for the GPU (1 first, 200 last). */
  priority?: number;
  /** The number of the first picture's file name (picture-<n>.png). */
  firstNumber?: number;
  signal: AbortSignal;
  onStatus: (text: string) => void;
  onImage: (img: MadeImage) => void;
}): Promise<MadeImage[]> {
  const base = baseUrlOf(o.settings.providerId);
  const provider = await resolverFor(o.user)(o.settings.providerId);
  const made: MadeImage[] = [];
  // The phases nobody saw: the wait for the GPU lock (and on whom), freeing the GPU, ComfyUI's queue, the render, the download.
  const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
  const lockAsked = Date.now();
  const holder = hostQueue(provider.hostKey).holder?.label;
  // R87: never a silent wait — while the GPU lock is held by something else, say who holds it and for how long.
  const lockTick = setInterval(() => {
    const h = hostQueue(provider.hostKey).holder?.label ?? holder;
    o.onStatus(`⏳ Waiting for the GPU — ${h ?? 'another job'} is using it (waited ${Math.round((Date.now() - lockAsked) / 1000)} s)`);
  }, 5000);
  await withHostLock(
    provider.hostKey,
    async () => {
      clearInterval(lockTick);
      const lockMs = Date.now() - lockAsked;
      if (lockMs >= 1000) o.onStatus(`⏱ waited ${secs(lockMs)} for the GPU lock${holder ? ` (held by ${holder})` : ''}`);
      // R188b: room on ComfyUI's own card first (idle models, models that fit on the other card); while somebody talks,
      // the chat models are not all unloaded for pictures (background work never pushes out a conversation).
      const room = () => makeRoomForComfy(o.user.id, PICTURE_ROOM, 'background', { comfyProviderId: o.settings.providerId, job: 'the pictures', signal: o.signal }).catch(() => [] as string[]);
      for (const n of await room()) o.onStatus(n);
      if (!o.shareGpu && !talkActive()) {
        const f0 = Date.now();
        await gpuFreerFor(o.user)(provider.hostKey, o.settings.providerId).catch(() => {});
        if (Date.now() - f0 >= 500) o.onStatus(`⏱ freed the GPU for ComfyUI (unloaded the chat models) in ${secs(Date.now() - f0)}`);
      }
      if (o.style?.arch === 'flux2') {
        const { unets } = await listImageModels(o.user, o.settings.providerId);
        if (unets?.length && !unets.includes(o.style.model)) throw new Error(`There is no diffusion model "${o.style.model}" on ComfyUI`);
      } else if (o.style) {
        const { checkpoints, loras } = await listImageModels(o.user, o.settings.providerId);
        if (!checkpoints.includes(o.style.model)) throw new Error(`There is no checkpoint "${o.style.model}" on ComfyUI — use list_image_models to find the exact name`);
        // A LoRA named without its folder (or another case) is the one ComfyUI has.
        let fixed = (o.style.loras ?? []).map((l) => ({ ...l, name: exactLora(l.name, loras) ?? l.name }));
        // A checkpoint written into the LoRA list by a small model ("duchaitenPonyReal_v20" as a LoRA): it is the
        // checkpoint it wanted — use it as the checkpoint instead of failing the whole picture.
        const asCheckpoint = fixed.filter((l) => !loras.includes(l.name)).map((l) => ({ l, ck: exactLora(l.name, checkpoints) })).find((x) => x.ck);
        if (asCheckpoint?.ck) {
          o.onStatus(`"${asCheckpoint.l.name.split(/[\\/]/).pop()}" is a checkpoint, not a LoRA — using it as the checkpoint`);
          o = { ...o, style: { ...o.style, model: asCheckpoint.ck } };
          fixed = fixed.filter((l) => l !== asCheckpoint.l);
        }
        for (const l of fixed) if (!loras.includes(l.name)) throw new Error(`There is no LoRA "${l.name}" on ComfyUI — use list_image_models to find the exact name`);
        o = { ...o, style: { ...o.style!, loras: fixed } };
      } else await checkFiles(base, o.settings, o.signal);
      let reference: string | undefined;
      const flux = !o.style || o.style.arch === 'flux2';
      if (o.reference && flux) {
        const fd = new FormData();
        fd.append('image', new Blob([new Uint8Array(o.reference.data)], { type: `image/${o.reference.ext === 'jpg' ? 'jpeg' : o.reference.ext}` }), `hivemind-chat-${o.chatId}.${o.reference.ext}`);
        fd.append('overwrite', 'true');
        reference = (await json<{ name: string }>(await fetch(`${base}/upload/image`, { method: 'POST', body: fd, signal: o.signal }), 'upload')).name;
      }
      // The pictures still waiting in ComfyUI's queue (removed when this job fails or is stopped).
      const pending = new Set<string>();
      const jobs: { id: string; i: number; submitted: number; seed: number; graph: unknown }[] = [];
      const submit = async (graph: unknown) => {
        const queued = await json<{ prompt_id?: string; error?: unknown; node_errors?: unknown }>(
          await fetch(`${base}/prompt`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: graph, client_id: comfyClient('hivemind-chat') }), signal: o.signal }),
          'prompt',
        );
        if (!queued.prompt_id) throw new Error(`ComfyUI refused the picture job: ${JSON.stringify(queued.node_errors ?? queued.error).slice(0, 300)}`);
        pending.add(queued.prompt_id);
        return queued.prompt_id;
      };
      try {
        // R25: every picture goes into ComfyUI's queue first, so ComfyUI renders them back to back on the loaded model
        // (before, each one waited for the one before: "Making picture 1 of 1" ×5, 28 s each, on the Gengar site).
        for (let i = 0; i < o.prompts.length; i++) {
          if (o.signal.aborted) throw new Error('Stopped');
          const st = o.style;
          const seed = randomInt(1, 2 ** 31);
          const graph = st && st.arch !== 'flux2'
            ? txt2imgWorkflow(
                { model: st.model, prompt: o.prompts[i], ...(st.negative && { negative: st.negative }), width: st.width ?? 1216, height: st.height ?? 832, steps: st.steps, cfg: st.cfg, loras: st.loras },
                seed,
              )
            : kleinGraph(
                st ? { ...o.settings, unet: st.model, clip: st.clip ?? o.settings.clip, vae: st.vae ?? o.settings.vae, ...(st.steps && { steps: st.steps }), width: st.width ?? o.settings.width, height: st.height ?? o.settings.height } : o.settings,
                o.prompts[i],
                seed,
                reference,
              );
          jobs.push({ id: await submit(graph), i, submitted: Date.now(), seed, graph });
        }
        o.onStatus(`Queued ${jobs.length} picture${jobs.length > 1 ? 's' : ''} in ComfyUI — rendering them one after another`);
        for (const job of jobs) {
          const { i } = job;
          o.onStatus(`Making picture ${i + 1} of ${o.prompts.length}…`);
          const started = job.submitted;
          let times: { start?: number; end?: number } = {};
          let files: { filename: string; subfolder: string; type: string }[] = [];
          let polls = 0;
          let tries = 1;
          for (;;) {
            if (o.signal.aborted) {
              await fetch(`${base}/interrupt`, { method: 'POST' }).catch(() => {});
              throw new Error('Stopped');
            }
            if (Date.now() - started > 15 * 60_000) throw new Error('ComfyUI took longer than 15 minutes for one picture');
            await new Promise((r) => setTimeout(r, 1500));
            const hist = await json<Record<string, { status?: { status_str?: string; messages?: unknown[] }; outputs?: Record<string, { images?: typeof files }> }>>(
              await fetch(`${base}/history/${job.id}`, { signal: o.signal }),
              'history',
            );
            const h = hist[job.id];
            if (!h) {
              // R87: still waiting in ComfyUI's queue: say why (another job, a video not from HiveMind) and our place.
              if (++polls % 3 === 0) {
                const why = await comfyQueueWhy(o.settings.providerId, job.id).catch(() => undefined);
                if (why && why.ours !== 0) o.onStatus(`⏳ Picture ${i + 1} waits: ${why.line} (waited ${Math.round((Date.now() - started) / 1000)} s)`);
              }
              continue;
            }
            if (h.status?.status_str === 'error') {
              const why = comfyError(h.status.messages);
              // R338: no room on the card: make room and the same picture again, in place of failing.
              if (!comfyOutOfMemory(why) || tries >= 4) throw new Error(`ComfyUI failed on picture ${i + 1}: ${why}`);
              pending.delete(job.id);
              o.onStatus(`The graphics card was full: picture ${i + 1} is tried again`);
              await new Promise((r) => setTimeout(r, 5000 * tries++));
              for (const n of await room()) o.onStatus(n);
              if (!o.shareGpu && !talkActive()) await gpuFreerFor(o.user)(provider.hostKey, o.settings.providerId).catch(() => {});
              job.id = await submit(job.graph);
              continue;
            }
            files = Object.values(h.outputs ?? {}).flatMap((x) => x.images ?? []);
            if (files.length) {
              times = comfyTimes(h.status?.messages);
              break;
            }
          }
          pending.delete(job.id);
          const f = files[0];
          const d0 = Date.now();
          const data = Buffer.from(await (await fetch(`${base}/view?${new URLSearchParams({ filename: f.filename, subfolder: f.subfolder, type: f.type })}`, { signal: o.signal })).arrayBuffer());
          const total = d0 - started;
          const render = times.start && times.end ? times.end - times.start : undefined;
          o.onStatus(`⏱ picture ${i + 1}: ${render !== undefined ? `queue + model load ${secs(Math.max(0, total - render))} · render ${secs(render)}` : `ComfyUI ${secs(total)}`} · download ${secs(Date.now() - d0)}`);
          const name = `picture-${(o.firstNumber ?? 1) + i}.png`;
          const path = writeUnique(`${o.dir ?? `chats/${o.chatId}`}/${name}`, data, o.user.id, { hidden: o.hidden });
          const img = { path, name, prompt: o.prompts[i], seed: job.seed };
          made.push(img);
          o.onImage(img);
        }
      } catch (e) {
        // Stopped or failed: the pictures still waiting in ComfyUI's queue are removed, not rendered for nothing.
        if (pending.size) await fetch(`${base}/queue`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ delete: [...pending] }) }).catch(() => {});
        throw e;
      }
      // Done: ComfyUI lets go of the GPU, so the chat model (and the picture checker) load fully on it again.
      const free0 = Date.now();
      if (!o.keepLoaded) await fetch(`${base}/free`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ unload_models: true, free_memory: true }) }).catch(() => {});
      if (!o.keepLoaded) o.onStatus(`⏱ ComfyUI let go of the GPU (${secs(Date.now() - free0)})`);
    },
    { signal: o.signal, label: 'Chat pictures', model: 'comfyui', ...(o.priority && { priority: o.priority }) },
  ).finally(() => clearInterval(lockTick));
  return made;
}

/**
 * R139: the real reason from ComfyUI's history messages. The last 400 characters of the raw JSON were the negative
 * prompt ("nude, naked, sexual…"), so the agent took a crashed GPU for a content filter (2026-12-21).
 */
export function comfyError(messages: unknown): string {
  const list = Array.isArray(messages) ? messages : [];
  const err = list.find((m) => Array.isArray(m) && m[0] === 'execution_error')?.[1] as { exception_message?: string; exception_type?: string; node_type?: string } | undefined;
  const why = String(err?.exception_message ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
  if (!why && !err?.exception_type) return 'ComfyUI gave no reason (see its log)';
  const gpu = /cuda|out of memory|fault failed|device|gpu/i.test(`${why} ${err?.exception_type ?? ''}`) ? ' — a graphics card problem, not the prompt and not a content filter' : '';
  return `${why || err?.exception_type}${err?.node_type ? ` (in ${err.node_type})` : ''}${gpu}`;
}

/** When ComfyUI started and ended a job, from its history messages ([["execution_start", {timestamp}], …]). */
export function comfyTimes(messages: unknown): { start?: number; end?: number } {
  const out: { start?: number; end?: number } = {};
  if (!Array.isArray(messages)) return out;
  for (const m of messages) {
    if (!Array.isArray(m) || typeof m[1]?.timestamp !== 'number') continue;
    if (m[0] === 'execution_start') out.start = m[1].timestamp;
    if (m[0] === 'execution_success' || m[0] === 'execution_error') out.end = m[1].timestamp;
  }
  return out;
}
