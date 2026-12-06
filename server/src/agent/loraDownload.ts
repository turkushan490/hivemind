// A character or style that no installed LoRA fits: find one on Hugging Face or Civitai for the right base family and
// put it in ComfyUI's models/loras. Only .safetensors (checked by its header), never pickle files (.ckpt/.pt/.bin).
import { createWriteStream, existsSync, mkdirSync, openSync, readSync, closeSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { familyOf, type Family } from './picturePlan.js';

export interface LoraCandidate {
  source: 'huggingface' | 'civitai';
  /** The page people can open. */
  page: string;
  /** The direct file link. */
  url: string;
  title: string;
  file: string;
  family: Family;
  triggers: string[];
  sizeBytes?: number;
  /** Likes / thumbs up / rating, for picking the best. */
  score: number;
}

export interface DownloadedLora {
  /** The LoRA name as ComfyUI lists it. */
  name: string;
  page: string;
  sizeBytes: number;
  triggers: string[];
  family: Family;
  source: LoraCandidate['source'];
}

type Fetch = typeof fetch;
const MAX_BYTES = 2 * 1024 ** 3;
const words = (s: string) => s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3);
/** The candidate's name or trigger words really name the subject (all its words). */
const namesIt = (subject: string, ...texts: string[]) => {
  const want = words(subject);
  const have = new Set(texts.flatMap(words));
  return want.length > 0 && want.every((w) => have.has(w));
};

/** Civitai's base model names → our families. */
function civitaiFamily(base: string): Family {
  if (/illustrious|noob/i.test(base)) return 'illustrious';
  if (/pony/i.test(base)) return 'pony';
  if (/flux/i.test(base)) return 'flux';
  if (/sd ?1\.5/i.test(base)) return 'sd15';
  if (/sd ?3/i.test(base)) return 'sd3';
  if (/sdxl/i.test(base)) return 'sdxl';
  return 'other';
}

