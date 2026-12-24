import { runLimits } from '../services/runLimits.js';
import type { CanvasGraph, ModelRef, ResumeRequest, RunEvent, RunRequest, RunSummary } from '@hivemind/shared';
import type { FastifyInstance } from 'fastify';
import { newId } from '../crypto.js';
import { db } from '../db/index.js';
import { validateGraph } from '../engine/graph.js';
import { checkVars } from '../engine/vars.js';
import { cancelRun, giveUp, isFullAdmin, resumeRun, startRun, stoppedRuns, subscribe } from '../events/runs.js';
import { hostHolder } from '../engine/run.js';
import { noteRun } from '../services/activity.js';
import { nodeOutputs, publicEvents } from '../services/runOutputs.js';
import { requireUser, type User } from './auth.js';
import { canvasAllowed } from './scope.js';
import { gpuFreerFor, resolverFor, trainingFor } from './providers.js';
import { batchStatus, startBatch, stopBatch } from '../services/batch.js';
import { allowedFor, checkGraph } from '../services/access.js';
import { priorityFor } from '../services/priority.js';
import { pickCharacter, sessionFor } from '../services/hivebotSessions.js';
import { rulesFor } from '../services/hivebotRules.js';
import { canvasHidden, isUnlocked, seesCanvas } from '../services/unlock.js';
import { useAs } from '../services/modelUse.js';

export interface CanvasRow {
  id: string;
  owner_id: string;
  name: string;
  description: string | null;
  graph: string;
  updated_at: string;
  shared: number;
  managed_by?: string | null;
  folder?: string | null;
  owner_name?: string;
  hidden?: number;
}

const toCanvas = (r: CanvasRow, user: User) => ({
  id: r.id,
  name: r.name,
  description: r.description ?? undefined,
  ...JSON.parse(r.graph),
  updatedAt: r.updated_at,
  shared: !!r.shared,
  ...(r.managed_by && { managedBy: r.managed_by }),
  ...(r.folder && { folder: r.folder }),
  ...(r.hidden ? { hidden: true } : {}),
  mine: r.owner_id === user.id,
  ...(r.owner_id !== user.id && r.owner_name && { ownerName: r.owner_name }),
});

/** Your own canvases plus the ones others share with everyone. */
export const canvasesFor = (user: User) =>
  (
    db
      .prepare('SELECT c.*, u.username AS owner_name FROM canvases c JOIN users u ON u.id = c.owner_id WHERE c.owner_id = ? OR c.shared = 1 ORDER BY c.updated_at DESC')
      .all(user.id) as unknown as CanvasRow[]
  ).filter((r) => canvasAllowed(user, r.id) && seesCanvas(user, r));

export const canvasFor = (user: User, id: string) => {
  if (!canvasAllowed(user, id)) return undefined;
  const row = db.prepare('SELECT c.*, u.username AS owner_name FROM canvases c JOIN users u ON u.id = c.owner_id WHERE c.id = ? AND (c.owner_id = ? OR c.shared = 1)').get(id, user.id) as
    | CanvasRow
    | undefined;
  return row && seesCanvas(user, row) ? row : undefined;
};

const userById = (id: string) => db.prepare('SELECT id, username, role FROM users WHERE id = ?').get(id) as User | undefined;

/**
 * What a run of this canvas may use: a canvas shared by someone else runs as stored, with its owner's AI providers
 * (their keys pay); your own canvas can run what is on screen. Either way the caller's access (Settings → Access)
 * is what startRun checks, so a shared canvas is no way around it.
 */
export function runSetup(user: User, row: CanvasRow | undefined, bodyGraph: CanvasGraph | undefined): { graph?: CanvasGraph; providerUser: User } {
  if (!row) return { graph: user.role === 'viewer' ? undefined : bodyGraph, providerUser: user };
  const mine = row.owner_id === user.id;
  const stored = JSON.parse(row.graph) as CanvasGraph;
  if (mine && user.role !== 'viewer') return { graph: bodyGraph ?? stored, providerUser: user };
  return { graph: stored, providerUser: mine ? user : (userById(row.owner_id) ?? user) };
}

