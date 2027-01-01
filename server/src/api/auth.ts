import { lockAfter, setUnlocked } from '../services/unlock.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { config } from '../config.js';
import { decrypt, encrypt, hashPassword, newId, randomToken, sha256, verifyPassword } from '../crypto.js';
import { db } from '../db/index.js';
import { getProfile, newUsersProfile, userProfileId } from '../services/access.js';
import { isTestUser } from '../services/testUserId.js';

export const ROLES = ['admin', 'user', 'viewer'] as const;
export type Role = (typeof ROLES)[number];

export interface User {
  id: string;
  username: string;
  /** admin: everything; user: builds and runs own canvases; viewer: only uses canvases in Use mode. */
  role: Role;
  /** Set when an API token is limited to some canvases and memory keys (see scope.ts). */
  scope?: TokenScope;
  /** The API token this request came with (training jobs remember which token started them). */
  tokenId?: string;
  /** That token's name ("DungeonMind"), for the Activity page and a run's source. */
  tokenName?: string;
}

/** What a limited API token may use: canvas ids and memory keys, exact or ending in "*" ("dnd-*", "rules:*"). */
export interface TokenScope {
  canvases: string[];
  memory: string[];
  /** May start training jobs (and see, cancel and delete the ones it started). */
  training?: boolean;
  /** Datasets it may list, make and fill, by name: exact or ending in "*" ("DungeonMind*"). */
  datasets?: string[];
  /** May make, change and delete its user's skills (an app that writes its own guides, like HiveBot's Ultron). */
  skills?: boolean;
  /** /v1 offers it single models too ("colibri/qwen36-35b"), not only its canvases: for coding agents. */
  models?: boolean;
  /** A robot's own token (Settings → Robots): the robot's id; it may use /api/robot/*, the voice API and its workflows. */
  robot?: string;
  /** May upload releases to Installers (an app's build script). */
  installers?: boolean;
  /** R180: the HiveBot app: only /api/hivebot/chats/* (its owner's HiveBot chats). /api/chats stays closed. */
  hivebotChats?: boolean;
}

declare module 'fastify' {
  interface FastifyRequest {
    user?: User;
  }
}

const COOKIE = 'hm_session';
const SESSION_DAYS = 30;

