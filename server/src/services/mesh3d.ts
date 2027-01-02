// R186: a picture becomes a real textured 3D mesh on the owner's ComfyUI (TRELLIS.2 for one picture, Pixal3D for
// several views of the same thing). ComfyUI is reached only as the configured ComfyUI provider. The nodes and the
// model files are read from its /object_info at run time (matched by file name in any subfolder, never a fixed path):
// when one is missing the route is simply not offered. A run holds the same GPU host lock as pictures, can be stopped,
// says how far it is, has a time limit and a size limit, and fetches the GLB plus a few rendered views over the API.
import { randomInt } from 'node:crypto';
import { CHAT_FILE_MAX } from '@hivemind/shared';
import { comfyClient } from './usageLog.js';

export type Mesh3dQuality = 'draft' | 'good';
type Link = [string, number];
export type Graph = Record<string, { class_type: string; inputs: Record<string, unknown> }>;
/** ComfyUI's /object_info answer (only what is read here). */
export type ObjectInfo = Record<string, { input?: { required?: Record<string, unknown[]>; optional?: Record<string, unknown[]> } } | undefined>;

/** The model files a run needs, as ComfyUI names them (with their subfolder). */
export interface Mesh3dFiles {
  unet: string;
  clip: string;
  shapeVae: string;
  textureVae: string;
  bg: string;
  /** Pixal3D multi-view weights (several views of one thing). */
  pixal?: string;
}

export interface Mesh3dSupport {
  ok: boolean;
  files?: Mesh3dFiles;
  /** Several views (Pixal3D) can be used too. */
  multi: boolean;
  /** What is missing, in plain words (nodes or files). */
  missing: string[];
}

/** The nodes one TRELLIS.2 run uses (all must be on the ComfyUI). */
export const TRELLIS_NODES = [
  'LoadImage', 'LoadBackgroundRemovalModel', 'RemoveBackground', 'ImageCropToMask', 'CLIPVisionLoader', 'Trellis2Conditioning', 'UNETLoader', 'CFGOverride', 'RescaleCFG',
  'ModelSamplingSD3', 'KSampler', 'EmptyTrellis2LatentStructure', 'VAELoader', 'VaeDecodeStructureTrellis2', 'Trellis2ShapeStage', 'Trellis2UpsampleStage', 'VaeDecodeShapeTrellis',
  'Trellis2TextureStage', 'VaeDecodeTextureTrellis', 'RemeshMesh', 'DecimateMesh', 'MeshSmoothNormals', 'UnwrapMesh', 'BakeTextureFromVoxel', 'ApplyTextureToMesh', 'SaveGLB',
  'RenderMesh', 'RotateMesh', 'PreviewImage',
] as const;

/** The choices of a COMBO input: old style [[...]] or new style ["COMBO", {options: [...]}]. */
export function optionsOf(info: ObjectInfo, cls: string, input: string): string[] {
  const spec = info[cls]?.input?.required?.[input] ?? info[cls]?.input?.optional?.[input];
  if (!Array.isArray(spec)) return [];
  const raw = Array.isArray(spec[0]) ? spec[0] : (spec[1] as { options?: unknown } | undefined)?.options;
  return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : [];
}

const baseName = (p: string) => p.replace(/\\/g, '/').split('/').pop()!.toLowerCase();
/** The file ComfyUI has for one of these names (exact file name first, any subfolder), else one matching the pattern. */
export function findFile(list: readonly string[], names: readonly string[], pattern?: RegExp): string | undefined {
  for (const n of names) {
    const hit = list.find((x) => baseName(x) === n.toLowerCase());
    if (hit) return hit;
  }
  return pattern ? list.find((x) => pattern.test(baseName(x))) : undefined;
}

