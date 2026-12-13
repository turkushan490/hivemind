// R74: a LoRA's Civitai page, read properly once and kept as a "LoRA card": ALL its trigger words (grouped: one group is
// the look of a character, "1girl, short hair, orange hair, yellow jacket"), its base model, the recommended weight, the
// description (plain text) and the prompts + settings of its best example pictures. Both Civitai sites are asked
// (civitai.com and civitai.red, same API and key), the one falls back to the other. No network in here besides `fetch`.
import type { PictureStyle } from './chatImages.js';
import { familyOf, nameWords, type Family } from './picturePlan.js';

type Fetch = typeof fetch;

/** Both Civitai sites: the same API (/api/v1/...) and the same API key. */
export const CIVITAI_HOSTS = ['https://civitai.com', 'https://civitai.red'] as const;

export interface LoraExample {
  prompt: string;
  negative?: string;
  sampler?: string;
  steps?: number;
  cfg?: number;
  /** An NSFW example picture: never shown or used in a locked chat. */
  nsfw?: boolean;
}

export interface LoraCard {
  /** The LoRA name as ComfyUI lists it. */
  name: string;
  /** The Civitai model name. */
  title: string;
  /** The page people can open (on the site that answered). */
  page: string;
  modelId?: number;
  versionId?: number;
  baseModel?: string;
  family?: Family;
  /** Every trigger word / tag, in order, without repeats. */
  triggers: string[];
  /** The trigger words as the author grouped them (one Civitai "trained words" entry each). */
  groups: string[][];
  /** The recommended LoRA weight (from the example pictures, else the description). */
  weight?: number;
  /** The description, as short plain text. */
  description: string;
  /** The top example pictures' prompts and settings. */
  examples: LoraExample[];
  /** The user changed the trigger words in Settings: kept when the card is read again. */
  edited?: boolean;
  /** When it was read (ISO). */
  at: string;
}

interface CivitaiImage {
  nsfw?: boolean | string;
  nsfwLevel?: number | string;
  stats?: { likeCount?: number; heartCount?: number };
  meta?: {
    prompt?: string;
    negativePrompt?: string;
    sampler?: string;
    steps?: number | string;
    cfgScale?: number | string;
    civitaiResources?: { type?: string; weight?: number; modelVersionId?: number }[];
  } | null;
}

interface CivitaiVersion {
  id: number;
  modelId: number;
  name?: string;
  baseModel?: string;
  trainedWords?: string[];
  description?: string | null;
  model?: { name?: string; nsfw?: boolean };
  files?: { name?: string }[];
  images?: CivitaiImage[];
}

/**
 * GET an API path on civitai.com, else civitai.red (an error, a 5xx, a 404 or a refused key on one site: the other).
 * Returns the site that answered with the JSON.
 */
