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
  /** R150: shown to the user when it offers the candidates. */
  likes?: number;
  downloads?: number;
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

/**
 * R74: searches civitai.com and civitai.red (same API and key); the one that answers is used, the other as a fallback
 * (R150: `hosts` asks one host only). Family 'any': the first version with a .safetensors file, of whatever family.
 */
export async function searchCivitai(subject: string, family: Family | 'any', o: { key?: string; sfw: boolean; fetch?: Fetch; hosts?: readonly string[]; signal?: AbortSignal }): Promise<LoraCandidate[]> {
  const q = new URLSearchParams({ query: subject, types: 'LORA', sort: 'Highest Rated', limit: '20', ...(o.sfw && { nsfw: 'false' }) });
  const { host, json: j } = await civitaiGet<{
    items?: {
      id: number;
      name: string;
      nsfw?: boolean;
      stats?: { thumbsUpCount?: number; rating?: number; downloadCount?: number };
      modelVersions?: { id: number; baseModel?: string; trainedWords?: string[]; files?: { name: string; sizeKB?: number; type?: string; downloadUrl: string; metadata?: { format?: string } }[] }[];
    }[];
  }>(`/api/v1/models?${q}`, { key: o.key, ...(o.fetch && { fetch: o.fetch }), ...(o.hosts && { hosts: o.hosts }), ...(o.signal && { signal: o.signal }) }).catch((e: Error) => {
    throw new Error(`Civitai search: ${e.message.replace(/^Civitai: /, '')}`);
  });
  const out: LoraCandidate[] = [];
  const safeFile = (v: { files?: { name: string; type?: string; metadata?: { format?: string } }[] }) =>
    v.files?.find((x) => /\.safetensors$/i.test(x.name) && (x.metadata?.format ?? 'SafeTensor') === 'SafeTensor' && (x.type ?? 'Model') === 'Model');
  for (const m of j.items ?? []) {
    if (o.sfw && m.nsfw) continue;
    const v = m.modelVersions?.find((x) => (family === 'any' ? !!safeFile(x) : civitaiFamily(x.baseModel ?? '') === family));
    if (!v) continue;
    const file = safeFile(v) as (NonNullable<typeof v.files>[number] | undefined);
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
      family: family === 'any' ? civitaiFamily(v.baseModel ?? '') : family,
      triggers,
      modelId: m.id,
      versionId: v.id,
      ...(file.sizeKB && { sizeBytes: Math.round(file.sizeKB * 1024) }),
      score: (m.stats?.thumbsUpCount ?? 0) + (m.stats?.rating ?? 0) * 10 + (m.stats?.downloadCount ?? 0) / 100,
      likes: m.stats?.thumbsUpCount ?? 0,
      downloads: m.stats?.downloadCount ?? 0,
    });
  }
  return out;
}

