// Settings → Chat: GET/PUT the per-owner chat model settings (which model the chat agent picks per difficulty level,
// for locked and unlocked chats). See agent/chatModelSettings.ts for storage and defaults.
import type { FastifyInstance } from 'fastify';
import { DEFAULT_CHAT_MODEL_SETTINGS, getChatModelSettings, setChatModelSettings } from '../agent/chatModelSettings.js';
import { requireUser } from './auth.js';
import { getSetting, setSetting } from '../db/index.js';
import { decrypt, encrypt } from '../crypto.js';
import { baseUrlOf, listImageModels } from '../agent/chatImages.js';
import { HIVEMIND_LORA_DIR, hivemindLoras } from '../agent/loraDownload.js';
import { cardHidden, deleteCard, listCards, loraCardFor, loraLocked, setCardTriggers, setLoraLocked } from '../agent/loraCardStore.js';
import { forLock } from '../agent/picturePlan.js';
import { familyOf } from '../agent/picturePlan.js';
import { NO_TOOLS, forgetNoTools, noToolsEntries, parseNoTools, type NoToolsEntry } from '../agent/noTools.js';
import { indexMemory, indexStatus, memorySearchSettings, setMemorySearchSettings, vectorCounts } from '../services/memoryRecall.js';
import { memoryEmbedder, recallFor } from '../agent/chatAgentDeps.js';
import { isUnlocked } from '../services/unlock.js';

/** The owner's optional Civitai API key (for LoRAs that need a login to download), stored encrypted. */
export function civitaiKey(ownerId: string): string | undefined {
  const raw = getSetting(`chat.civitaiKey.${ownerId}`);
  try {
    return raw ? decrypt(raw) : undefined;
  } catch {
    return undefined;
  }
}

