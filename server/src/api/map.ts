// The HiveMind map (Map tab and the Map button of a chat): the graph of chats, models, tools, files and more.
import type { FastifyInstance } from 'fastify';
import { mirrorAll } from '../services/chatMirror.js';
import { chatMap, hiveMap } from '../services/hiveMap.js';
import { requireUser } from './auth.js';

export function mapRoutes(app: FastifyInstance) {
  app.get('/api/map', { preHandler: requireUser }, async (req) => hiveMap(req.user!));
  app.get('/api/chats/:id/map', { preHandler: requireUser }, async (req, reply) => {
    try {
      return chatMap(req.user!, (req.params as { id: string }).id);
    } catch (e) {
      return reply.code((e as { statusCode?: number }).statusCode ?? 404).send({ error: (e as Error).message });
    }
  });
  // Every chat as Markdown, caught up once a little after the start (new answers are copied as they come).
  if (process.env.NODE_ENV !== 'test' && !process.env.VITEST) setTimeout(() => mirrorAll(), 20_000).unref();
}
