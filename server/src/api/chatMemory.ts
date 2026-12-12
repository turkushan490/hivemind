// The Chat memory page's API: view, edit and remove what the chat remembers. Only the signed-in owner (never a robot
// or another scoped token); the unlocked space only while unlock mode is on, like the hidden memory.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { requireUser } from './auth.js';
import { forgetFact, listFacts, saveFact, type ChatMemorySpace } from '../services/chatMemory.js';
import { isUnlocked } from '../services/unlock.js';
import { extractJob, saveExtracted, startExtract, type ExtractDeps } from '../services/memoryExtract.js';

/** R49: the free model that reads archived chats: the planner (desk) model of that lock, else its easy model. */
async function extractDeps(userId: string, space: ChatMemorySpace): Promise<ExtractDeps> {
  const { defaultChatDeps } = await import('../agent/chatAgentDeps.js');
  const { runningTurns } = await import('./chats.js');
  const deps = defaultChatDeps();
  const busy = () => runningTurns() > 0;
  try {
    const settings = await deps.settings(userId);
    const model = settings.planner?.[space] || settings[space]?.easy;
    if (!model) return { busy };
    return {
      busy,
      ask: async (prompt, signal) => {
        let out = '';
        for await (const c of deps.stream(userId, model, { model, think: false, temperature: 0.1, maxTokens: 1200, messages: [{ role: 'user', content: prompt }] }, signal)) if (c.type === 'token') out += c.text;
        return out;
      },
    };
  } catch {
    return { busy };
  }
}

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
  /** R49: read the archived chats of this space for facts (background). Body: {space, ids?: [archived chat id]}. */
  app.post('/api/chat-memory/extract', { preHandler: requireUser }, async (req, reply) =>
    safe(reply, async () => {
      const b = (req.body ?? {}) as { space?: string; ids?: unknown };
      const space = spaceOf(req, b.space);
      const ids = Array.isArray(b.ids) ? b.ids.map(String).filter(Boolean) : undefined;
      return { job: startExtract(req.user!.id, space, ids, await extractDeps(req.user!.id, space)) };
    }),
  );
  app.get('/api/chat-memory/extract', { preHandler: requireUser }, async (req, reply) =>
    safe(reply, () => ({ job: extractJob(req.user!.id, spaceOf(req, (req.query as { space?: string }).space)) ?? null })),
  );
  /** R49: save the ticked lines. Body: {space, items: [{kind, line}]}. */
  app.post('/api/chat-memory/extract/save', { preHandler: requireUser }, async (req, reply) =>
    safe(reply, () => {
      const b = (req.body ?? {}) as { space?: string; items?: unknown };
      const items = Array.isArray(b.items) ? (b.items as { kind: string; line: string }[]).slice(0, 300) : [];
      return { added: saveExtracted(req.user!.id, spaceOf(req, b.space), items) };
    }),
  );
  app.delete('/api/chat-memory/:space/:file', { preHandler: requireUser }, async (req, reply) =>
    safe(reply, () => {
      const p = req.params as { space: string; file: string };
      return { ok: forgetFact(req.user!.id, spaceOf(req, p.space), p.file) };
    }),
  );
}
