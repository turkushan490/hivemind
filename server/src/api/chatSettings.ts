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
