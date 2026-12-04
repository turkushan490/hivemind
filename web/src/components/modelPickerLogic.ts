// Pure logic of the model picker (no React): turning /api/models or /v1/models data into picker entries, grouping by
// provider, automatic tags, the filter chips and the fuzzy search. Tested in modelPickerLogic.test.ts.
import type { ModelInfo, ProviderInfo } from '@hivemind/shared';

/** One /v1/models entry. A canvas (agent) has no `hivemind.kind`; a single model has `hivemind.kind === 'model'`. */
export interface ModelPickerItem {
  id: string;
  name?: string;
  slug?: string;
  description?: string;
  owned_by?: string;
  hivemind?: {
    kind?: string;
    provider?: string;
    providerKind?: string;
    modelName?: string;
    local?: boolean;
    free?: boolean;
    paid?: boolean;
    uncensored?: boolean;
    colibri?: boolean;
    cpuOnly?: boolean;
    /** Real RAM: the loaded footprint when in memory, else the on-disk file size (bytes). */
    ramBytes?: number;
    vramBytes?: number;
    sizeBytes?: number;
    loaded?: boolean;
    params?: string;
  };
}

export type PickerGroup = 'agents' | 'ollama-cpu' | 'ollama-gpu' | 'colibri' | 'local-other' | 'opencode' | 'anthropic' | 'cloud';

export const GROUP_ORDER: PickerGroup[] = ['agents', 'ollama-cpu', 'ollama-gpu', 'colibri', 'local-other', 'opencode', 'anthropic', 'cloud'];
export const GROUP_LABELS: Record<PickerGroup, string> = {
  agents: 'Agents (workflows)',
  'ollama-cpu': 'Local Ollama · CPU',
  'ollama-gpu': 'Local Ollama · GPU',
  colibri: 'Colibri',
  'local-other': 'Other local',
  opencode: 'OpenCode / online providers',
  anthropic: 'Claude (Anthropic)',
  cloud: 'Other cloud',
};

/** "providerId/model" → the user's own tags (Settings → Models). */
export type ModelTagMap = Record<string, string[]>;
export const tagKey = (providerId: string, model: string) => `${providerId}/${model}`;

export interface PickerEntry {
  /** "providerId/model" for a model, the canvas id for an agent. */
  id: string;
  providerId: string;
  model: string;
  name: string;
  providerName: string;
  group: PickerGroup;
  agent: boolean;
  local: boolean;
  free: boolean;
  /** Online and not free. */
  paid: boolean;
  colibri: boolean;
  kind?: 'image' | 'decision';
  sizeBytes?: number;
  ramBytes?: number;
  loaded?: boolean;
  /** Parameter size, lower case ("35b", "e2b", "1t a32b"), from the provider or the model's name. */
  params?: string;
  /** Tags HiveMind works out by itself (uncensored, censored, fast, small, HiveMind, HiveBot). */
  autoTags: string[];
  /** Tags the user added in Settings → Models. */
  userTags: string[];
}

export const AUTO_TAG_ORDER = ['uncensored', 'censored', 'fast', 'small', 'HiveMind', 'HiveBot'] as const;

const UNCENSORED = /abliterated|uncensored|heretic|unlocked/i;
const DESK = /(^|\/)hivemind-desk-/i;
const FAST_NAME = /flash|mini\b|nano|haiku|instant|turbo|lite\b|-fast\b/i;
const FAST_PROVIDERS = /^(groq|cerebras)/i;

/** Parameter size from a provider's field ("400B") or from the model's name ("qwen3.6-35b-a3b" → "35b"). */
export function paramsOf(model: string, name = '', given?: string): string | undefined {
  if (given?.trim()) return given.trim().toLowerCase();
  const hit = `${model} ${name}`.toLowerCase().match(/(?:^|[^a-z0-9.])((?:\d+x)?e?\d+(?:\.\d+)?[bm])(?![a-z0-9])/);
  return hit?.[1];
}

