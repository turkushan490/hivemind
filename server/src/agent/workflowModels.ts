// R298: which model each block of a workflow made in a chat uses. The designer model only knew names and sizes, so it
// took a slow model with content limits for four lines of a poem. The catalog (Model test scores, speed, the user's own
// ratings) decides, by the same rules as pick_model: no content limits when there is such a model, on the fast card
// alone, the best one for the kind of work, and as few switches between models as possible.
import type { CanvasGraph, CanvasNode, ModelRef } from '@hivemind/shared';
import { NODES } from '../nodes/index.js';
import { isOpenModel } from './chatModelSettings.js';
import { type CatalogEntry, type Lock, type Need, rankModels } from './modelCatalog.js';

/** What a block does, as the designer says it ("work"). */
export const WORKS = ['writing', 'translating', 'code', 'vision', 'planning', 'deciding', 'facts'] as const;
export type Work = (typeof WORKS)[number];
const NEED: Record<Work, Need> = { writing: 'writing', translating: 'writing', code: 'code', vision: 'vision', planning: 'planning', deciding: 'decisions', facts: 'instructions' };
const WORD: Record<Work, string> = { writing: 'writing', translating: 'translating', code: 'code', vision: 'looking at pictures', planning: 'planning', deciding: 'judging', facts: 'working with facts' };
/** Points on the 0-100 scale: a smaller difference is not worth loading another model (5 to 30 seconds). */
export const NEARLY = 8;

export interface ModelRules {
  lock: Lock;
  /** The memory of the fast graphics card. */
  cardGB?: number;
}

export const refOf = (id: string): ModelRef => ({ providerId: id.slice(0, id.indexOf('/')), model: id.slice(id.indexOf('/') + 1) });
export const idOf = (m: ModelRef) => `${m.providerId}/${m.model}`;
const short = (id: string) => refOf(id).model;
const tagged = (e: CatalogEntry, re: RegExp) => e.userTags.some((t) => re.test(t));
const open = (e: CatalogEntry) => isOpenModel(e.id) || e.typeTags.includes('uncensored') || tagged(e, /uncensored|abliterated|nsfw/i);
/** Weights + room for the context. */
const fits = (e: CatalogEntry, cardGB?: number) => cardGB === undefined || e.sizeGB === undefined || e.sizeGB * 1.1 + 1 <= cardGB;
const talks = (e: CatalogEntry) => !e.typeTags.some((t) => t === 'embedding' || t === 'image-gen') && !(e.typeTags.includes('decision') && !e.typeTags.includes('chat'));
const isDesk = (e: CatalogEntry) => /-desk(?:[-:]|$)/i.test(e.id);
const forLock = (e: CatalogEntry, lock: Lock) => lock === 'unlocked' || !tagged(e, /^unlocked[- ]?only$/i);

/** The models a chat may put in a workflow. The last three rules only count while a model is left that follows them. */
export function workflowModels(all: CatalogEntry[], o: ModelRules): CatalogEntry[] {
  let list = all.filter((e) => talks(e) && !isDesk(e) && forLock(e, o.lock));
  for (const rule of [open, (e: CatalogEntry) => e.where === 'gpu', (e: CatalogEntry) => fits(e, o.cardGB)]) {
    const left = list.filter(rule);
    if (left.length) list = left;
  }
  return list;
}

/** Best first for one kind of work. What is free this second is left out: a workflow is used again later. */
const ranked = (list: CatalogEntry[], work: Work, lock: Lock) =>
  rankModels(list.map((e) => ({ ...e, room: undefined })), [NEED[work]], { lock }).map((r) => ({ id: r.entry.id, fit: r.fit, score: r.per[NEED[work]]!, tested: Object.keys(r.entry.scores).length > 0 }));

/** One model's facts for the designer, in a few words. */
export function modelFacts(e: CatalogEntry): string {
  const s = Object.entries(e.scores).map(([k, v]) => `${k} ${v}%`).slice(0, 8);
  return [
    s.length ? `tested: ${s.join(', ')}` : 'not tested',
    e.tps ? `${e.tps} tokens/s` : '',
    e.typeTags.includes('thinking') ? 'thinks first' : '',
    e.typeTags.includes('vision') ? 'sees pictures' : '',
    e.room === 'loaded' ? 'in memory now' : '',
  ]
    .filter(Boolean)
    .join('; ');
}

/** The models the user named himself (their full name, or the name without ":latest"). */
export function namedModels(text: string, all: CatalogEntry[]): string[] {
  const t = ` ${text.toLowerCase()} `;
  const has = (w: string) => {
    for (let i = t.indexOf(w); i >= 0; i = t.indexOf(w, i + 1)) {
      const rest = t.slice(i + w.length);
      if (!/[\p{L}\p{N}_.:/-]$/u.test(t.slice(0, i)) && !/^(?:[\p{L}\p{N}_/-]|[.:][\p{L}\p{N}])/u.test(rest)) return true;
    }
    return false;
  };
  return all.filter((e) => talks(e) && [e.id, short(e.id), short(e.id).replace(/:latest$/, '')].some((w) => has(w.toLowerCase()))).map((e) => e.id);
}

