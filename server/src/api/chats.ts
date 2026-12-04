// HiveMind Chat API (own chat, not HiveBot): the chat list, one chat with its messages, and the streaming turn
// endpoint that runs the chat agent and relays each ChatEvent to the browser as a server-sent event.
import type { Chat, ChatArtifact, ChatEvent, ChatTurnMessage } from '@hivemind/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { chatAgentTurn } from '../agent/chatAgent.js';
import { defaultChatDeps } from '../agent/chatAgentDeps.js';
import { logError } from '../errors.js';
import { startLiveCall } from '../services/activity.js';
import { readOwnFile, writeUnique } from '../services/files.js';
import { requireUser, type User } from './auth.js';
import {
  addArtifacts,
  appendMessage,
  createChat,
  deleteChat,
  deleteMessagesFrom,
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
import { deleteSharesOfChat } from '../services/chatShares.js';

/** Turns a thrown {statusCode, message} (from the store) into the API's error reply. */
function bad(reply: FastifyReply, e: unknown): FastifyReply {
  const status = (e as { statusCode?: number }).statusCode ?? 500;
  return reply.code(status >= 400 && status < 600 ? status : 500).send({ error: (e as Error).message });
}

const MAX_PICTURE = 15 * 1024 * 1024;
const EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };
const fail = (message: string) => Object.assign(new Error(message), { statusCode: 400 });

/**
 * The pictures sent with a message, stored in the files folder (hidden for an unlocked chat). Each item may be a
 * data URL (pasted / dropped file), an http(s) link (a picture dragged out of another browser tab: the server fetches
 * it), or a path of a picture this user already has.
 */
export async function savePictures(user: User, chat: Chat, items: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const [i, item] of items.slice(0, 8).entries()) {
    let data: Buffer;
    let ext: string;
    const m = item.match(/^data:(image\/[\w+.-]+);base64,(.+)$/i);
    if (m) {
      ext = EXT[m[1].toLowerCase()] ?? '';
      data = Buffer.from(m[2], 'base64');
    } else if (/^https?:\/\//i.test(item)) {
      const res = await fetch(item, { signal: AbortSignal.timeout(20_000), redirect: 'follow', headers: { accept: 'image/*' } }).catch((e: Error) => {
        throw fail(`Couldn't download the picture (${e.message})`);
      });
      if (!res.ok) throw fail(`Couldn't download the picture: HTTP ${res.status}`);
      const type = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
      ext = EXT[type] ?? '';
      if (!ext) throw fail(`That link is not a picture (${type || 'unknown type'}) — save the picture and drop the file instead`);
      data = Buffer.from(await res.arrayBuffer());
    } else {
      readOwnFile(user, item, { run: true });
      out.push(item);
      continue;
    }
    if (!ext) throw fail('Send pictures as PNG, JPG, WEBP or GIF');
    if (!data.length || data.length > MAX_PICTURE) throw fail('A picture must be smaller than 15 MB');
    out.push(writeUnique(`chats/${chat.id}/upload-${Date.now()}-${i + 1}.${ext}`, data, user.id, { hidden: chat.lock === 'unlocked' }));
  }
  return out;
}

/** Runs the agent for a user message and streams the events; the answer is always saved. */
/** The turn running per chat, so Stop can end it on the server (which then still saves and sends the answer). */
const running = new Map<string, AbortController>();

/** Is an answer of this chat running right now? (A shared link's guest waits until it is done.) */
export const turnRunning = (chatId: string) => running.has(chatId);

/**
 * Streams one turn. `opts.user` = whose chat it is (a shared link's guest runs the owner's chat with its settings);
 * `opts.onCutOff` lets a shared link end the stream at once when it is turned off or deleted.
 */
export async function streamTurn(
  req: FastifyRequest,
  reply: FastifyReply,
  chat: Chat,
  userMsg: ChatTurnMessage,
  history: ChatTurnMessage[],
  opts: { user?: User; onCutOff?: (stop: () => void) => () => void } = {},
) {
  const user = opts.user ?? req.user!;
  reply.hijack();
  const res = reply.raw;
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' });
  let closed = false;
  const send = (ev: ChatEvent | { type: 'user'; message: ChatTurnMessage }) => {
    if (!closed) res.write(`data: ${JSON.stringify(ev)}\n\n`);
  };
  send({ type: 'user', message: userMsg });

  const controller = new AbortController();
  running.set(chat.id, controller);
  res.on('close', () => {
    closed = true;
    controller.abort();
  });
  // A shared link that stops cuts its guest off: the answer stops and the stream ends (the broken-off answer is saved).
  const release = opts.onCutOff?.(() => {
    controller.abort();
    if (!closed) {
      send({ type: 'error', message: 'This shared link was stopped' });
      closed = true;
      res.end();
    }
  });
  const ping = setInterval(() => !closed && res.write(': working\n\n'), 10_000);
  // Shown on Activity → Running now while it works.
  // (Only `user` is read from the request: a guest's turn shows up for the owner.)
  const live = startLiveCall({ user } as FastifyRequest, 'chat', 0);
  live.set({ token: `${opts.onCutOff ? 'Shared chat' : 'Chat'}: ${chat.title}`.slice(0, 60), state: 'reading the prompt' });

  const events: ChatEvent[] = [];
  const newArtifacts: ChatArtifact[] = [];
  let doneMessage: ChatTurnMessage | undefined;
  try {
    for await (const ev of chatAgentTurn({ ownerId: user.id, chat, history, message: userMsg, attachments: chat.attachments, signal: controller.signal }, defaultChatDeps())) {
      if (ev.type === 'done') {
        doneMessage = ev.message;
        continue; // sent below, once it is saved
      }
      events.push(ev);
      if (ev.type === 'model') live.set({ model: ev.model, state: 'writing' });
      else if (ev.type === 'status') live.set({ state: /picture/i.test(ev.text) ? 'calling a tool' : /load/i.test(ev.text) ? 'loading the model' : 'thinking' });
      else if (ev.type === 'token') live.write(ev.text);
      else if (ev.type === 'thinking') live.write(ev.text, true);
      else if (ev.type === 'artifact') newArtifacts.push(ev.artifact);
      else if (ev.type === 'error' && !controller.signal.aborted) logError({ source: 'server', message: `Chat: ${ev.message}`, userId: user.id });
      send(ev);
    }
  } catch (e) {
    logError({ source: 'server', message: `Chat turn: ${(e as Error).message}`, detail: (e as Error).stack, userId: user.id });
    send({ type: 'error', message: (e as Error).message });
  } finally {
    clearInterval(ping);
    live.finish();
    if (running.get(chat.id) === controller) running.delete(chat.id);
    release?.();
  }

  // The answer (also a broken-off one) with its events, so it survives a reload and can be retried.
  if (doneMessage) {
    const saved = appendMessage(user.id, chat.id, {
      id: doneMessage.id,
      role: 'assistant',
      text: doneMessage.text,
      ...(doneMessage.images?.length && { images: doneMessage.images }),
      ...(doneMessage.meta && { meta: doneMessage.meta }),
      events,
    });
    send({ type: 'done', message: saved });
  }
  if (newArtifacts.length) addArtifacts(user.id, chat.id, newArtifacts);
  if (!closed) {
    res.write('data: [DONE]\n\n');
    res.end();
  }
}

