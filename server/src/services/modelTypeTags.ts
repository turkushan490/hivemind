// Type tags per model — what a model is FOR: code, chat, planning, vision, image-gen, embedding, decision, tools,
// uncensored, plus size (small/medium/large) and speed (fast/slow). Filled from the model's metadata (Ollama's
// capabilities, its name, its size), from the Model test results, and from an online look-up ("Check online": the
// Ollama library or Hugging Face), which also says when a newer version is out ("renew").
// The chat agent picks by these tags (the coding model by "code", the picture checker by "vision").
import type { ModelInfo } from '@hivemind/shared';
import { getSetting, setSetting } from '../db/index.js';
import { benchTagsFor, byModel, getBench } from '../agent/modelBench.js';
import { trusted } from '../agent/benchScore.js';

export const TYPE_TAGS = ['code', 'chat', 'planning', 'vision', 'image-gen', 'embedding', 'decision', 'tools', 'uncensored', 'small', 'medium', 'large', 'fast', 'slow'] as const;
export type TypeTag = (typeof TYPE_TAGS)[number];

export interface OnlineInfo {
  checkedAt: string;
  source: 'ollama' | 'huggingface';
  url: string;
  description: string;
  tags: TypeTag[];
  /** When the online version was last changed. */
  updatedAt?: string;
  /** A newer version is online than the one on this server. */
  renew?: boolean;
  error?: string;
}
const ONLINE_KEY = 'model.online';

export function onlineInfo(): Record<string, OnlineInfo> {
  try {
    const v = JSON.parse(getSetting(ONLINE_KEY) ?? '{}') as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, OnlineInfo>) : {};
  } catch {
    return {};
  }
}
function saveOnline(key: string, info: OnlineInfo) {
  const all = onlineInfo();
  all[key] = info;
  setSetting(ONLINE_KEY, JSON.stringify(all));
}

/** Tags read from a model's name, description or online tags. */
export function tagsFromText(text: string): TypeTag[] {
  const t = new Set<TypeTag>();
  if (/cod(er|e|ing)|devstral|starcoder|codestral|deepseek-coder|swe/i.test(text)) t.add('code');
  if (/(^|[^a-z])(vl|vision|llava|minicpm-v|moondream|image-text-to-text|multimodal)([^a-z]|$)|-vl\b|qwen\d?(\.\d)?-?vl/i.test(text)) t.add('vision');
  if (/flux|sdxl|stable-diffusion|illustrious|text-to-image|qwen-image|[-_ ]image[-_ ]gen|pony|z-image/i.test(text)) t.add('image-gen');
  if (/embed|bge-|e5-|nomic-embed|sentence-similarity|feature-extraction/i.test(text)) t.add('embedding');
  if (/decision|router|classif|guard/i.test(text)) t.add('decision');
  if (/abliterat|uncensor|heretic|nsfw|unfiltered|dolphin|jailbr/i.test(text)) t.add('uncensored');
  if (/think|reason|r1\b|-r1|qwq|planner|o\d-mini|gpt-oss/i.test(text)) t.add('planning');
  if (/(^|[^a-z])tools?([^a-z]|$)|function[- ]calling|tool[- ]use/i.test(text)) t.add('tools');
  if (/instruct|chat|conversational|text-generation|-it\b|:it\b|\bit-/i.test(text)) t.add('chat');
  return [...t];
}

const billions = (params?: string, name = ''): number | undefined => {
  const m = /(\d+(?:\.\d+)?)\s*([bmt])\b/i.exec(params || name);
  if (!m) return undefined;
  const n = Number(m[1]);
  return /m/i.test(m[2]) ? n / 1000 : /t/i.test(m[2]) ? n * 1000 : n;
};

export interface TypeTagInput {
  providerId: string;
  model: string;
  preset?: string;
  info?: Pick<ModelInfo, 'name' | 'kind' | 'vision' | 'tools' | 'sizeBytes' | 'params'>;
}

/** All type tags of one model: metadata + name + Model test + the online look-up. */
export function typeTagsOf(m: TypeTagInput, online = onlineInfo()): TypeTag[] {
  const key = `${m.providerId}/${m.model}`;
  const text = `${m.model} ${m.info?.name ?? ''}`;
  const t = new Set<TypeTag>(tagsFromText(text));
  if (m.info?.vision) t.add('vision');
  if (m.info?.tools) t.add('tools');
  if (m.info?.kind === 'image') t.add('image-gen');
  if (m.info?.kind === 'decision' || /decision/i.test(`${m.preset ?? ''} ${m.providerId}`)) t.add('decision');
  for (const x of online[key]?.tags ?? []) t.add(x);
  // The Model test knows best what a model can do: its tags count, and a failed tool test removes "tools".
  const bench = benchTagsFor(key);
  for (const x of bench) if ((TYPE_TAGS as readonly string[]).includes(x)) t.add(x as TypeTag);
  // R145: only a trustworthy new-test result may take a tag away (an old one does not count).
  const r = byModel(getBench().results).get(key);
  if (trusted(r, 'tools') && r.tool !== 'native') t.delete('tools');
  // A text model that is not only for code, embeddings, pictures or decisions is a chat model.
  if (!t.has('embedding') && !t.has('image-gen') && !t.has('decision') && !t.has('code')) t.add('chat');
  // Size: from the file (a few-KB cloud stub says nothing) or the parameter count.
  const bytes = m.info?.sizeBytes && m.info.sizeBytes > 50e6 ? m.info.sizeBytes : undefined;
  const b = billions(m.info?.params, text);
  const gb = bytes !== undefined ? bytes / 1e9 : b !== undefined ? b * 0.6 : undefined;
  if (gb !== undefined) t.add(gb < 5 ? 'small' : gb < 20 ? 'medium' : 'large');
  if (!bench.includes('fast') && !bench.includes('slow') && t.has('small')) t.add('fast');
  return TYPE_TAGS.filter((x) => t.has(x));
}