/** Billions of parameters ("35b" → 35, "e2b" → 2, "8x7b" → 56, "500m" → 0.5); undefined when unknown. */
export function billionsOf(params?: string): number | undefined {
  const m = params?.match(/^(?:(\d+)x)?e?(\d+(?:\.\d+)?)([bmt])/);
  if (!m) return undefined;
  const n = Number(m[2]) * (m[1] ? Number(m[1]) : 1);
  return m[3] === 'm' ? n / 1000 : m[3] === 't' ? n * 1000 : n;
}

export interface AutoTagInput {
  providerId: string;
  model: string;
  name: string;
  local: boolean;
  sizeBytes?: number;
  params?: string;
  loaded?: boolean;
  uncensoredFlag?: boolean;
}

/** The tags HiveMind gives a model by itself. */
export function autoTagsOf(m: AutoTagInput): string[] {
  const tags = new Set<string>();
  const text = `${m.model} ${m.name}`;
  if (m.uncensoredFlag || UNCENSORED.test(text)) tags.add('uncensored');
  // Online APIs filter what they answer; a local model only when it says so (no tag).
  else if (!m.local) tags.add('censored');
  // Cloud "models" in Ollama are a few KB on disk: those sizes say nothing.
  const realSize = m.sizeBytes && m.sizeBytes > 50e6 ? m.sizeBytes : undefined;
  const b = billionsOf(m.params);
  const small = realSize !== undefined ? realSize < 5e9 : b !== undefined && b <= 8;
  if (small) tags.add('small');
  if (FAST_NAME.test(text) || FAST_PROVIDERS.test(m.providerId) || (m.local && small) || m.loaded) tags.add('fast');
  if (DESK.test(m.model)) tags.add('HiveMind');
  if (/hivebot/i.test(text)) tags.add('HiveBot');
  return AUTO_TAG_ORDER.filter((t) => tags.has(t));
}

function groupOf(p: { providerId: string; preset?: string; kind?: string; local: boolean; cpuOnly?: boolean; colibri: boolean; providerName?: string }): PickerGroup {
  if (p.colibri) return 'colibri';
  if (p.kind === 'ollama' && p.local) return p.cpuOnly ? 'ollama-cpu' : 'ollama-gpu';
  if (p.local) return 'local-other';
  if (p.kind === 'anthropic' || /anthropic|claude/i.test(`${p.preset ?? ''} ${p.providerId}`)) return 'anthropic';
  if (/opencode/i.test(`${p.preset ?? ''} ${p.providerId} ${p.providerName ?? ''}`)) return 'opencode';
  return 'cloud';
}

const isColibriPreset = (preset?: string) => !!preset && /^colibri/i.test(preset);

/** Entries from GET /api/models (+ GET /api/providers), the canvas' data. */
export function fromModelInfo(models: ModelInfo[], providers: ProviderInfo[], userTags: ModelTagMap = {}): PickerEntry[] {
  const byId = new Map(providers.map((p) => [p.id, p]));
  return models.map((m) => {
    const p = byId.get(m.providerId);
    const local = p?.local ?? m.sizeBytes !== undefined;
    const colibri = isColibriPreset(p?.preset);
    const params = paramsOf(m.model, m.name, m.params);
    const providerName = p?.name ?? m.providerId;
    return {
      id: tagKey(m.providerId, m.model),
      providerId: m.providerId,
      model: m.model,
      name: m.name || m.model,
      providerName,
      group: groupOf({ providerId: m.providerId, preset: p?.preset, kind: p?.kind, local, cpuOnly: p?.cpuOnly, colibri, providerName }),
      agent: false,
      local,
      free: !!m.free,
      paid: !local && !m.free,
      colibri,
      ...(m.kind && { kind: m.kind }),
      ...(m.sizeBytes !== undefined && { sizeBytes: m.sizeBytes }),
      ...(params && { params }),
      autoTags: autoTagsOf({ providerId: m.providerId, model: m.model, name: m.name, local, sizeBytes: m.sizeBytes, params }),
      userTags: userTags[tagKey(m.providerId, m.model)] ?? [],
    };
  });
}