const userCount = () => (db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n;

function findUserBySession(token: string): User | undefined {
  return db
    .prepare('SELECT u.id, u.username, u.role FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?')
    .get(sha256(token), Date.now()) as User | undefined;
}

function findUserByApiToken(token: string): User | undefined {
  const row = db
    .prepare('SELECT u.id, u.username, u.role, t.id AS tid, t.name AS tname, t.scope, t.token_enc AS enc FROM api_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = ?')
    .get(sha256(token)) as (User & { tid: string; tname: string; scope: string | null; enc: string | null }) | undefined;
  if (!row) return;
  // R330: a key from before this was kept fills itself in the first time it is used.
  if (!row.enc) db.prepare('UPDATE api_tokens SET token_enc = ? WHERE id = ?').run(encrypt(token, row.tid), row.tid);
  db.prepare("UPDATE api_tokens SET last_used_at = datetime('now') WHERE id = ?").run(row.tid);
  return { id: row.id, username: row.username, role: row.role, tokenId: row.tid, tokenName: row.tname, ...(row.scope && { scope: JSON.parse(row.scope) as TokenScope }) };
}

/** Session cookie for the web UI, `Authorization: Bearer hm_…` for apps (phone, Home Assistant). */
export function authenticate(req: FastifyRequest): User | undefined {
  const auth = req.headers.authorization;
  if (auth?.startsWith('Bearer ')) return findUserByApiToken(auth.slice(7).trim());
  const cookie = req.cookies[COOKIE];
  return cookie ? findUserBySession(cookie) : undefined;
}

export async function requireUser(req: FastifyRequest, reply: FastifyReply) {
  req.user = authenticate(req);
  if (!req.user) return reply.code(401).send({ error: 'Not logged in' });
}

export async function requireAdmin(req: FastifyRequest, reply: FastifyReply) {
  req.user = authenticate(req);
  if (!req.user) return reply.code(401).send({ error: 'Not logged in' });
  if (req.user.role !== 'admin') return reply.code(403).send({ error: 'Admins only' });
}

/**
 * The only writes a viewer may make: log in and out, run (saved) canvases, cancel and clear their own runs,
 * voice, their own API tokens, and the Problems list. Everything else is refused for viewers in viewerGuard.
 */
export const VIEWER_WRITES = new Set([
  'POST /api/auth/login',
  'POST /api/auth/logout',
  'POST /api/setup',
  'POST /api/problems/report',
  'POST /api/problems/seen',
  'POST /api/runs',
  // A shared chat link's guest (no login; a logged-in viewer opening the link is a guest there too).
  'POST /api/share/:token/turn',
  'POST /api/runs/:id/cancel',
  'DELETE /api/runs/:id',
  'DELETE /api/runs',
  'POST /api/voice/transcribe',
  'POST /api/voice/speak',
  'POST /api/voice/burst',
  'POST /api/voice/speakers/check',
  'POST /api/route-canvas',
  'POST /api/tokens',
  'DELETE /api/tokens/:id',
  'PUT /api/tokens/:id/keep-chats',
  'POST /v1/chat/completions',
  // The typed Chat (its own tab) is a viewer feature: they may run and manage their own chats.
  'POST /api/chats',
  'PATCH /api/chats/:id',
  'POST /api/chats/:id/trash',
  'POST /api/chats/:id/restore',
  'DELETE /api/chats/:id',
  'POST /api/chats/:id/turn',
  // What their own programs asked through /v1.
  'POST /api/extern/:id/bin',
  'POST /api/extern/:id/continue',
  // What their own chats planned (R294).
  'POST /api/chat-notices/:id/seen',
  'PATCH /api/chat-plans/:id',
  'DELETE /api/chat-plans/:id',
]);

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** onRequest hook: checks the role on every write route, before the route runs. */
export async function viewerGuard(req: FastifyRequest, reply: FastifyReply) {
  if (!WRITE_METHODS.has(req.method)) return;
  const route = `${req.method} ${req.routeOptions.url ?? req.url.split('?')[0]}`;
  if (VIEWER_WRITES.has(route)) return;
  const user = authenticate(req);
  if (user?.role === 'viewer') return reply.code(403).send({ error: 'Viewers can only use canvases (ask an admin for more rights)' });
}

// Simple in-memory brute-force guard: 10 failed logins per IP (20 per account) per 15 minutes.
const failures = new Map<string, { n: number; until: number }>();
function tooManyFailures(key: string, max = 10): boolean {
  const f = failures.get(key);
  return !!f && f.until > Date.now() && f.n >= max;
}
function noteFailure(key: string) {
  const now = Date.now();
  if (failures.size > 10_000) for (const [k, f] of failures) if (f.until < now) failures.delete(k);
  const f = failures.get(key);
  if (!f || f.until < now) failures.set(key, { n: 1, until: now + 15 * 60_000 });
  else f.n++;
}

function validCredentials(username: unknown, password: unknown): string | undefined {
  if (typeof username !== 'string' || !/^[a-zA-Z0-9_.-]{3,32}$/.test(username)) return 'Username: 3-32 letters, digits, _ . -';
  if (typeof password !== 'string' || password.length < 8) return 'Password must be at least 8 characters';
}

function startSession(reply: FastifyReply, userId: string) {
  const token = randomToken();
  db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)').run(sha256(token), userId, Date.now() + SESSION_DAYS * 86400_000);
  reply.setCookie(COOKIE, token, { path: '/', httpOnly: true, sameSite: 'strict', secure: config.secureCookies, maxAge: SESSION_DAYS * 86400 });
}

/** profileId: Settings → Access; default the "New users get" profile (admins always have Everything). */
export function createUser(username: string, pwHash: string, role: Role, profileId = newUsersProfile()): string {
  const id = newId();
  db.prepare('INSERT INTO users (id, username, pw_hash, role, profile_id) VALUES (?, ?, ?, ?, ?)').run(id, username, pwHash, role, profileId);
  return id;
}

const userRow = (id: string) => {
  const u = db.prepare('SELECT id, username, role, created_at AS createdAt FROM users WHERE id = ?').get(id) as { id: string; role: Role } | undefined;
  return u && { ...u, profileId: userProfileId(u) };
};

