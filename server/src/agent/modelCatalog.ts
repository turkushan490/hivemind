// R84 — the model catalog: one place that knows per model its size, where it runs, context, speed, type tags, user
// tags and Model test scores (with the strengths / weaknesses lines). The chat agent reads it through list_models /
// model_details and picks a model per sub-task (plan, code, vision check, memory, writing, picture prompts) with
// pick_model; code validates every pick. The user's own pick or a pinned model always wins (the agent never changes it).
import type { User } from '../api/auth.js';
import { recordLine, records } from './modelSheets.js';
import { BENCHMARKS, byModel, getBench, type Benchmark, type BenchCase, type BenchResult } from './modelBench.js';
import { agentScores, fullRating } from '@hivemind/shared';
import { getAgentRuns } from './agentScores.js';
import { isV2, trusted } from './benchScore.js';

export interface CatalogEntry {
  /** "providerId/model" */
  id: string;
  sizeGB?: number;
  params?: string;
  quant?: string;
  where: 'gpu' | 'cpu' | 'cloud';
  ctx?: number;
  tps?: number | null;
  loadMs?: number | null;
  typeTags: string[];
  userTags: string[];
  scores: Partial<Record<Benchmark, number>>;
  cases?: Partial<Record<Benchmark, BenchCase[]>>;
  overall?: number;
  strengths: string[];
  weaknesses: string[];
  tested?: string;
  /** R145: how sure the (new-test) rating is; or why the result there is does not count. */
  sure?: 'low' | 'medium' | 'high';
  untrusted?: string;
  /** R91: GPU room right now — on the GPU already, fits in the free VRAM, or would wait for the GPU / run on the CPU. */
  room?: 'loaded' | 'fits' | 'wait';
  /** R126: what the user's own ratings say, in one line, and the kinds of work it keeps failing at. */
  record?: string;
  avoid?: ('chat' | 'code')[];
}

export const NEEDS = ['chat', 'code', 'vision', 'tools', 'thinking', 'uncensored', 'planning', 'decisions', 'memory', 'long', 'writing', 'instructions', 'fast', 'small'] as const;
export type Need = (typeof NEEDS)[number];
export const TASKS = ['plan', 'code', 'vision', 'memory', 'writing', 'picture-prompts', 'decisions'] as const;
export type Task = (typeof TASKS)[number];

/** Which Model test benchmarks say how good a model is at a need. */
const NEED_BENCH: Partial<Record<Need, Benchmark[]>> = {
  chat: ['chat'],
  code: ['code'],
  tools: ['tools'],
  planning: ['planning'],
  decisions: ['decisions'],
  memory: ['memory'],
  long: ['long'],
  writing: ['chat', 'instructions'],
  instructions: ['instructions'],
  vision: ['vision'],
};
/** Needs a model must HAVE (a tag), not just score on. */
const HARD: Partial<Record<Need, (e: CatalogEntry) => boolean>> = {
  // R91: a model that passed the vision benchmark can see, tag or not.
  vision: (e) => e.typeTags.includes('vision') || (e.scores.vision ?? 0) >= 50,
  uncensored: (e) => e.typeTags.includes('uncensored') || e.userTags.some((t) => /uncensored|abliterated|nsfw/i.test(t)),
  thinking: (e) => e.typeTags.includes('thinking') || /think|qwq|deepseek-r1|-r1\b|reason/i.test(e.id),
};
const TASK_NEEDS: Record<Task, { small: Need[]; big: Need[] }> = {
  plan: { small: ['planning', 'tools', 'fast'], big: ['planning', 'decisions', 'tools', 'vision'] },
  code: { small: ['code', 'tools'], big: ['code', 'tools', 'planning'] },
  vision: { small: ['vision', 'fast'], big: ['vision', 'instructions'] },
  memory: { small: ['memory', 'fast'], big: ['memory', 'long'] },
  writing: { small: ['writing'], big: ['writing', 'long'] },
  'picture-prompts': { small: ['instructions', 'writing', 'fast'], big: ['instructions', 'writing'] },
  decisions: { small: ['decisions', 'fast'], big: ['decisions', 'instructions'] },
};

/** The lock of the chat a model is used in: a model the user tagged "unlocked-only" is never offered to a locked chat. */
export type Lock = 'locked' | 'unlocked';
const unlockedOnly = (e: CatalogEntry) => e.userTags.some((t) => /^unlocked[- ]?only$/i.test(t));
const notChat = (e: CatalogEntry) => e.typeTags.some((t) => t === 'embedding' || t === 'image-gen') || (e.typeTags.includes('decision') && !e.typeTags.includes('chat'));

