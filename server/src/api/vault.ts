// R179: the Vault page's API and the answers to vault cards in the chat. Only the owner on his own screen (a session
// login, not an API token, not a viewer); everything is his own (owner_id on every query). Secrets leave the server only
// through POST …/reveal, after his login password was asked again (valid 5 minutes, for that login session).
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { sha256, verifyPassword } from '../crypto.js';
import { db } from '../db/index.js';
import { isUnlocked } from '../services/unlock.js';
import { approveCommand } from '../agent/vaultTools.js';
import { cardOf, closeCard } from '../services/vaultCards.js';
import { maskEverywhere, typedPasswords } from '../services/vaultChat.js';
import {
  addGrant,
  addItem,
  cleanSite,
  deleteItem,
  deleteSession,
  forgetHostKey,
  generateSshItem,
  getItem,
  giveOnceSecret,
  listGrants,
  listItems,
  listSessions,
  mayUseVault,
  pinHostKey,
  removeGrant,
  revealSecret,
  updateItem,
  type VaultItem,
} from '../services/vault.js';
import { KeyError, parsePrivateKey } from '../services/vaultKeys.js';
import { requireUser } from './auth.js';

const REVEAL_MS = 5 * 60_000;
const reveals = new Map<string, number>();
const wrong = new Map<string, { n: number; until: number }>();

const sessionKey = (req: FastifyRequest) => `${req.user!.id}:${sha256(String(req.cookies.hm_session ?? ''))}`;

/** Only a screen login (no API token, no viewer). */
async function screenOnly(req: FastifyRequest, reply: FastifyReply) {
  if (!mayUseVault({ user: req.user })) return reply.code(403).send({ error: 'The vault is only for your own login on the screen (not for API tokens or viewers)' });
}

const bad = (reply: FastifyReply, e: unknown) => {
  const code = (e as { statusCode?: number }).statusCode ?? (e instanceof KeyError ? 400 : 500);
  return reply.code(code >= 400 && code < 600 ? code : 500).send({ error: (e as Error).message });
};

/** The chat an item was last used in: its title, unless it is an unlocked chat and the screen is locked. */
function withChat(req: FastifyRequest, items: VaultItem[]) {
  const unlocked = isUnlocked(req.user!);
  return items.map((i) => {
    if (!i.lastUsedChat) return i;
    const c = db.prepare('SELECT title, lock FROM chats WHERE id = ? AND owner_id = ?').get(i.lastUsedChat, req.user!.id) as { title: string; lock: string } | undefined;
    const hide = c?.lock === 'unlocked' && !unlocked;
    const lastUsedChatTitle = !c ? 'a deleted chat' : hide ? 'an unlocked chat' : c.title;
    return { ...i, lastUsedChatTitle, ...(hide && { lastUsedChat: undefined }) };
  });
}