// ---- online look-up ---------------------------------------------------------------------------------------------------
const UA = { 'user-agent': 'HiveMind model check' };

/** "hf.co/owner/repo-GGUF:Q4_K_M" → "owner/repo-GGUF"; a plain Ollama name → undefined. */
export function hfRepoOf(model: string): string | undefined {
  const m = /^(?:hf\.co|huggingface\.co)\/([^/:]+\/[^/:]+)/i.exec(model);
  return m?.[1];
}
/** "qwen3-coder:30b" → "qwen3-coder"; a user's own namespace ("user/model") keeps it. */
export const ollamaNameOf = (model: string) => model.replace(/:.*$/, '');

async function fetchText(url: string, ms = 15_000): Promise<{ status: number; text: string }> {
  const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(ms) });
  return { status: r.status, text: await r.text() };
}

async function fromHuggingFace(repo: string, localModified?: string): Promise<Omit<OnlineInfo, 'checkedAt'>> {
  const { status, text } = await fetchText(`https://huggingface.co/api/models/${repo}`);
  if (status !== 200) throw new Error(`Hugging Face answered ${status}`);
  const j = JSON.parse(text) as { pipeline_tag?: string; tags?: string[]; lastModified?: string; cardData?: { base_model?: string | string[] } };
  const base = Array.isArray(j.cardData?.base_model) ? j.cardData?.base_model[0] : j.cardData?.base_model;
  const all = [j.pipeline_tag ?? '', ...(j.tags ?? []), repo, base ?? ''].join(' ');
  const updatedAt = j.lastModified;
  return {
    source: 'huggingface',
    url: `https://huggingface.co/${repo}`,
    description: [j.pipeline_tag, base && `based on ${base}`].filter(Boolean).join(' · '),
    tags: tagsFromText(all),
    ...(updatedAt && { updatedAt }),
    ...(updatedAt && localModified && Date.parse(updatedAt) > Date.parse(localModified) + 864e5 && { renew: true }),
  };
}

/** "Updated 3 weeks ago" → an ISO date (roughly). */
export function agoToDate(ago: string, now = Date.now()): string | undefined {
  const m = /(\d+|an?|yesterday)\s*(minute|hour|day|week|month|year)?s?\s*ago|yesterday/i.exec(ago);
  if (!m) return undefined;
  if (/yesterday/i.test(m[0])) return new Date(now - 864e5).toISOString();
  const n = /^an?$/i.test(m[1]) ? 1 : Number(m[1]);
  const unit = { minute: 6e4, hour: 36e5, day: 864e5, week: 6048e5, month: 2592e6, year: 31536e6 }[(m[2] ?? 'day').toLowerCase() as 'day'];
  return new Date(now - n * unit).toISOString();
}

async function fromOllamaLibrary(name: string, localModified?: string): Promise<Omit<OnlineInfo, 'checkedAt'>> {
  const path = name.includes('/') ? name : `library/${name}`;
  const { status, text } = await fetchText(`https://ollama.com/${path}`);
  if (status !== 200) throw new Error(`ollama.com answered ${status}`);
  const description = (/<meta name="description" content="([^"]*)"/i.exec(text)?.[1] ?? '').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');
  // Capability badges on the page: tools, vision, thinking, embedding.
  const badges = [...text.matchAll(/(?:x-test-capability|bg-indigo-50)[^>]*>\s*([a-z]+)\s*</gi)].map((m) => m[1].trim().toLowerCase());
  const tags = new Set(tagsFromText(`${name} ${description} ${badges.join(' ')}`));
  if (badges.includes('thinking')) tags.add('planning');
  if (badges.includes('embedding')) tags.add('embedding');
  const ago = /<span[^>]*>\s*((?:\d+|an?)\s+\w+\s+ago|yesterday)\s*<\/span>/i.exec(text)?.[1] ?? '';
  const updatedAt = ago ? agoToDate(ago) : undefined;
  return {
    source: 'ollama',
    url: `https://ollama.com/${path}`,
    description: description.slice(0, 300),
    tags: TYPE_TAGS.filter((x) => tags.has(x)),
    ...(updatedAt && { updatedAt }),
    // "Updated 3 weeks ago" is rough: only a clear week of difference counts as a newer version.
    ...(updatedAt && localModified && Date.parse(updatedAt) > Date.parse(localModified) + 7 * 864e5 && { renew: true }),
  };
}

/** Looks the model up online and stores what it found (tags, description, renew). */
export async function checkOnline(providerId: string, model: string, localModified?: string): Promise<OnlineInfo> {
  const key = `${providerId}/${model}`;
  let info: OnlineInfo;
  try {
    const repo = hfRepoOf(model);
    const found = repo ? await fromHuggingFace(repo, localModified) : await fromOllamaLibrary(ollamaNameOf(model), localModified);
    info = { ...found, checkedAt: new Date().toISOString() };
  } catch (e) {
    // Not every model has a page (own builds, colibri files): it keeps its metadata tags.
    info = { checkedAt: new Date().toISOString(), source: hfRepoOf(model) ? 'huggingface' : 'ollama', url: '', description: '', tags: [], error: (e as Error).message.slice(0, 160) };
  }
  saveOnline(key, info);
  return info;
}
