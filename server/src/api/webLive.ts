// R295: the chat's web browser, live: the owner sees the page the AI is on and every click, and can take the mouse over
// (to log in). Same access as the chat itself (an unlocked chat only while unlock mode is on). What is typed here goes
// straight to the page: it is not stored, not logged and never sent to a model.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { type WebInput, webBrowser } from '../services/webBrowser.js';
import { getChat as hiveBotChat } from '../services/hivebotChats.js';
import { requireUser } from './auth.js';
import { seeChat } from './chats.js';

const bad = (reply: FastifyReply, e: unknown) => reply.code((e as { statusCode?: number }).statusCode ?? 500).send({ error: (e as Error).message.split('\n')[0].slice(0, 200) });
const KEYS = /^(?:Enter|Tab|Backspace|Delete|Escape|Arrow(?:Up|Down|Left|Right)|Home|End|PageUp|PageDown|(?:Control|Shift)\+(?:a|Tab)|Space)$/;
/** The chat's id when this user may see it: his own chat, or his own HiveBot chat (its agent has the same browser). */
function chatOf(req: FastifyRequest): string {
  const id = (req.params as { id: string }).id;
  try {
    return seeChat(req.user!, id).id;
  } catch (e) {
    const own = (e as { statusCode?: number }).statusCode === 404 ? hiveBotChat(req.user!.id, id, { last: 1 })?.chat : undefined;
    if (own && !own.guest) return own.id;
    throw e;
  }
}
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Only what this page can really do; anything else is left out. */
export function readInput(v: unknown): WebInput[] {
  const out: WebInput[] = [];
  for (const e of (Array.isArray(v) ? v : []).slice(0, 50) as Record<string, unknown>[]) {
    if (!e || typeof e !== 'object') continue;
    if (e.k === 'click' && num(e.x) && num(e.y)) out.push({ k: 'click', x: e.x, y: e.y, ...(e.double === true && { double: true }) });
    else if (e.k === 'wheel' && num(e.x) && num(e.y) && num(e.dy)) out.push({ k: 'wheel', x: e.x, y: e.y, dy: e.dy });
    else if (e.k === 'text' && typeof e.text === 'string' && e.text) out.push({ k: 'text', text: e.text.slice(0, 2000) });
    else if (e.k === 'key' && typeof e.key === 'string' && KEYS.test(e.key)) out.push({ k: 'key', key: e.key });
    else if (e.k === 'back') out.push({ k: 'back' });
  }
  return out;
}

export function webLiveRoutes(app: FastifyInstance) {
  app.get('/api/chats/:id/web', { preHandler: requireUser }, async (req, reply) => {
    try {
      const chat = chatOf(req);
      const q = req.query as { page?: string; after?: string; step?: string };
      const r = await webBrowser().look(chat, { ...(Number(q.page) > 0 && { page: Number(q.page) }), after: Number(q.after) || 0, step: Number(q.step) || 0 });
      reply.header('cache-control', 'no-store');
      return r ?? reply.code(404).send({ error: 'The browser of this chat is closed' });
    } catch (e) {
      return bad(reply, e);
    }
  });

  app.post('/api/chats/:id/web/control', { preHandler: requireUser, bodyLimit: 1024 }, async (req, reply) => {
    try {
      const chat = chatOf(req);
      const on = (req.body as { on?: unknown } | undefined)?.on === true;
      return webBrowser().takeOver(chat, on) ? { ok: true } : reply.code(404).send({ error: 'The browser of this chat is closed' });
    } catch (e) {
      return bad(reply, e);
    }
  });

  app.post('/api/chats/:id/web/input', { preHandler: requireUser, bodyLimit: 64 * 1024 }, async (req, reply) => {
    try {
      const chat = chatOf(req);
      const b = (req.body ?? {}) as { page?: unknown; events?: unknown };
      await webBrowser().input(chat, Number(b.page), readInput(b.events));
      return { ok: true };
    } catch (e) {
      return bad(reply, e);
    }
  });
}
