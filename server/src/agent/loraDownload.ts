// A character or style that no installed LoRA fits: find one on Hugging Face or Civitai for the right base family and
// put it in ComfyUI's models/loras/HiveMind/ through ComfyUI's own API (LoRA Manager). Only .safetensors (checked by its header), never pickle files (.ckpt/.pt/.bin).
import { openSync, readSync, closeSync } from 'node:fs';
import { familyOf, type Family } from './picturePlan.js';
import { civitaiGet } from './loraCard.js';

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
  /** Civitai ids — so LoRA Manager (running inside ComfyUI) can fetch it when HiveMind has no access to the folder. */
  modelId?: number;
  versionId?: number;
}

export interface DownloadedLora {
  /** The LoRA name as ComfyUI lists it. */
  name: string;
  page: string;
  sizeBytes: number;
  triggers: string[];
  family: Family;
  /** 'installed': it was already there (nothing downloaded). */
  source: LoraCandidate['source'] | 'installed';
  /** R74: its Civitai ids (for its LoRA card). */
  modelId?: number;
  versionId?: number;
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

/** R74: searches civitai.com and civitai.red (same API and key); the one that answers is used, the other as a fallback. */
export async function searchCivitai(subject: string, family: Family, o: { key?: string; sfw: boolean; fetch?: Fetch }): Promise<LoraCandidate[]> {
  const q = new URLSearchParams({ query: subject, types: 'LORA', sort: 'Highest Rated', limit: '20', ...(o.sfw && { nsfw: 'false' }) });
  const { host, json: j } = await civitaiGet<{
    items?: {
      id: number;
      name: string;
      nsfw?: boolean;
      stats?: { thumbsUpCount?: number; rating?: number; downloadCount?: number };
      modelVersions?: { id: number; baseModel?: string; trainedWords?: string[]; files?: { name: string; sizeKB?: number; type?: string; downloadUrl: string; metadata?: { format?: string } }[] }[];
    }[];
  }>(`/api/v1/models?${q}`, { key: o.key, ...(o.fetch && { fetch: o.fetch }) }).catch((e: Error) => {
    throw new Error(`Civitai search: ${e.message.replace(/^Civitai: /, '')}`);
  });
  const out: LoraCandidate[] = [];
  for (const m of j.items ?? []) {
    if (o.sfw && m.nsfw) continue;
    const v = m.modelVersions?.find((x) => civitaiFamily(x.baseModel ?? '') === family);
    if (!v) continue;
    const file = v.files?.find((x) => /\.safetensors$/i.test(x.name) && (x.metadata?.format ?? 'SafeTensor') === 'SafeTensor' && (x.type ?? 'Model') === 'Model');
    if (!file) continue;
    // R74: every trigger word (the card reads the groups; here they only help to rank and match).
    const triggers = (v.trainedWords ?? []).flatMap((t) => t.split(',')).map((t) => t.trim()).filter(Boolean);
    if (!namesIt(subject, m.name, ...triggers)) continue;
    out.push({
      source: 'civitai',
      page: `${host}/models/${m.id}`,
      url: file.downloadUrl,
      title: m.name,
      file: file.name,
      family,
      triggers,
      modelId: m.id,
      versionId: v.id,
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

/** The subfolder of ComfyUI's loras folder every LoRA HiveMind downloads goes into (easy to find and manage). */
export const HIVEMIND_LORA_DIR = 'HiveMind';
/** R101: LoRAs fetched for a hidden (unlocked) chat: only listed while unlocked. */
export const HIDDEN_LORA_DIR = 'HiveMind/Hidden';

/** R101: shown while locked: only what HiveMind itself put in loras/HiveMind/ for normal chats. */
export const lockedLoraVisible = (name: string) => {
  const n = name.replace(/\\/g, '/');
  return /^HiveMind\//i.test(n) && !/^HiveMind\/Hidden\//i.test(n);
};

/**
 * R139: the name ComfyUI really lists a fetched LoRA under, when this chat may use it. LoRA Manager also says "already
 * exists" for a file in another folder: the made-up name then broke the picture. Undefined: not usable here.
 */
export function usableLoraName(name: string, listed: string[], visible: (n: string) => boolean): string | undefined {
  const norm = (n: string) => n.replace(/\\/g, '/').toLowerCase();
  const base = (n: string) => norm(n).split('/').pop();
  const ok = listed.filter(visible);
  return ok.find((n) => norm(n) === norm(name)) ?? ok.find((n) => base(n) === base(name));
}

interface LmOpts {
  fetch?: Fetch;
  signal?: AbortSignal;
  /** How long to wait for the download (it keeps going inside ComfyUI after that). */
  waitMs?: number;
}

/** The loras roots LoRA Manager knows (absolute paths inside ComfyUI's container), the first is the main one. */
export async function loraRoots(comfyUrl: string, o: LmOpts = {}): Promise<string[]> {
  const f = o.fetch ?? fetch;
  const res = await f(`${comfyUrl.replace(/\/+$/, '')}/api/lm/loras/roots`, { ...(o.signal && { signal: o.signal }) }).catch((e: Error) => {
    throw new Error(`LoRA Manager is not reachable in ComfyUI (${e.message}) — install ComfyUI-Lora-Manager there`);
  });
  if (!res.ok) throw new Error(`LoRA Manager (in ComfyUI) answered HTTP ${res.status} on /api/lm/loras/roots${res.status === 404 ? ' — is ComfyUI-Lora-Manager installed?' : res.status === 403 ? ' — its host check refuses HiveMind: set LORA_MANAGER_ALLOWED_HOSTS in ComfyUI' : ''}`);
  const j = (await res.json().catch(() => ({}))) as { roots?: string[] };
  const roots = (j.roots ?? []).filter((r) => typeof r === 'string' && r);
  if (!roots.length) throw new Error('LoRA Manager has no loras folder set (its settings in ComfyUI)');
  return roots;
}

/** The LoRAs in loras/HiveMind/, as LoRA Manager lists them (for the Models page). */
export async function hivemindLoras(comfyUrl: string, o: LmOpts = {}): Promise<{ name: string; file: string; baseModel?: string; triggers: string[]; sizeBytes?: number; modified?: string }[]> {
  const f = o.fetch ?? fetch;
  const q = new URLSearchParams({ folder: HIVEMIND_LORA_DIR, page_size: '100', page: '1', recursive: 'true' });
  const res = await f(`${comfyUrl.replace(/\/+$/, '')}/api/lm/loras/list?${q}`, { ...(o.signal && { signal: o.signal }) });
  if (!res.ok) throw new Error(`LoRA Manager: HTTP ${res.status}`);
  const j = (await res.json()) as { items?: { model_name?: string; file_name: string; folder?: string; base_model?: string; file_size?: number; modified?: number | string; civitai?: { trainedWords?: string[] } }[] };
  return (j.items ?? [])
    .filter((i) => (i.folder ?? '').replace(/\\/g, '/').split('/')[0] === HIVEMIND_LORA_DIR)
    .map((i) => ({
      name: i.model_name || i.file_name,
      file: `${(i.folder ?? HIVEMIND_LORA_DIR).replace(/\\/g, '/')}/${i.file_name}.safetensors`,
      ...(i.base_model && { baseModel: i.base_model }),
      triggers: i.civitai?.trainedWords ?? [],
      ...(i.file_size && { sizeBytes: i.file_size }),
      ...(i.modified !== undefined && { modified: typeof i.modified === 'number' ? new Date(i.modified * 1000).toISOString() : String(i.modified) }),
    }));
}

/**
 * Downloads a LoRA INTO ComfyUI through its LoRA Manager extension (HTTP only — HiveMind never touches ComfyUI's
 * folders): a Civitai version with POST /api/lm/download-model, a Hugging Face file with /api/lm/download-model-source,
 * both into `<loras root>/HiveMind/`. The Civitai POST only answers when the download is done, so HiveMind sends its own
 * download id and reads the progress meanwhile.
 */
export async function downloadViaLoraManager(comfyUrl: string, c: Pick<LoraCandidate, 'source' | 'modelId' | 'versionId' | 'title' | 'file'>, o: LmOpts & { note?(t: string): void; folder?: string } = {}): Promise<{ ok: true; name?: string } | { ok: false; error: string }> {
  const f = o.fetch ?? fetch;
  const base = comfyUrl.replace(/\/+$/, '');
  const dir = o.folder ?? HIVEMIND_LORA_DIR;
  let root: string;
  try {
    root = (await loraRoots(base, o))[0];
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
  const post = (path: string, body: unknown) =>
    f(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), ...(o.signal && { signal: o.signal }) })
      .then(async (r) => ({ status: r.status, j: (await r.json().catch(() => ({}))) as { success?: boolean; error?: string; skipped?: boolean; message?: string; path?: string; file_name?: string } }))
      .catch((e: Error) => ({ status: 0, j: { success: false, error: e.message } }));
  const why = (status: number, j: { error?: string }) => `${j.error ?? `HTTP ${status}`}${status === 401 ? ' (this model needs a Civitai API key or purchase — set it in LoRA Manager)' : ''}`;
  if (c.source === 'huggingface') {
    const repo = c.title;
    const r = await post('/api/lm/download-model-source', { platform: 'huggingface', repo, filename: c.file, model_root: root, relative_path: dir, use_default_paths: false });
    if (r.status >= 400 || r.j.success === false) return { ok: false, error: why(r.status, r.j) };
    return { ok: true, name: `${dir}/${c.file.split('/').pop()}` };
  }
  if (!c.modelId && !c.versionId) return { ok: false, error: 'no Civitai id to download' };
  const id = `hivemind-${c.versionId ?? c.modelId}-${Date.now().toString(36)}`;
  const started = post('/api/lm/download-model', {
    ...(c.modelId && { model_id: c.modelId }),
    ...(c.versionId && { model_version_id: c.versionId }),
    model_root: root,
    relative_path: dir,
    use_default_paths: false,
    download_id: id,
  });
  // The POST resolves when the file is there; meanwhile show the progress, and stop waiting after waitMs.
  let finished: Awaited<typeof started> | undefined;
  void started.then((r) => (finished = r));
  const deadline = Date.now() + (o.waitMs ?? 6 * 60_000);
  let shown = -1;
  while (!finished && Date.now() < deadline) {
    if (o.signal?.aborted) return { ok: false, error: 'cancelled' };
    await Promise.race([started, new Promise((r) => setTimeout(r, 2000))]);
    if (finished) break;
    const p = (await f(`${base}/api/lm/download-progress/${encodeURIComponent(id)}`, { ...(o.signal && { signal: o.signal }) })
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null)) as { progress?: number; status?: string } | null;
    const pct = Math.round(p?.progress ?? -1);
    if (pct >= 0 && pct >= shown + 20) {
      shown = pct;
      o.note?.(`Downloading the LoRA in ComfyUI (LoRA Manager): ${pct}%`);
    }
    if (p?.status === 'cancelled') return { ok: false, error: 'the download was cancelled in LoRA Manager' };
  }
  if (!finished) return { ok: true }; // still downloading inside ComfyUI; it shows up in loras/HiveMind when done
  if (finished.status >= 400 || finished.j.success === false) {
    // Already there: not an error — it is used as it is.
    if (/already exists/i.test(finished.j.error ?? '')) return { ok: true };
    return { ok: false, error: why(finished.status, finished.j) };
  }
  return { ok: true };
}

/**
 * Searches both sites for a LoRA of `family` that names `subject`, best rated first, and installs the best one into
 * ComfyUI's loras/HiveMind/ through LoRA Manager (ComfyUI's own API; HiveMind has no ComfyUI folder). Undefined when
 * nothing fits.
 */
export async function findAndDownloadLora(o: {
  subject: string;
  family: Family;
  comfyUrl?: string;
  sfw: boolean;
  hfToken?: string;
  civitaiKey?: string;
  fetch?: Fetch;
  signal?: AbortSignal;
  note?(t: string): void;
}): Promise<DownloadedLora | undefined> {
  const f = o.fetch ?? fetch;
  if (!o.comfyUrl) throw new Error('No ComfyUI picture server is set (Settings → Chat → Pictures), so a LoRA cannot be added');
  const found = (
    await Promise.allSettled([searchCivitai(o.subject, o.family, { key: o.civitaiKey, sfw: o.sfw, fetch: f }), searchHuggingFace(o.subject, o.family, { token: o.hfToken, fetch: f })])
  ).flatMap((r) => (r.status === 'fulfilled' ? r.value : []));
  const ranked = found.filter((c) => !c.sizeBytes || c.sizeBytes <= MAX_BYTES).sort((a, b) => Number(b.triggers.length > 0) - Number(a.triggers.length > 0) || b.score - a.score);
  if (!ranked.length) return undefined;
  const errors: string[] = [];
  // The best one first; when LoRA Manager refuses it (paid, early access, gone), the next one.
  for (const best of ranked.slice(0, 3)) {
    const r = await downloadViaLoraManager(o.comfyUrl, best, { folder: o.sfw ? HIVEMIND_LORA_DIR : HIDDEN_LORA_DIR, fetch: f, ...(o.signal && { signal: o.signal }), ...(o.note && { note: o.note }) });
    if (r.ok) {
      const file = r.name ?? `${o.sfw ? HIVEMIND_LORA_DIR : HIDDEN_LORA_DIR}/${best.file}`;
      return { name: file, page: best.page, sizeBytes: best.sizeBytes ?? 0, triggers: best.triggers, family: best.family, source: best.source, ...(best.modelId && { modelId: best.modelId }), ...(best.versionId && { versionId: best.versionId }) };
    }
    errors.push(`${best.page}: ${r.error}`);
    if (o.signal?.aborted) break;
  }
  throw new Error(`LoRA Manager could not download it — ${errors.join(' | ')}`);
}
