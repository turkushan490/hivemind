// Settings → Chat: GET/PUT the per-owner chat model settings (which model the chat agent picks per difficulty level,
// for locked and unlocked chats). See agent/chatModelSettings.ts for storage and defaults.
import type { FastifyInstance } from 'fastify';
import { DEFAULT_CHAT_MODEL_SETTINGS, getChatModelSettings, setChatModelSettings } from '../agent/chatModelSettings.js';
import { requireUser } from './auth.js';
import { getSetting, setSetting } from '../db/index.js';
import { decrypt, encrypt } from '../crypto.js';
import { baseUrlOf, listImageModels } from '../agent/chatImages.js';
import { HIVEMIND_LORA_DIR, hivemindLoras } from '../agent/loraDownload.js';
import { familyOf } from '../agent/picturePlan.js';
import { NO_TOOLS, forgetNoTools, noToolsEntries, parseNoTools, type NoToolsEntry } from '../agent/noTools.js';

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
      const m = await listImageModels(req.user!, getChatModelSettings(req.user!.id).images.providerId);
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
      return { folder: HIVEMIND_LORA_DIR, loras: await hivemindLoras(url, { signal: AbortSignal.timeout(15_000) }) };
    } catch (e) {
      return reply.code(502).send({ error: (e as Error).message });
    }
  });

  // Civitai API key: never sent back, only whether one is set. An empty key removes it.
  app.get('/api/chat/civitai', { preHandler: requireUser }, async (req) => ({ hasKey: !!civitaiKey(req.user!.id) }));
  app.put('/api/chat/civitai', { preHandler: requireUser }, async (req) => {
    const key = String(((req.body ?? {}) as { key?: unknown }).key ?? '').trim().slice(0, 200);
    setSetting(`chat.civitaiKey.${req.user!.id}`, key ? encrypt(key) : '');
    return { hasKey: !!key };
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