/** Entries from GET /v1/models (agents and single models), the Chat page's data. */
export function fromV1Items(items: ModelPickerItem[], userTags: ModelTagMap = {}): PickerEntry[] {
  return items.map((it) => {
    const h = it.hivemind ?? {};
    if (h.kind !== 'model') {
      return {
        id: it.id,
        providerId: '',
        model: it.id,
        name: it.name || it.id,
        providerName: 'Agent',
        group: 'agents' as const,
        agent: true,
        local: false,
        free: true,
        paid: false,
        colibri: false,
        autoTags: [],
        userTags: [],
      };
    }
    const slash = it.id.indexOf('/');
    const providerId = h.provider ?? (slash > 0 ? it.id.slice(0, slash) : '');
    const model = slash > 0 ? it.id.slice(slash + 1) : it.id;
    const name = h.modelName || it.name || model;
    const local = !!h.local;
    const colibri = !!h.colibri || h.providerKind === 'colibri';
    const params = paramsOf(model, name, h.params);
    const providerName = it.owned_by ?? providerId;
    return {
      id: it.id,
      providerId,
      model,
      name,
      providerName,
      group: groupOf({ providerId, kind: h.providerKind, local, cpuOnly: h.cpuOnly, colibri, providerName }),
      agent: false,
      local,
      free: !!h.free,
      paid: h.paid ?? (!local && !h.free),
      colibri,
      ...(h.sizeBytes !== undefined && { sizeBytes: h.sizeBytes }),
      ...(h.ramBytes !== undefined && { ramBytes: h.ramBytes }),
      ...(h.loaded && { loaded: true }),
      ...(params && { params }),
      autoTags: autoTagsOf({ providerId, model, name, local, sizeBytes: h.sizeBytes, params, loaded: h.loaded, uncensoredFlag: h.uncensored }),
      userTags: userTags[tagKey(providerId, model)] ?? [],
    };
  });
}

/** Every tag of an entry, automatic first, without case-insensitive duplicates. */
export function tagsOf(e: PickerEntry): string[] {
  const seen = new Set<string>();
  return [...e.autoTags, ...e.userTags].filter((t) => !seen.has(t.toLowerCase()) && seen.add(t.toLowerCase()));
}

// ---- Filter chips ----

export type PickerFilter = 'local' | 'uncensored' | 'colibri' | 'paid' | 'free';
export const FILTERS: { id: PickerFilter; label: string }[] = [
  { id: 'local', label: 'Local' },
  { id: 'uncensored', label: 'Uncensored' },
  { id: 'colibri', label: 'Colibri only' },
  { id: 'paid', label: 'Online paid' },
  { id: 'free', label: 'Online free' },
];

const SOURCE: Record<Exclude<PickerFilter, 'uncensored'>, (e: PickerEntry) => boolean> = {
  local: (e) => e.local,
  colibri: (e) => e.colibri,
  paid: (e) => !e.local && e.paid,
  free: (e) => !e.local && e.free,
};

/**
 * The chips: "where it runs" chips (Local, Colibri only, Online paid, Online free) widen each other (any of them),
 * Uncensored narrows (and). Agents only show with no chip on. No chip = everything.
 */
export function matchesFilters(e: PickerEntry, filters: PickerFilter[]): boolean {
  if (!filters.length) return true;
  if (e.agent) return false;
  if (filters.includes('uncensored') && !tagsOf(e).some((t) => t.toLowerCase() === 'uncensored')) return false;
  const sources = filters.filter((f): f is Exclude<PickerFilter, 'uncensored'> => f !== 'uncensored');
  return !sources.length || sources.some((f) => SOURCE[f](e));
}

// ---- Fuzzy search ----

/** Chars of `needle` in order inside `hay` ("qwn" in "qwen"). */
function subsequence(needle: string, hay: string): boolean {
  let i = 0;
  for (const c of hay) if (c === needle[i] && ++i === needle.length) return true;
  return false;
}

const PARAM_TOKEN = /^(?:\d+x)?e?\d+(?:\.\d+)?[bmt]$/;