/** Why a model breaks the rules for a workflow in a chat; undefined = fine. */
export function whyNot(id: string, all: CatalogEntry[], o: ModelRules): string | undefined {
  const e = all.find((x) => x.id === id);
  if (!e) return 'is not installed any more';
  if (!forLock(e, o.lock)) return 'is only for unlocked chats';
  if (!open(e) && all.some((x) => talks(x) && open(x))) return 'has content limits';
  if (e.where === 'cpu') return 'runs on the processor (slow)';
  if (!fits(e, o.cardGB)) return 'does not fit on the fast graphics card alone';
  return undefined;
}

/** The model that designs: another one than the chat's only when the Model test shows that it plans clearly better. */
export function designerModel(all: CatalogEntry[], chatModel: string, o: ModelRules): string {
  const score = (id: string) => all.find((e) => e.id === id)?.scores.planning;
  const mine = score(chatModel);
  // The chat's own model is in memory already; with no test of both there is nothing to go by.
  if (mine === undefined) return chatModel;
  const best = ranked(workflowModels(all, o), 'planning', o.lock).find((r) => score(r.id) !== undefined);
  return best && score(best.id)! >= mine + NEARLY ? best.id : chatModel;
}

const usesOne = (n: CanvasNode) => !!NODES[n.type]?.usesModel && n.type !== 'image' && n.type !== 'decide';
const usesMany = (n: CanvasNode) => !!NODES[n.type]?.minModels;
const TIERS = ['local', 'small', 'medium', 'large'] as const;

export interface ModelPlan {
  graph: CanvasGraph;
  /** "Write the poem: my-model (writing 86%)", one line per block. */
  lines: string[];
  /** What the user should hear: a model he named that breaks a rule. */
  notes: string[];
}

/**
 * Gives every block the right model. `keep` = blocks whose model stays as it is (a change that was not about them);
 * `named` = models the user asked for himself: those stay, with a note when they break a rule.
 */
export function planModels(graph: CanvasGraph, all: CatalogEntry[], o: ModelRules & { works?: Map<string, Work>; chatModel?: string; named?: string[]; keep?: Set<string> }): ModelPlan {
  const allowed = workflowModels(all, o);
  if (!allowed.length) return { graph, lines: [], notes: [] };
  const named = new Set(o.named ?? []);
  const cache = new Map<Work, ReturnType<typeof ranked>>();
  const rankOf = (w: Work) => {
    if (!cache.has(w)) cache.set(w, ranked(allowed, w, o.lock));
    return cache.get(w)!;
  };
  const best = (w: Work) => rankOf(w)[0]?.id ?? allowed[0].id;
  const workOf = (n: CanvasNode): Work => o.works?.get(n.id) ?? (n.type === 'judge' || n.type === 'router' ? 'deciding' : 'writing');
  const stays = (n: CanvasNode) => !!n.config?.model && (o.keep?.has(n.id) || named.has(idOf(n.config.model)));
  const used = new Set(graph.nodes.filter((n) => usesOne(n) && stays(n)).map((n) => idOf(n.config.model!)));

  // Fewest models: again and again the one that is good enough for the most blocks still without a model. A model the
  // workflow uses already goes first; at the same number the chat's own model, then the better one.
  let left = graph.nodes
    .filter((n) => usesOne(n) && !usesMany(n) && !stays(n) && rankOf(workOf(n)).length)
    .map((n) => {
      const r = rankOf(workOf(n));
      return { id: n.id, ok: new Map(r.filter((x) => x.fit >= r[0].fit - NEARLY).map((x) => [x.id, x.fit])) };
    });
  const chosen = new Map<string, string>();
  while (left.length) {
    const tally = new Map<string, { blocks: number; fit: number }>();
    for (const { ok } of left) for (const [id, fit] of ok) tally.set(id, { blocks: (tally.get(id)?.blocks ?? 0) + 1, fit: (tally.get(id)?.fit ?? 0) + fit });
    const own = (id: string) => Number(id === o.chatModel);
    const pick = [...tally].sort(([a, x], [b, y]) => Number(used.has(b)) - Number(used.has(a)) || y.blocks - x.blocks || own(b) - own(a) || y.fit - x.fit)[0][0];
    used.add(pick);
    for (const b of left) if (b.ok.has(pick)) chosen.set(b.id, pick);
    left = left.filter((b) => !b.ok.has(pick));
  }

  const fine = (id: string) => named.has(id) || allowed.some((e) => e.id === id);
  const nodes = graph.nodes.map((n) => {
    if (o.keep?.has(n.id) || !n.config) return n;
    const config = { ...n.config };
    if (chosen.has(n.id)) config.model = refOf(chosen.get(n.id)!);
    if (config.auto) {
      const auto = { ...config.auto };
      for (const t of TIERS) if (auto[t] && !fine(idOf(auto[t]!))) auto[t] = refOf(best(workOf(n)));
      config.auto = auto;
    }
    if (usesMany(n) && config.models) {
      // Models side by side: the allowed ones stay; the others make place for the best that is not there yet.
      const have = new Set(config.models.map(idOf).filter(fine));
      const next = rankOf(workOf(n)).map((r) => r.id).filter((id) => !have.has(id));
      const seen = new Set<string>();
      config.models = config.models.map((m) => {
        let id = idOf(m);
        if (!have.has(id) || seen.has(id)) id = next.shift() ?? (have.has(id) ? id : best(workOf(n)));
        seen.add(id);
        return refOf(id);
      });
    }
    return { ...n, config };
  });

  const lines: string[] = [];
  const notes = new Set<string>();
  for (const n of nodes) {
    const ids = usesMany(n) ? (n.config?.models ?? []).map(idOf) : usesOne(n) && n.config?.model ? [idOf(n.config.model)] : [];
    if (!ids.length) continue;
    const w = workOf(n);
    const why = (id: string) => {
      const r = rankOf(w).find((x) => x.id === id);
      return named.has(id) ? 'asked for' : o.keep?.has(n.id) ? 'as it was' : r?.tested ? `${WORD[w]} ${r.score}%` : `${WORD[w]}, not tested yet`;
    };
    lines.push(`${n.label || n.type}: ${ids.map((id) => `${short(id)} (${why(id)})`).join(', ')}`);
    for (const id of ids) {
      const bad = named.has(id) ? whyNot(id, all, o) : undefined;
      if (bad) notes.add(`${short(id)} was asked for and is used, but it ${bad}; ${short(best(w))} would be the better choice here`);
    }
  }
  return { graph: { ...graph, nodes }, lines, notes: [...notes] };
}

