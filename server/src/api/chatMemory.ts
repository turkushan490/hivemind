// The Chat memory page's API: view, edit and remove what the chat remembers. Only the signed-in owner (never a robot
// or another scoped token); the unlocked space only while unlock mode is on, like the hidden memory.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { requireUser } from './auth.js';
import { forgetFact, listFacts, saveFact, type ChatMemorySpace } from '../services/chatMemory.js';
import { isUnlocked } from '../services/unlock.js';

function spaceOf(req: FastifyRequest, raw: unknown): ChatMemorySpace {
  if (req.user!.scope) throw Object.assign(new Error('Chat memory is only for you, not for tokens'), { statusCode: 403 });
  if (raw === 'unlocked') {
    if (!isUnlocked(req.user!)) throw Object.assign(new Error('Turn on unlock mode first'), { statusCode: 403 });
    return 'unlocked';
  }
  return 'locked';
}

const safe = async <T>(reply: FastifyReply, fn: () => T | Promise<T>) => {
  try {
    return await fn();
  } catch (err) {
    return reply.code((err as { statusCode?: number }).statusCode ?? 400).send({ error: (err as Error).message });
  }
};

export function chatMemoryRoutes(app: FastifyInstance) {
  app.get('/api/chat-memory', { preHandler: requireUser }, async (req, reply) =>
    safe(reply, () => ({ facts: listFacts(req.user!.id, spaceOf(req, (req.query as { space?: string }).space)) })),
  );
  app.post('/api/chat-memory', { preHandler: requireUser }, async (req, reply) =>
    safe(reply, () => {
      const b = (req.body ?? {}) as { space?: string; name?: string; description?: string; body?: string; file?: string };
      return saveFact(req.user!.id, spaceOf(req, b.space), { name: String(b.name ?? ''), description: String(b.description ?? ''), body: String(b.body ?? ''), ...(b.file && { file: String(b.file) }) });
    }),
  );
  app.delete('/api/chat-memory/:space/:file', { preHandler: requireUser }, async (req, reply) =>
    safe(reply, () => {
      const p = req.params as { space: string; file: string };
      return { ok: forgetFact(req.user!.id, spaceOf(req, p.space), p.file) };
    }),
  );
}
