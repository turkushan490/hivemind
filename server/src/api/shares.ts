// Shared chat links. Owner routes (logged in): make, list, turn on/off and delete links. Guest routes
// (/api/share/:token/…, no login): read that one chat, open its pictures, and — for a "can prompt" link — send a
// prompt. A guest can do nothing else: no settings, no other chats, no other API; every request checks the link again.
import { takeKeysOut } from '../services/vault.js';
import type { Chat } from '@hivemind/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createReadStream, statSync } from 'node:fs';
import { basename, extname } from 'node:path';
import { db } from '../db/index.js';
import { appendMessage, getChat, listMessages, type StoredMessage } from '../services/chatStore.js';
import {
  allowPrompt,
  createShare,
  deleteAllShares,
  deleteShare,
  listShares,
  onCutOff,
  openShare,
  setShareActive,
  stopAllShares,
  touchShare,
  type OpenShare,
} from '../services/chatShares.js';
import { ownPath } from '../services/files.js';
import { requireUser, type User } from './auth.js';
import { savePictures, streamTurn, turnRunning } from './chats.js';
import { withoutLiveText } from '../agent/liveView.js';

function bad(reply: FastifyReply, e: unknown): FastifyReply {
  const status = (e as { statusCode?: number }).statusCode ?? 500;
  return reply.code(status >= 400 && status < 600 ? status : 500).send({ error: (e as Error).message });
}

const GONE = 'This link does not work (anymore)';
const MAX_TEXT = 20_000;
const MAX_GUEST_PICTURES = 4;
const MIME: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };

/** The link of this request, or a 404 sent (stopped, deleted, unknown, unlocked or trashed chat all look the same). */
function guestShare(req: FastifyRequest, reply: FastifyReply): OpenShare | undefined {
  // Nothing a guest gets is cached, and the link never leaks through a Referer header.
  reply.header('cache-control', 'no-store').header('referrer-policy', 'no-referrer');
  const share = openShare((req.params as { token: string }).token);
  if (!share) {
    void reply.code(404).send({ error: GONE });
    return;
  }
  return share;
}

/** The owner as the chat agent sees them (never a token scope: a guest's turn is a plain turn of the owner's chat). */
const ownerOf = (id: string) => db.prepare('SELECT id, username, role FROM users WHERE id = ?').get(id) as User | undefined;