/** Is the picture → 3D route there? Every node and every file, read from /object_info. */
export function mesh3dSupport(info: ObjectInfo): Mesh3dSupport {
  const missing: string[] = [];
  const nodes = TRELLIS_NODES.filter((n) => !info[n]);
  if (nodes.length) missing.push(`ComfyUI nodes: ${nodes.join(', ')}`);
  const unets = optionsOf(info, 'UNETLoader', 'unet_name');
  const clips = optionsOf(info, 'CLIPVisionLoader', 'clip_name');
  const vaes = optionsOf(info, 'VAELoader', 'vae_name');
  const bgs = optionsOf(info, 'LoadBackgroundRemovalModel', 'bg_removal_name');
  const unet = findFile(unets, ['trellis_2_int8_convrot.safetensors'], /^trellis_2(?!.*vae).*\.safetensors$/);
  const clip = findFile(clips, ['dino_v3_L_naf_fp32.safetensors'], /^dino_v3.*naf.*\.safetensors$/);
  const shapeVae = findFile(vaes, ['trellis_2_shape_vae_bf16.safetensors'], /^trellis_2_shape_vae.*\.safetensors$/);
  const textureVae = findFile(vaes, ['trellis_2_texture_vae_bf16.safetensors'], /^trellis_2_texture_vae.*\.safetensors$/);
  const bg = findFile(bgs, ['birefnet.safetensors'], /birefnet.*\.safetensors$/);
  const pixal = findFile(unets, ['pixal3d_multiview_int8_convrot.safetensors'], /^pixal3d_multiview.*\.safetensors$/);
  if (!unet) missing.push('the TRELLIS.2 model (trellis_2_int8_convrot.safetensors in models/diffusion_models)');
  if (!clip) missing.push('the DINOv3 vision model (dino_v3_L_naf_fp32.safetensors in models/clip_vision)');
  if (!shapeVae) missing.push('the TRELLIS.2 shape VAE (trellis_2_shape_vae_bf16.safetensors in models/vae)');
  if (!textureVae) missing.push('the TRELLIS.2 texture VAE (trellis_2_texture_vae_bf16.safetensors in models/vae)');
  if (!bg) missing.push('the background remover (birefnet.safetensors)');
  const ok = !missing.length;
  return {
    ok,
    ...(ok && { files: { unet: unet!, clip: clip!, shapeVae: shapeVae!, textureVae: textureVae!, bg: bg!, ...(pixal && { pixal }) } }),
    multi: ok && !!pixal && !!info.Pixal3DMultiViewConditioning,
    missing,
  };
}

/** The settings of the two qualities ("good" on a 16 GB card; a smaller card gets SMALL_CARD_UPSAMPLE). */
export const QUALITY: Record<Mesh3dQuality, { upsample: number; remesh: number; faces: number; texture: number; timeoutMs: number }> = {
  draft: { upsample: 1024, remesh: 512, faces: 150_000, texture: 1024, timeoutMs: 20 * 60_000 },
  good: { upsample: 1536, remesh: 768, faces: 300_000, texture: 2048, timeoutMs: 40 * 60_000 },
};

/** On a card under 14 GB, 1536 runs out of memory in the shape decode (RTX 3080 10 GB, tested); 1024 takes 45 s there. */
export const SMALL_CARD_UPSAMPLE = 1024;
const BIG_CARD = 14 * 1024 ** 3;
export const upsampleFor = (quality: Mesh3dQuality, vramTotal: number | undefined) =>
  vramTotal !== undefined && vramTotal >= BIG_CARD ? QUALITY[quality].upsample : Math.min(QUALITY[quality].upsample, SMALL_CARD_UPSAMPLE);

/** The views rendered of the finished mesh (degrees around the up axis): the card and the before/after look. */
export const VIEWS = [
  { key: 'front', deg: 0 },
  { key: 'three_quarter', deg: 45 },
  { key: 'side', deg: 90 },
  { key: 'back', deg: 180 },
  // R195: the fourth side, so every side picture has a render of the model to be compared with.
  { key: 'other_side', deg: 270 },
] as const;
export type ViewKey = (typeof VIEWS)[number]['key'];

