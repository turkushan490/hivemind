// R294: the Tools page: every tool of the chat, on or off for this user.
import type { FastifyInstance } from 'fastify';
import { allToolsOn, setTool, toolList } from '../agent/toolSwitch.js';
import { requireUser } from './auth.js';

export function toolSwitchRoutes(app: FastifyInstance) {
  app.get('/api/chat-tools', { preHandler: requireUser }, async (req) => ({ tools: toolList(req.user!) }));
  /** Body: {on: true | false}. */
  app.put('/api/chat-tools/:name', { preHandler: requireUser }, async (req, reply) => {
    const { on } = (req.body ?? {}) as { on?: unknown };
    if (typeof on !== 'boolean') return reply.code(400).send({ error: 'on must be true or false' });
    if (!setTool(req.user!, (req.params as { name: string }).name, on)) return reply.code(404).send({ error: 'There is no such tool, or it is always on' });
    return { tools: toolList(req.user!) };
  });
  /** Everything on again. */
  app.post('/api/chat-tools/all-on', { preHandler: requireUser }, async (req) => {
    allToolsOn(req.user!.id);
    return { tools: toolList(req.user!) };
  });
}