export async function civitaiGet<T>(path: string, o: { key?: string; fetch?: Fetch; signal?: AbortSignal; hosts?: readonly string[] } = {}): Promise<{ host: string; json: T }> {
  const f = o.fetch ?? fetch;
  const errors: string[] = [];
  for (const host of o.hosts ?? CIVITAI_HOSTS) {
    if (o.signal?.aborted) break;
    try {
      const res = await f(`${host}${path}`, {
        headers: { accept: 'application/json', ...(o.key && { authorization: `Bearer ${o.key}` }) },
        signal: o.signal ? AbortSignal.any([o.signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
      });
      if (!res.ok) {
        errors.push(`${new URL(host).host}: HTTP ${res.status}`);
        continue;
      }
      return { host, json: (await res.json()) as T };
    } catch (e) {
      errors.push(`${new URL(host).host}: ${(e as Error).message}`);
    }
  }
  throw new Error(`Civitai: ${errors.join(' | ') || 'cancelled'}`);
}

/** HTML (a Civitai description) → short plain text. */
export function htmlToText(html: string, max = 600): string {
  const text = html
    .replace(/<(?:br|\/p|\/li|\/h\d|\/div)\s*\/?>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

/** "snorlax, closed eyes, pokemon \(creature\)" → its tags. */
export const splitTags = (s: string): string[] =>
  s
    .split(',')
    .map((t) => t.trim().replace(/\s+/g, ' '))
    .filter((t) => t && t.length <= 80);

const num = (v: unknown): number | undefined => {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number.parseFloat(v) : NaN;
  return Number.isFinite(n) ? n : undefined;
};
const median = (xs: number[]): number | undefined => {
  if (!xs.length) return undefined;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};
const round2 = (n: number) => Math.round(n * 100) / 100;
const isNsfw = (i: CivitaiImage) =>
  i.nsfw === true || (typeof i.nsfw === 'string' && i.nsfw !== 'None') || (typeof i.nsfwLevel === 'number' ? i.nsfwLevel > 1 : typeof i.nsfwLevel === 'string' && i.nsfwLevel !== 'None');
const baseOf = (n: string) => n.split(/[\\/]/).pop()!.replace(/\.safetensors$/i, '').toLowerCase();

/**
 * The LoRA weight people use: this version's weight in the example pictures' resources, else the `<lora:file:w>` of
 * the file in their prompts, else a weight named in the description ("weight 0.8", "strength: 0.6-0.8"). 0.3..1.5.
 */
export function recommendedWeight(o: { versionId?: number; files?: string[]; images: CivitaiImage[]; description?: string }): number | undefined {
  const ws: number[] = [];
  const files = (o.files ?? []).map(baseOf);
  for (const i of o.images) {
    const m = i.meta;
    if (!m) continue;
    const r = m.civitaiResources?.find((x) => x.modelVersionId === o.versionId && typeof x.weight === 'number');
    if (r?.weight !== undefined) {
      ws.push(r.weight);
      continue;
    }
    const tags = [...(m.prompt ?? '').matchAll(/<lora:([^:>]+):(-?[\d.]+)[^>]*>/gi)];
    const own = tags.find((t) => files.includes(baseOf(t[1]))) ?? (tags.length === 1 ? tags[0] : undefined);
    const w = own ? num(own[2]) : undefined;
    if (w !== undefined) ws.push(w);
  }
  let w = median(ws.filter((x) => x >= 0.3 && x <= 1.5));
  if (w === undefined && o.description) {
    const said = o.description.match(/\b(?:weight|strength)s?\b[^0-9\n[\]]{0,25}(\d(?:\.\d+)?)/i)?.[1];
    const n = said ? num(said) : undefined;
    if (n !== undefined && n >= 0.3 && n <= 1.5) w = n;
  }
  return w === undefined ? undefined : round2(w);
}

/** The example pictures with a prompt: best liked first, at most `max`. */
export function examplesOf(images: CivitaiImage[], max = 10): LoraExample[] {
  const seen = new Set<string>();
  return images
    .filter((i) => i.meta?.prompt)
    .map((i, n) => ({ i, n, likes: (i.stats?.likeCount ?? 0) + (i.stats?.heartCount ?? 0) }))
    .sort((a, b) => b.likes - a.likes || a.n - b.n)
    .flatMap(({ i }): LoraExample[] => {
      const m = i.meta!;
      const prompt = m.prompt!.trim().slice(0, 1200);
      if (seen.has(prompt)) return [];
      seen.add(prompt);
      const steps = num(m.steps);
      const cfg = num(m.cfgScale);
      return [
        {
          prompt,
          ...(m.negativePrompt && { negative: m.negativePrompt.trim().slice(0, 600) }),
          ...(m.sampler && { sampler: m.sampler }),
          ...(steps !== undefined && { steps }),
          ...(cfg !== undefined && { cfg }),
          ...(isNsfw(i) && { nsfw: true }),
        },
      ];
    })
    .slice(0, max);
}

/**
 * Reads a LoRA's Civitai page through the API: the version (by id, or by the file's SHA-256, or the model's newest),
 * its model (description), and the example pictures (/api/v1/images, with their prompts and settings). `sfw`: NSFW
 * example pictures are left out (the nsfw filter the search uses today).
 */
export async function buildLoraCard(o: {
  name: string;
  versionId?: number;
  modelId?: number;
  sha256?: string;
  key?: string;
  sfw: boolean;
  fetch?: Fetch;
  signal?: AbortSignal;
}): Promise<LoraCard | undefined> {
  const get = <T>(path: string) => civitaiGet<T>(path, { key: o.key, ...(o.fetch && { fetch: o.fetch }), ...(o.signal && { signal: o.signal }) });
  let v: { host: string; json: CivitaiVersion } | undefined;
  if (o.versionId) v = await get<CivitaiVersion>(`/api/v1/model-versions/${o.versionId}`);
  else if (o.sha256) v = await get<CivitaiVersion>(`/api/v1/model-versions/by-hash/${encodeURIComponent(o.sha256)}`);
  else if (o.modelId) {
    const m = await get<{ id: number; name?: string; modelVersions?: CivitaiVersion[] }>(`/api/v1/models/${o.modelId}`);
    const first = m.json.modelVersions?.[0];
    if (first) v = { host: m.host, json: { ...first, modelId: m.json.id, model: { name: m.json.name } } };
  }
  if (!v?.json?.id) return undefined;
  const ver = v.json;
  // The model's own page text (the version's is often only "Initial version.").
  const model = await get<{ name?: string; description?: string }>(`/api/v1/models/${ver.modelId}`).catch(() => undefined);
  const q = new URLSearchParams({ modelVersionId: String(ver.id), limit: '20', sort: 'Most Reactions', ...(o.sfw && { nsfw: 'None' }) });
  const imgs = await get<{ items?: CivitaiImage[] }>(`/api/v1/images?${q}`).catch(() => undefined);
  const images = [...(ver.images ?? []), ...(imgs?.json.items ?? [])].filter((i) => !(o.sfw && isNsfw(i)));
  const groups = (ver.trainedWords ?? []).map(splitTags).filter((g) => g.length);
  const triggers = [...new Set(groups.flat())];
  const description = htmlToText([model?.json.description, ver.description].filter((d): d is string => !!d && !/^<p>\s*initial version\.?\s*<\/p>$/i.test(d)).join('\n'));
  const weight = recommendedWeight({ versionId: ver.id, files: (ver.files ?? []).map((f) => f.name ?? '').filter(Boolean), images, description });
  return {
    name: o.name,
    title: model?.json.name ?? ver.model?.name ?? o.name,
    page: `${v.host}/models/${ver.modelId}?modelVersionId=${ver.id}`,
    modelId: ver.modelId,
    versionId: ver.id,
    ...(ver.baseModel && { baseModel: ver.baseModel, family: familyOf(ver.baseModel) }),
    triggers,
    groups,
    ...(weight !== undefined && { weight }),
    description,
    examples: examplesOf(images),
    at: new Date().toISOString(),
  };
}

/** Words of a LoRA file name that never say which LoRA it is (the search needs the subject's name). */
const NAME_NOISE = /^(?:char|chars|character|lora|loras|lycoris|locon|style|pony|ponyxl|pdxl|illustrious|ilxl|noob|noobai|sdxl|xl|flux|v\d.*|epoch\d*|final|pokemon|anime|nsfw|sfw|concept)$/;

/**
 * R78: a LoRA that is not found by its hash or ids (a local file — "char/Snorlax.safetensors" gave HTTP 404 on both
 * sites): its Civitai model found by NAME on civitai.com, else civitai.red. Only a sure match: a version file with the
 * same name, else a model whose name holds every distinctive word of the file name (the version of the LoRA's family
 * first). Undefined: no sure match.
 */
export async function searchLoraByName(name: string, o: { key?: string; fetch?: Fetch; signal?: AbortSignal; sfw?: boolean } = {}): Promise<{ versionId: number; modelId: number } | undefined> {
  const file = baseOf(name);
  const ws = nameWords(name).filter((w) => !NAME_NOISE.test(w));
  if (!ws.length) return undefined;
  const fam = familyOf(name);
  const q = new URLSearchParams({ query: ws.join(' '), types: 'LORA', limit: '10', ...(o.sfw && { nsfw: 'false' }) });
  type Model = { id: number; name?: string; modelVersions?: { id: number; baseModel?: string; files?: { name?: string }[] }[] };
  const got = await civitaiGet<{ items?: Model[] }>(`/api/v1/models?${q}`, { key: o.key, ...(o.fetch && { fetch: o.fetch }), ...(o.signal && { signal: o.signal }) });
  const items = got.json.items ?? [];
  for (const m of items) for (const v of m.modelVersions ?? []) if ((v.files ?? []).some((f) => baseOf(f.name ?? '') === file)) return { versionId: v.id, modelId: m.id };
  const named = items.find((m) => {
    const mw = new Set((m.name ?? '').toLowerCase().split(/[^a-z0-9à-ÿ]+/));
    return ws.every((w) => mw.has(w));
  });
  const vs = named?.modelVersions ?? [];
  const v = (fam !== 'other' && vs.find((x) => familyOf(x.baseModel ?? '') === fam)) || vs[0];
  return named && v ? { versionId: v.id, modelId: named.id } : undefined;
}

/** What LoRA Manager (in ComfyUI) knows of an installed LoRA: its Civitai ids and the file's SHA-256. */
export async function loraManagerInfo(comfyUrl: string, name: string, o: { fetch?: Fetch; signal?: AbortSignal } = {}): Promise<{ versionId?: number; modelId?: number; sha256?: string } | undefined> {
  const f = o.fetch ?? fetch;
  const want = baseOf(name);
  const q = new URLSearchParams({ search: want, page_size: '50', page: '1' });
  const res = await f(`${comfyUrl.replace(/\/+$/, '')}/api/lm/loras/list?${q}`, { signal: o.signal ?? AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`LoRA Manager: HTTP ${res.status}`);
  const j = (await res.json()) as { items?: { file_name?: string; sha256?: string; civitai?: { id?: number; modelId?: number } | null }[] };
  const it = (j.items ?? []).find((i) => (i.file_name ?? '').toLowerCase() === want);
  if (!it) return undefined;
  return {
    ...(it.civitai?.id && { versionId: it.civitai.id }),
    ...(it.civitai?.modelId && { modelId: it.civitai.modelId }),
    ...(it.sha256 && { sha256: it.sha256 }),
  };
}

const words = (s: string) => new Set(s.toLowerCase().split(/[^a-z0-9à-ÿ]+/).filter((w) => w.length >= 3));
/** A look tag: what a character looks like (hair, eyes, clothes, body, colours), not a pose, scene or quality tag. */
const LOOK =
  /\b(?:hair|bangs|ponytail|twintails|braids?|eyes|pupils|skin|ears|tail|wings|horns|fur|scales|fangs|claws|jacket|coat|shirt|dress|skirt|shorts|pants|uniform|hat|cap|hood|hoodie|scarf|gloves|boots|shoes|socks|thighhighs|sweater|vest|armor|cape|ribbon|bow|glasses|earrings|necklace|choker|collar|tattoo|freckles|beard|mustache|chubby|muscular)\b/i;
const NOT_LOOK = /\b(?:masterpiece|quality|score_\d|source_|rating_|style|artstyle|official art|retro|background|outdoors|indoors|smile|open mouth|closed eyes|looking at viewer|standing|sitting|lying|from (?:above|below|side|behind)|full body|upper body|portrait|close-up)\b/i;

/**
 * The trigger group to use for a request: the one that names most of its words (an outfit the user asked for), else the
 * first group the author wrote (the main look). Never empty when the card has trigger words.
 */
export function cardGroup(card: Pick<LoraCard, 'groups' | 'triggers'>, request = ''): string[] {
  const groups = card.groups.length ? card.groups : card.triggers.length ? [card.triggers] : [];
  if (!groups.length) return [];
  const want = words(request);
  let best = groups[0];
  let bestHits = 0;
  for (const g of groups) {
    const hits = [...words(g.join(' '))].filter((w) => want.has(w)).length;
    if (hits > bestHits) {
      best = g;
      bestHits = hits;
    }
  }
  return best;
}

/** The trigger words for a picture: the chosen group (the character's look), all of it (at most 16 tags). */
export const cardTriggers = (card: Pick<LoraCard, 'groups' | 'triggers'>, request = ''): string[] => cardGroup(card, request).slice(0, 16);

/** The look tags of a card (for the picture check): Danbooru form ("orange hair" → orange_hair). */
export function cardLookTags(card: Pick<LoraCard, 'groups' | 'triggers'>, request = ''): string[] {
  return cardGroup(card, request)
    .filter((t) => LOOK.test(t) && !NOT_LOOK.test(t) && t.split(' ').length <= 4)
    .map((t) => t.toLowerCase().replace(/\\([()])/g, '$1').replace(/\s+/g, '_'));
}

const COLORS = 'red|orange|yellow|green|blue|purple|pink|black|white|grey|gray|brown|blonde|silver|aqua|teal|light blue|dark blue|light brown|dark brown|multicolored|two-tone';
const COLOR_PART = new RegExp(`^(?:${COLORS}) (hair|eyes|skin|fur|jacket|coat|shirt|dress|skirt)$`, 'i');
const LENGTH = /^(?:very short|short|medium|long|very long|absurdly long) hair$/i;

/**
 * The prompt without tags that fight the trigger words: "orange hair" in the trigger words drops "blonde hair",
 * "short hair" drops "long hair". Only whole comma-separated tags are dropped.
 */
export function dropClashes(prompt: string, triggers: string[]): string {
  const own = triggers.map((t) => t.trim().toLowerCase());
  const parts = new Set<string>();
  let length = false;
  for (const t of own) {
    const m = t.match(COLOR_PART);
    if (m) parts.add(m[1].toLowerCase());
    if (LENGTH.test(t)) length = true;
  }
  if (!parts.size && !length) return prompt;
  const kept = prompt.split(',').filter((raw) => {
    const t = raw.trim().toLowerCase();
    if (own.includes(t)) return true;
    const m = t.match(COLOR_PART);
    if (m && parts.has(m[1].toLowerCase())) return false;
    if (length && LENGTH.test(t)) return false;
    return true;
  });
  return kept.join(',').trim();
}

/** Steps and CFG most example pictures used (and the sampler), when they agree enough to borrow. */
export function exampleSettings(card: Pick<LoraCard, 'examples'>, sfw = true): { steps?: number; cfg?: number; sampler?: string } {
  const ex = card.examples.filter((e) => !(sfw && e.nsfw));
  const steps = median(ex.map((e) => e.steps).filter((x): x is number => x !== undefined && x >= 15 && x <= 40));
  const cfg = median(ex.map((e) => e.cfg).filter((x): x is number => x !== undefined && x >= 3 && x <= 9));
  const samplers = new Map<string, number>();
  for (const e of ex) if (e.sampler) samplers.set(e.sampler, (samplers.get(e.sampler) ?? 0) + 1);
  const sampler = [...samplers.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  return { ...(steps !== undefined && { steps: Math.round(steps) }), ...(cfg !== undefined && { cfg: round2(cfg) }), ...(sampler && { sampler }) };
}

/** Fast models (few steps, CFG ~1) keep their own settings: the example pictures' 25 steps / CFG 7 would ruin them. */
const FAST_MODEL = /dmd|lightning|turbo|hyper|lcm|schnell|flash/i;

/**
 * Uses the cards in a picture style: each LoRA at its recommended weight, and the examples' steps/CFG when the model is
 * of the LoRA's family and the style sets none itself. Returns the new style and what changed.
 */
export function styleWithCards(style: PictureStyle, cards: Map<string, LoraCard>, o: { sfw?: boolean } = {}): { style: PictureStyle; changes: string[] } {
  const changes: string[] = [];
  let st: PictureStyle = { ...style, ...(style.loras && { loras: style.loras.map((l) => ({ ...l })) }) };
  for (const l of st.loras ?? []) {
    const w = cards.get(l.name)?.weight;
    if (w !== undefined && Math.abs((l.strength ?? 1) - w) > 0.04) {
      changes.push(`${l.name.split(/[\\/]/).pop()} weight ${l.strength ?? 1} → ${w} (recommended)`);
      l.strength = w;
    }
  }
  const main = st.loras?.[0] ? cards.get(st.loras[0].name) : undefined;
  if (main && st.arch !== 'flux2' && !FAST_MODEL.test(st.model) && main.family && main.family === familyOf(st.model)) {
    const s = exampleSettings(main, o.sfw ?? true);
    if (st.steps === undefined && s.steps !== undefined) {
      st = { ...st, steps: s.steps };
      changes.push(`${s.steps} steps`);
    }
    if (st.cfg === undefined && s.cfg !== undefined) {
      st = { ...st, cfg: s.cfg };
      changes.push(`CFG ${s.cfg}`);
    }
  }
  return { style: st, changes };
}

/** A watch note line for a card. */
export function cardNote(card: LoraCard, request = ''): string {
  const t = cardTriggers(card, request);
  return `LoRA card: ${card.title} — triggers: ${t.length ? t.join(', ') : 'none (use the name)'}${card.weight !== undefined ? `, weight ${card.weight}` : ''}${card.baseModel ? `, ${card.baseModel}` : ''}, from ${card.page.replace(/^https?:\/\//, '')}`;
}

/** The card as text for the model (lora_info). */
export function cardText(card: LoraCard, sfw = true): string {
  const ex = card.examples.filter((e) => !(sfw && e.nsfw)).slice(0, 3);
  const s = exampleSettings(card, sfw);
  return [
    `Civitai: ${card.title} (${card.page})${card.baseModel ? ` — base model ${card.baseModel}` : ''}`,
    card.groups.length ? `Trigger words (groups; the first is the main look — put the whole group in every prompt): ${card.groups.map((g) => `[${g.join(', ')}]`).join(' ')}` : 'No trigger words on Civitai.',
    card.weight !== undefined ? `Recommended weight: ${card.weight}` : '',
    s.steps || s.cfg || s.sampler ? `Example settings: ${[s.sampler, s.steps && `${s.steps} steps`, s.cfg && `CFG ${s.cfg}`].filter(Boolean).join(', ')}` : '',
    card.description ? `About: ${card.description.slice(0, 400)}` : '',
    ...ex.map((e, i) => `Example ${i + 1}: ${e.prompt.slice(0, 300)}${e.negative ? ` | negative: ${e.negative.slice(0, 150)}` : ''}`),
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * The card first when a picture is wrong: a LoRA not at its recommended weight goes to it, and missing trigger words go
 * into the prompt. Undefined when the card has nothing to change (then the usual fixes run).
 */
export function fixFromCard(style: PictureStyle | undefined, prompt: string, card: LoraCard | undefined, request = ''): { style?: PictureStyle; add: string[]; note: string } | undefined {
  if (!card) return undefined;
  const low = prompt.toLowerCase();
  const add = cardTriggers(card, request).filter((t) => !low.includes(t.toLowerCase()));
  let st = style;
  let weight = '';
  const main = style?.loras?.[0];
  if (style && main && card.weight !== undefined && Math.abs((main.strength ?? 1) - card.weight) > 0.04) {
    st = { ...style, loras: style.loras!.map((l, i) => (i === 0 ? { ...l, strength: card.weight } : { ...l })) };
    weight = `LoRA weight ${main.strength ?? 1} → ${card.weight} (its card)`;
  }
  if (!add.length && !weight) return undefined;
  return { ...(st && { style: st }), add, note: [weight, add.length ? `trigger words from its card: ${add.join(', ')}` : ''].filter(Boolean).join('; ') };
}