export async function searchCivitai(subject: string, family: Family, o: { key?: string; sfw: boolean; fetch?: Fetch }): Promise<LoraCandidate[]> {
  const f = o.fetch ?? fetch;
  const q = new URLSearchParams({ query: subject, types: 'LORA', sort: 'Highest Rated', limit: '20', ...(o.sfw && { nsfw: 'false' }) });
  const res = await f(`https://civitai.com/api/v1/models?${q}`, { headers: { accept: 'application/json', ...(o.key && { authorization: `Bearer ${o.key}` }) }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`Civitai search: HTTP ${res.status}`);
  const j = (await res.json()) as {
    items?: {
      id: number;
      name: string;
      nsfw?: boolean;
      stats?: { thumbsUpCount?: number; rating?: number; downloadCount?: number };
      modelVersions?: { id: number; baseModel?: string; trainedWords?: string[]; files?: { name: string; sizeKB?: number; type?: string; downloadUrl: string; metadata?: { format?: string } }[] }[];
    }[];
  };
  const out: LoraCandidate[] = [];
  for (const m of j.items ?? []) {
    if (o.sfw && m.nsfw) continue;
    const v = m.modelVersions?.find((x) => civitaiFamily(x.baseModel ?? '') === family);
    if (!v) continue;
    const file = v.files?.find((x) => /\.safetensors$/i.test(x.name) && (x.metadata?.format ?? 'SafeTensor') === 'SafeTensor' && (x.type ?? 'Model') === 'Model');
    if (!file) continue;
    const triggers = (v.trainedWords ?? []).map((t) => t.trim()).filter(Boolean).slice(0, 6);
    if (!namesIt(subject, m.name, ...triggers)) continue;
    out.push({
      source: 'civitai',
      page: `https://civitai.com/models/${m.id}`,
      url: file.downloadUrl,
      title: m.name,
      file: file.name,
      family,
      triggers,
      ...(file.sizeKB && { sizeBytes: Math.round(file.sizeKB * 1024) }),
      score: (m.stats?.thumbsUpCount ?? 0) + (m.stats?.rating ?? 0) * 10 + (m.stats?.downloadCount ?? 0) / 100,
    });
  }
  return out;
}

export async function searchHuggingFace(subject: string, family: Family, o: { token?: string; fetch?: Fetch }): Promise<LoraCandidate[]> {
  const f = o.fetch ?? fetch;
  const auth: Record<string, string> = o.token ? { authorization: `Bearer ${o.token}` } : {};
  const q = new URLSearchParams({ search: subject, filter: 'lora', limit: '20', full: 'true', sort: 'likes' });
  const res = await f(`https://huggingface.co/api/models?${q}`, { headers: { accept: 'application/json', ...auth }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`Hugging Face search: HTTP ${res.status}`);
  const list = (await res.json()) as { id: string; likes?: number; downloads?: number; tags?: string[]; siblings?: { rfilename: string }[]; cardData?: { instance_prompt?: string; base_model?: string | string[] } }[];
  const out: LoraCandidate[] = [];
  for (const m of list) {
    const base = [m.cardData?.base_model, ...(m.tags ?? []).filter((t) => t.startsWith('base_model:'))].flat().filter(Boolean).join(' ');
    const fam = familyOf(base, m.id);
    if (fam !== family) continue;
    const file = (m.siblings ?? []).map((s) => s.rfilename).find((n) => /\.safetensors$/i.test(n) && !n.includes('/'));
    if (!file) continue;
    const triggers = m.cardData?.instance_prompt ? [m.cardData.instance_prompt] : [];
    if (!namesIt(subject, m.id, file, ...triggers)) continue;
    out.push({
      source: 'huggingface',
      page: `https://huggingface.co/${m.id}`,
      url: `https://huggingface.co/${m.id}/resolve/main/${encodeURIComponent(file)}`,
      title: m.id,
      file,
      family,
      triggers,
      score: (m.likes ?? 0) * 5 + (m.downloads ?? 0) / 100,
    });
  }
  return out;
}

/** A real safetensors file starts with an 8-byte header length and a JSON header ("{"). Pickles do not. */
export function isSafetensors(path: string): boolean {
  const fd = openSync(path, 'r');
  try {
    const head = Buffer.alloc(9);
    if (readSync(fd, head, 0, 9, 0) < 9) return false;
    const len = Number(head.readBigUInt64LE(0));
    return len > 1 && len < 100 * 1024 * 1024 && head[8] === 0x7b;
  } finally {
    closeSync(fd);
  }
}

const safeName = (s: string) =>
  s
    .replace(/\.safetensors$/i, '')
    .replace(/[^\w.-]+/g, '_')
    .replace(/_+/g, '_')
    .slice(0, 80) + '.safetensors';

/**
 * Searches both sites for a LoRA of `family` that names `subject`, best rated first, and downloads the best one into
 * `<comfyDir>/models/loras/hivemind-downloads/`. Undefined when nothing fits.
 */
export async function findAndDownloadLora(o: {
  subject: string;
  family: Family;
  comfyDir: string;
  sfw: boolean;
  hfToken?: string;
  civitaiKey?: string;
  fetch?: Fetch;
  signal?: AbortSignal;
}): Promise<DownloadedLora | undefined> {
  const f = o.fetch ?? fetch;
  const found = (
    await Promise.allSettled([searchCivitai(o.subject, o.family, { key: o.civitaiKey, sfw: o.sfw, fetch: f }), searchHuggingFace(o.subject, o.family, { token: o.hfToken, fetch: f })])
  ).flatMap((r) => (r.status === 'fulfilled' ? r.value : []));
  const best = found.filter((c) => !c.sizeBytes || c.sizeBytes <= MAX_BYTES).sort((a, b) => Number(b.triggers.length > 0) - Number(a.triggers.length > 0) || b.score - a.score)[0];
  if (!best) return undefined;
  const dir = join(o.comfyDir, 'models', 'loras', 'hivemind-downloads');
  mkdirSync(dir, { recursive: true });
  const file = safeName(best.source === 'civitai' ? `${best.title}_${best.file}` : best.file);
  const target = join(dir, file);
  if (!existsSync(target)) {
    const headers: Record<string, string> = {};
    if (best.source === 'huggingface' && o.hfToken) headers.authorization = `Bearer ${o.hfToken}`;
    if (best.source === 'civitai' && o.civitaiKey) headers.authorization = `Bearer ${o.civitaiKey}`;
    const res = await f(best.url, { headers, redirect: 'follow', ...(o.signal && { signal: o.signal }) });
    if (!res.ok || !res.body) throw new Error(`Downloading ${best.page}: HTTP ${res.status}${res.status === 401 || res.status === 403 ? ' (this one needs an API key: Settings → Chat → Pictures)' : ''}`);
    const len = Number(res.headers.get('content-length') ?? 0);
    if (len > MAX_BYTES) throw new Error(`${best.page} is ${Math.round(len / 1024 ** 2)} MB — too big for a LoRA`);
    const tmp = `${target}.part`;
    let seen = 0;
    const counted = Readable.fromWeb(res.body as import('node:stream/web').ReadableStream).on('data', (c: Buffer) => {
      seen += c.length;
      if (seen > MAX_BYTES) counted.destroy(new Error('too big for a LoRA'));
    });
    try {
      await pipeline(counted, createWriteStream(tmp));
      if (!isSafetensors(tmp)) throw new Error(`${best.page} did not send a .safetensors file — not used`);
      renameSync(tmp, target);
    } catch (e) {
      rmSync(tmp, { force: true });
      throw e;
    }
  }
  const { size } = statSync(target);
  return { name: `hivemind-downloads/${file}`, page: best.page, sizeBytes: size, triggers: best.triggers, family: best.family, source: best.source };
}