export function chatSettingsRoutes(app: FastifyInstance) {
  app.get('/api/chat/settings', { preHandler: requireUser }, async (req) => getChatModelSettings(req.user!.id));

  app.put('/api/chat/settings', { preHandler: requireUser }, async (req) => setChatModelSettings(req.user!.id, req.body ?? {}));

  // R46: the "cannot call tools" list — shown in Settings → Chat with when/why, and a remove button.
  app.get('/api/chat/no-tools', { preHandler: requireUser }, async () => ({ entries: storedNoTools() }));
  app.delete('/api/chat/no-tools', { preHandler: requireUser }, async (req) => {
    const model = String((req.query as { model?: string }).model ?? '');
    const loaded = NO_TOOLS.size > 0;
    forgetNoTools(model);
    const rest = loaded ? noToolsEntries() : storedNoTools().filter((e) => e.model !== model && e.at > 0);
    setSetting('chat.noToolsModels', JSON.stringify(rest.slice(0, 50)));
    return { entries: storedNoTools() };
  });

  // Every installed picture model on the chat's ComfyUI (for "Preferred picture model"): checkpoints and FLUX.2 unets.
  app.get('/api/chat/picture-models', { preHandler: requireUser }, async (req, reply) => {
    try {
      // R101: while locked only the preferred picture model is shown.
      const m = forLock(await listImageModels(req.user!, getChatModelSettings(req.user!.id).images.providerId), {
        unlocked: isUnlocked(req.user!),
        preferred: getChatModelSettings(req.user!.id).images.preferred,
      });
      return {
        models: [
          ...m.checkpoints.map((name) => ({ name, kind: 'checkpoint' as const, family: familyOf(name) })),
          ...(m.unets ?? []).filter((u) => /flux[-_ .]?2|klein/i.test(u)).map((name) => ({ name, kind: 'unet' as const, family: 'flux' as const })),
        ],
      };
    } catch (e) {
      return reply.code(502).send({ error: (e as Error).message });
    }
  });

  // The LoRAs the agent downloaded: ComfyUI's loras/HiveMind/, listed by LoRA Manager (ComfyUI's API, no folder access).
  app.get('/api/chat/hivemind-loras', { preHandler: requireUser }, async (req, reply) => {
    try {
      const url = baseUrlOf(getChatModelSettings(req.user!.id).images.providerId);
      const uid = req.user!.id;
      const all = (await hivemindLoras(url, { signal: AbortSignal.timeout(15_000) })).map((l) => ({ ...l, locked: loraLocked(uid, l.file) }));
      // Every other LoRA on ComfyUI (ones HiveMind did not put there), each locked unless moved to the normal side.
      const every = await listImageModels(req.user!, getChatModelSettings(uid).images.providerId)
        .then((m) => m.loras)
        .catch(() => [] as string[]);
      const others = every.filter((n) => !/^HiveMind[\\/]/i.test(n)).map((name) => ({ name, locked: loraLocked(uid, name) }));
      // R101/R103: locked LoRAs only while unlocked.
      const unlocked = isUnlocked(req.user!);
      return { folder: HIVEMIND_LORA_DIR, loras: unlocked ? all : all.filter((l) => !l.locked), others: unlocked ? others : others.filter((o) => !o.locked), unlocked };
    } catch (e) {
      return reply.code(502).send({ error: (e as Error).message });
    }
  });

  // R74: the LoRA cards (read from Civitai) — shown on the Models page with the LoRA list; the trigger words can be edited.
  // NSFW example prompts only while unlock mode is on (the same rule as the chats).
  const unlockedFor = (req: { user?: unknown }) => isUnlocked(req.user as Parameters<typeof isUnlocked>[0]);
  const shownCard = <T extends { examples: { nsfw?: boolean }[] }>(c: T, unlocked: boolean): T => (unlocked ? c : { ...c, examples: c.examples.filter((e) => !e.nsfw) });
  app.get('/api/chat/lora-cards', { preHandler: requireUser }, async (req) => {
    const unlocked = unlockedFor(req);
    return { cards: listCards(req.user!.id, unlocked).map((c) => ({ ...shownCard(c, unlocked), locked: loraLocked(req.user!.id, c.name) })) };
  });
  app.post('/api/chat/lora-cards/read', { preHandler: requireUser }, async (req, reply) => {
    const name = String(((req.body ?? {}) as { name?: unknown }).name ?? '').trim().slice(0, 300);
    if (!name) return reply.code(400).send({ error: 'name is required' });
    const unlocked = unlockedFor(req);
    if (!unlocked && cardHidden(req.user!.id, name)) return reply.code(404).send({ error: 'No card for this LoRA' });
    try {
      const card = await loraCardFor(req.user!.id, name, {
        hidden: unlocked,
        comfyUrl: baseUrlOf(getChatModelSettings(req.user!.id).images.providerId),
        key: civitaiKey(req.user!.id),
        sfw: !unlocked,
        refresh: true,
        signal: AbortSignal.timeout(90_000),
      });
      if (!card) return reply.code(404).send({ error: 'No Civitai page found for this LoRA (LoRA Manager has no Civitai info or hash for it)' });
      return { card: { ...shownCard(card, unlocked), locked: loraLocked(req.user!.id, name) } };
    } catch (e) {
      return reply.code(502).send({ error: (e as Error).message });
    }
  });
  // R103: move a LoRA to the locked side, or back to the normal side (only while unlocked: it was hidden).
  app.put('/api/chat/lora-lock', { preHandler: requireUser }, async (req, reply) => {
    const b = (req.body ?? {}) as { name?: unknown; locked?: unknown };
    const name = String(b.name ?? '').trim().slice(0, 300);
    if (!name || typeof b.locked !== 'boolean') return reply.code(400).send({ error: 'name and locked are required' });
    if (!b.locked && !unlockedFor(req)) return reply.code(403).send({ error: 'Unlock with your PIN to move a LoRA to the normal side' });
    setLoraLocked(req.user!.id, name, b.locked);
    return { name, locked: b.locked };
  });
  app.put('/api/chat/lora-cards', { preHandler: requireUser }, async (req, reply) => {
    const b = (req.body ?? {}) as { name?: unknown; triggers?: unknown };
    if (!unlockedFor(req) && cardHidden(req.user!.id, String(b.name ?? ''))) return reply.code(404).send({ error: 'No card for this LoRA' });
    const card = setCardTriggers(req.user!.id, String(b.name ?? ''), String(b.triggers ?? '').slice(0, 4000));
    if (!card) return reply.code(404).send({ error: 'No card for this LoRA' });
    return { card: { ...shownCard(card, unlockedFor(req)), locked: loraLocked(req.user!.id, card.name) } };
  });
  app.delete('/api/chat/lora-cards', { preHandler: requireUser }, async (req) => {
    const name = String((req.query as { name?: string }).name ?? '');
    if (!unlockedFor(req) && cardHidden(req.user!.id, name)) return { ok: true };
    deleteCard(req.user!.id, name);
    return { ok: true };
  });

  // Civitai API key: never sent back, only whether one is set. An empty key removes it.
  app.get('/api/chat/civitai', { preHandler: requireUser }, async (req) => ({ hasKey: !!civitaiKey(req.user!.id) }));
  app.put('/api/chat/civitai', { preHandler: requireUser }, async (req) => {
    const key = String(((req.body ?? {}) as { key?: unknown }).key ?? '').trim().slice(0, 200);
    setSetting(`chat.civitaiKey.${req.user!.id}`, key ? encrypt(key) : '');
    return { hasKey: !!key };
  });

  // R69: Memory search — the embedding model (Ollama, on the CPU), how much is indexed, Rebuild, and a test search.
  const memorySearchState = (userId: string) => {
    const s = memorySearchSettings(userId);
    const st = indexStatus(userId);
    return { ...s, vectors: vectorCounts(userId).find((c) => c.model === s.model)?.count ?? 0, running: st.running, last: st.last };
  };
  app.get('/api/chat/memory-search', { preHandler: requireUser }, async (req) => memorySearchState(req.user!.id));
  app.put('/api/chat/memory-search', { preHandler: requireUser }, async (req, reply) => {
    try {
      setMemorySearchSettings(req.user!.id, (req.body ?? {}) as { model?: unknown });
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
    if (memorySearchSettings(req.user!.id).model) void indexMemory(req.user!.id, memoryEmbedder(req.user!.id)).catch(() => {});
    return memorySearchState(req.user!.id);
  });
  app.post('/api/chat/memory-search/rebuild', { preHandler: requireUser }, async (req, reply) => {
    if (!memorySearchSettings(req.user!.id).model) return reply.code(400).send({ error: 'Pick an embedding model first' });
    void indexMemory(req.user!.id, memoryEmbedder(req.user!.id), { rebuild: true }).catch(() => {});
    return memorySearchState(req.user!.id);
  });
  // A test search: what a chat would get for this text (a locked chat's view unless the user is unlocked).
  app.get('/api/chat/memory-search/try', { preHandler: requireUser }, async (req) => {
    const q = String((req.query as { q?: string }).q ?? '').slice(0, 500);
    const lock = isUnlocked(req.user! as Parameters<typeof isUnlocked>[0]) ? 'unlocked' : 'locked';
    return { items: q.trim() ? await recallFor(req.user!.id, lock, q) : [] };
  });

  // "Back to defaults" (an empty field can't do it: empty means "keep what is there").
  app.post('/api/chat/settings/reset', { preHandler: requireUser }, async (req) => setChatModelSettings(req.user!.id, structuredClone(DEFAULT_CHAT_MODEL_SETTINGS)));
}

/** The list as it stands: the live one once a chat turn loaded it, else what is stored (old names: re-tested next turn). */
function storedNoTools(): NoToolsEntry[] {
  if (NO_TOOLS.size) return noToolsEntries();
  let raw: unknown = [];
  try {
    raw = JSON.parse(getSetting('chat.noToolsModels') ?? '[]');
  } catch {
    /* nothing stored */
  }
  const { keep, legacy } = parseNoTools(raw);
  return [...keep, ...legacy.map((model) => ({ model, at: 0, why: 'from before v1.0.86 — dropped and re-tested at the next chat turn' }))];
}