export async function searchHuggingFace(subject: string, family: Family | 'any', o: { token?: string; fetch?: Fetch; signal?: AbortSignal }): Promise<LoraCandidate[]> {
  const f = o.fetch ?? fetch;
  const auth: Record<string, string> = o.token ? { authorization: `Bearer ${o.token}` } : {};
  const q = new URLSearchParams({ search: subject, filter: 'lora', limit: '20', full: 'true', sort: 'likes' });
  const res = await f(`https://huggingface.co/api/models?${q}`, { headers: { accept: 'application/json', ...auth }, signal: o.signal ? AbortSignal.any([o.signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`Hugging Face search: HTTP ${res.status}`);
  const list = (await res.json()) as { id: string; likes?: number; downloads?: number; tags?: string[]; siblings?: { rfilename: string }[]; cardData?: { instance_prompt?: string; base_model?: string | string[] } }[];
  const out: LoraCandidate[] = [];
  for (const m of list) {
    const base = [m.cardData?.base_model, ...(m.tags ?? []).filter((t) => t.startsWith('base_model:'))].flat().filter(Boolean).join(' ');
    const fam = familyOf(base, m.id);
    if (family !== 'any' && fam !== family) continue;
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
      family: fam,
      triggers,
      score: (m.likes ?? 0) * 5 + (m.downloads ?? 0) / 100,
      likes: m.likes ?? 0,
      downloads: m.downloads ?? 0,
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
/**
 * R150: why LoRA Manager did not deliver a file. 'exists': the version is already in its library (any folder) — not a
 * success; 'key': it needs a Civitai API key or a purchase; 'pending': still downloading inside ComfyUI; 'unreachable':
 * ComfyUI / LoRA Manager / the site did not answer.
 */
export type LmFailure = 'exists' | 'key' | 'pending' | 'unreachable' | 'failed';
export type LmResult = { ok: true; name?: string } | { ok: false; kind: LmFailure; error: string };

const failureOf = (status: number, error: string): LmFailure =>
  /already exists/i.test(error) ? 'exists' : status === 401 || status === 403 || /early access|purchase|api key|unauthori[sz]ed|log ?in required/i.test(error) ? 'key' : status === 0 || status >= 502 || /ECONNREFUSED|ENOTFOUND|ETIMEDOUT|fetch failed|timed? ?out|not reachable/i.test(error) ? 'unreachable' : 'failed';

export async function downloadViaLoraManager(comfyUrl: string, c: Pick<LoraCandidate, 'source' | 'modelId' | 'versionId' | 'title' | 'file'>, o: LmOpts & { note?(t: string): void; folder?: string } = {}): Promise<LmResult> {
  const f = o.fetch ?? fetch;
  const base = comfyUrl.replace(/\/+$/, '');
  const dir = o.folder ?? HIVEMIND_LORA_DIR;
  let root: string;
  try {
    root = (await loraRoots(base, o))[0];
  } catch (e) {
    return { ok: false, kind: 'unreachable', error: (e as Error).message };
  }
  const post = (path: string, body: unknown) =>
    f(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), ...(o.signal && { signal: o.signal }) })
      .then(async (r) => ({ status: r.status, j: (await r.json().catch(() => ({}))) as { success?: boolean; error?: string; skipped?: boolean; message?: string; path?: string; file_name?: string } }))
      .catch((e: Error) => ({ status: 0, j: { success: false, error: e.message } }));
  const why = (status: number, j: { error?: string }) => `${j.error ?? `HTTP ${status}`}${failureOf(status, j.error ?? '') === 'key' ? ' (this model needs a Civitai API key or purchase — set it in LoRA Manager)' : ''}`;
  const failed = (status: number, j: { error?: string }): LmResult => ({ ok: false, kind: failureOf(status, j.error ?? ''), error: why(status, j) });
  if (c.source === 'huggingface') {
    const repo = c.title;
    const r = await post('/api/lm/download-model-source', { platform: 'huggingface', repo, filename: c.file, model_root: root, relative_path: dir, use_default_paths: false });
    if (r.status >= 400 || r.j.success === false) return failed(r.status, r.j);
    return { ok: true, name: `${dir}/${c.file.split('/').pop()}` };
  }
  if (!c.modelId && !c.versionId) return { ok: false, kind: 'failed', error: 'no Civitai id to download' };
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
    if (o.signal?.aborted) return { ok: false, kind: 'failed', error: 'cancelled' };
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
    if (p?.status === 'cancelled') return { ok: false, kind: 'failed', error: 'the download was cancelled in LoRA Manager' };
  }
  // Still downloading inside ComfyUI: it shows up in loras/HiveMind when done (R150: not a success yet).
  if (!finished) return { ok: false, kind: 'pending', error: `still downloading in ComfyUI${shown >= 0 ? ` (${shown}%)` : ''}` };
  // R150: "already exists" is no success: the caller checks whether this chat may use the file that is there.
  if (finished.status >= 400 || finished.j.success === false) return failed(finished.status, finished.j);
  return { ok: true, name: `${dir}/${c.file.split('/').pop()}` };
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
  /** R150: install these (in this order) instead of searching. */
  candidates?: LoraCandidate[];
  /** R150: the LoRAs ComfyUI lists now (read fresh each call). With it, a result is only returned once ComfyUI lists it. */
  listLoras?: () => Promise<string[] | undefined>;
  /** R150: whether this chat may use a listed LoRA (the lock). Default: all. */
  mayUse?: (name: string) => boolean;
  /** R150: candidates that failed earlier in this turn (their keys): never tried again; new failures are added. */
  skip?: Set<string>;
  /** How long to wait for ComfyUI to list a downloaded file (default 90 s) and for a download (default 6 min). */
  listWaitMs?: number;
  waitMs?: number;
}): Promise<DownloadedLora | undefined> {
  const f = o.fetch ?? fetch;
  if (!o.comfyUrl) throw new Error('No ComfyUI picture server is set (Settings → Chat → Pictures), so a LoRA cannot be added');
  const found =
    o.candidates ??
    (await Promise.allSettled([searchCivitai(o.subject, o.family, { key: o.civitaiKey, sfw: o.sfw, fetch: f }), searchHuggingFace(o.subject, o.family, { token: o.hfToken, fetch: f })])).flatMap((r) =>
      r.status === 'fulfilled' ? r.value : [],
    );
  const ranked = o.candidates
    ? found.filter((c) => !c.sizeBytes || c.sizeBytes <= MAX_BYTES)
    : found.filter((c) => !c.sizeBytes || c.sizeBytes <= MAX_BYTES).sort((a, b) => Number(b.triggers.length > 0) - Number(a.triggers.length > 0) || b.score - a.score);
  const todo = ranked.filter((c) => !o.skip?.has(candidateKey(c)));
  if (!todo.length) {
    if (ranked.length) throw new Error(`Already tried this turn and it did not work: ${ranked.slice(0, 3).map((c) => c.page).join(', ')}. Do not try it again — go on without it, or ask the user.`);
    return undefined;
  }
  const mayUse = o.mayUse ?? (() => true);
  const folder = o.sfw ? HIVEMIND_LORA_DIR : HIDDEN_LORA_DIR;
  const errors: string[] = [];
  /** R150: the first candidate that exists but this chat may not use (named in the plain message, never its file). */
  let locked: LoraCandidate | undefined;
  let pending: string | undefined;
  const done = (c: LoraCandidate, name: string, source: DownloadedLora['source'] = c.source): DownloadedLora => ({
    name,
    page: c.page,
    sizeBytes: c.sizeBytes ?? 0,
    triggers: c.triggers,
    family: c.family,
    source,
    ...(c.modelId && { modelId: c.modelId }),
    ...(c.versionId && { versionId: c.versionId }),
  });
  /** The listed name of a file (by its name, any folder), visible to this chat or not. */
  const listedAs = async (file: string): Promise<{ name?: string; hidden: boolean } | undefined> => {
    const listed = await o.listLoras!().catch(() => undefined);
    if (!listed) return undefined;
    const usable = usableLoraName(file, listed, mayUse);
    if (usable) return { name: usable, hidden: false };
    return usableLoraName(file, listed, () => true) ? { hidden: true } : { hidden: false };
  };
  // The best one first; when LoRA Manager refuses it (paid, early access, gone, locked here), the next one.
  for (const best of todo.slice(0, 5)) {
    if (o.signal?.aborted) break;
    const key = candidateKey(best);
    const r = await downloadViaLoraManager(o.comfyUrl, best, { folder, fetch: f, ...(o.signal && { signal: o.signal }), ...(o.note && { note: o.note }), ...(o.waitMs !== undefined && { waitMs: o.waitMs }) });
    if (!o.listLoras) {
      // No list to check against (tests, old callers): the old behaviour, but "already exists" is no success.
      if (r.ok) return done(best, r.name ?? `${folder}/${best.file}`);
      errors.push(`${best.page}: ${r.error}`);
      o.skip?.add(key);
      continue;
    }
    if (r.ok || r.kind === 'pending') {
      // Wait until ComfyUI lists it, so the next picture really uses it (its exact listed name).
      if (!r.ok) o.note?.(`${best.title}: still downloading in ComfyUI — waiting for it…`);
      const until = Date.now() + (o.listWaitMs ?? 90_000);
      for (;;) {
        const at = await listedAs(r.ok ? (r.name ?? `${folder}/${best.file}`) : best.file);
        if (at?.name) return done(best, at.name);
        if (at?.hidden) break;
        if (Date.now() >= until || o.signal?.aborted) break;
        await new Promise((res) => setTimeout(res, Math.min(3000, Math.max(50, until - Date.now()))));
      }
      const at = await listedAs(best.file);
      if (at?.hidden) locked ??= best;
      else {
        pending = `${best.title} (${best.page}) is ${r.ok ? 'downloaded but ComfyUI does not list it yet' : 'still downloading in ComfyUI'} — it will be there in a few minutes`;
        o.skip?.add(key);
        break; // never start a second download next to it
      }
      o.skip?.add(key);
      continue;
    }
    o.skip?.add(key);
    if (r.kind === 'exists') {
      // Already in LoRA Manager's library: use it when this chat may, else the next candidate.
      const at = await listedAs(best.file);
      if (at?.name) return done(best, at.name, 'installed');
      locked ??= best;
      continue;
    }
    errors.push(`${best.page}: ${r.kind === 'unreachable' ? `the site or LoRA Manager is not reachable (${r.error})` : r.error}`);
    if (r.kind === 'unreachable') break;
  }
  if (pending) throw new Error(`${pending}. Go on without it for now and say so.`);
  if (locked && !errors.length) throw new Error(lockedMessage(locked));
  if (locked) throw new Error(`${lockedMessage(locked)} (Others failed too: ${errors.join(' | ')})`);
  throw new Error(`LoRA Manager could not download it — ${errors.join(' | ')}`);
}

/** R150: one candidate, the same everywhere (the turn's "already tried" list). */
export const candidateKey = (c: Pick<LoraCandidate, 'source' | 'modelId' | 'versionId' | 'page' | 'file'>) => (c.source === 'civitai' ? `civitai:${c.versionId ?? c.modelId}` : `hf:${c.page}/${c.file}`);

/** R150: the plain message for a LoRA that is there but not for normal chats — never its file, folder or a count. */
export const lockedMessage = (c: Pick<LoraCandidate, 'title' | 'page'>) =>
  `I found ${c.title} (${c.page}) but it cannot be added for normal chats. You can change that on the Models page (needs your PIN), or pick another one.`;
