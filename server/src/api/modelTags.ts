// Settings → Models: the user's own tags per model ("coding", "HiveBot", "slow"...), shown as chips in every model
// picker and searchable there. One shared map in the settings table, keyed "providerId/model" (the model may have
// slashes of its own; the provider id never does). Tags are labels only: they change no behaviour.
import type { FastifyInstance } from 'fastify';
import { getSetting, setSetting } from '../db/index.js';
import { requireUser } from './auth.js';
import { allowedModelsOf, usableRow, usableRows } from './providers.js';
import { allowedFor } from '../services/access.js';
import { checkOnline, onlineInfo, typeTagsOf, type OnlineInfo, type TypeTag } from '../services/modelTypeTags.js';
import type { User } from './auth.js';

const TAGS_KEY = 'model.tags';
const MAX_TAGS = 12;
const MAX_LEN = 24;

export type ModelTagMap = Record<string, string[]>;

export const tagKey = (providerId: string, model: string) => `${providerId}/${model}`;

/** One tag cleaned: trimmed, inner spaces collapsed, at most 24 characters; "" when nothing is left. */
export function cleanTag(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\u0000-\u001f]/g, '').replace(/\s+/g, ' ').trim().slice(0, MAX_LEN).trim();
}

/** A list of tags cleaned, without (case-insensitive) duplicates, at most 12. */
export function cleanTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of raw) {
    const c = cleanTag(t);
    if (!c || seen.has(c.toLowerCase())) continue;
    seen.add(c.toLowerCase());
    out.push(c);
    if (out.length >= MAX_TAGS) break;
  }
  return out;
}

export function modelTags(): ModelTagMap {
  try {
    const v = JSON.parse(getSetting(TAGS_KEY) ?? '{}') as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as ModelTagMap) : {};
  } catch {
    return {};
  }
}

/** Sets one model's tags; an empty list removes the entry. Returns the stored tags. */
export function saveModelTags(providerId: string, model: string, tags: unknown): string[] {
  const all = modelTags();
  const clean = cleanTags(tags);
  const key = tagKey(providerId, model);
  if (clean.length) all[key] = clean;
  else delete all[key];
  setSetting(TAGS_KEY, JSON.stringify(all));
  return clean;
}

export function modelTagRoutes(app: FastifyInstance) {
  /** Every user tag of the providers this user may use. */
  app.get('/api/model-tags', { preHandler: requireUser }, async (req) => {
    const all = modelTags();
    const ok = new Map<string, boolean>();
    const out: ModelTagMap = {};
    for (const [key, tags] of Object.entries(all)) {
      const providerId = key.slice(0, key.indexOf('/'));
      if (!ok.has(providerId)) ok.set(providerId, !!usableRow(req.user!, providerId));
      if (ok.get(providerId)) out[key] = tags;
    }
    return out;
  });

  /** { providerId, model, tags: string[] }: replaces that model's tags (an empty list removes them). */
  app.put('/api/model-tags', { preHandler: requireUser }, async (req, reply) => {
    if (req.user!.role === 'viewer') return reply.code(403).send({ error: 'Viewers cannot change model tags' });
    const b = (req.body ?? {}) as { providerId?: unknown; model?: unknown; tags?: unknown };
    if (typeof b.providerId !== 'string' || !b.providerId || b.providerId.includes('/')) return reply.code(400).send({ error: 'providerId is required' });
    if (typeof b.model !== 'string' || !b.model.trim() || b.model.length > 300) return reply.code(400).send({ error: 'model is required' });
    if (!Array.isArray(b.tags)) return reply.code(400).send({ error: 'tags must be a list' });
    if (!usableRow(req.user!, b.providerId)) return reply.code(404).send({ error: 'Not found' });
    const tags = saveModelTags(b.providerId, b.model.trim(), b.tags);
    return { providerId: b.providerId, model: b.model.trim(), tags };
  });

  /** Type tags (code, chat, vision, tools…) of every model this user may use, with what the online check found. */
  app.get('/api/model-tags/types', { preHandler: requireUser }, async (req) => allTypeTags(req.user!));

  /** Check online: { providerId, model } for one model, or {} for all (in the background; GET …/types shows progress). */
  app.post('/api/model-tags/check', { preHandler: requireUser }, async (req, reply) => {
    if (req.user!.role === 'viewer') return reply.code(403).send({ error: 'Viewers cannot check models' });
    const b = (req.body ?? {}) as { providerId?: unknown; model?: unknown };
    const list = await modelList(req.user!);
    if (typeof b.providerId === 'string' && typeof b.model === 'string') {
      const m = list.find((x) => x.providerId === b.providerId && x.model === b.model);
      if (!m) return reply.code(404).send({ error: 'Not found' });
      const online = await checkOnline(m.providerId, m.model, m.info.modifiedAt);
      return { key: tagKey(m.providerId, m.model), online, tags: typeTagsOf({ ...m }) };
    }
    if (!checking) {
      checking = { done: 0, total: list.length };
      void (async () => {
        for (const m of list) {
          await checkOnline(m.providerId, m.model, m.info.modifiedAt).catch(() => undefined);
          checking!.done++;
          await new Promise((r) => setTimeout(r, 400)); // polite to ollama.com / Hugging Face
        }
        checking = null;
      })();
    }
    return { checking };
  });
}

let checking: { done: number; total: number } | null = null;

type Listed = { providerId: string; model: string; preset: string; info: import('@hivemind/shared').ModelInfo };
async function modelList(user: User): Promise<Listed[]> {
  const access = allowedFor(user);
  const rows = usableRows(user, access).filter((r) => r.enabled);
  const lists = await Promise.allSettled(rows.map(async (r) => (await allowedModelsOf(r, access)).map((info) => ({ providerId: r.id, model: info.model, preset: r.preset, info }))));
  return lists.flatMap((l) => (l.status === 'fulfilled' ? l.value : []));
}

/** Every model's type tags, keyed "providerId/model". */
export async function allTypeTags(user: User): Promise<{ models: Record<string, { tags: TypeTag[]; online?: OnlineInfo }>; checking: typeof checking }> {
  const online = onlineInfo();
  const models: Record<string, { tags: TypeTag[]; online?: OnlineInfo }> = {};
  for (const m of await modelList(user)) {
    const key = tagKey(m.providerId, m.model);
    models[key] = { tags: typeTagsOf(m, online), ...(online[key] && { online: online[key] }) };
  }
  return { models, checking };
}