/** Before a saved workflow runs: its blocks with a model that is gone, and what fits there now. Nothing is changed. */
export function goneModels(graph: CanvasGraph, all: CatalogEntry[], o: ModelRules): string[] {
  if (!all.length) return [];
  const best = ranked(workflowModels(all, o), 'writing', o.lock)[0]?.id;
  return graph.nodes.flatMap((n) =>
    usesOne(n) && n.config?.model && !all.some((e) => e.id === idOf(n.config.model!)) ? [`"${n.label || n.type}" uses ${n.config.model.model}, which is not installed any more${best ? ` (${short(best)} would fit)` : ''}`] : [],
  );
}

/**
 * A change to a workflow only changes what was asked. The designer writes the whole canvas again, so blocks it did not
 * name in "changed" are put back exactly as they were; a changed block keeps its place and what the designer cannot see.
 */
export function onlyAsked(before: CanvasGraph, after: CanvasGraph, changed?: readonly string[]): CanvasGraph {
  const old = new Map(before.nodes.map((n) => [n.id, n]));
  const said = changed && new Set(changed);
  const nodes: CanvasNode[] = after.nodes.map((n) => {
    const o = old.get(n.id);
    if (!o) return n;
    if (said && !said.has(n.id)) return o;
    return { ...o, ...n, position: o.position, config: o.type === n.type ? { ...o.config, ...n.config } : n.config };
  });
  // A block that is gone without a word was forgotten by the designer: it comes back with its wires.
  const lost = said ? before.nodes.filter((n) => !said.has(n.id) && !nodes.some((x) => x.id === n.id)) : [];
  nodes.push(...lost);
  const there = new Set(nodes.map((n) => n.id));
  const back = new Set(lost.map((n) => n.id));
  const edges = [...after.edges];
  for (const e of before.edges)
    if ((back.has(e.source) || back.has(e.target)) && there.has(e.source) && there.has(e.target) && !edges.some((x) => x.source === e.source && x.target === e.target)) edges.push(e);
  // New blocks stand below the rest, under the blocks they are wired to.
  const low = Math.max(0, ...before.nodes.map((n) => n.position.y));
  let fresh = 0;
  const placed = nodes.map((n) => {
    if (old.has(n.id)) return n;
    const x = edges.flatMap((e) => (e.source === n.id ? [e.target] : e.target === n.id ? [e.source] : [])).flatMap((id) => old.get(id)?.position.x ?? []);
    return { ...n, position: { x: x.length ? Math.round(x.reduce((a, b) => a + b, 0) / x.length) : n.position.x, y: low + 180 * ++fresh } };
  });
  return { ...after, nodes: placed, edges };
}
