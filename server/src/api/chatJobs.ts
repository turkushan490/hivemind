// R181 (C3): the workflow jobs a chat started, so the chat page shows their steps, questions and result, also hours
// later. Only the owner's own jobs; hidden ones (started by an unlocked chat, or of a hidden workflow) only while unlock
// mode is on. Limited API tokens (robot, app) never reach this route (it is not in scope.ts).
import type { FastifyInstance } from 'fastify';
import { chatJobIds } from '../agent/workflowTools.js';
import { getJob, jobView } from '../services/robotJobs.js';
import { isUnlocked } from '../services/unlock.js';
import { requireUser } from './auth.js';

export function chatJobRoutes(app: FastifyInstance) {
  app.get('/api/chat-jobs/:kind/:chatId', { preHandler: requireUser }, async (req, reply) => {
    const u = req.user!;
    const p = req.params as { kind: string; chatId: string };
    if (p.kind !== 'chat' && p.kind !== 'hivebot') return reply.code(400).send({ error: 'kind is chat or hivebot' });
    if (u.scope) return reply.code(403).send({ error: 'Not for this token' });
    const ids = chatJobIds(u.id, p.chatId.slice(0, 100), p.kind, p.kind === 'chat' && isUnlocked(u));
    return {
      jobs: ids
        .map((id) => getJob(u.id, id))
        .filter((j): j is NonNullable<typeof j> => !!j)
        .map((j) => jobView(j)),
    };
  });
}