/** How well one search word matches an entry: 0 = not at all. */
function wordScore(token: string, e: PickerEntry, words: string[], text: string): number {
  if (PARAM_TOKEN.test(token)) {
    // "35b" means 35b: not 135b, not 3.5b.
    if (e.params === token) return 4;
    const re = new RegExp(`(^|[^0-9.a-z])${token.replace('.', '\\.')}(?![0-9a-z])`);
    return re.test(text) ? 3 : 0;
  }
  let best = 0;
  for (const w of words) {
    if (w === token) return 4;
    if (w.startsWith(token)) best = Math.max(best, 3);
    else if (w.includes(token)) best = Math.max(best, 2);
    else if (token.length >= 3 && subsequence(token, w)) best = Math.max(best, 1);
  }
  if (!best && text.includes(token)) best = 2;
  return best;
}

/** Search score over name, model id, provider, group, tags and parameter size; undefined when a word doesn't match. */
export function searchScore(e: PickerEntry, query: string): number | undefined {
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return 0;
  const text = [e.name, e.model, e.providerName, GROUP_LABELS[e.group], e.params ?? '', ...tagsOf(e), e.free ? 'free' : '', e.local ? 'local' : 'online', e.paid ? 'paid' : '']
    .join(' ')
    .toLowerCase();
  const words = text.split(/[^a-z0-9.]+/).filter(Boolean);
  let total = 0;
  for (const t of tokens) {
    const s = wordScore(t, e, words, text);
    if (!s) return undefined;
    total += s;
  }
  return total;
}

export interface PickerQuery {
  query?: string;
  filters?: PickerFilter[];
  /** Image blocks list only image models; decision blocks only decision models; text (default) the rest. */
  kind?: 'image' | 'text' | 'decision' | 'any';
}

export interface PickerGroupView {
  group: PickerGroup;
  label: string;
  entries: PickerEntry[];
}

/** Entries that pass the kind, the chips and the search, in groups (fixed order), best match first inside a group. */
export function filterAndGroup(entries: PickerEntry[], q: PickerQuery = {}): PickerGroupView[] {
  const want = q.kind ?? 'text';
  const scored: { e: PickerEntry; s: number }[] = [];
  for (const e of entries) {
    if (want !== 'any' && !e.agent && (e.kind ?? 'text') !== want) continue;
    if (!matchesFilters(e, q.filters ?? [])) continue;
    const s = searchScore(e, q.query ?? '');
    if (s === undefined) continue;
    scored.push({ e, s });
  }
  return GROUP_ORDER.map((group) => ({
    group,
    label: GROUP_LABELS[group],
    entries: scored
      .filter((x) => x.e.group === group)
      .sort((a, b) => b.s - a.s || a.e.name.localeCompare(b.e.name))
      .map((x) => x.e),
  })).filter((g) => g.entries.length > 0);
}

/** How many entries (of the right kind) each chip would show, for the counts on the chips. */
export function filterCounts(entries: PickerEntry[], kind: PickerQuery['kind'] = 'text'): Record<PickerFilter, number> {
  const out = { local: 0, uncensored: 0, colibri: 0, paid: 0, free: 0 } as Record<PickerFilter, number>;
  for (const e of entries) {
    if (e.agent || (kind !== 'any' && (e.kind ?? 'text') !== kind)) continue;
    for (const f of FILTERS) if (matchesFilters(e, [f.id])) out[f.id]++;
  }
  return out;
}

/** Cleans a tag the user typed (same rules as the server). */
export function cleanTag(raw: string): string {
  return raw.replace(/[\u0000-\u001f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 24).trim();
}

/** The user's tags with one added (no case-insensitive duplicate) or removed. */
export function withTag(tags: string[], tag: string): string[] {
  const t = cleanTag(tag);
  return !t || tags.some((x) => x.toLowerCase() === t.toLowerCase()) ? tags : [...tags, t];
}
export const withoutTag = (tags: string[], tag: string) => tags.filter((x) => x.toLowerCase() !== tag.toLowerCase());
