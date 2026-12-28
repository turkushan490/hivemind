// R294: the page's side of what chats planned: the unread messages, and switching off or deleting a planned thing
// (Settings → Timers). Only the owner's own; those of an unlocked chat only while unlock mode is on.
import type { FastifyInstance } from 'fastify';
import { changePlan, deletePlan, getPlan, markNoticeSeen, openNotices } from '../services/chatPlans.js';
import { isUnlocked } from '../services/unlock.js';
import { requireUser } from './auth.js';

export function chatPlanRoutes(app: FastifyInstance) {
  const idOf = (req: { params: unknown }) => (req.params as { id: string }).id;
  app.get('/api/chat-notices', { preHandler: requireUser }, async (req) => ({ notices: openNotices(req.user!) }));
  app.post('/api/chat-notices/:id/seen', { preHandler: requireUser }, async (req, reply) => (markNoticeSeen(req.user!.id, idOf(req)) ? { ok: true } : reply.code(404).send({ error: 'No such message' })));

  const own = (user: NonNullable<import('fastify').FastifyRequest['user']>, id: string) => {
    const p = getPlan(user.id, id);
    return p && (!p.hidden || isUnlocked(user)) ? p : undefined;
  };
  /** Body: {enabled: true | false}. */
  app.patch('/api/chat-plans/:id', { preHandler: requireUser }, async (req, reply) => {
    const p = own(req.user!, idOf(req));
    if (!p) return reply.code(404).send({ error: 'There is no such plan' });
    const { enabled } = (req.body ?? {}) as { enabled?: unknown };
    if (typeof enabled !== 'boolean') return reply.code(400).send({ error: 'enabled must be true or false' });
    try {
      changePlan(req.user!.id, p.id, { enabled });
    } catch (e) {
      return reply.code((e as { statusCode?: number }).statusCode ?? 500).send({ error: (e as Error).message });
    }
    return { ok: true };
  });
  app.delete('/api/chat-plans/:id', { preHandler: requireUser }, async (req, reply) => {
    const p = own(req.user!, idOf(req));
    return p && deletePlan(req.user!.id, p.id) ? { ok: true } : reply.code(404).send({ error: 'There is no such plan' });
  });
}