/** The files this chat shows (its pictures, files in answers, made files): the only files a guest may open. */
export function chatFiles(chat: Chat, messages: StoredMessage[]): Set<string> {
  const out = new Set<string>();
  const fromText = (t: string) => {
    for (const m of t.matchAll(/hm-file:([^)\s"'>]+)/g)) {
      try {
        out.add(decodeURIComponent(m[1]));
      } catch {
        out.add(m[1]);
      }
    }
  };
  for (const m of messages) {
    for (const p of m.images ?? []) out.add(p);
    fromText(m.text);
    for (const ev of m.events ?? []) {
      if (ev.type === 'image') out.add(ev.path);
      // R157: a 3D model's preview picture (share pages show the picture; the model files stay the owner's).
      else if (ev.type === 'model3d' && ev.model.preview) out.add(ev.model.preview);
      else if (ev.type === 'done') for (const p of ev.message.images ?? []) out.add(p);
    }
  }
  for (const a of chat.artifacts) if ((a.kind === 'image' || a.kind === 'file') && a.path) out.add(a.path);
  return out;
}

export function shareRoutes(app: FastifyInstance) {
  // ---- Owner ----

  /** All your links (Shared links tab); ?chat=<id> = only that chat's links (the Share button). */
  app.get('/api/shares', { preHandler: requireUser }, async (req) => {
    const chat = (req.query as { chat?: string }).chat;
    return { shares: listShares(req.user!.id, chat || undefined) };
  });

  /** A new link for a chat. Body: {kind: 'read' | 'prompt'}. Unlocked chats are refused. */
  app.post('/api/chats/:id/shares', { preHandler: requireUser }, async (req, reply) => {
    try {
      return createShare(req.user!.id, (req.params as { id: string }).id, ((req.body ?? {}) as { kind?: unknown }).kind);
    } catch (e) {
      return bad(reply, e);
    }
  });

  /** Turn a link on or off. Body: {active}. Off cuts busy guests off at once. */
  app.patch('/api/shares/:id', { preHandler: requireUser }, async (req, reply) => {
    try {
      return setShareActive(req.user!.id, (req.params as { id: string }).id, !!((req.body ?? {}) as { active?: unknown }).active);
    } catch (e) {
      return bad(reply, e);
    }
  });

  app.delete('/api/shares/:id', { preHandler: requireUser }, async (req, reply) => {
    try {
      deleteShare(req.user!.id, (req.params as { id: string }).id);
      return { ok: true };
    } catch (e) {
      return bad(reply, e);
    }
  });

  /** Stop all: every link off. */
  app.post('/api/shares/stop-all', { preHandler: requireUser }, async (req) => ({ stopped: stopAllShares(req.user!.id) }));

  /** Delete all links. */
  app.delete('/api/shares', { preHandler: requireUser }, async (req) => ({ deleted: deleteAllShares(req.user!.id) }));

  // ---- Guest (no login; the token is the only key) ----

  /** The shared chat: title, kind and the conversation. */
  app.get('/api/share/:token', async (req, reply) => {
    const share = guestShare(req, reply);
    if (!share) return reply;
    touchShare(share.id);
    const chat = getChat(share.ownerId, share.chatId);
    return {
      title: chat.title,
      kind: share.kind,
      busy: turnRunning(chat.id),
      // R164: the live view (what the AI typed while it worked) is the owner's own: never on a share page.
      messages: listMessages(share.ownerId, chat.id).map(withoutLiveText),
    };
  });

  /** A picture of the shared chat (only pictures the chat itself shows; never another file of the owner). */
  app.get('/api/share/:token/file', async (req, reply) => {
    const share = guestShare(req, reply);
    if (!share) return reply;
    const path = String((req.query as { path?: string }).path ?? '');
    const chat = getChat(share.ownerId, share.chatId);
    if (!path || !chatFiles(chat, listMessages(share.ownerId, chat.id)).has(path)) return reply.code(404).send({ error: 'File not found' });
    // Owned by the owner and not hidden: read as a plain user (never admin rights, never unlock mode).
    const row = db.prepare('SELECT owner_id, hidden FROM files WHERE path = ?').get(path) as { owner_id: string | null; hidden: number } | undefined;
    if (!row || row.hidden || row.owner_id !== share.ownerId) return reply.code(404).send({ error: 'File not found' });
    let full: string;
    let size: number;
    try {
      full = ownPath({ id: share.ownerId, role: 'user' }, path);
      size = statSync(full).size;
    } catch {
      return reply.code(404).send({ error: 'File not found' });
    }
    const ext = extname(full).toLowerCase();
    const type = MIME[ext];
    const inline = (req.query as { inline?: string }).inline === '1' && !!type;
    reply
      .header('content-type', type ?? 'application/octet-stream')
      .header('content-length', size)
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "default-src 'none'; img-src 'self'; sandbox")
      .header('content-disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(basename(full))}`);
    return reply.send(createReadStream(full));
  });

  /**
   * A guest prompt (only on a "can prompt" link). Body: {text, images?: data URLs}. Runs the owner's chat with its
   * own settings, streamed like the chat page; stopping or deleting the link ends the stream at once.
   */
  app.post('/api/share/:token/turn', { bodyLimit: 32 * 1024 * 1024 }, async (req, reply) => {
    const share = guestShare(req, reply);
    if (!share) return reply;
    if (share.kind !== 'prompt') return reply.code(403).send({ error: 'This link is read only' });
    const body = (req.body ?? {}) as { text?: unknown; images?: unknown };
    // R179: a guest's private key is taken out and dropped (never into the owner's vault, never to the model).
    const text = takeKeysOut(String(body.text ?? '').trim(), { save: false }).text;
    // Guests send pictures as files only: never a link the server would fetch, never a path to one of the owner's files.
    const raw = Array.isArray(body.images) ? (body.images as unknown[]).filter((x): x is string => typeof x === 'string' && x.startsWith('data:image/')) : [];
    if (!text && !raw.length) return reply.code(400).send({ error: 'Send some text (or a picture)' });
    if (text.length > MAX_TEXT) return reply.code(400).send({ error: `A prompt can be at most ${MAX_TEXT} characters` });
    if (raw.length > MAX_GUEST_PICTURES) return reply.code(400).send({ error: `At most ${MAX_GUEST_PICTURES} pictures per prompt` });
    const owner = ownerOf(share.ownerId);
    if (!owner) return reply.code(404).send({ error: GONE });
    if (turnRunning(share.chatId)) return reply.code(409).send({ error: 'An answer is still being written — wait a moment' });
    if (!allowPrompt(share.id, req.ip)) return reply.code(429).send({ error: 'Too many prompts — try again in a few minutes' });
    let chat: Chat;
    let images: string[];
    try {
      chat = getChat(owner.id, share.chatId);
      images = await savePictures(owner, chat, raw);
    } catch (e) {
      return bad(reply, e);
    }
    touchShare(share.id);
    const history = listMessages(owner.id, chat.id);
    const userMsg = appendMessage(owner.id, chat.id, { role: 'user', text, ...(images.length && { images }) });
    return streamTurn(req, reply, getChat(owner.id, chat.id), userMsg, history, { user: owner, onCutOff: (stop) => onCutOff(share.id, stop) });
  });
}