export function chatRoutes(app: FastifyInstance) {
  /** The owner's chats; ?trash=1 lists the trash instead. */
  app.get('/api/chats', { preHandler: requireUser }, async (req) => {
    const trash = (req.query as { trash?: string }).trash === '1';
    return { chats: listChats(req.user!.id, { trash }) };
  });

  /** Stop the running answer of this chat; the stream still delivers the saved (broken-off) answer. */
  app.post('/api/chats/:id/stop', { preHandler: requireUser }, async (req, reply) => {
    try {
      const chat = getChat(req.user!.id, (req.params as { id: string }).id);
      const c = running.get(chat.id);
      c?.abort();
      return { stopped: !!c };
    } catch (e) {
      return bad(reply, e);
    }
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
      // An unlocked chat can never be shared: its links go.
      if (chat.lock === 'unlocked') deleteSharesOfChat(id);
      if (body.attachments !== undefined) chat = setAttachments(req.user!.id, id, body.attachments);
      return chat;
    } catch (e) {
      return bad(reply, e);
    }
  });

  app.post('/api/chats/:id/trash', { preHandler: requireUser }, async (req, reply) => {
    try {
      const chat = trashChat(req.user!.id, (req.params as { id: string }).id);
      deleteSharesOfChat(chat.id);
      return chat;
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
      const q = req.query as { artifacts?: string; only?: string };
      const only = q.only !== undefined ? q.only.split(',').filter(Boolean) : undefined;
      return { ok: true, ...deleteChat(req.user!.id, (req.params as { id: string }).id, { deleteArtifacts: q.artifacts === '1' || only !== undefined, ...(only && { only }) }) };
    } catch (e) {
      return bad(reply, e);
    }
  });

  /**
   * One agent turn, streamed. Body: {text, images?: (data URL | http link | own file path)[]}. The user message is
   * stored (pictures as files), the agent runs, every ChatEvent goes out as an SSE line, and the answer is saved —
   * also when it broke off. Closing the stream stops the turn.
   */
  app.post('/api/chats/:id/turn', { preHandler: requireUser, bodyLimit: 64 * 1024 * 1024 }, async (req, reply) => {
    const user = req.user!;
    const id = (req.params as { id: string }).id;
    const body = (req.body ?? {}) as { text?: unknown; images?: unknown };
    const text = String(body.text ?? '').trim();
    const raw = Array.isArray(body.images) ? (body.images as unknown[]).filter((x) => typeof x === 'string').map(String) : [];
    let chat: Chat;
    let images: string[];
    try {
      chat = getChat(user.id, id);
      if (!text && !raw.length) return reply.code(400).send({ error: 'Send some text (or a picture)' });
      images = await savePictures(user, chat, raw);
    } catch (e) {
      return bad(reply, e);
    }
    const history = listMessages(user.id, chat.id);
    const userMsg = appendMessage(user.id, chat.id, { role: 'user', text, ...(images.length && { images }) });
    return streamTurn(req, reply, getChat(user.id, chat.id), userMsg, history);
  });

  /**
   * Try again: drops the answer(s) after a user message and runs that message again.
   * Body: {messageId?} = the user message to answer again; default the last one.
   */
  app.post('/api/chats/:id/retry', { preHandler: requireUser }, async (req, reply) => {
    const user = req.user!;
    const id = (req.params as { id: string }).id;
    const want = String(((req.body ?? {}) as { messageId?: unknown }).messageId ?? '');
    try {
      const chat = getChat(user.id, id);
      const all = listMessages(user.id, chat.id);
      const idx = want ? all.findIndex((m) => m.id === want && m.role === 'user') : all.map((m) => m.role).lastIndexOf('user');
      if (idx < 0) return reply.code(404).send({ error: 'No message to answer again' });
      if (idx + 1 < all.length) deleteMessagesFrom(user.id, chat.id, all[idx + 1].id);
      return streamTurn(req, reply, chat, all[idx], all.slice(0, idx));
    } catch (e) {
      return bad(reply, e);
    }
  });
}
