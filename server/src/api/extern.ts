import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { liveExtern } from '../services/activity.js';
import { appendMessage, createChat } from '../services/chatStore.js';
import { binExtern, getExtern, listExtern, stopLeftExtern, type ExternRow } from '../services/externChats.js';
import { takeKeysOut } from '../services/vault.js';
import { requireUser } from './auth.js';

/** Only a person who is logged in: a program may not read back what it, or another program, asked. */
async function requireLogin(req: FastifyRequest, reply: FastifyReply) {
  await requireUser(req, reply);
  if (!reply.sent && req.user?.tokenId) return reply.code(401).send({ error: 'Log in on the HiveMind page for this: an API token may not read these chats' });
}

const idOf = (req: FastifyRequest) => (req.params as { id: string }).id;
const NOT_FOUND = { error: 'Chat not found' };

/** An answer that runs now: its text so far and what it does (kept in memory, not written to the database per word). */
function withLive(m: ExternRow) {
  const now = m.status === 'running' ? liveExtern(m.id) : undefined;
  if (!now) return m;
  return { ...m, text: takeKeysOut(now.full, { save: false }).text, ms: Date.now() - now.startedAt, state: now.state, ...(now.tokensPerSec && { tokensPerSec: now.tokensPerSec }) };
}

const short = (t: string) => (t.length > 4000 ? `${t.slice(0, 4000)}\n… (cut)` : t);
const block = (t: string) => `~~~~\n${short(t)}\n~~~~`;

/** As messages of a normal chat, which knows only the person and the answer: tool calls and their results become part of the answer. */
export function asChatMessages(rows: ExternRow[]): { role: 'user' | 'assistant'; text: string }[] {
  const out: { role: 'user' | 'assistant'; text: string }[] = [];
  for (const m of rows) {
    if (m.role === 'system' || m.status === 'failed') continue;
    const tools = (m.tools ?? []).map((t) => `Used ${t.name}:\n${block(t.arguments)}`);
    const text = m.role === 'tool' ? `Result:\n${block(m.text)}` : [m.text, ...tools].filter((t) => t.trim()).join('\n\n');
    if (!text.trim()) continue;
    const role = m.role === 'user' ? 'user' : 'assistant';
    const last = out.at(-1);
    if (role === 'assistant' && last?.role === 'assistant') last.text += `\n\n${text}`;
    else out.push({ role, text });
  }
  return out;
}

/** R320: what outside programs asked through /v1, for the External tab. After a day a chat goes to the archive and the memory (externMemory.ts); nothing is deleted by itself. */
export function externRoutes(app: FastifyInstance) {
  stopLeftExtern();

  app.get('/api/extern', { preHandler: requireLogin }, async (req) => {
    const { q, archived } = req.query as { q?: unknown; archived?: string };
    return { chats: listExtern(req.user!.id, typeof q === 'string' ? q.slice(0, 200) : undefined, archived === '1') };
  });

  app.get('/api/extern/:id', { preHandler: requireLogin }, async (req, reply) => {
    const r = getExtern(req.user!.id, idOf(req));
    // from: only this row and later ones, so following a long talk does not send all of it every second.
    const from = Number((req.query as { from?: unknown }).from) || 0;
    return r ? { chat: r.chat, messages: r.messages.filter((m) => m.id >= from).map(withLive) } : reply.code(404).send(NOT_FOUND);
  });

  app.post('/api/extern/:id/bin', { preHandler: requireLogin }, async (req, reply) => {
    const away = (req.body as { away?: unknown } | undefined)?.away;
    if (typeof away !== 'boolean') return reply.code(400).send({ error: 'Send away as true or false' });
    return binExtern(req.user!.id, idOf(req), away) ? { ok: true } : reply.code(404).send(NOT_FOUND);
  });

  app.post('/api/extern/:id/continue', { preHandler: requireLogin }, async (req, reply) => {
    const r = getExtern(req.user!.id, idOf(req));
    if (!r) return reply.code(404).send(NOT_FOUND);
    const chat = createChat(req.user!.id, { title: r.chat.title });
    for (const m of asChatMessages(r.messages)) appendMessage(req.user!.id, chat.id, m);
    return { id: chat.id };
  });
}