/** How well one model fits one need, 0..100: its benchmark score; a tag without a test counts 55, nothing 25. */
export function needScore(e: CatalogEntry, n: Need): number {
  // R91: vision is a must-have AND a score: of the models that can see, the better seer ranks first.
  if (n === 'vision') return HARD.vision!(e) ? (e.scores.vision ?? 55) : 0;
  if (HARD[n]) return HARD[n]!(e) ? 100 : 0;
  if (n === 'fast') return e.tps == null ? (e.typeTags.includes('fast') ? 60 : 35) : Math.min(100, Math.round(e.tps * 2.5));
  if (n === 'small') return e.sizeGB === undefined ? 40 : Math.max(0, Math.round(100 - e.sizeGB * 5));
  const b = (NEED_BENCH[n] ?? []).map((k) => e.scores[k]).filter((x): x is number => x !== undefined);
  if (b.length) return Math.round(b.reduce((a, c) => a + c, 0) / b.length);
  const tag = n === 'writing' ? 'chat' : n;
  return e.typeTags.includes(tag) || e.userTags.includes(tag) ? 55 : 25;
}

export interface Ranked {
  entry: CatalogEntry;
  fit: number;
  per: Partial<Record<Need, number>>;
}
/** The models that can do the needs, best first. Locked chats never get an "unlocked-only" model. */
export function rankModels(list: CatalogEntry[], needs: Need[], o: { lock: Lock; maxGB?: number; big?: boolean } = { lock: 'locked' }): Ranked[] {
  const ns = needs.length ? needs : (['chat'] as Need[]);
  const out: Ranked[] = [];
  for (const e of list) {
    if (notChat(e)) continue;
    if (o.lock === 'locked' && unlockedOnly(e)) continue;
    if (o.maxGB !== undefined && e.sizeGB !== undefined && e.sizeGB > o.maxGB) continue;
    if (ns.some((n) => HARD[n] && !HARD[n]!(e))) continue;
    const per: Partial<Record<Need, number>> = {};
    for (const n of ns) per[n] = needScore(e, n);
    const soft = ns.filter((n) => !HARD[n] || n === 'vision');
    let fit = soft.length ? soft.reduce((a, n) => a + per[n]!, 0) / soft.length : 70;
    // A big task leans to the bigger model, a small one to the quicker one.
    if (o.big && e.sizeGB !== undefined) fit += Math.min(10, e.sizeGB / 3);
    if (!o.big && e.tps) fit += Math.min(5, e.tps / 10);
    // R91: a quick task never waits for the GPU when another model fits right now (a big one may wait).
    if (e.room === 'wait') fit -= o.big ? 5 : 30;
    else if (e.room === 'loaded' && !o.big) fit += 5;
    // R90: an unlocked chat leans hard to uncensored/abliterated models, so a pick never refuses the user.
    if (o.lock === 'unlocked' && HARD.uncensored!(e)) fit += 20;
    // R126: the user's ratings: a model that keeps going wrong at this kind of work goes to the back.
    if (e.avoid?.includes(ns.includes('code') ? 'code' : 'chat')) fit -= 40;
    out.push({ entry: e, fit: Math.round(fit), per });
  }
  return out.sort((a, b) => b.fit - a.fit || (a.entry.sizeGB ?? 99) - (b.entry.sizeGB ?? 99));
}

const short = (id: string) => id.split('/').slice(1).join('/') || id;
const gb = (e: CatalogEntry) => (e.sizeGB !== undefined ? `${e.sizeGB < 10 ? e.sizeGB.toFixed(1) : Math.round(e.sizeGB)} GB` : '? GB');
const roomNote = (e: CatalogEntry) => (e.room === 'wait' ? '⏳ would wait for the GPU / run on CPU' : e.room === 'loaded' ? 'on the GPU now' : '');
const scoreLine = (e: CatalogEntry, keys?: Benchmark[]) =>
  (keys ?? BENCHMARKS.filter((b) => e.scores[b] !== undefined))
    .filter((b) => e.scores[b] !== undefined)
    .map((b) => `${b} ${e.scores[b]}%`)
    .join(', ') || 'not tested yet';