/** Uploaded picture names in ComfyUI's input folder: one for TRELLIS.2, or front/left/back/right for Pixal3D. */
export type Mesh3dInput = { image: string } | { views: { front: string; left?: string; back?: string; right?: string } };

/**
 * The API graph (the official TRELLIS.2 / Pixal3D templates, switches resolved): picture → background removed → cropped
 * → conditioning → structure, shape, upsample and texture sampling → solid remesh → decimated (also so the viewer copes)
 * → unwrapped and baked texture → GLB, plus a render per view.
 */
export function mesh3dGraph(o: { input: Mesh3dInput; files: Mesh3dFiles; quality: Mesh3dQuality; seed: number; prefix: string; upsample?: number }): Graph {
  const q = QUALITY[o.quality];
  const L = (id: string, i = 0): Link => [id, i];
  const multi = 'views' in o.input;
  if (multi && !o.files.pixal) throw new Error('Pixal3D (several views) is not on this ComfyUI');
  const g: Graph = {};
  g.bgm = { class_type: 'LoadBackgroundRemovalModel', inputs: { bg_removal_name: o.files.bg } };
  g.clipv = { class_type: 'CLIPVisionLoader', inputs: { clip_name: o.files.clip } };
  // One picture through background removal and the square crop; Pixal3D wants a little more room (pad 1.1).
  const prep = (key: string, image: string, pad: number) => {
    g[`load_${key}`] = { class_type: 'LoadImage', inputs: { image } };
    g[`mask_${key}`] = { class_type: 'RemoveBackground', inputs: { bg_removal_model: L('bgm'), image: L(`load_${key}`), resolution: 1024 } };
    g[`crop_${key}`] = { class_type: 'ImageCropToMask', inputs: { images: L(`load_${key}`), masks: L(`mask_${key}`), width: 1024, height: 1024, pad_factor: pad, grow_mask: 0, background: '#000000' } };
    return L(`crop_${key}`);
  };
  if ('views' in o.input) {
    const inputs: Record<string, unknown> = { clip_vision_model: L('clipv'), fov: 20 };
    for (const [side, name] of Object.entries(o.input.views)) if (name) inputs[side] = prep(side, name, 1.1);
    g.cond = { class_type: 'Pixal3DMultiViewConditioning', inputs };
  } else g.cond = { class_type: 'Trellis2Conditioning', inputs: { clip_vision_model: L('clipv'), image: prep('image', o.input.image, 1.0) } };
  g.unet = { class_type: 'UNETLoader', inputs: { unet_name: multi ? o.files.pixal : o.files.unet, weight_dtype: 'default' } };
  g.cfg_structure = { class_type: 'CFGOverride', inputs: { model: L('unet'), cfg: 1, start_percent: 0.667, end_percent: 1 } };
  g.rescale_structure = { class_type: 'RescaleCFG', inputs: { model: L('cfg_structure'), multiplier: 0.7 } };
  g.sampling = { class_type: 'ModelSamplingSD3', inputs: { model: L('rescale_structure'), shift: 5 } };
  g.cfg_shape = { class_type: 'CFGOverride', inputs: { model: L('unet'), cfg: 1, start_percent: 0.769, end_percent: 1 } };
  g.rescale_shape = { class_type: 'RescaleCFG', inputs: { model: L('cfg_shape'), multiplier: 0.5 } };
  g.shape_vae = { class_type: 'VAELoader', inputs: { vae_name: o.files.shapeVae } };
  g.texture_vae = { class_type: 'VAELoader', inputs: { vae_name: o.files.textureVae } };
  g.empty = { class_type: 'EmptyTrellis2LatentStructure', inputs: { batch_size: 1 } };
  const ks = (model: string, seed: number, steps: number, cfg: number, scheduler: string, cond: string, latent: Link) => ({
    class_type: 'KSampler',
    inputs: { model: L(model), seed, steps, cfg, sampler_name: 'euler', scheduler, positive: L(cond, 0), negative: L(cond, 1), latent_image: latent, denoise: 1 },
  });
  g.sample_structure = ks('sampling', o.seed, 12, 7.5, 'normal', 'cond', L('empty'));
  g.structure = { class_type: 'VaeDecodeStructureTrellis2', inputs: { samples: L('sample_structure'), vae: L('shape_vae'), resolution: '32' } };
  g.shape_stage = { class_type: 'Trellis2ShapeStage', inputs: { positive: L('cond', 0), negative: L('cond', 1), voxel: L('structure') } };
  g.sample_shape = ks('rescale_shape', o.seed, 20, 7.5, 'normal', 'shape_stage', L('shape_stage', 2));
  g.upsample = { class_type: 'Trellis2UpsampleStage', inputs: { positive: L('shape_stage', 0), negative: L('shape_stage', 1), shape_latent: L('sample_shape'), vae: L('shape_vae'), target_resolution: o.upsample ?? q.upsample } };
  g.sample_detail = ks('rescale_shape', o.seed, 12, 7.5, 'simple', 'upsample', L('upsample', 2));
  g.shape = { class_type: 'VaeDecodeShapeTrellis', inputs: { samples: L('sample_detail'), vae: L('shape_vae') } };
  g.texture_stage = { class_type: 'Trellis2TextureStage', inputs: { positive: L('upsample', 0), negative: L('upsample', 1), shape_latent: L('sample_detail') } };
  g.sample_texture = ks('unet', o.seed + 1, 12, 1, 'normal', 'texture_stage', L('texture_stage', 2));
  g.texture = { class_type: 'VaeDecodeTextureTrellis', inputs: { samples: L('sample_texture'), vae: L('texture_vae'), shape_subdivides: L('shape', 1) } };
  // One closed solid (fit for printing), then fewer faces: the viewer and the measuring stay quick.
  g.remesh = {
    class_type: 'RemeshMesh',
    inputs: { mesh: L('shape'), resolution: q.remesh, sign_mode: 'solid', 'sign_mode.fill': 20, 'sign_mode.qef': false, band: 1, project_back: 0, fix_poles: false, smooth_iters: 20, drop_small_components: 0.01, precluster_max_verts: 20_000_000 },
  };
  g.decimate = { class_type: 'DecimateMesh', inputs: { mesh: L('remesh'), target_face_count: q.faces, placement_mode: 'midpoint' } };
  g.smooth = { class_type: 'MeshSmoothNormals', inputs: { mesh: L('decimate'), crease_angle: 180 } };
  g.unwrap = { class_type: 'UnwrapMesh', inputs: { mesh: L('smooth'), segmenter: 'pec', resolution: q.texture, padding: 1, weld_distance: 0.0002 } };
  g.bake = { class_type: 'BakeTextureFromVoxel', inputs: { mesh: L('unwrap'), voxel_colors: L('texture'), texture_size: q.texture, reference_mesh: L('shape') } };
  g.textured = { class_type: 'ApplyTextureToMesh', inputs: { mesh: L('unwrap'), base_color: L('bake', 0), metallic: L('bake', 1), roughness: L('bake', 2) } };
  g.final = { class_type: 'MeshSmoothNormals', inputs: { mesh: L('textured'), crease_angle: 180 } };
  g.save = { class_type: 'SaveGLB', inputs: { mesh: L('final'), filename_prefix: o.prefix } };
  for (const v of VIEWS) {
    let mesh = L('final');
    if (v.deg) {
      g[`turn_${v.key}`] = { class_type: 'RotateMesh', inputs: { mesh, mode: 'euler_xyz', 'mode.angle_x': 0, 'mode.angle_y': v.deg, 'mode.angle_z': 0 } };
      mesh = L(`turn_${v.key}`);
    }
    g[`render_${v.key}`] = { class_type: 'RenderMesh', inputs: { mesh, mode: 'auto', width: 512, height: 512, background: '#3a3f47' } };
    g[`view_${v.key}`] = { class_type: 'PreviewImage', inputs: { images: L(`render_${v.key}`) } };
  }
  return g;
}

