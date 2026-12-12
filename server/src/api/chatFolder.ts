// R60: a chat's own files (the right panel's "Chat files" list): list them, delete one, and copy or move them into a
// project. Deleting the chat for good removes the folder (chatStore.deleteChat); project files always stay.
import type { FastifyInstance, FastifyReply } from 'fastify';
import { chatFileToProject, chatFolderSummary, deleteChatFolderFile, listChatFolder } from '../services/chatFolder.js';
import { getChat } from '../services/chatStore.js';
import { findProject, recordChanges } from '../services/projects.js';
import { requireUser } from './auth.js';

function bad(reply: FastifyReply, e: unknown): FastifyReply {
  const status = (e as { statusCode?: number }).statusCode ?? 500;
  return reply.code(status >= 400 && status < 600 ? status : 500).send({ error: (e as Error).message });
}

export function chatFolderRoutes(app: FastifyInstance) {
  /** The chat's files, newest first, with how many and how big (also for a chat in the trash: the delete confirm). */
  app.get('/api/chats/:id/files', { preHandler: requireUser }, async (req, reply) => {
    try {
      const chat = getChat(req.user!.id, (req.params as { id: string }).id);
      const files = listChatFolder(chat.id);
      return { files, ...chatFolderSummary(chat.id) };
    } catch (e) {
      return bad(reply, e);
    }
  });

  /** Delete one file of the chat (?path=chats/<id>/…). */
  app.delete('/api/chats/:id/files', { preHandler: requireUser }, async (req, reply) => {
    try {
      const chat = getChat(req.user!.id, (req.params as { id: string }).id);
      deleteChatFolderFile(chat.id, String((req.query as { path?: string }).path ?? ''));
      return { ok: true, ...chatFolderSummary(chat.id) };
    } catch (e) {
      return bad(reply, e);
    }
  });

  /** Copy (or move: move=true) chat files into a project. Body: {paths, project (id or name), move?, to?}. */
  app.post('/api/chats/:id/files/to-project', { preHandler: requireUser }, async (req, reply) => {
    try {
      const user = req.user!;
      const chat = getChat(user.id, (req.params as { id: string }).id);
      const body = (req.body ?? {}) as { paths?: unknown; project?: unknown; move?: unknown; to?: unknown };
      const paths = Array.isArray(body.paths) ? body.paths.filter((p): p is string => typeof p === 'string' && !!p.trim()).slice(0, 500) : [];
      if (!paths.length) return reply.code(400).send({ error: 'Pick the chat files to copy' });
      if (typeof body.project !== 'string' || !body.project.trim()) return reply.code(400).send({ error: 'Pick a project' });
      const project = findProject(user, body.project);
      const move = body.move === true;
      const to = typeof body.to === 'string' ? body.to : '';
      const done: { from: string; to: string; moved: boolean; kept?: string }[] = [];
      const failed: { from: string; error: string }[] = [];
      for (const p of paths) {
        try {
          const r = chatFileToProject(chat.id, p, project, { move, to });
          done.push({ from: r.from, to: r.change.path, moved: r.moved, ...(r.kept && { kept: r.kept }) });
          try {
            recordChanges(project.id, [r.change], `chat files: ${chat.title}`.slice(0, 80));
          } catch {
            /* history is a nice-to-have */
          }
        } catch (e) {
          failed.push({ from: p, error: (e as Error).message });
        }
      }
      return { project: { id: project.id, name: project.name }, done, failed, ...chatFolderSummary(chat.id) };
    } catch (e) {
      return bad(reply, e);
    }
  });
}