export function vaultRoutes(app: FastifyInstance) {
  const pre = { preHandler: [requireUser, screenOnly], bodyLimit: 128 * 1024 };

  app.get('/api/vault', pre, async (req) => {
    const q = String((req.query as { q?: string }).q ?? '').slice(0, 200);
    const until = reveals.get(sessionKey(req)) ?? 0;
    return { items: withChat(req, listItems(req.user!.id, q)), grants: listGrants(req.user!.id), sessions: listSessions(req.user!.id), revealUntil: until > Date.now() ? until : undefined };
  });

  app.get('/api/vault/items/:id', pre, async (req, reply) => {
    const i = getItem(req.user!.id, (req.params as { id: string }).id);
    return i ? { item: withChat(req, [i])[0] } : reply.code(404).send({ error: 'Not in your vault' });
  });

  app.post('/api/vault/items', pre, async (req, reply) => {
    try {
      return { item: addItem(req.user!.id, { ...((req.body ?? {}) as object), origin: 'typed on the Vault page' }) };
    } catch (e) {
      return bad(reply, e);
    }
  });

  app.post('/api/vault/generate', pre, async (req, reply) => {
    try {
      const b = (req.body ?? {}) as Record<string, unknown>;
      return { item: generateSshItem(req.user!.id, { name: b.name, sites: b.sites, username: b.username, port: b.port }) };
    } catch (e) {
      return bad(reply, e);
    }
  });

  /** Checks a pasted or uploaded key: its type and fingerprint (nothing is stored). */
  app.post('/api/vault/check-key', pre, async (req, reply) => {
    const b = (req.body ?? {}) as { privateKey?: unknown; passphrase?: unknown };
    try {
      const k = parsePrivateKey(String(b.privateKey ?? ''), typeof b.passphrase === 'string' && b.passphrase ? b.passphrase : undefined);
      return { type: k.type, fingerprint: k.fingerprint, publicKey: k.publicKey, encrypted: k.encrypted, format: k.format, ...(k.bits && { bits: k.bits }) };
    } catch (e) {
      return bad(reply, e);
    }
  });

  app.patch('/api/vault/items/:id', pre, async (req, reply) => {
    try {
      const b = { ...((req.body ?? {}) as Record<string, unknown>) };
      delete b.kind;
      return { item: updateItem(req.user!.id, (req.params as { id: string }).id, b) };
    } catch (e) {
      return bad(reply, e);
    }
  });

  app.delete('/api/vault/items/:id', pre, async (req, reply) => {
    if (!deleteItem(req.user!.id, (req.params as { id: string }).id)) return reply.code(404).send({ error: 'Not in your vault' });
    return { ok: true };
  });

  /** "Show" / "Copy": first the login password again; then 5 minutes for this login session. */
  app.post('/api/vault/unlock', { ...pre, bodyLimit: 4096 }, async (req, reply) => {
    const w = wrong.get(req.user!.id);
    if (w && w.until > Date.now()) return reply.code(429).send({ error: 'Too many wrong passwords: wait a few minutes' });
    const row = db.prepare('SELECT pw_hash FROM users WHERE id = ?').get(req.user!.id) as { pw_hash: string } | undefined;
    const pw = String(((req.body ?? {}) as { password?: unknown }).password ?? '');
    if (!row || !pw || !(await verifyPassword(pw, row.pw_hash).catch(() => false))) {
      const n = (w && w.until === 0 ? w.n : 0) + 1;
      wrong.set(req.user!.id, n >= 5 ? { n: 0, until: Date.now() + 5 * 60_000 } : { n, until: 0 });
      return reply.code(403).send({ error: 'Wrong password' });
    }
    wrong.delete(req.user!.id);
    const until = Date.now() + REVEAL_MS;
    reveals.set(sessionKey(req), until);
    return { revealUntil: until };
  });

  app.post('/api/vault/lock', pre, async (req) => {
    reveals.delete(sessionKey(req));
    return { ok: true };
  });

  app.post('/api/vault/items/:id/reveal', pre, async (req, reply) => {
    if ((reveals.get(sessionKey(req)) ?? 0) < Date.now()) return reply.code(403).send({ error: 'Type your password first', needPassword: true });
    try {
      const s = revealSecret(req.user!.id, (req.params as { id: string }).id);
      reply.header('cache-control', 'no-store');
      return { secret: s };
    } catch (e) {
      return bad(reply, e);
    }
  });

  app.delete('/api/vault/grants/:id', pre, async (req, reply) => {
    if (!removeGrant(req.user!.id, (req.params as { id: string }).id)) return reply.code(404).send({ error: 'Not found' });
    return { ok: true };
  });

  app.delete('/api/vault/items/:id/host-keys/:host', pre, async (req, reply) => {
    try {
      const { id, host } = req.params as { id: string; host: string };
      return { item: forgetHostKey(req.user!.id, id, host) };
    } catch (e) {
      return bad(reply, e);
    }
  });

  app.delete('/api/vault/sessions', pre, async (req) => ({ ok: deleteSession(req.user!.id, String((req.query as { origin?: string }).origin ?? '')) }));

  // ---- cards in the chat ----------------------------------------------------------------------------------------------
  app.get('/api/vault/cards/:id', pre, async (req) => {
    const c = cardOf(req.user!.id, (req.params as { id: string }).id);
    return { status: c?.status ?? 'expired' };
  });

  /**
   * The owner's answer to a card. Body: {action, fields?}. Returns `say`: the plain message the page sends next so the
   * agent goes on (it never holds the secret).
   */
  app.post('/api/vault/cards/:id', pre, async (req, reply) => {
    const userId = req.user!.id;
    const c = cardOf(userId, (req.params as { id: string }).id);
    if (!c) return reply.code(404).send({ error: 'This card is too old: ask again in the chat' });
    if (c.status !== 'open') return reply.code(409).send({ error: 'This card was already answered' });
    const b = (req.body ?? {}) as { action?: unknown; fields?: Record<string, unknown> };
    const action = String(b.action ?? '');
    const f = (b.fields && typeof b.fields === 'object' ? b.fields : {}) as Record<string, unknown>;
    const card = c.card;
    const where = card.site ?? card.host ?? '';
    try {
      if (action === 'no') {
        closeCard(card.id, 'no');
        const say =
          card.kind === 'move_password'
            ? undefined
            : card.kind === 'ssh_command'
              ? `No, do not run that command on ${where}.`
              : card.kind === 'host_key'
                ? `No, I do not trust the host key of ${where}. Do not connect.`
                : card.kind === 'consent'
                  ? `No, do not use "${card.itemName}" for ${where}.`
                  : 'No, I will not give that.';
        return { ok: true, ...(say && { say }) };
      }
      let say: string | undefined;
      if (card.kind === 'consent') {
        const scope = action === 'once' ? 'once' : action === 'chat' ? 'chat' : action === 'always' ? 'site' : undefined;
        if (!scope || !card.itemId) return reply.code(400).send({ error: 'Answer once, chat, always or no' });
        addGrant(userId, card.itemId, scope, { chatId: c.chatId, site: where });
        say = `Yes, use "${card.itemName}" for ${where} (${scope === 'once' ? 'once' : scope === 'chat' ? 'in this chat' : 'always for this site'}). Go on.`;
      } else if (card.kind === 'host_key') {
        if (action !== 'trust' || !card.itemId || !card.host || !c.inner?.key) return reply.code(400).send({ error: 'Answer trust or no' });
        pinHostKey(userId, card.itemId, card.host, String(c.inner.key));
        say = `I trust the host key of ${card.host} (${card.fingerprint}). Go on.`;
      } else if (card.kind === 'ssh_command') {
        if (action !== 'run' || !card.itemId || !card.command || !card.host) return reply.code(400).send({ error: 'Answer run or no' });
        approveCommand(userId, c.chatId, card.itemId, card.host, card.command);
        say = `Yes, run that command on ${card.host}. Go on.`;
      } else if (card.kind === 'ask_secret') {
        if (action !== 'once' && action !== 'save') return reply.code(400).send({ error: 'Answer once, save or no' });
        if (card.secretKind === 'login') {
          const site = cleanSite(String(f.site ?? card.site ?? ''));
          const password = typeof f.password === 'string' ? f.password : '';
          if (!password) return reply.code(400).send({ error: 'Type the password' });
          const username = typeof f.username === 'string' ? f.username.trim().slice(0, 200) : '';
          if (action === 'once') giveOnceSecret(userId, c.chatId, { kind: 'login', target: site, username, secret: { password } });
          else {
            const item = addItem(userId, { kind: 'login', name: f.name || site, sites: [site], username, password, totp: f.totp, origin: 'typed in a chat card' });
            const host = new URL(/^[a-z]+:\/\//.test(site) ? site : `https://${site.replace(/^\*\./, '')}`).host;
            addGrant(userId, item.id, 'chat', { chatId: c.chatId, site: host });
          }
          say = `I gave the login for ${site} in the card (${action === 'once' ? 'for this once' : 'saved in the vault'}). Go on.`;
        } else if (card.secretKind === 'ssh') {
          if (action !== 'save') return reply.code(400).send({ error: 'An SSH key is kept in the vault: press Save in the vault' });
          const host = String(f.host ?? card.host ?? '');
          const item = addItem(userId, { kind: 'ssh', name: f.name || `${String(f.username ?? 'key')}@${host}`, sites: [host], username: f.username, port: f.port, privateKey: f.privateKey, passphrase: f.passphrase, origin: 'typed in a chat card' });
          addGrant(userId, item.id, 'chat', { chatId: c.chatId, site: item.sites[0] });
          say = `I saved the SSH key "${item.name}" for ${item.sites[0]} in the vault. Go on.`;
        } else {
          if (action !== 'save') return reply.code(400).send({ error: 'Press Save in the vault' });
          const item = addItem(userId, { kind: 'note', name: f.name || 'Secret', value: f.value, origin: 'typed in a chat card' });
          say = `I saved "${item.name}" in the vault. Go on.`;
        }
      } else if (card.kind === 'move_password') {
        if (action !== 'move') return reply.code(400).send({ error: 'Answer move or no' });
        const m = db.prepare('SELECT text FROM chat_messages WHERE id = ? AND chat_id = ?').get(String(c.inner?.messageId ?? ''), c.chatId) as { text: string } | undefined;
        const typed = m ? typedPasswords(m.text)[Number(c.inner?.index ?? 0)] : undefined;
        if (!typed) return reply.code(410).send({ error: 'That password is not in the message any more' });
        const site = String(f.site ?? card.site ?? '').trim();
        if (!site) return reply.code(400).send({ error: 'Give the site this password is for' });
        const item = addItem(userId, { kind: 'login', name: f.name || site, sites: [site], username: f.username ?? typed.username, password: typed.password, origin: 'moved from a chat message' });
        maskEverywhere(userId, c.chatId, typed.password, `[password: in the vault as "${item.name}"]`);
      } else return reply.code(400).send({ error: 'Unknown card' });
      closeCard(card.id, 'done');
      return { ok: true, ...(say && { say }) };
    } catch (e) {
      return bad(reply, e);
    }
  });
}