export const newSeed = () => randomInt(1, 2 ** 31);

/** One file in ComfyUI's history outputs. */
export interface ComfyFile {
  filename: string;
  subfolder?: string;
  type?: string;
}

/** The GLB and the rendered views in one history entry (the GLB output key differs between versions: any list is read). */
export function resultFiles(outputs: Record<string, Record<string, unknown> | undefined> | undefined): { glb?: ComfyFile; views: Partial<Record<ViewKey, ComfyFile>> } {
  const views: Partial<Record<ViewKey, ComfyFile>> = {};
  let glb: ComfyFile | undefined;
  for (const [node, out] of Object.entries(outputs ?? {})) {
    for (const list of Object.values(out ?? {})) {
      if (!Array.isArray(list)) continue;
      for (const f of list as ComfyFile[]) {
        if (!f || typeof f.filename !== 'string') continue;
        if (/\.glb$/i.test(f.filename)) glb ??= f;
        const v = /^view_(\w+)$/.exec(node)?.[1] as ViewKey | undefined;
        if (v && VIEWS.some((x) => x.key === v) && /\.(png|jpe?g|webp)$/i.test(f.filename)) views[v] ??= f;
      }
    }
  }
  return { ...(glb && { glb }), views };
}

/** The real reason from ComfyUI's history messages. */
export function comfyFailure(messages: unknown): string {
  const list = Array.isArray(messages) ? messages : [];
  const err = list.find((m) => Array.isArray(m) && m[0] === 'execution_error')?.[1] as { exception_message?: string; exception_type?: string; node_type?: string } | undefined;
  const why = String(err?.exception_message ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
  if (!why && !err?.exception_type) return 'ComfyUI gave no reason (see its log)';
  const gpu = /cuda|out of memory|device|gpu/i.test(`${why} ${err?.exception_type ?? ''}`) ? ' (a graphics card problem: try quality "draft")' : '';
  return `${why || err?.exception_type}${err?.node_type ? ` (in ${err.node_type})` : ''}${gpu}`;
}

export interface Mesh3dRun {
  glb: Buffer;
  views: Partial<Record<ViewKey, Buffer>>;
  seed: number;
  quality: Mesh3dQuality;
  multi: boolean;
  ms: number;
}

export type Pic = { data: Buffer; ext: string };

export interface Mesh3dRunOpts {
  /** ComfyUI's address (the configured provider's base URL). */
  base: string;
  /** One picture (TRELLIS.2) or several views of the same thing (Pixal3D; front is needed). */
  picture?: Pic;
  views?: { front: Pic; left?: Pic; back?: Pic; right?: Pic };
  quality: Mesh3dQuality;
  seed?: number;
  signal: AbortSignal;
  onStatus?: (text: string) => void;
  /** Runs the work under the GPU host lock (the same lock and queue as pictures); absent: runs directly (tests). */
  withGpu?: <T>(fn: () => Promise<T>) => Promise<T>;
  timeoutMs?: number;
  pollMs?: number;
  fetchImpl?: typeof fetch;
}

const stopped = () => Object.assign(new Error('Stopped'), { name: 'AbortError' });

/** Is the route there on this ComfyUI? (Read from /object_info; cached a minute per address.) */
const supportCache = new Map<string, { at: number; s: Mesh3dSupport }>();
export async function mesh3dSupportAt(base: string, o: { fetchImpl?: typeof fetch; fresh?: boolean } = {}): Promise<Mesh3dSupport> {
  const hit = supportCache.get(base);
  if (hit && !o.fresh && Date.now() - hit.at < 60_000) return hit.s;
  const f = o.fetchImpl ?? fetch;
  try {
    const res = await f(`${base}/object_info`, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) return { ok: false, multi: false, missing: [`ComfyUI answered HTTP ${res.status}`] };
    const s = mesh3dSupport((await res.json()) as ObjectInfo);
    supportCache.set(base, { at: Date.now(), s });
    return s;
  } catch (e) {
    return { ok: false, multi: false, missing: [`ComfyUI cannot be reached (${(e as Error).message})`] };
  }
}
export const forgetMesh3dSupport = () => supportCache.clear();

/** Makes the mesh: uploads the picture(s), queues the graph, follows it, fetches the GLB and the views. */
export async function runMesh3d(o: Mesh3dRunOpts): Promise<Mesh3dRun> {
  const f = o.fetchImpl ?? fetch;
  const base = o.base.replace(/\/+$/, '');
  if (!o.picture && !o.views?.front) throw new Error('No picture to make the 3D model from');
  if (o.signal.aborted) throw stopped();
  const support = await mesh3dSupportAt(base, { fetchImpl: f, fresh: true });
  if (!support.ok || !support.files) throw new Error(`Picture to 3D is not available on this ComfyUI: missing ${support.missing.join('; ')}`);
  const multi = !!o.views && !!support.multi;
  const seed = o.seed ?? newSeed();
  const limit = o.timeoutMs ?? QUALITY[o.quality].timeoutMs;
  const say = (t: string) => o.onStatus?.(t);
  const body = async (): Promise<Mesh3dRun> => {
    const t0 = Date.now();
    if (o.signal.aborted) throw stopped();
    const json = async <T>(res: Response, what: string): Promise<T> => {
      if (!res.ok) throw new Error(`ComfyUI ${what}: HTTP ${res.status} ${(await res.text().catch(() => '')).slice(0, 300)}`);
      return (await res.json()) as T;
    };
    const upload = async (p: Pic, tag: string) => {
      if (p.data.length > 20 * 1024 * 1024) throw new Error('The picture is too big (at most 20 MB)');
      const ext = /^(png|jpe?g|webp)$/i.test(p.ext) ? p.ext.toLowerCase() : 'png';
      const fd = new FormData();
      fd.append('image', new Blob([new Uint8Array(p.data)], { type: `image/${ext === 'jpg' ? 'jpeg' : ext}` }), `hivemind-3d-${seed}-${tag}.${ext}`);
      fd.append('overwrite', 'true');
      return (await json<{ name: string }>(await f(`${base}/upload/image`, { method: 'POST', body: fd, signal: o.signal }), 'upload')).name;
    };
    const stats = (await f(`${base}/system_stats`, { signal: AbortSignal.timeout(10_000) })
      .then((x) => (x.ok ? x.json() : undefined))
      .catch(() => undefined)) as { devices?: { vram_total?: number }[] } | undefined;
    const upsample = upsampleFor(o.quality, stats?.devices?.[0]?.vram_total);
    let input: Mesh3dInput;
    if (multi && o.views) {
      const views: { front: string; left?: string; back?: string; right?: string } = { front: await upload(o.views.front, 'front') };
      for (const side of ['left', 'back', 'right'] as const) if (o.views[side]) views[side] = await upload(o.views[side]!, side);
      input = { views };
    } else input = { image: await upload(o.picture ?? o.views!.front, 'picture') };
    const graph = mesh3dGraph({ input, files: support.files!, quality: o.quality, seed, prefix: `hivemind3d/m${seed}`, upsample });
    const queued = await json<{ prompt_id?: string; node_errors?: unknown; error?: unknown }>(
      await f(`${base}/prompt`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: graph, client_id: comfyClient('hivemind-3d') }), signal: o.signal }),
      'prompt',
    );
    if (!queued.prompt_id) throw new Error(`ComfyUI refused the 3D job: ${JSON.stringify(queued.node_errors ?? queued.error).slice(0, 400)}`);
    const id = queued.prompt_id;
    say(`Making the 3D model on ComfyUI (${multi ? 'Pixal3D, several views' : 'TRELLIS.2'}, ${o.quality})…`);
    let done = false;
    // Stopped or failed while queued or running: only OUR job is taken out (another job is never interrupted).
    const cancel = async () => {
      if (done) return;
      const q = (await f(`${base}/queue`, { signal: AbortSignal.timeout(10_000) })
        .then((r) => r.json())
        .catch(() => ({}))) as { queue_running?: unknown[][] };
      if ((q.queue_running ?? []).some((e) => Array.isArray(e) && e[1] === id)) await f(`${base}/interrupt`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt_id: id }) }).catch(() => {});
      await f(`${base}/queue`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ delete: [id] }) }).catch(() => {});
    };
    try {
      let lastSaid = Date.now();
      for (;;) {
        if (o.signal.aborted) throw stopped();
        if (Date.now() - t0 > limit) throw new Error(`ComfyUI did not finish the 3D model within ${Math.round(limit / 60_000)} minutes${o.quality === 'good' ? ': try quality "draft"' : ''}`);
        await new Promise((r) => setTimeout(r, o.pollMs ?? 2000));
        if (o.signal.aborted) throw stopped();
        const hist = await json<Record<string, { status?: { status_str?: string; completed?: boolean; messages?: unknown[] }; outputs?: Record<string, Record<string, unknown>> }>>(
          await f(`${base}/history/${encodeURIComponent(id)}`, { signal: o.signal }),
          'history',
        );
        const h = hist[id];
        if (Date.now() - lastSaid >= 15_000) {
          lastSaid = Date.now();
          say(`⏳ The 3D model is being made on ComfyUI (${Math.round((Date.now() - t0) / 1000)} s so far; ${o.quality === 'good' ? 'good quality takes several minutes' : 'a draft takes a few minutes'})`);
        }
        if (!h) continue;
        if (h.status?.status_str === 'error') throw new Error(`ComfyUI failed on the 3D model: ${comfyFailure(h.status.messages)}`);
        const r = resultFiles(h.outputs);
        if (!r.glb) {
          if (h.status?.completed) throw new Error('ComfyUI finished but wrote no GLB file');
          continue;
        }
        done = true;
        const get = async (file: ComfyFile, max: number) => {
          const res = await f(`${base}/view?${new URLSearchParams({ filename: file.filename, subfolder: file.subfolder ?? '', type: file.type ?? 'output' })}`, { signal: o.signal });
          if (!res.ok) throw new Error(`ComfyUI view: HTTP ${res.status}`);
          const len = Number(res.headers.get('content-length') ?? 0);
          const tooBig = (n: number) => new Error(`The 3D model is too big (${Math.round(n / 1024 / 1024)} MB; at most ${Math.round(max / 1024 / 1024)} MB)${o.quality === 'good' ? ': try quality "draft"' : ''}`);
          if (len > max) throw tooBig(len);
          const data = Buffer.from(await res.arrayBuffer());
          if (data.length > max) throw tooBig(data.length);
          return data;
        };
        const glb = await get(r.glb, CHAT_FILE_MAX);
        const views: Partial<Record<ViewKey, Buffer>> = {};
        for (const [k, file] of Object.entries(r.views)) {
          const data = await get(file!, 16 * 1024 * 1024).catch(() => undefined);
          if (data) views[k as ViewKey] = data;
        }
        return { glb, views, seed, quality: o.quality, multi, ms: Date.now() - t0 };
      }
    } catch (e) {
      await cancel();
      throw e;
    } finally {
      // Done or not: ComfyUI lets go of the GPU, so the chat model loads fully again.
      await f(`${base}/free`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ unload_models: true, free_memory: true }) }).catch(() => {});
    }
  };
  return o.withGpu ? o.withGpu(body) : body();
}