export function authRoutes(app: FastifyInstance) {
  app.get('/api/setup', async () => ({ needsSetup: userCount() === 0 }));

  // First run: whoever opens the app first creates the admin account.
  app.post('/api/setup', async (req, reply) => {
    const { username, password } = (req.body ?? {}) as Record<string, unknown>;
    if (userCount() > 0) return reply.code(409).send({ error: 'Setup already done' });
    const bad = validCredentials(username, password);
    if (bad) return reply.code(400).send({ error: bad });
    const hash = await hashPassword(password as string);
    // Checked again right before the insert, with no await in between: two setups at once can't both make an admin.
    if (userCount() > 0) return reply.code(409).send({ error: 'Setup already done' });
    const id = createUser(username as string, hash, 'admin');
    startSession(reply, id);
    return { ok: true };
  });

  app.post('/api/auth/login', async (req, reply) => {
    if (tooManyFailures(req.ip)) return reply.code(429).send({ error: 'Too many attempts, try again later' });
    const { username, password } = (req.body ?? {}) as Record<string, unknown>;
    // Also per account, so changing IP addresses (or X-Forwarded-For) doesn't allow endless guesses.
    const account = `user:${String(username ?? '').toLowerCase().slice(0, 64)}`;
    if (tooManyFailures(account, 20)) return reply.code(429).send({ error: 'Too many attempts for this account, try again later' });
    const row = db.prepare('SELECT id, pw_hash FROM users WHERE username = ?').get(String(username ?? '')) as { id: string; pw_hash: string } | undefined;
    if (!row || !(await verifyPassword(String(password ?? ''), row.pw_hash))) {
      noteFailure(req.ip);
      noteFailure(account);
      return reply.code(401).send({ error: 'Wrong username or password' });
    }
    // A new log-in always starts locked: unlock mode needs the PIN again (whatever "lock by itself" is set to).
    setUnlocked({ id: row.id }, false);
    startSession(reply, row.id);
    return { ok: true };
  });

  app.post('/api/auth/logout', async (req, reply) => {
    const cookie = req.cookies[COOKIE];
    if (cookie) {
      // Unlock mode locks on log out.
      const row = db.prepare('SELECT user_id FROM sessions WHERE token_hash = ?').get(sha256(cookie)) as { user_id: string } | undefined;
      // Unless it is set to lock only by hand ("never").
      if (row && lockAfter({ id: row.user_id }) !== 'never') setUnlocked({ id: row.user_id }, false);
      db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(cookie));
    }
    reply.clearCookie(COOKIE, { path: '/' });
    return { ok: true };
  });

  app.get('/api/auth/me', { preHandler: requireUser }, async (req) => {
    const { tokenId: _token, ...me } = req.user!;
    return me;
  });

  // ---- Users (admin) ----
  app.get('/api/users', { preHandler: requireAdmin }, async () =>
    (db.prepare('SELECT id, username, role, created_at AS createdAt FROM users ORDER BY created_at').all() as { id: string; role: Role }[]).map((u) => ({ ...u, profileId: userProfileId(u) })),
  );

  /** Body: {username, password, role?, profileId?} (profileId default: the "New users get" profile). */
  app.post('/api/users', { preHandler: requireAdmin }, async (req, reply) => {
    const { username, password, role, profileId } = (req.body ?? {}) as Record<string, unknown>;
    const bad = validCredentials(username, password);
    if (bad) return reply.code(400).send({ error: bad });
    if (profileId !== undefined && (typeof profileId !== 'string' || !getProfile(profileId))) return reply.code(400).send({ error: 'No such access profile' });
    try {
      return {
        id: createUser(username as string, await hashPassword(password as string), ROLES.includes(role as Role) ? (role as Role) : 'user', (profileId as string | undefined) ?? newUsersProfile()),
      };
    } catch {
      return reply.code(409).send({ error: 'Username already taken' });
    }
  });

  /** Change a user's role, access profile and/or set a new password. */
  app.patch('/api/users/:id', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const { role, password, profileId } = (req.body ?? {}) as { role?: string; password?: string; profileId?: string };
    const target = db.prepare('SELECT id, role FROM users WHERE id = ?').get(id) as { id: string; role: Role } | undefined;
    if (!target) return reply.code(404).send({ error: 'No such user' });
    if (isTestUser(id)) return reply.code(400).send({ error: 'The test user has no password and no other rights: that cannot be changed' });
    if (profileId !== undefined) {
      if (typeof profileId !== 'string' || !getProfile(profileId)) return reply.code(400).send({ error: 'No such access profile' });
      db.prepare('UPDATE users SET profile_id = ? WHERE id = ?').run(profileId, id);
    }
    if (role !== undefined) {
      if (!ROLES.includes(role as Role)) return reply.code(400).send({ error: `Role must be one of ${ROLES.join(', ')}` });
      if (id === req.user!.id && role !== 'admin') return reply.code(400).send({ error: "You can't take away your own admin rights" });
      db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, id);
    }
    if (password !== undefined) {
      if (typeof password !== 'string' || password.length < 8) return reply.code(400).send({ error: 'Password must be at least 8 characters' });
      db.prepare('UPDATE users SET pw_hash = ? WHERE id = ?').run(await hashPassword(password), id);
      // Logged out everywhere except the admin's own session.
      if (id !== req.user!.id) db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
    }
    return userRow(id);
  });

  app.delete('/api/users/:id', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    if (id === req.user!.id) return reply.code(400).send({ error: "You can't delete yourself" });
    if (isTestUser(id)) return reply.code(400).send({ error: 'Use "Remove test user" on the Model test page: that also takes away its chats and files' });
    db.prepare('DELETE FROM users WHERE id = ?').run(id);
    return { ok: true };
  });

  // ---- Invite links (rollout R1): one link per person, used once, valid for some days ----
  type InviteRow = { id: string; profile_id: string | null; note: string | null; created_at: string; expires_at: number; used_at: string | null; used_by: string | null };
  const openInvite = (token: string) =>
    db.prepare('SELECT * FROM invites WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?').get(sha256(token), Date.now()) as InviteRow | undefined;

  /** Body: {profileId?, days? (1-30, default 7), note?} -> {id, token} (the link is <address>/invite/<token>). */
  app.post('/api/invites', { preHandler: requireAdmin }, async (req, reply) => {
    const { profileId, days, note } = (req.body ?? {}) as { profileId?: unknown; days?: unknown; note?: unknown };
    if (profileId !== undefined && (typeof profileId !== 'string' || !getProfile(profileId))) return reply.code(400).send({ error: 'No such access profile' });
    const d = Math.min(30, Math.max(1, Math.round(Number(days) || 7)));
    const token = randomToken();
    const id = newId();
    db.prepare('INSERT INTO invites (id, token_hash, profile_id, note, created_by, expires_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      id, sha256(token), (profileId as string | undefined) ?? null, typeof note === 'string' ? note.slice(0, 80) : null, req.user!.id, Date.now() + d * 86_400_000,
    );
    return { id, token, expiresAt: Date.now() + d * 86_400_000 };
  });

  app.get('/api/invites', { preHandler: requireAdmin }, async () =>
    (db.prepare('SELECT i.*, u.username AS used_name FROM invites i LEFT JOIN users u ON u.id = i.used_by ORDER BY i.created_at DESC LIMIT 100').all() as (InviteRow & { used_name: string | null })[]).map((i) => ({
      id: i.id, note: i.note, profileId: i.profile_id, createdAt: i.created_at, expiresAt: i.expires_at, usedAt: i.used_at, usedBy: i.used_name,
      open: !i.used_at && i.expires_at > Date.now(),
    })),
  );

  app.delete('/api/invites/:id', { preHandler: requireAdmin }, async (req) => {
    db.prepare('DELETE FROM invites WHERE id = ? AND used_at IS NULL').run((req.params as { id: string }).id);
    return { ok: true };
  });

  /** Public: is this invite still good? (the invite page asks before showing the form) */
  app.get('/api/invites/check/:token', async (req, reply) => {
    if (tooManyFailures(req.ip)) return reply.code(429).send({ error: 'Too many attempts, try again later' });
    const inv = openInvite((req.params as { token: string }).token);
    if (!inv) {
      noteFailure(req.ip);
      return reply.code(404).send({ error: 'This invite link is not valid any more (used, revoked or expired). Ask for a new one.' });
    }
    return { ok: true, expiresAt: inv.expires_at };
  });

  /** Public: make the account with the invite, then log in. Body: {username, password}. */
  app.post('/api/invites/accept/:token', async (req, reply) => {
    if (tooManyFailures(req.ip)) return reply.code(429).send({ error: 'Too many attempts, try again later' });
    const token = (req.params as { token: string }).token;
    const { username, password } = (req.body ?? {}) as Record<string, unknown>;
    if (!openInvite(token)) {
      noteFailure(req.ip);
      return reply.code(404).send({ error: 'This invite link is not valid any more (used, revoked or expired). Ask for a new one.' });
    }
    const bad = validCredentials(username, password);
    if (bad) return reply.code(400).send({ error: bad });
    const hash = await hashPassword(password as string);
    // Checked again right before the insert (no await in between): one invite makes one account.
    const inv = openInvite(token);
    if (!inv) return reply.code(404).send({ error: 'This invite link was just used.' });
    let id: string;
    try {
      id = createUser(username as string, hash, 'user', inv.profile_id && getProfile(inv.profile_id) ? inv.profile_id : newUsersProfile());
    } catch {
      return reply.code(409).send({ error: 'That username is taken, pick another one' });
    }
    db.prepare("UPDATE invites SET used_at = datetime('now'), used_by = ? WHERE id = ?").run(id, inv.id);
    startSession(reply, id);
    return { ok: true };
  });

  // ---- API tokens: each user makes their own for the phone app, Home Assistant, scripts ----
  app.get('/api/tokens', { preHandler: requireUser }, async (req) =>
    (
      db
        .prepare('SELECT id, name, prefix, created_at AS createdAt, last_used_at AS lastUsedAt, scope, profile_id AS profileId, keep_chats AS keepChats, may FROM api_tokens WHERE user_id = ? ORDER BY created_at')
        .all(req.user!.id) as { scope: string | null; profileId: string | null; keepChats: number; may: string }[]
    ).map(({ scope, profileId, keepChats, may, ...t }) => ({ ...t, keepChats: !!keepChats, may: may.split(',').filter(Boolean), ...(scope && { scope: JSON.parse(scope) }), ...(profileId && { profileId }) })),
  );

  app.post('/api/tokens', { preHandler: requireUser }, async (req, reply) => {
    const body = (req.body ?? {}) as { name?: string; canvases?: unknown; memory?: unknown; training?: unknown; datasets?: unknown; skills?: unknown; models?: unknown; installers?: unknown; hivebotChats?: unknown; profileId?: unknown; keepChats?: unknown };
    const name = String(body.name ?? '').trim();
    if (!name) return reply.code(400).send({ error: 'Give the token a name' });
    // A limited token can't make tokens with more rights than itself.
    if (req.user!.scope) return reply.code(403).send({ error: 'A limited API token cannot make new tokens' });
    const list = (v: unknown, what: string) => {
      if (v === undefined || v === null) return undefined;
      if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !x.trim() || x.length > 120)) throw new Error(`${what} must be a list of ids or patterns like "dnd-*"`);
      return [...new Set((v as string[]).map((x) => x.trim()))];
    };
    let scope: TokenScope | undefined;
    try {
      const canvases = list(body.canvases, 'canvases');
      const memory = list(body.memory, 'memory');
      const datasets = list(body.datasets, 'datasets');
      if (body.training !== undefined && typeof body.training !== 'boolean') throw new Error('training must be true or false');
      const training = body.training === true;
      if (body.skills !== undefined && typeof body.skills !== 'boolean') throw new Error('skills must be true or false');
      const skills = body.skills === true;
      const models = body.models === true;
      const installers = body.installers === true;
      const hivebotChats = body.hivebotChats === true;
      if (canvases || memory || datasets || training || skills || models || installers || hivebotChats)
        scope = {
          canvases: canvases ?? [],
          memory: memory ?? [],
          ...(training && { training }),
          ...(datasets && { datasets }),
          ...(skills && { skills }),
          ...(models && { models }),
          ...(installers && { installers }),
          ...(hivebotChats && { hivebotChats }),
        };
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
    // An access profile of its own only narrows what the token can use (it never gets more than its user).
    const profileId = body.profileId === undefined || body.profileId === null ? undefined : body.profileId;
    if (profileId !== undefined && (typeof profileId !== 'string' || !getProfile(profileId))) return reply.code(400).send({ error: 'No such access profile' });
    const token = `hm_${randomToken(24)}`;
    const id = newId();
    db.prepare('INSERT INTO api_tokens (id, user_id, name, token_hash, prefix, scope, profile_id, keep_chats, token_enc) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      id,
      req.user!.id,
      name,
      sha256(token),
      token.slice(0, 7),
      scope ? JSON.stringify(scope) : null,
      (profileId as string | undefined) ?? null,
      body.keepChats === false ? 0 : 1,
      encrypt(token, id),
    );
    return { id, name, token, ...(scope && { scope }), ...(profileId !== undefined && { profileId }) };
  });

  /** R330: the key itself, for the ready-made config. Only for its owner in the browser: a key can never read keys. */
  app.get('/api/tokens/:id/key', { preHandler: requireUser }, async (req, reply) => {
    if (req.user!.tokenId) return reply.code(403).send({ error: 'Log in with the browser to see a key' });
    const { id } = req.params as { id: string };
    const row = db.prepare('SELECT token_enc AS enc FROM api_tokens WHERE id = ? AND user_id = ?').get(id, req.user!.id) as { enc: string | null } | undefined;
    if (!row) return reply.code(404).send({ error: 'No such token' });
    if (!row.enc) return reply.code(409).send({ error: 'This older key was never kept. It fills in by itself once a program has used it; or make a new one.' });
    return reply.header('Cache-Control', 'no-store').send({ token: decrypt(row.enc, id) });
  });

  /** Whether what a program does with this token is kept as a chat (the External tab); for limited and full tokens. */
  app.put('/api/tokens/:id/keep-chats', { preHandler: requireUser }, async (req, reply) => {
    if (req.user!.scope) return reply.code(403).send({ error: 'A limited API token cannot change tokens' });
    const on = (req.body as { on?: unknown } | undefined)?.on;
    if (typeof on !== 'boolean') return reply.code(400).send({ error: 'Send on as true or false' });
    if (!db.prepare('UPDATE api_tokens SET keep_chats = ? WHERE id = ? AND user_id = ?').run(on ? 1 : 0, (req.params as { id: string }).id, req.user!.id).changes) return reply.code(404).send({ error: 'No such token' });
    return { ok: true };
  });

  /** A limited token's skills permission, switched on or off later (the rest of its scope stays as made). */
  app.patch('/api/tokens/:id', { preHandler: requireUser }, async (req, reply) => {
    if (req.user!.scope) return reply.code(403).send({ error: 'A limited API token cannot change tokens' });
    const { skills, models, installers, hivebotChats } = (req.body ?? {}) as { skills?: unknown; models?: unknown; installers?: unknown; hivebotChats?: unknown };
    const flags = [skills, models, installers, hivebotChats];
    if (flags.some((f) => f !== undefined && typeof f !== 'boolean') || flags.every((f) => f === undefined))
      return reply.code(400).send({ error: 'Send skills, models, installers and/or hivebotChats as true or false' });
    const row = db.prepare('SELECT scope FROM api_tokens WHERE id = ? AND user_id = ?').get((req.params as { id: string }).id, req.user!.id) as { scope: string | null } | undefined;
    if (!row) return reply.code(404).send({ error: 'No such token' });
    if (!row.scope) return reply.code(400).send({ error: 'This token is not limited: it may already do everything its user may' });
    const scope = JSON.parse(row.scope) as TokenScope;
    if (skills === true) scope.skills = true;
    else if (skills === false) delete scope.skills;
    if (models === true) scope.models = true;
    else if (models === false) delete scope.models;
    if (installers === true) scope.installers = true;
    else if (installers === false) delete scope.installers;
    if (hivebotChats === true) scope.hivebotChats = true;
    else if (hivebotChats === false) delete scope.hivebotChats;
    db.prepare('UPDATE api_tokens SET scope = ? WHERE id = ?').run(JSON.stringify(scope), (req.params as { id: string }).id);
    return { ok: true, scope };
  });

  app.delete('/api/tokens/:id', { preHandler: requireUser }, async (req) => {
    db.prepare('DELETE FROM api_tokens WHERE id = ? AND user_id = ?').run((req.params as { id: string }).id, req.user!.id);
    return { ok: true };
  });
}