const bad = (message: string, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const isRef = (m: unknown): m is ModelRef => !!m && typeof (m as ModelRef).providerId === 'string' && !!(m as ModelRef).providerId && typeof (m as ModelRef).model === 'string' && !!(m as ModelRef).model;

/**
 * POST /api/runs → models: this run's model per block id, or "*" for every AI model block (an id wins over "*").
 * Auto-model blocks given a model use it instead of choosing.
 */
export function applyModels(graph: CanvasGraph, models: unknown): CanvasGraph {
  if (models === undefined || models === null) return graph;
  if (typeof models !== 'object' || Array.isArray(models)) throw bad('models must be an object: {"<block id>" or "*": {"providerId", "model"}}');
  const map = models as Record<string, unknown>;
  for (const [k, v] of Object.entries(map)) {
    if (!isRef(v)) throw bad(`models["${k}"] must be {"providerId": "…", "model": "…"}`);
    if (k !== '*' && !graph.nodes.some((n) => n.id === k)) throw bad(`models: this workflow has no block "${k}"`);
  }
  return {
    ...graph,
    nodes: graph.nodes.map((n) => {
      const ref = (map[n.id] ?? (n.type === 'llm' ? map['*'] : undefined)) as ModelRef | undefined;
      if (!ref) return n;
      const { auto: _auto, ...config } = n.config;
      return { ...n, config: { ...config, model: { providerId: ref.providerId, model: ref.model } } };
    }),
  };
}

/**
 * Starts a run the way POST /api/runs does (also used by the scheduler, as the schedule's owner). Throws an
 * error with a statusCode for a bad request.
 */
export function startCanvasRun(user: User, body: RunRequest, opts: { scheduled?: boolean; source?: string } = {}): string {
  const question = body.question?.trim();
  if (!question) throw bad('Ask a question');
  const as400 = <T>(fn: () => T): T => {
    try {
      return fn();
    } catch (err) {
      throw bad((err as Error).message);
    }
  };
  const vars = as400(() => checkVars(body.vars));
  // A graph in the body wins for your own canvas (the editor runs what is on screen, saved or not); canvasId links the run to it.
  // Shared canvases of others, and everything a viewer runs, run exactly as saved.
  const row = body.canvasId ? canvasFor(user, body.canvasId) : undefined;
  if (body.canvasId && !row) throw bad('Canvas not found', 404);
  const { graph: chosen, providerUser } = runSetup(user, row, body.graph);
  if (!chosen) throw bad(user.role === 'viewer' ? 'Viewers can only run saved canvases' : 'Send a canvasId or a graph');
  const graph = applyModels(chosen, body.models);
  as400(() => validateGraph(graph));
  if (body.cancelWhenAlone !== undefined && typeof body.cancelWhenAlone !== 'boolean') throw bad('cancelWhenAlone must be true or false');
  if (body.priority !== undefined && (typeof body.priority !== 'number' || !Number.isFinite(body.priority))) throw bad('priority must be a number from 1 (first) to 200');
  // A workflow that picks its character by {{vars.character}} (HiveBot), run from the screen without one: the name in
  // the question picks it, like a robot's "auto" (owner, 2026-11-23: "ultron make a website" in the Run box went to Jev).
  let asked = question;
  if (!opts.scheduled && (!vars.character || vars.character === 'auto') && graph.nodes.some((n) => n.type === 'router' && /vars\.character/.test(n.config.routeBy ?? ''))) {
    const picked = pickCharacter(sessionFor(user.id, 'screen', { kind: 'browser', who: user.username }), question, rulesFor(user.id), { robot: false });
    if (picked.character) {
      vars.character = picked.character;
      if (picked.named) asked = picked.question;
    }
  }
  return startRun({
    ownerId: user.id,
    user,
    canvasId: body.canvasId,
    graph,
    question: asked,
    vars,
    resolve: resolverFor(providerUser),
    freeGpu: gpuFreerFor(providerUser),
    training: trainingFor(user, opts),
    source: opts.source ?? (opts.scheduled ? 'Schedule' : sourceOf(user)),
    cancelWhenAlone: body.cancelWhenAlone === true,
    priority: priorityFor(user, body.priority),
    // Runs of a limited API token are not picked up again (its scope isn't stored).
    ...(!user.scope && { resumable: { userId: user.id, providerUserId: providerUser.id } }),
  });
}

/**
 * At start-up: runs a restart stopped go on where they were, as the same user with the same AI providers. Blocks
 * that had finished are not run again; a For each goes on at its next item; a Pause asks again.
 */
export function resumeStoppedRuns(): number {
  let n = 0;
  for (const r of stoppedRuns()) {
    const { meta, state, events, held } = r.cp;
    const user = userById(meta.userId);
    const providerUser = userById(meta.providerUserId) ?? user;
    if (!user || !providerUser) {
      giveUp(r.id, 'Stopped by a restart');
      continue;
    }
    try {
      startRun({
        ownerId: user.id,
        user,
        canvasId: meta.canvasId,
        graph: meta.graph,
        question: meta.question,
        vars: meta.vars,
        resolve: resolverFor(providerUser),
        freeGpu: gpuFreerFor(providerUser),
        training: trainingFor(user),
        source: meta.source,
        priority: meta.priority,
        timeLimitMin: meta.timeLimitMin,
        resumable: { userId: meta.userId, providerUserId: meta.providerUserId },
        resume: { runId: r.id, checkpoint: state, events, held, startedAt: Date.parse(`${r.startedAt.replace(' ', 'T')}Z`) || Date.now() },
      });
      n++;
    } catch (err) {
      giveUp(r.id, `Stopped by a restart, and could not go on: ${(err as Error).message}`);
    }
  }
  return n;
}

/** Where a request came from: the screen (session cookie) or an API token, by its name. */
export const sourceOf = (user: User, prefix = 'API') => (user.tokenId ? `${prefix}: ${user.tokenName ?? 'token'}` : prefix === 'API' ? 'Screen' : prefix);

export function runRoutes(app: FastifyInstance) {
  // ---- Canvases ----
  app.get('/api/canvases', { preHandler: requireUser }, async (req) => canvasesFor(req.user!).map((r) => toCanvas(r, req.user!)));

  app.get('/api/canvases/:id', { preHandler: requireUser }, async (req, reply) => {
    const row = canvasFor(req.user!, (req.params as { id: string }).id);
    return row ? toCanvas(row, req.user!) : reply.code(404).send({ error: 'Not found' });
  });

  app.put('/api/canvases/:id?', { preHandler: requireUser }, async (req, reply) => {
    const body = (req.body ?? {}) as { name?: string; description?: string; shared?: boolean; managedBy?: string | null; folder?: string | null; hidden?: boolean } & Partial<CanvasGraph>;
    const graph = { nodes: body.nodes ?? [], edges: body.edges ?? [] };
    if (!body.name?.trim()) return reply.code(400).send({ error: 'Canvas needs a name' });
    if (body.managedBy !== undefined && body.managedBy !== null && !/^[a-z0-9_-]{1,40}$/i.test(String(body.managedBy))) return reply.code(400).send({ error: 'managedBy must be an app name (letters, digits, - and _)' });
    if (body.folder !== undefined && body.folder !== null && (typeof body.folder !== 'string' || body.folder.trim().length > 40)) return reply.code(400).send({ error: 'folder must be a name of at most 40 characters' });
    const id = (req.params as { id?: string }).id ?? newId();
    const owned = db.prepare('SELECT owner_id, shared, managed_by, folder, hidden FROM canvases WHERE id = ?').get(id) as
      | { owner_id: string; shared: number; managed_by: string | null; folder: string | null; hidden: number }
      | undefined;
    if (owned && owned.owner_id !== req.user!.id) return reply.code(404).send({ error: 'Not found' });
    // Unlock mode: a hidden workflow can only be made, seen or changed while it is on.
    const unlocked = isUnlocked(req.user!);
    if (owned?.hidden && !unlocked) return reply.code(404).send({ error: 'Not found' });
    if (body.hidden && !unlocked) return reply.code(403).send({ error: 'Turn on unlock mode first' });
    const hidden = body.hidden === undefined ? (owned?.hidden ?? 0) : body.hidden ? 1 : 0;
    // A hidden workflow is never shared.
    const shared = hidden ? 0 : body.shared === undefined ? (owned?.shared ?? 0) : body.shared ? 1 : 0;
    // Which app keeps it up to date: as sent (null: nobody any more), else as it was.
    const managedBy = body.managedBy === undefined ? (owned?.managed_by ?? null) : body.managedBy ? String(body.managedBy).toLowerCase() : null;
    // Folder (Open… groups by it): as sent ("" or null: none, sorted by name again), else as it was.
    const folder = body.folder === undefined ? (owned?.folder ?? null) : body.folder?.trim() || null;
    db.prepare(
      `INSERT INTO canvases (id, owner_id, name, description, graph, shared, managed_by, folder, hidden, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, description = excluded.description, graph = excluded.graph, shared = excluded.shared, managed_by = excluded.managed_by, folder = excluded.folder, hidden = excluded.hidden, updated_at = excluded.updated_at`,
    ).run(id, req.user!.id, body.name.trim(), body.description ?? null, JSON.stringify(graph), shared, managedBy, folder, hidden);
    return toCanvas(canvasFor(req.user!, id)!, req.user!);
  });

  app.delete('/api/canvases/:id', { preHandler: requireUser }, async (req) => {
    // A hidden workflow can only be deleted while unlocked.
    db.prepare(`DELETE FROM canvases WHERE id = ? AND owner_id = ?${isUnlocked(req.user!) ? '' : ' AND hidden = 0'}`).run((req.params as { id: string }).id, req.user!.id);
    return { ok: true };
  });

  // ---- Runs ----
  /** Body: { question, canvasId } to run a saved canvas, or { question, graph } for an ad-hoc one; optional vars for {{vars.name}} and models per block. */
  app.post('/api/runs', { preHandler: requireUser }, async (req, reply) => {
    try {
      const body = (req.body ?? {}) as RunRequest;
      const runId = startCanvasRun(req.user!, body);
      noteRun(req, runId, body.canvasId ? canvasFor(req.user!, body.canvasId)?.name : undefined);
      return { runId };
    } catch (err) {
      const code = (err as { statusCode?: number }).statusCode;
      if (!code) throw err;
      return reply.code(code).send({ error: (err as Error).message });
    }
  });

  // ---- Run repeatedly (batch) ----
  app.get('/api/batch', { preHandler: requireUser }, async (req) => batchStatus(req.user!.id));

  /** Body: {canvasId, questions: string[], times (0 = until stopped), vars}. The canvas runs as saved. */
  app.post('/api/batch', { preHandler: requireUser }, async (req, reply) => {
    const body = (req.body ?? {}) as { canvasId?: string; questions?: unknown; times?: number; vars?: unknown };
    const row = body.canvasId ? canvasFor(req.user!, body.canvasId) : undefined;
    if (!row) return reply.code(404).send({ error: 'Save the canvas first, then run it repeatedly' });
    const questions = (Array.isArray(body.questions) ? body.questions : []).map((q) => String(q ?? '').trim()).filter(Boolean).slice(0, 10_000);
    let vars: Record<string, string>;
    try {
      vars = checkVars(body.vars);
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
    const { graph, providerUser } = runSetup(req.user!, row, undefined);
    try {
      validateGraph(graph!);
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
    const user = req.user!;
    // Refused right away rather than on every run (Settings → Access); each run checks again.
    try {
      checkGraph(graph!, allowedFor(user));
    } catch (err) {
      return reply.code(403).send({ error: (err as Error).message });
    }
    return startBatch({
      ownerId: user.id,
      canvasId: row.id,
      canvasName: row.name,
      graph: graph!,
      questions,
      times: Math.max(0, Math.min(100_000, Math.floor(Number(body.times) || 0))),
      vars,
      start: (question, v) =>
        startRun({ ownerId: user.id, user, canvasId: row.id, graph: graph!, question, vars: v, resolve: resolverFor(providerUser), freeGpu: gpuFreerFor(providerUser), training: trainingFor(user), source: 'Batch' }),
    });
  });

  app.post('/api/batch/stop', { preHandler: requireUser }, async (req, reply) =>
    stopBatch(req.user!.id) ? { ok: true } : reply.code(404).send({ error: 'Nothing is running repeatedly' }),
  );

  app.get('/api/runs', { preHandler: requireUser }, async (req): Promise<RunSummary[]> =>
    (
      db
        .prepare(
          `SELECT r.id, r.canvas_id, r.question, r.status, r.started_at, r.finished_at, r.final, r.cost, r.source, r.priority, c.name AS canvas_name
           FROM runs r LEFT JOIN canvases c ON c.id = r.canvas_id
           WHERE r.owner_id = ?${isUnlocked(req.user!) ? '' : ' AND coalesce(c.hidden, 0) = 0'} ORDER BY r.started_at DESC LIMIT 200`,
        )
        .all(req.user!.id) as Record<string, any>[]
    ).map((r) => ({
      id: r.id,
      canvasId: r.canvas_id ?? undefined,
      canvasName: r.canvas_name ?? undefined,
      question: r.question,
      status: r.status,
      startedAt: r.started_at,
      finishedAt: r.finished_at ?? undefined,
      final: r.final ?? undefined,
      cost: r.cost ?? undefined,
      source: r.source ?? undefined,
      priority: r.priority ?? undefined,
    })),
  );

  /** One stored run with all its events, for replaying it as an animation. */
  app.get('/api/runs/:id', { preHandler: requireUser }, async (req, reply) => {
    const inputs = ['1', 'true'].includes(String((req.query as { inputs?: string }).inputs ?? ''));
    const row = db
      .prepare('SELECT id, canvas_id, question, status, started_at, finished_at, final, cost, events FROM runs WHERE id = ? AND owner_id = ?')
      .get((req.params as { id: string }).id, req.user!.id) as Record<string, any> | undefined;
    if (!row || (canvasHidden(row.canvas_id) && !isUnlocked(req.user!))) return reply.code(404).send({ error: 'Run not found' });
    if (row.status === 'running' || row.status === 'paused') return reply.code(409).send({ error: 'This run is still going' });
    const events = JSON.parse(row.events ?? '[]') as RunEvent[];
    return { id: row.id, question: row.question, status: row.status, final: row.final ?? undefined, cost: row.cost ?? undefined, outputs: nodeOutputs(events, { inputs }), events: publicEvents(events) };
  });

  app.delete('/api/runs/:id', { preHandler: requireUser }, async (req) => {
    db.prepare("DELETE FROM runs WHERE id = ? AND owner_id = ? AND status NOT IN ('running', 'paused')").run((req.params as { id: string }).id, req.user!.id);
    return { ok: true };
  });

  app.delete('/api/runs', { preHandler: requireUser }, async (req) => {
    db.prepare("DELETE FROM runs WHERE owner_id = ? AND status NOT IN ('running', 'paused')").run(req.user!.id);
    return { ok: true };
  });

  /** Server-Sent Events: all past events of the run, then live ones. Also replays finished runs. */
  app.get('/api/runs/:id/events', { preHandler: requireUser }, (req, reply) => {
    const { id } = req.params as { id: string };
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    const ping = setInterval(() => res.write(': ping\n\n'), 15_000);
    const end = () => {
      clearInterval(ping);
      res.write('event: end\ndata: {}\n\n');
      res.end();
    };
    // A full admin may follow anyone's live run (Activity → Watch).
    const unsubscribe = subscribe(id, req.user!.id, (ev) => res.write(`data: ${JSON.stringify(ev.sent ? publicEvents([ev])[0] : ev)}\n\n`), end, { admin: isFullAdmin(req.user!) });
    if (!unsubscribe) {
      res.write(`event: error\ndata: ${JSON.stringify({ error: 'Run not found' })}\n\n`);
      clearInterval(ping);
      return res.end();
    }
    req.raw.on('close', () => {
      clearInterval(ping);
      unsubscribe();
    });
  });

  /** Answers a waiting Pause block: {action: continue | reject | stop, text?, comment?, nodeId?}. Owner or full admin; else 404. */
  app.post('/api/runs/:id/resume', { preHandler: requireUser }, async (req, reply) => {
    const body = (req.body ?? {}) as ResumeRequest & { nodeId?: string };
    if (!['continue', 'reject', 'stop'].includes(String(body.action))) return reply.code(400).send({ error: 'action must be continue, reject or stop' });
    return resumeRun((req.params as { id: string }).id, req.user!, body) ? { ok: true } : reply.code(404).send({ error: 'No paused run with that id' });
  });

  /**
   * Loads a workflow's local models without answering (an app calls it the moment its mic opens): the deciders and
   * the small and medium sizes of Auto model blocks, and fixed models. When the GPU is busy (an image, training) it
   * answers {busy: true} at once instead of waiting. Cloud models need no warming.
   */
  app.post('/api/canvases/:id/warm', { preHandler: requireUser }, async (req, reply) => {
    const row = canvasFor(req.user!, (req.params as { id: string }).id);
    if (!row) return reply.code(404).send({ error: 'Canvas not found' });
    const { graph, providerUser } = runSetup(req.user!, row, undefined);
    const access = allowedFor(req.user!);
    const t0 = Date.now();
    const refs = new Map<string, { ref: ModelRef; keepAlive: string; numCtx: number }>();
    const limits = runLimits();
    for (const n of graph!.nodes) {
      const keep = n.config.keepAlive?.trim() || '30m';
      // The context size the run will send (the block's, else the run limit), so the call finds the model loaded as is.
      const ctx = n.config.numCtx && Number.isFinite(n.config.numCtx) ? Math.round(Math.min(131072, Math.max(2048, n.config.numCtx))) : limits.numCtx;
      const add = (r?: ModelRef) => r && access.model(r.providerId, r.model) && refs.set(`${r.providerId}|${r.model}`, { ref: r, keepAlive: keep, numCtx: ctx });
      if (n.type === 'llm' && n.config.auto) {
        add(n.config.auto.decider);
        add(n.config.auto.small);
        add(n.config.auto.medium);
      } else if (n.type === 'llm' || n.type === 'decide') add(n.config.model);
    }
    const resolve = resolverFor(providerUser);
    const free = gpuFreerFor(providerUser);
    const warmed: string[] = [];
    for (const { ref, keepAlive, numCtx } of refs.values()) {
      const p = await resolve(ref.providerId).catch(() => undefined);
      if (!p?.local || !p.adapter.warm) continue;
      if (p.exclusive !== false && hostHolder(p.hostKey)) return { warmed, busy: true, ms: Date.now() - t0 };
      await free(p.hostKey, ref.providerId, { model: ref.model, bytes: (await p.modelInfo(ref.model).catch(() => undefined))?.sizeBytes }).catch(() => {});
      try {
        await useAs('Workflow (preload)', () => p.adapter.warm!(ref.model, keepAlive, numCtx));
        warmed.push(ref.model);
      } catch {}
    }
    return { warmed, ms: Date.now() - t0 };
  });

  /** The run's owner, or a full admin (Activity → Stop), may stop it; anyone else gets 404. */
  app.post('/api/runs/:id/cancel', { preHandler: requireUser }, async (req, reply) =>
    cancelRun((req.params as { id: string }).id, req.user!) ? { ok: true } : reply.code(404).send({ error: 'No running run with that id' }),
  );
}
