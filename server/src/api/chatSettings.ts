// Settings → Chat: GET/PUT the per-owner chat model settings (which model the chat agent picks per difficulty level,
// for locked and unlocked chats). See agent/chatModelSettings.ts for storage and defaults.
import type { FastifyInstance } from 'fastify';
import { getChatModelSettings, setChatModelSettings } from '../agent/chatModelSettings.js';
import { requireUser } from './auth.js';

export function chatSettingsRoutes(app: FastifyInstance) {
  app.get('/api/chat/settings', { preHandler: requireUser }, async (req) => getChatModelSettings(req.user!.id));

  app.put('/api/chat/settings', { preHandler: requireUser }, async (req) => setChatModelSettings(req.user!.id, req.body ?? {}));
}
