import type { FastifyInstance } from 'fastify';
import { db } from '../db/index.js';
import { logError } from '../errors.js';
import { authenticate, requireUser } from './auth.js';

/** Admins see every problem; users see their own plus server-wide ones. */
const scope = (admin: boolean) => (admin ? '1 = 1' : '(user_id = ? OR user_id IS NULL)');
/** R355: a problem that is still red. */
const OPEN = "level = 'problem' AND solved_at IS NULL";
/** R219: ?level=problem | solved | notice narrows a list or a clear; anything else = all. */
const levelOf = (q: unknown) => {
  const l = (q as { level?: string } | undefined)?.level;
  return l === 'problem' ? ` AND ${OPEN}` : l === 'solved' ? ' AND solved_at IS NOT NULL' : l === 'notice' ? " AND level = 'notice'" : '';
};

export function problemRoutes(app: FastifyInstance) {
  /** ?archived=1: the Archived view (R57); otherwise the problems not archived. R219: ?level=problem|solved|notice. */
  app.get('/api/problems', { preHandler: requireUser }, async (req) => {
    const admin = req.user!.role === 'admin';
    const args = admin ? [] : [req.user!.id];
    const archived = ['1', 'true'].includes(String((req.query as { archived?: string }).archived ?? '')) ? 1 : 0;
    const level = levelOf(req.query);
    return db
      .prepare(
        `SELECT id, at, source, level, message, detail, run_id AS runId, seen, archived, solved_at AS solvedAt FROM error_log WHERE archived = ${archived} AND ${scope(admin)}${level} ORDER BY id DESC LIMIT 200`,
      )
      .all(...args)
      .map((r: any) => ({ ...r, seen: !!r.seen, archived: !!r.archived }));
  });

  /**
   * R57: archive, restore or delete many problems at once: {ids: number[]} or {all: true} (every one in the list you
   * see; with hideRestarts, all but the "stopped unexpectedly" restarts), and action archive (default) | restore | delete.
   * Admins act on every problem, users only on their own.
   */
  app.post('/api/problems/bulk', { preHandler: requireUser }, async (req, reply) => {
    const admin = req.user!.role === 'admin';
    const b = (req.body ?? {}) as { ids?: unknown; all?: unknown; action?: unknown; hideRestarts?: unknown };
    const action = b.action ?? 'archive';
    if (!['archive', 'restore', 'delete'].includes(String(action))) return reply.code(400).send({ error: 'action must be archive, restore or delete' });
    const own = admin ? '1 = 1' : 'user_id = ?';
    const who = admin ? [] : [req.user!.id];
    const from = action === 'restore' ? 1 : action === 'archive' ? 0 : null;
    const inView = from === null ? '1 = 1' : `archived = ${from}`;
    let where: string;
    let args: (string | number)[];
    if (b.all === true) {
      where = `${inView} AND ${own}${b.hideRestarts === true ? ` AND NOT (source = 'crash' AND message LIKE '%stopped unexpectedly%')` : ''}`;
      args = who;
    } else {
      const ids = Array.isArray(b.ids) ? [...new Set(b.ids.map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 1000) : [];
      if (!ids.length) return reply.code(400).send({ error: 'Tick at least one problem' });
      where = `id IN (${ids.map(() => '?').join(',')}) AND ${own}`;
      args = [...ids, ...who];
    }
    const sql = action === 'delete' ? `DELETE FROM error_log WHERE ${where}` : `UPDATE error_log SET archived = ${action === 'archive' ? 1 : 0}, seen = 1 WHERE ${where}`;
    return { changed: Number(db.prepare(sql).run(...args).changes) };
  });

  /** R219: only real problems raise the badge; a notice or a solved one (R355) never does. */
  app.get('/api/problems/unseen', { preHandler: requireUser }, async (req) => {
    const admin = req.user!.role === 'admin';
    const row = db
      .prepare(`SELECT COUNT(*) AS n FROM error_log WHERE seen = 0 AND archived = 0 AND ${OPEN} AND ${scope(admin)}`)
      .get(...(admin ? [] : [req.user!.id])) as { n: number };
    return { unseen: row.n };
  });

  app.post('/api/problems/seen', { preHandler: requireUser }, async (req) => {
    const admin = req.user!.role === 'admin';
    db.prepare(`UPDATE error_log SET seen = 1 WHERE ${scope(admin)}`).run(...(admin ? [] : [req.user!.id]));
    return { ok: true };
  });

  /** Clears the log (archived ones too). R219: ?level=problem|solved|notice clears only those; returns how many went. */
  app.delete('/api/problems', { preHandler: requireUser }, async (req) => {
    const admin = req.user!.role === 'admin';
    const level = levelOf(req.query);
    const r = db.prepare(`DELETE FROM error_log WHERE ${admin ? '1 = 1' : 'user_id = ?'}${level}`).run(...(admin ? [] : [req.user!.id]));
    return { ok: true, changed: Number(r.changes) };
  });

  // The web page reports its own crashes here (also before login, so the login page can't fail silently).
  // Per sender (user, else IP): one noisy client can't use up everyone's reports.
  const recent = new Map<string, number[]>();
  app.post('/api/problems/report', async (req, reply) => {
    const now = Date.now();
    const user = authenticate(req);
    const who = user?.id ?? `ip:${req.ip}`;
    if (recent.size > 5000) for (const [k, list] of recent) if (!list.some((t) => t > now - 60_000)) recent.delete(k);
    const mine = (recent.get(who) ?? []).filter((t) => t > now - 60_000);
    if (mine.length >= 30) return reply.code(429).send({ error: 'Too many reports' });
    mine.push(now);
    recent.set(who, mine);
    const body = (req.body ?? {}) as { message?: string; detail?: string; level?: string };
    if (!body.message) return reply.code(400).send({ error: 'message required' });
    // R219: the page says 'notice' only for its own normal events (it reloaded itself after an update).
    const id = logError({ source: 'web', ...(body.level === 'notice' && { level: 'notice' as const }), message: String(body.message).slice(0, 2000), detail: body.detail ? String(body.detail).slice(0, 20_000) : undefined, userId: user?.id });
    return { id };
  });
}