/** list_models: a short ranked table. */
export function catalogTable(ranked: Ranked[], needs: Need[], max = 8): string {
  if (!ranked.length) return `No installed model fits ${needs.join(' + ') || 'that'}.`;
  const rows = ranked.slice(0, max).map((r, i) => {
    const e = r.entry;
    const bench = needs.flatMap((n) => NEED_BENCH[n] ?? []);
    const facts = [gb(e), e.where, roomNote(e), e.tps ? `${e.tps} tok/s` : '', e.ctx ? `ctx ${Math.round(e.ctx / 1024)}k` : ''].filter(Boolean).join(', ');
    const notes = [...e.strengths.slice(0, 1), ...e.weaknesses.slice(0, 1)].join('; ');
    return `${i + 1}. ${e.id} — fit ${r.fit} · ${facts} · ${scoreLine(e, bench.length ? [...new Set(bench)] : undefined)}${e.typeTags.length ? ` · tags: ${e.typeTags.join(' ')}` : ''}${notes ? ` · ${notes}` : ''}`;
  });
  return `Models for ${needs.join(' + ') || 'chat'} (best first):\n${rows.join('\n')}${ranked.length > max ? `\n(+${ranked.length - max} more)` : ''}`;
}

/** model_details: everything known about one model, with the failed test cases (the WHY). */
export function modelDetails(list: CatalogEntry[], name: string): string {
  const q = name.trim().toLowerCase();
  const e = list.find((x) => x.id.toLowerCase() === q) ?? list.find((x) => short(x.id).toLowerCase() === q) ?? list.find((x) => x.id.toLowerCase().includes(q));
  if (!e) return `No installed model "${name}". Use list_models to see them.`;
  const lines = [
    `${e.id}`,
    `size ${gb(e)}${e.params ? ` (${e.params})` : ''}${e.quant ? ` ${e.quant}` : ''} · runs on ${e.where}${e.ctx ? ` · context ${e.ctx}` : ''}`,
    ...(e.room ? [`GPU now: ${e.room === 'wait' ? 'does not fit in the free GPU memory — would wait for the GPU / run on CPU' : e.room === 'loaded' ? 'loaded on the GPU' : 'fits in the free GPU memory'}`] : []),
    `speed: ${e.tps ? `${e.tps} tok/s` : '?'}${e.loadMs ? `, cold load ${Math.round(e.loadMs / 1000)} s` : ''}`,
    `type tags: ${e.typeTags.join(', ') || '—'}${e.userTags.length ? ` · user tags: ${e.userTags.join(', ')}` : ''}`,
    e.untrusted
      ? `Model test${e.tested ? ` (${e.tested.slice(0, 10)})` : ''}: ${e.untrusted}`
      : `Model test${e.tested ? ` (${e.tested.slice(0, 10)})` : ''}: ${scoreLine(e)}${e.overall !== undefined ? ` · rating ${e.overall}${e.sure ? ` (${e.sure} sure)` : ''}` : ''}`,
  ];
  if (e.strengths.length) lines.push(`strengths: ${e.strengths.join('; ')}`);
  if (e.weaknesses.length) lines.push(`weaknesses: ${e.weaknesses.join('; ')}`);
  if (e.record) lines.push(`the user's own ratings: ${e.record}`);
  const failed = Object.entries(e.cases ?? {}).flatMap(([, cs]) => (cs ?? []).filter((c) => !c.ok).map((c) => `- ${c.name}: ${c.why}`));
  if (failed.length) lines.push(`failed cases:\n${failed.slice(0, 10).join('\n')}`);
  return lines.join('\n');
}

export interface Pick {
  model: string;
  reason: string;
  /** "🧠 planning with X — tools 95%, planning 88%, 9 GB" */
  note: string;
}
const TASK_WORD: Record<Task, string> = { plan: 'planning', code: 'coding', vision: 'checking pictures', memory: 'memory', writing: 'writing', 'picture-prompts': 'picture prompts', decisions: 'deciding' };
export function pickNote(e: CatalogEntry, task: Task, needs: Need[]): string {
  const bench = [...new Set(needs.flatMap((n) => NEED_BENCH[n] ?? []))].filter((b) => e.scores[b] !== undefined);
  return `🧠 ${TASK_WORD[task]} with ${short(e.id)} — ${[bench.map((b) => `${b} ${e.scores[b]}%`).join(', ') || 'not tested yet', gb(e), roomNote(e)].filter(Boolean).join(', ')}`;
}

