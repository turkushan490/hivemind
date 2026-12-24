// R150: no LoRA here? Look online and offer it. Searches Civitai (both hosts) and Hugging Face for a subject or style,
// tries simpler spellings, and gives up to 5 real candidates. Nothing is downloaded here: install_lora does that, only
// when the user asked for it (now or earlier in the chat); otherwise the candidates are offered with a button each.
import { familyOf, type Family } from './picturePlan.js';
import { civitaiGet, CIVITAI_HOSTS } from './loraCard.js';
import { candidateKey, searchCivitai, searchHuggingFace, type LoraCandidate } from './loraDownload.js';

type Fetch = typeof fetch;

/** A candidate as the user sees it: c1…c5, and whether it fits the picture model in use. */
export interface FoundLora extends LoraCandidate {
  id: string;
  fits: boolean;
}

/** Words that name the base model or the file kind, not the subject ("nidokingillustrious" → "nidoking"). */
const NOISE = /^(?:illustrious|illu|noobai|noob|pony|ponyxl|sdxl|xl|lora|loras|lycoris|locon|il|v\d+(?:\.\d+)?|safetensors)$/i;
const GLUED = /(?:illustrious|noobai|ponyxl|pony|sdxl|lora|xl)$/i;

/** The subject as written, then simpler: no brackets, split glued words, without "illustrious/pony/lora/xl". */
export function spellings(subject: string): string[] {
  const s = subject.trim().replace(/\s+/g, ' ');
  const out = [s];
  const plain = s
    .replace(/[()[\]{}]/g, ' ')
    .replace(/([a-z])([A-Z][a-z])/g, '$1 $2')
    .replace(/[_\-.,:]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  out.push(plain);
  const words = plain
    .split(' ')
    .map((w) => {
      let x = w;
      while (GLUED.test(x) && x.replace(GLUED, '').length >= 3) x = x.replace(GLUED, '');
      return x;
    })
    .filter((w) => w && !NOISE.test(w));
  out.push(words.join(' '));
  // Without what was in brackets ("Nidoking (Pokemon)" → "Nidoking").
  const bare = s.replace(/\([^)]*\)|\[[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim();
  if (bare && bare !== s) out.push(...spellings(bare).slice(1));
  return [...new Set(out.map((x) => x.trim()).filter((x) => x.length >= 3))].slice(0, 4);
}

/**
 * Up to 5 candidates for a subject: Civitai (civitai.com and civitai.red) and Hugging Face, every spelling until one
 * finds something that fits the family of the picture model in use; those first, then the best rated.
 */
export async function findLoras(o: { subject: string; family: Family; sfw: boolean; civitaiKey?: string; hfToken?: string; fetch?: Fetch; signal?: AbortSignal; max?: number }): Promise<{ list: FoundLora[]; tried: string[]; errors: string[] }> {
  const seen = new Map<string, LoraCandidate>();
  const tried: string[] = [];
  const errors: string[] = [];
  for (const q of spellings(o.subject)) {
    if (o.signal?.aborted) break;
    tried.push(q);
    const got = await Promise.allSettled([
      ...CIVITAI_HOSTS.map((h) => searchCivitai(q, 'any', { key: o.civitaiKey, sfw: o.sfw, hosts: [h], ...(o.fetch && { fetch: o.fetch }), ...(o.signal && { signal: o.signal }) })),
      searchHuggingFace(q, 'any', { token: o.hfToken, ...(o.fetch && { fetch: o.fetch }), ...(o.signal && { signal: o.signal }) }),
    ]);
    for (const r of got) {
      if (r.status === 'rejected') errors.push(String((r.reason as Error)?.message ?? r.reason));
      else for (const c of r.value) if (!seen.has(candidateKey(c))) seen.set(candidateKey(c), c);
    }
    if ([...seen.values()].some((c) => c.family === o.family)) break;
  }
  const list = [...seen.values()]
    .sort((a, b) => Number(b.family === o.family) - Number(a.family === o.family) || Number(b.triggers.length > 0) - Number(a.triggers.length > 0) || b.score - a.score)
    .slice(0, o.max ?? 5)
    .map((c, i) => ({ ...c, id: `c${i + 1}`, fits: c.family === o.family }));
  // Every site failed: say so (a site that answered with nothing is no error).
  return { list, tried, errors: list.length ? [] : [...new Set(errors)] };
}

const mb = (b?: number) => (b ? `${(b / 1024 ** 2).toFixed(0)} MB` : 'size unknown');
const site = (c: LoraCandidate) => (c.source === 'civitai' ? new URL(c.page).host : 'huggingface.co');

/** The candidates as the tool answer (one line each, real links). */
export function candidateText(list: FoundLora[], family: Family): string {
  return list
    .map(
      (c) =>
        `${c.id}. ${c.title} — ${site(c)} — ${c.page}\n   ${c.family}${c.fits ? ` (fits the picture model in use: ${family})` : ` (does NOT fit the picture model in use: ${family})`}, ${mb(c.sizeBytes)}, ${c.likes ?? 0} likes, ${c.downloads ?? 0} downloads${c.triggers.length ? `, trigger words: ${c.triggers.slice(0, 4).join(', ')}` : ''}`,
    )
    .join('\n');
}

export const NO_LORA_BUTTON = 'Go on without a LoRA';
/** The offer: one button per candidate and one to go on without. */
export const offerButtons = (list: FoundLora[]) => [...list.map((c) => `Download ${c.title}`.slice(0, 80)), NO_LORA_BUTTON];
export function offerQuestion(subject: string, list: FoundLora[]): string {
  const lines = list.map((c) => `- ${c.title} — ${site(c)}, ${mb(c.sizeBytes)} (${c.family}${c.fits ? '' : ', another base model'}) — ${c.page}`);
  return `No LoRA for ${subject} is installed here, but I found ${list.length === 1 ? 'this one' : 'these'} online:\n${lines.join('\n')}\nShall I download one?`;
}

/**
 * R150: may it download right away? When the user asked to find/get/download a LoRA, now or earlier in the chat
 * ("search online if we don't have one"), or pressed a "Download …" button. "Try a different LoRA" alone is no.
 */
export function mayDownload(said: string): boolean {
  // R168: "don't download a LoRA" / "without downloading" is no yes.
  const t = said
    .slice(-8000)
    .split(/(?<=[.?!\n,;])/)
    .filter((s) => !/\b(?:don'?t|do not|never|not|without|no|niet|geen|zonder|nooit)\b[^\n]{0,30}\b(?:download|install|search|zoek|look)\w*/i.test(s))
    .join('');
  return (
    /\b(?:find|get|grab|fetch|download|install|search(?: for)?|look (?:for|up)|zoek(?:en)?|haal)\b[^.?!\n]{0,60}\bloras?\b/i.test(t) ||
    /\bloras?\b[^.?!\n]{0,60}\b(?:download|install|online)\b/i.test(t) ||
    /\b(?:search|look|check|find|zoek)\w*\b[^.?!\n]{0,40}\bonline\b|\bonline\b[^.?!\n]{0,20}\b(?:search|zoek)\w*/i.test(t) ||
    /\bdownload (?:one|it|that|this)\b/i.test(t) ||
    /(?:^|\n)\s*download\b/i.test(t)
  );
}

/** A "Download <title>" button press is a yes for that one LoRA only. */
const BUTTON = /^\s*download\s+\S/i;
/**
 * R168: may this turn download without asking first? Yes when THIS message asks for it, or an earlier one gave a standing
 * wish ("search online if we don't have one"). An earlier button press or an earlier "download a Gengar LoRA" was about
 * that LoRA only. `now` = the newest message (else the last line of `said`).
 */
export function downloadAsked(said: string, now?: string): boolean {
  const lines = said.split('\n');
  const last = now ?? lines.at(-1) ?? '';
  if (mayDownload(last)) return true;
  const earlier = now === undefined ? lines.slice(0, -1) : lines;
  return earlier.some((l) => !BUTTON.test(l) && /\b(?:if|when|whenever|always|als|wanneer|altijd)\b/i.test(l) && mayDownload(l));
}

/** R168: the answer to an offer: the LoRA the user picked, none, or undefined (they said something else). */
export function offerAnswer(list: FoundLora[], text: string): { pick?: FoundLora } | undefined {
  const t = text.trim();
  if (t === NO_LORA_BUTTON || /^(?:no|nope|nee|without|zonder|skip|go on)\b/i.test(t)) return {};
  if (/\b(?:don'?t|do not|niet|geen)\b/i.test(t)) return undefined;
  const byButton = BUTTON.test(t) ? list.find((c) => t.toLowerCase().startsWith(`download ${c.title}`.slice(0, 80).toLowerCase())) : undefined;
  const nr = t.match(/^(?:download\s+)?(?:the\s+)?(?:number\s+|nr\.?\s*|c)?([1-5])\b/i)?.[1];
  const pick = byButton ?? (nr ? list[Number(nr) - 1] : undefined) ?? (/^(?:yes|yeah|yep|ok(?:ay)?|sure|please|ja|graag|download (?:it|that|this|one))\b/i.test(t) ? list[0] : undefined);
  return pick && { pick };
}

/** The candidates offered per chat (a button press comes back as the next message), for 2 hours. */
const offered = new Map<string, { at: number; list: FoundLora[] }>();
export function rememberCandidates(chatId: string, list: FoundLora[]): void {
  if (!list.length) return;
  offered.set(chatId, { at: Date.now(), list });
  for (const [k, v] of offered) if (Date.now() - v.at > 2 * 3600_000) offered.delete(k);
}

/** A candidate by its id ("c2"), its link, its title or the "Download <title>" button text. */
export function pickCandidate(chatId: string, ref: string): FoundLora | undefined {
  const list = offered.get(chatId)?.list ?? [];
  const r = ref.trim().replace(/^download\s+/i, '').trim().toLowerCase();
  if (!r) return undefined;
  return (
    list.find((c) => c.id === r || c.id === `c${r}`) ??
    list.find((c) => c.page.toLowerCase() === r.replace(/\/+$/, '') || c.url.toLowerCase() === r) ??
    list.find((c) => c.title.toLowerCase() === r || c.title.slice(0, 71).toLowerCase() === r) ??
    list.find((c) => r.length >= 6 && c.title.toLowerCase().startsWith(r))
  );
}

export type LoraLink = { site: 'civitai'; modelId?: number; versionId?: number } | { site: 'huggingface'; repo: string; file?: string } | { site: 'other'; host: string };

/** A Civitai or Hugging Face link → what it points at; any other link: 'other'. Not a link: undefined. */
export function parseLoraLink(text: string): LoraLink | undefined {
  const m = /https?:\/\/[^\s)>"']+/i.exec(text.trim());
  if (!m) return undefined;
  let u: URL;
  try {
    u = new URL(m[0]);
  } catch {
    return undefined;
  }
  const host = u.host.replace(/^www\./, '').toLowerCase();
  if (host === 'civitai.com' || host === 'civitai.red') {
    const download = /\/api\/download\/models\/(\d+)/.exec(u.pathname)?.[1];
    const model = download ? undefined : /\/models\/(\d+)/.exec(u.pathname)?.[1];
    const version = u.searchParams.get('modelVersionId') ?? download ?? /\/model-versions\/(\d+)/.exec(u.pathname)?.[1];
    if (!model && !version) return { site: 'other', host };
    return { site: 'civitai', ...(model && { modelId: Number(model) }), ...(version && { versionId: Number(version) }) };
  }
  if (host === 'huggingface.co') {
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts.length < 2 || ['api', 'datasets', 'spaces'].includes(parts[0])) return { site: 'other', host };
    const repo = `${parts[0]}/${parts[1]}`;
    const file = (parts[2] === 'resolve' || parts[2] === 'blob') && parts.length > 4 ? decodeURIComponent(parts.slice(4).join('/')) : undefined;
    return { site: 'huggingface', repo, ...(file && { file }) };
  }
  return { site: 'other', host };
}

const civitaiFam = (base: string): Family =>
  /illustrious|noob/i.test(base) ? 'illustrious' : /pony/i.test(base) ? 'pony' : /flux/i.test(base) ? 'flux' : /sd ?1\.5/i.test(base) ? 'sd15' : /sd ?3/i.test(base) ? 'sd3' : /sdxl/i.test(base) ? 'sdxl' : 'other';

/**
 * A link the user or a web page gave → a candidate, with the same checks as a search: only Civitai and Hugging Face,
 * only a LoRA, only a .safetensors file (a SafeTensor on Civitai), not NSFW in a normal chat.
 */
export async function candidateFromLink(link: string, o: { sfw: boolean; civitaiKey?: string; hfToken?: string; fetch?: Fetch; signal?: AbortSignal }): Promise<LoraCandidate> {
  const p = parseLoraLink(link);
  if (!p) throw new Error(`"${link}" is not a link`);
  if (p.site === 'other') throw new Error(`Only Civitai and Hugging Face LoRA links can be installed (not ${p.host})`);
  const f = o.fetch ?? fetch;
  if (p.site === 'civitai') {
    type Ver = { id: number; modelId?: number; baseModel?: string; trainedWords?: string[]; files?: { name: string; sizeKB?: number; type?: string; downloadUrl: string; metadata?: { format?: string } }[] };
    type Model = { id: number; name: string; type?: string; nsfw?: boolean; stats?: { thumbsUpCount?: number; downloadCount?: number }; modelVersions?: Ver[] };
    const opts = { key: o.civitaiKey, fetch: f, ...(o.signal && { signal: o.signal }) };
    let modelId = p.modelId;
    if (!modelId && p.versionId) modelId = (await civitaiGet<Ver>(`/api/v1/model-versions/${p.versionId}`, opts)).json.modelId;
    if (!modelId) throw new Error('That Civitai link does not name a model');
    const { host, json: m } = await civitaiGet<Model>(`/api/v1/models/${modelId}`, opts);
    if (m.type && !/lora|locon|lycoris|dora/i.test(m.type)) throw new Error(`${m.name} is a ${m.type}, not a LoRA`);
    if (o.sfw && m.nsfw) throw new Error(`${m.name} is marked NSFW: not for a normal chat`);
    const v = (p.versionId && m.modelVersions?.find((x) => x.id === p.versionId)) || m.modelVersions?.[0];
    const file = v?.files?.find((x) => /\.safetensors$/i.test(x.name) && (x.metadata?.format ?? 'SafeTensor') === 'SafeTensor' && (x.type ?? 'Model') === 'Model');
    if (!v || !file) throw new Error(`${m.name} has no .safetensors file (only .safetensors LoRAs are installed)`);
    return {
      source: 'civitai',
      page: `${host}/models/${m.id}`,
      url: file.downloadUrl,
      title: m.name,
      file: file.name,
      family: civitaiFam(v.baseModel ?? ''),
      triggers: (v.trainedWords ?? []).flatMap((t) => t.split(',')).map((t) => t.trim()).filter(Boolean),
      modelId: m.id,
      versionId: v.id,
      ...(file.sizeKB && { sizeBytes: Math.round(file.sizeKB * 1024) }),
      score: m.stats?.thumbsUpCount ?? 0,
      likes: m.stats?.thumbsUpCount ?? 0,
      downloads: m.stats?.downloadCount ?? 0,
    };
  }
  const auth: Record<string, string> = o.hfToken ? { authorization: `Bearer ${o.hfToken}` } : {};
  const res = await f(`https://huggingface.co/api/models/${p.repo}`, { headers: { accept: 'application/json', ...auth }, signal: o.signal ? AbortSignal.any([o.signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`Hugging Face: HTTP ${res.status} for ${p.repo}`);
  const m = (await res.json()) as { id: string; likes?: number; downloads?: number; tags?: string[]; siblings?: { rfilename: string }[]; cardData?: { instance_prompt?: string; base_model?: string | string[] } };
  const files = (m.siblings ?? []).map((s) => s.rfilename);
  if (p.file && !/\.safetensors$/i.test(p.file)) throw new Error(`${p.file} is not a .safetensors file (only .safetensors LoRAs are installed)`);
  const file = p.file ? files.find((n) => n === p.file) : files.find((n) => /\.safetensors$/i.test(n) && !n.includes('/'));
  if (!file) throw new Error(`${p.repo} has no .safetensors file${p.file ? ` called ${p.file}` : ''}`);
  const base = [m.cardData?.base_model, ...(m.tags ?? []).filter((t) => t.startsWith('base_model:'))].flat().filter(Boolean).join(' ');
  return {
    source: 'huggingface',
    page: `https://huggingface.co/${p.repo}`,
    url: `https://huggingface.co/${p.repo}/resolve/main/${encodeURIComponent(file)}`,
    title: p.repo,
    file,
    family: familyOf(base, p.repo),
    triggers: m.cardData?.instance_prompt ? [m.cardData.instance_prompt] : [],
    score: (m.likes ?? 0) * 5,
    likes: m.likes ?? 0,
    downloads: m.downloads ?? 0,
  };
}
