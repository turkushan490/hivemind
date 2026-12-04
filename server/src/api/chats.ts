// HiveMind Chat API (own chat, not HiveBot): the chat list, one chat with its messages, and the streaming turn
// endpoint that runs the chat agent and relays each ChatEvent to the browser as a server-sent event.
import type { ChatArtifact, ChatEvent, ChatTurnMessage } from '@hivemind/shared';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { chatAgentTurn } from '../agent/chatAgent.js';
import { defaultChatDeps } from '../agent/chatAgentDeps.js';
import { logError } from '../errors.js';
import { requireUser } from './auth.js';
import {
  addArtifacts,
  appendMessage,
  createChat,
  deleteChat,
  getChat,
  listChats,
  listMessages,
  pinChat,
  renameChat,
  restoreChat,
  setAttachments,
  setLock,
  trashChat,
} from '../services/chatStore.js';

/** Turns a thrown {statusCode, message} (from the store) into the API's error reply. */
function bad(reply: FastifyReply, e: unknown): FastifyReply {
  const status = (e as { statusCode?: number }).statusCode ?? 500;
  return reply.code(status >= 400 && status < 600 ? status : 500).send({ error: (e as Error).message });
}

export function chatRoutes(app: FastifyInstance) {
  /** The owner's chats; ?trash=1 lists the trash instead. */
  app.get('/api/chats', { preHandler: requireUser }, async (req) => {
    const trash = (req.query as { trash?: string }).trash === '1';
    return { chats: listChats(req.user!.id, { trash }) };
  });

  /** Start a chat from a preset. Body: {preset?, lock?, title?}. */
  app.post('/api/chats', { preHandler: requireUser }, async (req, reply) => {
    try {
      return createChat(req.user!.id, (req.body ?? {}) as Record<string, unknown>);
    } catch (e) {
      return bad(reply, e);
    }
  });

  /** One chat with its full message history (events and all, so the page re-renders chips). */
  app.get('/api/chats/:id', { preHandler: requireUser }, async (req, reply) => {
    try {
      const chat = getChat(req.user!.id, (req.params as { id: string }).id);
      return { chat, messages: listMessages(req.user!.id, chat.id) };
    } catch (e) {
      return bad(reply, e);
    }
  });

  app.get('/api/chats/:id/messages', { preHandler: requireUser }, async (req, reply) => {
    try {
      return { messages: listMessages(req.user!.id, (req.params as { id: string }).id) };
    } catch (e) {
      return bad(reply, e);
    }
  });

  /** Rename / pin / lock / set attachments. Body: any of {title, pinned, lock, attachments}. */
  app.patch('/api/chats/:id', { preHandler: requireUser }, async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const body = (req.body ?? {}) as { title?: unknown; pinned?: unknown; lock?: unknown; attachments?: unknown };
    try {
      let chat = getChat(req.user!.id, id);
      if (body.title !== undefined) chat = renameChat(req.user!.id, id, body.title);
      if (body.pinned !== undefined) chat = pinChat(req.user!.id, id, !!body.pinned);
      if (body.lock !== undefined) chat = setLock(req.user!.id, id, body.lock);
      if (body.attachments !== undefined) chat = setAttachments(req.user!.id, id, body.attachments);
      return chat;
    } catch (e) {
      return bad(reply, e);
    }
  });

  app.post('/api/chats/:id/trash', { preHandler: requireUser }, async (req, reply) => {
    try {
      return trashChat(req.user!.id, (req.params as { id: string }).id);
    } catch (e) {
      return bad(reply, e);
    }
  });

  app.post('/api/chats/:id/restore', { preHandler: requireUser }, async (req, reply) => {
    try {
      return restoreChat(req.user!.id, (req.params as { id: string }).id);
    } catch (e) {
      return bad(reply, e);
    }
  });

  /** Delete a chat for good. ?artifacts=1 also deletes its file/image artifacts from the data folder. */
  app.delete('/api/chats/:id', { preHandler: requireUser }, async (req, reply) => {
    try {
      const deleteArtifacts = (req.query as { artifacts?: string }).artifacts === '1';
      return { ok: true, ...deleteChat(req.user!.id, (req.params as { id: string }).id, { deleteArtifacts }) };
    } catch (e) {
      return bad(reply, e);
    }
  });

  /**
   * One agent turn, streamed. Body: {text, images?}. The user message is stored, chatAgentTurn runs, each ChatEvent
   * goes to the browser as an SSE line, and when the turn is done the assistant message (with its events) and any new
   * artifacts are saved on the chat. Closing the stream aborts the turn.
   */
  app.post('/api/chats/:id/turn', { preHandler: requireUser }, async (req, reply) => {
    const user = req.user!;
    const id = (req.params as { id: string }).id;
    const body = (req.body ?? {}) as { text?: unknown; images?: unknown };
    const text = String(body.text ?? '').trim();
    const images = Array.isArray(body.images) ? (body.images as unknown[]).filter((x) => typeof x === 'string').map(String).slice(0, 20) : [];
    let chat;
    try {
      chat = getChat(user.id, id);
    } catch (e) {
      return bad(reply, e);
    }
    if (!text && !images.length) return reply.code(400).send({ error: 'Send some text (or images) for the turn' });

    const history = listMessages(user.id, chat.id);
    const userMsg = appendMessage(user.id, chat.id, { role: 'user', text, ...(images.length && { images }) });
    // The chat as it is now (attachments the agent should see).
    chat = getChat(user.id, chat.id);

    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    const send = (ev: ChatEvent) => res.write(`data: ${JSON.stringify(ev)}\n\n`);

    const controller = new AbortController();
    let closed = false;
    res.on('close', () => {
      closed = true;
      controller.abort();
    });
    const ping = setInterval(() => !closed && res.write(': working\n\n'), 10_000);

    const events: ChatEvent[] = [];
    const newArtifacts: ChatArtifact[] = [];
    let doneMessage: ChatTurnMessage | undefined;
    try {
      for await (const ev of chatAgentTurn({ ownerId: user.id, chat, history, message: userMsg, attachments: chat.attachments, signal: controller.signal }, defaultChatDeps())) {
        if (closed) break;
        events.push(ev);
        send(ev);
        if (ev.type === 'artifact') newArtifacts.push(ev.artifact);
        if (ev.type === 'done') doneMessage = ev.message;
      }
    } catch (e) {
      if (!controller.signal.aborted) {
        logError({ source: 'server', message: `Chat turn: ${(e as Error).message}`, detail: (e as Error).stack, userId: user.id });
        if (!closed) send({ type: 'error', message: (e as Error).message });
      }
    } finally {
      clearInterval(ping);
    }

    // Persist the assistant's answer (with the event stream so chips survive a reload) and any artifacts it made.
    if (doneMessage) {
      appendMessage(user.id, chat.id, {
        id: doneMessage.id,
        role: doneMessage.role === 'assistant' || doneMessage.role === 'summary' ? doneMessage.role : 'assistant',
        text: doneMessage.text,
        ...(doneMessage.images?.length && { images: doneMessage.images }),
        ...(doneMessage.meta && { meta: doneMessage.meta }),
        events,
      });
    }
    if (newArtifacts.length) addArtifacts(user.id, chat.id, newArtifacts);

    if (!closed) {
      res.write('data: [DONE]\n\n');
      res.end();
    }
  });
}