/** The best model for a sub-task, or a check of the one the agent asked for (installed, fits, allowed in this chat). */
export function pickForTask(list: CatalogEntry[], task: Task, o: { lock: Lock; big?: boolean; want?: string; maxGB?: number }): Pick | { error: string; alternatives: string[] } {
  const needs = TASK_NEEDS[task][o.big ? 'big' : 'small'];
  // Hard needs only (vision) decide what is allowed; the soft ones rank.
  // R125/R126: only a model without content limits is picked. A locked chat with none that can do it takes another.
  const fitting = rankModels(list, needs, { lock: o.lock, big: o.big, maxGB: o.maxGB });
  const open = fitting.filter((r) => HARD.uncensored!(r.entry));
  const allowed = open.length || o.lock === 'unlocked' ? open : fitting;
  const limited = (e: CatalogEntry) => !HARD.uncensored!(e) && (open.length > 0 || o.lock === 'unlocked');
  if (o.want) {
    const q = o.want.trim().toLowerCase();
    const e = list.find((x) => x.id.toLowerCase() === q || short(x.id).toLowerCase() === q);
    const alt = allowed.slice(0, 3).map((r) => r.entry.id);
    if (!e) return { error: `"${o.want}" is not installed`, alternatives: alt };
    if (o.lock === 'locked' && unlockedOnly(e)) return { error: `${short(e.id)} is marked unlocked-only`, alternatives: alt };
    if (limited(e)) return { error: `${short(e.id)} has content limits (it refuses things): only unrestricted models are picked`, alternatives: alt };
    if (notChat(e)) return { error: `${short(e.id)} is not a chat model`, alternatives: alt };
    if (o.maxGB !== undefined && e.sizeGB !== undefined && e.sizeGB > o.maxGB) return { error: `${short(e.id)} (${gb(e)}) does not fit (max ${o.maxGB} GB)`, alternatives: alt };
    const missing = needs.filter((n) => HARD[n] && !HARD[n]!(e));
    if (missing.length) return { error: `${short(e.id)} cannot do ${missing.join(', ')}`, alternatives: alt };
    return { model: e.id, reason: 'asked for by the agent', note: pickNote(e, task, needs) };
  }
  const best = allowed[0];
  if (!best) return { error: `no installed model can do ${needs.join(' + ')}`, alternatives: [] };
  return { model: best.entry.id, reason: `best fit (${best.fit}) for ${needs.join(' + ')}`, note: pickNote(best.entry, task, needs) };
}

/** For a plan of unknown size: the big planner and the fast one, so the agent can ask the user with two buttons. */
export function planChoices(all: CatalogEntry[], lock: Lock): { big?: CatalogEntry; fast?: CatalogEntry } {
  const open = all.filter((e) => HARD.uncensored!(e) && !(lock === 'locked' && unlockedOnly(e)));
  const list = open.length > 1 || lock === 'unlocked' ? open : all;
  const big = rankModels(list, TASK_NEEDS.plan.big.filter((n) => n !== 'vision'), { lock, big: true })[0]?.entry;
  const fast = rankModels(list, TASK_NEEDS.plan.small, { lock }).find((r) => r.entry.id !== big?.id)?.entry;
  return { big, fast };
}

/** One entry from what the providers list + the type tags + the user tags + the Model test. */
export function entryOf(
  id: string,
  info: { sizeBytes?: number; params?: string; quant?: string; contextLength?: number },
  o: { cpu?: boolean; local?: boolean; typeTags: string[]; userTags: string[]; bench?: BenchResult },
): CatalogEntry {
  // R145: only a trustworthy result of the new test (v2, not "low" sure) gives scores to rank by; an old or unsure one
  // is shown as such and ranks like an untested model. Speed (tok/s, load) is measured either way.
  const r = o.bench;
  const good = trusted(r);
  const scores: CatalogEntry['scores'] = {};
  const cases: CatalogEntry['cases'] = {};
  for (const b of BENCHMARKS) {
    const s = r?.scores[b];
    if (!s || !good || s.notRun) continue;
    scores[b] = s.pct;
    if (s.cases?.length) cases[b] = s.cases;
  }
  return {
    id,
    ...(info.sizeBytes && info.sizeBytes > 50e6 && { sizeGB: Math.round((info.sizeBytes / 1e9) * 10) / 10 }),
    ...(info.params && { params: info.params }),
    ...(info.quant && { quant: info.quant }),
    ...(info.contextLength && { ctx: info.contextLength }),
    where: o.local === false ? 'cloud' : o.cpu ? 'cpu' : 'gpu',
    tps: r?.tps ?? null,
    loadMs: r?.loadMs ?? null,
    typeTags: o.typeTags,
    userTags: o.userTags,
    scores,
    cases,
    ...(r && good && { overall: r.rating, tested: r.at, sure: r.sure }),
    ...(r && !good && { tested: r.at, untrusted: isV2(r) ? `new test, but not sure enough (${r.sure ?? 'low'}) to count` : 'old test, does not count' }),
    strengths: good ? (r?.strengths ?? []) : [],
    weaknesses: good ? (r?.weaknesses ?? []) : [],
  };
}

