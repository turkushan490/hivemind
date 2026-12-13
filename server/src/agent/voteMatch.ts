// R76: a 👍/👎 vote finds its picture. The UI can show a picture by another path than the one stored (a file URL with
// ?path=…, a thumbnail, a project copy, Windows slashes), and a running turn's pictures are not in a saved message yet.
// These helpers match a voted path to a known picture, and read a picture's recipe from its own PNG metadata (ComfyUI
// writes the graph as a "prompt" text chunk) when the picture cannot be matched at all.
import { inflateSync } from 'node:zlib';
import type { ChatEvent, PictureRecipe } from '@hivemind/shared';

/** The stored path behind what the UI sent: "/api/files/raw?inline=1&path=outputs%2Fx.png" → "outputs/x.png". */
export function picKey(p: string): string {
  let s = p.trim();
  const q = s.match(/[?&]path=([^&#]+)/);
  if (q) s = q[1];
  try {
    s = decodeURIComponent(s);
  } catch {
    /* keep it as it is */
  }
  s = s.replace(/^[a-z]+:\/\/[^/]+/i, '').split(/[?#]/)[0];
  s = s.replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/^\.?\//, '');
  s = s.replace(/^\/?data\/files\//, '');
  return s.replace(/^\/+/, '');
}

/** The file name without thumbnail marks ("thumb_picture-3.png", "picture-3.thumb.webp" → "picture-3"). */
export function picBase(p: string): string {
  const name = picKey(p).split('/').pop() ?? '';
  return name
    .toLowerCase()
    .replace(/\.(png|jpe?g|webp|gif|avif)$/i, '')
    .replace(/[._-](thumb|thumbnail|small|preview)$/i, '')
    .replace(/^(thumb|thumbnail|small|preview)[._-]/i, '');
}

/**
 * The known picture a voted path means: the same stored path first, then the same file name (a project copy or another
 * form of the URL). Newest candidates go last; on a tie of names the newest wins. Undefined when nothing matches.
 */
export function matchPicture(voted: string, known: string[]): string | undefined {
  if (!voted) return undefined;
  if (known.includes(voted)) return voted;
  const key = picKey(voted);
  const byKey = [...known].reverse().find((k) => picKey(k) === key);
  if (byKey) return byKey;
  const base = picBase(voted);
  if (!base) return undefined;
  return [...known].reverse().find((k) => picBase(k) === base);
}

/** Every picture path these events and images name (image events, image artifacts, the images list). */
export function picturePaths(events: ChatEvent[] | undefined, images?: string[]): string[] {
  const out: string[] = [...(images ?? [])];
  for (const e of events ?? []) {
    if (e.type === 'image') out.push(e.path);
    else if (e.type === 'artifact' && e.artifact.kind === 'image' && e.artifact.path) out.push(e.artifact.path);
  }
  return [...new Set(out)];
}

/** The image event of a picture among these events (matched as above), for its recipe and prompt. */
export function imageEventOf(events: ChatEvent[] | undefined, path: string): Extract<ChatEvent, { type: 'image' }> | undefined {
  const imgs = (events ?? []).filter((e): e is Extract<ChatEvent, { type: 'image' }> => e.type === 'image');
  const hit = matchPicture(path, imgs.map((e) => e.path));
  return hit ? [...imgs].reverse().find((e) => e.path === hit) : undefined;
}

/** The text chunks (tEXt, zTXt, iTXt) of a PNG file, by keyword. Empty for anything that is not a PNG. */
export function pngText(buf: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  if (buf.length < 8 || buf.readUInt32BE(0) !== 0x89504e47) return out;
  let i = 8;
  while (i + 8 <= buf.length) {
    const len = buf.readUInt32BE(i);
    const type = buf.toString('latin1', i + 4, i + 8);
    const start = i + 8;
    const end = start + len;
    if (end > buf.length) break;
    const data = buf.subarray(start, end);
    try {
      const z = data.indexOf(0);
      if (z > 0) {
        const key = data.toString('latin1', 0, z);
        if (type === 'tEXt') out[key] = data.toString('latin1', z + 1);
        else if (type === 'zTXt') out[key] = inflateSync(data.subarray(z + 2)).toString('latin1');
        else if (type === 'iTXt') {
          const compressed = data[z + 1] === 1;
          let j = z + 3;
          j = data.indexOf(0, j) + 1; // language tag
          j = data.indexOf(0, j) + 1; // translated keyword
          if (j > 0) out[key] = (compressed ? inflateSync(data.subarray(j)) : data.subarray(j)).toString('utf8');
        }
      }
    } catch {
      /* a broken chunk: skip it */
    }
    if (type === 'IEND') break;
    i = end + 4;
  }
  return out;
}

type Node = { class_type?: string; inputs?: Record<string, unknown> };

/**
 * The recipe and prompt of a ComfyUI picture from its "prompt" chunk (the API graph): checkpoint (or diffusion model),
 * LoRAs with strengths, steps/CFG/seed, size and the positive/negative text of the sampler. Undefined without a model.
 */
export function recipeFromPng(buf: Buffer): { recipe: PictureRecipe; prompt?: string } | undefined {
  const raw = pngText(buf).prompt;
  if (!raw) return undefined;
  let graph: Record<string, Node>;
  try {
    graph = JSON.parse(raw) as Record<string, Node>;
  } catch {
    return undefined;
  }
  if (!graph || typeof graph !== 'object') return undefined;
  const nodes = Object.values(graph).filter((n): n is Node => !!n && typeof n === 'object');
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v : undefined);
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
  const ckpt = nodes.find((n) => /checkpointloader/i.test(n.class_type ?? ''));
  const unet = nodes.find((n) => /^(UNETLoader|UnetLoaderGGUF)$/i.test(n.class_type ?? ''));
  const model = str(ckpt?.inputs?.ckpt_name) ?? str(unet?.inputs?.unet_name);
  if (!model) return undefined;
  const loras = nodes
    .filter((n) => /lora/i.test(n.class_type ?? '') && str(n.inputs?.lora_name))
    .map((n) => ({ name: n.inputs!.lora_name as string, ...(num(n.inputs?.strength_model) !== undefined && { strength: num(n.inputs?.strength_model) }) }));
  const sampler = nodes.find((n) => /^KSampler/i.test(n.class_type ?? ''));
  const textOf = (link: unknown): string | undefined => {
    if (!Array.isArray(link)) return undefined;
    const n = graph[String(link[0])];
    return str(n?.inputs?.text) ?? str(n?.inputs?.text_g);
  };
  const latent = nodes.find((n) => /EmptyLatentImage|EmptySD3LatentImage|EmptyFlux2LatentImage/i.test(n.class_type ?? ''));
  const prompt = textOf(sampler?.inputs?.positive) ?? str(nodes.find((n) => /CLIPTextEncode/i.test(n.class_type ?? ''))?.inputs?.text);
  const negative = textOf(sampler?.inputs?.negative);
  const seed = num(sampler?.inputs?.seed) ?? num(sampler?.inputs?.noise_seed);
  const recipe: PictureRecipe = {
    model,
    ...(unet && !ckpt && { arch: 'flux2' as const }),
    ...(loras.length && { loras }),
    ...(negative && { negative }),
    ...(num(latent?.inputs?.width) !== undefined && { width: num(latent?.inputs?.width) }),
    ...(num(latent?.inputs?.height) !== undefined && { height: num(latent?.inputs?.height) }),
    ...(num(sampler?.inputs?.steps) !== undefined && { steps: num(sampler?.inputs?.steps) }),
    ...(num(sampler?.inputs?.cfg) !== undefined && { cfg: num(sampler?.inputs?.cfg) }),
    ...(seed !== undefined && { seed }),
  };
  return { recipe, ...(prompt && { prompt }) };
}
