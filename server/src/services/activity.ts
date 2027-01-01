import { sameModel } from '../events/runs.js';
import { endExtern } from './externChats.js';
import { takeKeysOut } from './vault.js';
import type { ApiCall, LiveApiCall } from '@hivemind/shared';
import type { FastifyReply, FastifyRequest } from 'fastify';

/**
 * Activity → Incoming API calls: every request made with an API token (scoped or full, /v1 too), the last 1,000,
 * in memory only. Screen traffic (the session cookie) is not logged. Only the route pattern is kept: never the
 * URL, its query string, headers or bodies (they can hold tokens or game text).
 */

export const MAX_CALLS = 1000;
const calls: (ApiCall & { ownerId?: string })[] = [];

/** The run a request started (POST /api/runs, /v1/chat/completions), for its line in the log. */
const started = new WeakMap<FastifyRequest, { runId: string; canvasName?: string }>();

export function noteRun(req: FastifyRequest, runId: string, canvasName?: string) {
  started.set(req, { runId, canvasName });
}

/** More about a call for its line in the log: the model, the numbers, why it failed. */
const extra = new WeakMap<FastifyRequest, Partial<ApiCall>>();
export function noteCall(req: FastifyRequest, more: Partial<ApiCall>) {
  extra.set(req, { ...extra.get(req), ...more });
}

/** onSend hook: a failed API call keeps its error message, so the log can say why (a 403's reason). */
export async function captureError(req: FastifyRequest, reply: FastifyReply, payload: unknown) {
  if (reply.statusCode < 400 || !req.headers.authorization?.startsWith('Bearer ') || typeof payload !== 'string') return payload;
  try {
    const j = JSON.parse(payload) as { error?: string | { message?: string } };
    const msg = typeof j.error === 'string' ? j.error : j.error?.message;
    if (msg) noteCall(req, { error: msg.slice(0, 300) });
  } catch {}
  return payload;
}

// ---- /v1 model calls going on now ----

let nextId = 1;
/** full: all it wrote so far, for the External tab (externId: its row there, services/externChats.ts). */
type Live = LiveApiCall & { ownerId?: string; externId?: number; full: string; lastAt?: number; stop?: () => void };
const live = new Map<number, Live>();

/** A /v1 model call starts: it shows under Running now until finish(). */
export function startLiveCall(req: FastifyRequest, model: string, tools: number) {
  const user = req.user;
  const c: Live = {
    id: nextId++,
    token: user?.tokenName ?? 'token',
    ...(user && { user: user.username, ownerId: user.id }),
    model,
    startedAt: Date.now(),
    state: 'waiting for the GPU',
    tokens: 0,
    text: '',
    toolCalls: [],
    tools,
    full: '',
  };
  live.set(c.id, c);
  return {
    id: c.id,
    set: (p: Partial<Live>) => Object.assign(c, p),
    write(text: string, thinking = false) {
      c.state = thinking ? 'thinking' : 'writing';
      c.tokens++;
      c.lastAt = Date.now();
      c.text = (c.text + text).slice(-300);
      if (!thinking) c.full += text;
    },
    finish: () => live.delete(c.id),
  };
}

export function liveCalls(ownerId?: string): LiveApiCall[] {
  return [...live.values()].filter((c) => ownerId === undefined || c.ownerId === ownerId).map(({ ownerId: _o, externId: _e, full: _f, lastAt: _l, stop: _s, ...c }) => c);
}

/** R342: another call wrote something in the last minute: the engine is busy with that one, this call waits its turn. */
export const othersWriting = (id: number) => [...live.values()].some((c) => c.id !== id && Date.now() - (c.lastAt ?? 0) < 60_000);

/** R342: Unload stops the outside calls on this model of these providers too (none named: all), an admin's press anyone's. */
export function stopLiveCalls(user: { id: string; role: string }, providerIds: string[], model?: string): number {
  const mine = [...live.values()].filter((c) => c.stop && (user.role === 'admin' || c.ownerId === user.id) && providerIds.some((p) => c.model.startsWith(`${p}/`) && (!model || sameModel(c.model.slice(p.length + 1), model))));
  for (const c of mine) c.stop!();
  return mine.length;
}

/** R335: HiveMind stops: what each answer has so far is kept, so the same question goes on from there. */
export function saveRunningExtern(): void {
  for (const c of live.values()) if (c.externId !== undefined) endExtern(c.externId, { text: takeKeysOut(c.full, { save: false }).text, ms: Date.now() - c.startedAt, status: 'restarted' });
}

/** What the answer in this row of an External chat is doing now, with its whole text so far. */
export const liveExtern = (externId: number) => [...live.values()].find((c) => c.externId === externId);


/** onResponse hook: one line per request made with an API token (event streams too, when they end). */
export async function logApiCall(req: FastifyRequest, reply: FastifyReply) {
  if (!req.headers.authorization?.startsWith('Bearer ')) return;
  const user = req.user;
  const run = started.get(req);
  const ms = Math.round(reply.elapsedTime);
  calls.push({
    ...extra.get(req),
    at: Date.now() - ms,
    token: user?.tokenName ?? (user ? 'token' : 'Unknown token'),
    ...(user && { user: user.username, ownerId: user.id }),
    method: req.method,
    route: req.routeOptions.url ?? '(no such route)',
    status: reply.raw.statusCode,
    ms,
    ...(run && { runId: run.runId, ...(run.canvasName && { canvasName: run.canvasName }) }),
  });
  if (calls.length > MAX_CALLS) calls.splice(0, calls.length - MAX_CALLS);
}

/** GET /api/activity/calls: newest first; a full admin sees everyone's, others their own. */
export function apiCalls(opts: { ownerId?: string; limit?: number; token?: string; failed?: boolean }): ApiCall[] {
  const limit = Math.max(1, Math.min(MAX_CALLS, Math.floor(opts.limit ?? 200) || 200));
  const out: ApiCall[] = [];
  for (let i = calls.length - 1; i >= 0 && out.length < limit; i--) {
    const { ownerId, ...c } = calls[i];
    if (opts.ownerId !== undefined && ownerId !== opts.ownerId) continue;
    if (opts.token && c.token !== opts.token) continue;
    if (opts.failed && c.status < 400) continue;
    out.push(c);
  }
  return out;
}

/** Test helper: forget the log. */
export const clearApiCalls = () => calls.splice(0);