/** R91: what the GPU holds right now — free VRAM (ComfyUI /system_stats) and the models on it (Ollama /api/ps size_vram). */
export interface GpuRoom {
  freeGB?: number;
  loaded: Set<string>;
}
/** Marks each GPU model: already loaded, fits in the free VRAM now, or would wait for the GPU / run on the CPU. */
export function applyRoom(list: CatalogEntry[], room: GpuRoom): CatalogEntry[] {
  return list.map((e) => {
    if (e.where !== 'gpu') return e;
    if (room.loaded.has(e.id)) return { ...e, room: 'loaded' as const };
    if (room.freeGB === undefined || e.sizeGB === undefined) return e;
    // A little headroom for the context (KV cache) on top of the weights.
    return { ...e, room: e.sizeGB + 0.5 <= room.freeGB ? ('fits' as const) : ('wait' as const) };
  });
}
const roomCache = new Map<string, { at: number; room: GpuRoom }>();
async function readRoom(user: User): Promise<GpuRoom> {
  const hit = roomCache.get(user.id);
  if (hit && Date.now() - hit.at < 10_000) return hit.room;
  const { usableRows, adapterFor } = await import('../api/providers.js');
  const room: GpuRoom = { loaded: new Set() };
  await Promise.all(
    usableRows(user)
      .filter((r) => r.enabled && r.local && !r.cpu_only)
      .map(async (row) => {
        const a = adapterFor(row);
        const [free, loaded] = await Promise.all([a.vramFree?.().catch(() => undefined), a.loaded?.().catch(() => undefined)]);
        if (typeof free === 'number') room.freeGB = Math.min(room.freeGB ?? Infinity, Math.round((free / 1e9) * 10) / 10);
        for (const m of loaded ?? []) if ((m.vramBytes ?? 0) > 0) room.loaded.add(`${row.id}/${m.model}`);
      }),
  ).catch(() => undefined);
  roomCache.set(user.id, { at: Date.now(), room });
  return room;
}

/** R126: the user's ratings, read fresh each time (a rating counts at once). */
function withRecords(user: User, list: CatalogEntry[]): CatalogEntry[] {
  const all = records(user.id);
  return list.map((e) => {
    const r = all.get(e.id);
    const avoid = r?.kinds.filter((k) => k.avoided).map((k) => k.kind) ?? [];
    return r ? { ...e, record: recordLine(r), ...(avoid.length && { avoid }) } : e;
  });
}

/** The catalog of every model the user may use (local first). Cached for a minute: list_models is called often. */
const cache = new Map<string, { at: number; list: CatalogEntry[] }>();
export async function buildCatalog(user: User): Promise<CatalogEntry[]> {
  const hit = cache.get(user.id);
  if (hit && Date.now() - hit.at < 60_000) return withRecords(user, applyRoom(hit.list, await readRoom(user)));
  const { usableRows, allowedModelsOf } = await import('../api/providers.js');
  const { allowedFor } = await import('../services/access.js');
  const { typeTagsOf, onlineInfo } = await import('../services/modelTypeTags.js');
  const { modelTags } = await import('../api/modelTags.js');
  const access = allowedFor(user);
  const online = onlineInfo();
  const tags = modelTags();
  const bench = byModel(getBench().results);
  const list: CatalogEntry[] = [];
  const agents = agentScores(getAgentRuns());
  for (const row of usableRows(user, access).filter((r) => r.enabled && !/comfyui/i.test(r.preset))) {
    for (const info of await allowedModelsOf(row, access).catch(() => [])) {
      const id = `${row.id}/${info.model}`;
      list.push(entryOf(id, info, { cpu: !!row.cpu_only, local: !!row.local, typeTags: typeTagsOf({ providerId: row.id, model: info.model, preset: row.preset, info }, online), userTags: tags[id] ?? [], bench: bench.get(id) }));
      // R303: the jobs of the agent test count in the overall number as much as the questions do.
      const e = list[list.length - 1];
      if (e.overall !== undefined) e.overall = fullRating(e.overall, agents[id]);
    }
  }
  list.sort((a, b) => Number(a.where === 'cloud') - Number(b.where === 'cloud'));
  cache.set(user.id, { at: Date.now(), list });
  return withRecords(user, applyRoom(list, await readRoom(user)));
}
