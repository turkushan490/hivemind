import { clientName } from '../services/externChats.js';
import { usageFromHere } from '../services/usageLog.js';
import type { CanvasGraph, LoadedModel, RunEvent } from '@hivemind/shared';
import { takeKeysOutDeep } from '../services/vault.js';
import { rulesFor } from '../services/hivebotRules.js';
import { pickCharacter, recordTurn, sessionFor, sessionGuest, sessionHistory, type Pick, type Session } from '../services/hivebotSessions.js';
import { robotLocked } from '../services/hivebotChats.js';
import { attachJobToChat, chatForJob } from '../services/jobChat.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { validateGraph } from '../engine/graph.js';
import { checkVars } from '../engine/vars.js';
import { cancelRun, sameModel, startRun, subscribe } from '../events/runs.js';
import { apiError, chatFrom, chunk, LiveText, completion, findCanvas, modelList, streamSource, usageOf, type CanvasModelRow } from '../services/openaiCompat.js';
import { authenticate } from './auth.js';
import { apiModelsOn, getPrefs } from './builder.js';
import { callApiModel, isApiModel, isUncensored, splitModelId, toolSupport } from '../services/v1Models.js';
import { routeCanvas } from '../services/canvasRouter.js';
import { logError } from '../errors.js';
import { adapterFor, allowedModelsOf, gpuFreerFor, isColibri, resolverFor, trainingFor, usableRow, usableRows } from './providers.js';
import { canvasesFor, runSetup, sourceOf } from './runs.js';
import { noteRun } from '../services/activity.js';
import { allowedFor, notAllowed } from '../services/access.js';
import { priorityFor } from '../services/priority.js';
import { noteCall } from '../services/activity.js';
import { createJob, jobLimitOf } from '../services/robotJobs.js';
import { recallFor } from '../agent/chatAgentDeps.js';
import { recallBlock } from '../services/recallBlock.js';
import { isUnlocked } from '../services/unlock.js';
import { beginWork } from '../services/workTracker.js';
import { useFromHere } from '../services/modelUse.js';
import { liveSpeechFor, speakRequestOf, type LiveSpeech, type SpeakRequest } from '../services/liveSpeech.js';


/**
 * R189: links a background job to its HiveBot chat; the chat's id, or undefined (no chat, or a chatId the caller may not
 * use: the job still runs, as before, without a chat). A robot without a session uses its own device's chat.
 */
function linkJobChat(user: NonNullable<FastifyRequest['user']>, jobId: string, o: { chatId?: string; device?: string; guest: boolean }): string | undefined {
  try {
    const device = o.device ?? (user.scope?.robot ? `robot-${user.scope.robot}` : undefined);
    const chat = chatForJob(user.id, { chatId: o.chatId, device, guest: o.guest });
    if (!chat) return undefined;
    attachJobToChat(user.id, jobId, chat);
    return chat.id;
  } catch {
    return undefined;
  }
}

/** Bearer API token (or the web session), answered in OpenAI's error format. */
async function requireToken(req: FastifyRequest, reply: FastifyReply) {
  req.user = authenticate(req);
  if (!req.user) return reply.code(401).send(apiError('Missing or wrong API token. Send "Authorization: Bearer hm_…" (Settings → API tokens).', 'authentication_error', 'invalid_api_key'));
}


/**
 * OpenAI-compatible API: every saved canvas is a model. Works with any OpenAI client
 * (Home Assistant, Open WebUI, scripts) pointed at http://<hivemind>/v1.
 */
/** What runs on this server's own hardware: Ollama, and colibri (an "openai" kind with the colibri preset). */
const kindOf = (r: { kind: string; preset: string }) => (isColibri(r.preset) ? 'colibri' : r.kind);
const LOCAL_KINDS = new Set(['ollama', 'colibri']);

/** What GET /v1/models answers for this person: their workflows, plus single models when that is on. */
export async function v1ModelData(user: Parameters<typeof canvasesFor>[0]) {
  const rows = canvasesFor(user).map((r): CanvasModelRow => ({ id: r.id, name: r.name, description: r.description, updatedAt: r.updated_at }));
  // With the canvas router on, "auto" picks the right canvas per request.
  if (getPrefs(user).canvasRouter && rows.length) rows.unshift({ id: 'auto', name: 'Auto (picks the canvas)', description: 'A decision model picks the canvas for each request', updatedAt: rows[0].updatedAt });
  const list = modelList(rows);
  if (!apiModelsOn(user)) return list;
  // Single models for coding agents: "<provider>/<model>", with whether it can call tools.
  const access = allowedFor(user);
  const providers = usableRows(user, access).filter((r) => r.enabled && r.kind !== 'comfyui' && r.kind !== 'decision');
  const lists = await Promise.allSettled(providers.map((r) => allowedModelsOf(r, access)));
  // Real RAM: what each local provider (Ollama / Colibri) holds in memory right now, from /api/ps (size / size_vram).
  // A loaded model shows its true in-memory footprint; the rest fall back to their on-disk file size. The catalog used
  // to surface only the on-disk `sizeBytes`, so the picker could never show how much RAM a model actually takes.
  const loadedByProvider = new Map<string, LoadedModel[]>();
  await Promise.all(
    providers.map(async (r) => {
      const load = LOCAL_KINDS.has(kindOf(r)) ? adapterFor(r).loaded : undefined;
      if (!load) return;
      try {
        loadedByProvider.set(r.id, (await load()) ?? []);
      } catch {
        /* server down: fall back to on-disk size */
      }
    }),
  );
  const now = Math.floor(Date.now() / 1000);
  const singles = lists.flatMap((l, i) => {
    if (l.status !== 'fulfilled') return [];
    const r = providers[i];
    const providerKind = kindOf(r);
    const local = LOCAL_KINDS.has(providerKind);
    const colibri = providerKind === 'colibri';
    const loadedHere = loadedByProvider.get(r.id);
    return l.value
      .filter((m) => isApiModel(m, r.kind))
      .map((m) => {
        const loaded = loadedHere?.find((lm) => sameModel(lm.model, m.model));
        // The number the UI shows as "RAM": the live loaded footprint when it's in memory, else the on-disk size.
        const ramBytes = loaded?.sizeBytes || m.sizeBytes;
        return {
          id: `${r.id}/${m.model}`,
          object: 'model',
          created: now,
          owned_by: r.name,
          name: `${m.name} · ${r.name}`,
          hivemind: {
            kind: 'model',
            provider: r.id,
            providerKind,
            modelName: m.name,
            local,
            // free vs paid, local vs online, and a couple of best-effort labels for grouping/filtering in the picker.
            free: !!m.free,
            paid: !m.free && !local,
            ...(colibri && { colibri: true }),
            ...(isUncensored(m.model, m.name) && { uncensored: true }),
            ...(m.contextLength && { contextLength: m.contextLength }),
            ...(m.sizeBytes && { sizeBytes: m.sizeBytes, diskBytes: m.sizeBytes }),
            ...(loaded && { loaded: true, vramBytes: loaded.vramBytes }),
            ...(ramBytes && { ramBytes }),
            tools: toolSupport(m, r.kind, r.preset),
          },
        };
      });
  });
  return { ...list, data: [...list.data, ...singles] };
}

export function v1Routes(app: FastifyInstance) {
  app.get('/v1/models', { preHandler: requireToken }, async (req) => v1ModelData(req.user!));

  app.post('/v1/chat/completions', { preHandler: requireToken }, async (req, reply) => {
    // R62: HiveBot (a robot token) and every other /v1 call count as work until the answer is sent or the client left.
    const endWork = beginWork(req.user?.scope?.robot ? 'hivebot' : 'v1');
    useFromHere(req.user?.scope?.robot ? 'HiveBot (API)' : 'API (/v1)');
    const client = req.headers['x-hivemind-client'];
    usageFromHere(req.user!.scope?.robot ? { kind: 'hivebot', ownerId: req.user!.id } : { kind: 'api', ownerId: req.user!.id, name: clientName(typeof client === 'string' ? client : undefined, req.headers['user-agent']), tokenId: req.user!.tokenId });
    reply.raw.once('finish', endWork);
    reply.raw.once('close', endWork);
    const body = (req.body ?? {}) as { model?: string; messages?: unknown; stream?: boolean; hivemind_vars?: unknown };
    // R179: a private key pasted into an API message never reaches a model: it goes into the token owner's vault.
    if (Array.isArray(body.messages)) takeKeysOutDeep(body.messages, { ownerId: req.user?.id, save: !!req.user && !req.user.scope?.robot, from: 'taken out of an API message' });
    if (!body.model) return reply.code(400).send(apiError('"model" is required: the id or name of a saved canvas (see GET /v1/models)'));
    // V2: hivemind_speak {voice}: audio per sentence next to the streamed text (services/liveSpeech.ts).
    let speakReq: SpeakRequest | undefined;
    try {
      speakReq = speakRequestOf((req.body as { hivemind_speak?: unknown }).hivemind_speak);
    } catch (err) {
      return reply.code(400).send(apiError((err as Error).message));
    }
    if (speakReq && !body.stream) return reply.code(400).send(apiError('"hivemind_speak" needs "stream": true (the audio comes as events in the stream)'));
    const speech = liveSpeechFor(reply.raw, speakReq, req.user!.id);
    // GPU priority: hivemind_vars.priority (1 = first … 200). T3 Code is pinned at 100; HiveBot (robot token) wins by
    // default; a background job defaults to the back of the queue (200) so a spoken question always goes ahead (H8).
    const hvMeta = body.hivemind_vars as { priority?: unknown; background?: unknown } | undefined;
    const priority =
      hvMeta?.priority != null ? priorityFor(req.user!, hvMeta.priority) : hvMeta?.background === true ? 200 : priorityFor(req.user!, undefined);
    // A single model ("colibri/qwen36-35b"): called directly, tools and all (a canvas id never has a slash).
    const single = body.model.includes('/') && !findCanvas(canvasesFor(req.user!), body.model) ? splitModelId(body.model.replace(/^hivemind\//i, '')) : undefined;
    if (single) {
      if (!apiModelsOn(req.user!))
        return reply.code(403).send(apiError('Single models are off in the API for you (Settings → API tokens → "Single models in the API", or the "models" permission of the token)', 'permission_error', 'models_off'));
      const row = usableRow(req.user!, single.providerId);
      if (!row?.enabled) return reply.code(404).send(apiError(`No model "${body.model}". GET /v1/models lists them.`, 'invalid_request_error', 'model_not_found'));
      const provider = await resolverFor(req.user!)(single.providerId);
      return callApiModel(req, reply, { user: req.user!, id: body.model, ...single, provider, freeGpu: gpuFreerFor(req.user!), body: req.body as Record<string, unknown>, priority, speech });
    }
    let question: string;
    let vars: Record<string, string>;
    let chat: { system: string; history: { role: 'user' | 'assistant'; content: string }[] };
    try {
      // HiveMind extra: named values for {{vars.name}}, as with POST /api/runs.
      // background / progress may come as true/false: they are switches here, not text for the workflow.
      const hv = { ...((body.hivemind_vars ?? {}) as Record<string, unknown>) };
      // priority is a queue switch (handled above), not a {{vars.priority}} value.
      delete hv.priority;
      for (const k of ['background', 'progress']) if (typeof hv[k] === 'boolean') hv[k] = String(hv[k]);
      vars = checkVars(hv);
      const c = chatFrom(body.messages);
      question = c.question;
      chat = { system: c.system, history: c.history };
    } catch (err) {
      return reply.code(400).send(apiError((err as Error).message));
    }
    // H30/H32: a HiveBot session (the robot, a browser tab, a phone): its own conversation; with character "auto"
    // HiveMind picks who answers from the rules (names.md, listening.md), the same for every place.
    let session: Session | undefined;
    let picked: Pick | undefined;
    if (vars.session) {
      const robot = !!req.user!.scope?.robot;
      session = sessionFor(req.user!.id, vars.session.slice(0, 80), { kind: robot ? 'robot' : 'browser', who: robot ? `robot ${req.user!.scope!.robot}` : req.user!.username, ...(robot && { robotId: req.user!.scope!.robot }), ...(vars.locked !== undefined && { locked: vars.locked === 'true' }) });
      if (!vars.character || vars.character === 'auto') {
        picked = pickCharacter(session, question, rulesFor(req.user!.id), { robot });
        // Noise or the TV: nothing runs; the client stays quiet.
        if (picked.skip) return quick(reply, body, { content: '', hivemind: { skip: picked.skip, question: picked.question } }, speech);
        vars.character = picked.character!;
        if (picked.need && !vars.need) vars.need = picked.need;
        question = picked.question;
        if (picked.answer) {
          recordTurn(session, picked.character, question, picked.answer);
          return quick(reply, body, { content: picked.answer, hivemind: { character: picked.character, question } }, speech);
        }
      }
      // The session's conversation (R173: its HiveBot chat) when the client sends none (old robots send their own history: that one wins).
      const past = chat.history.length ? [] : sessionHistory(session);
      if (past.length && (!picked || !picked.named || picked.character === session.character)) chat = { ...chat, history: past };
    }
    // Model "auto": the canvas router (Settings → Voice) picks the canvas, so one Home Assistant agent reaches all of them.
    const all = canvasesFor(req.user!);
    let row = findCanvas(all, body.model);
    const router = getPrefs(req.user!).canvasRouter;
    if (!row && /^(hivemind[/:])?auto$/i.test(body.model.trim()) && router) {
      if (!allowedFor(req.user!).model(router.providerId, router.model)) return reply.code(403).send(apiError(notAllowed(router.model).message, 'permission_error', 'model_not_allowed'));
      try {
        const picked = await routeCanvas(question, all, router, resolverFor(req.user!));
        row = all.find((r) => r.id === picked.canvasId);
      } catch (err) {
        logError({ source: 'voice', message: `Canvas router: ${(err as Error).message}`, userId: req.user!.id });
        return reply.code(502).send(apiError(`Canvas router: ${(err as Error).message}`, 'server_error', 'router_failed'));
      }
    }
    if (!row) return reply.code(404).send(apiError(`No canvas "${body.model}". GET /v1/models lists yours.`, 'invalid_request_error', 'model_not_found'));
    noteCall(req, { model: row.name });
    // A canvas from the API always runs as saved (shared ones with their owner's providers).
    const { graph = JSON.parse(row.graph) as CanvasGraph, providerUser } = runSetup(req.user!, row, undefined);
    try {
      validateGraph(graph);
    } catch (err) {
      return reply.code(400).send(apiError(`Canvas "${row.name}" can't run: ${(err as Error).message}`));
    }

    const user = req.user!;
    // R69: HiveBot and every /v1 chat get the best matching memories too, in {{system}} and {{vars.memory}}. Locked
    // unless it is a HiveBot session that is not locked and its owner is unlocked; hivemind_vars.memory "false" = none.
    if (vars.memory === 'false') vars.memory = '';
    else if (vars.background !== 'true')
      try {
        const lock = session && !session.locked && isUnlocked(user as Parameters<typeof isUnlocked>[0]) ? 'unlocked' : 'locked';
        const recalled = await recallFor(user.id, lock, question, { ...(session?.lastQuestion && { topic: session.lastQuestion }) });
        const block = recallBlock(recalled);
        vars.memory = block;
        if (block) chat = { ...chat, system: [chat.system, block].filter(Boolean).join('\n\n') };
      } catch {
        /* memory never breaks a call */
      }
    let runId: string;
    try {
      // The caller's access counts (Settings → Access), also on a shared canvas that runs with its owner's providers.
      runId = startRun({
        ownerId: user.id,
        user,
        canvasId: row.id,
        graph,
        question,
        vars,
        chat,
        resolve: resolverFor(providerUser),
        freeGpu: gpuFreerFor(providerUser),
        training: trainingFor(user),
        source: sourceOf(user, '/v1'),
        priority,
        // A background job may take an hour (or what its canvas says, H37.6), and goes on after a restart.
        ...(vars.background === 'true' && { timeLimitMin: jobLimitOf(graph), resumable: { userId: user.id, providerUserId: providerUser.id } }),
      });
    } catch (err) {
      const code = (err as { statusCode?: number }).statusCode;
      if (code !== 403) throw err;
      return reply.code(403).send(apiError((err as Error).message, 'permission_error', 'model_not_allowed'));
    }
    noteRun(req, runId, row.name);
    // "That needs more time": the run goes on by itself; the robot asks later (GET /api/robot/jobs).
    if (vars.background === 'true') {
      const jobId = createJob({ runId, ownerId: user.id, robotId: user.scope?.robot, canvasId: row.id, character: vars.character, title: vars.job || question.slice(0, 80) });
      // R189: the job belongs to a HiveBot chat (hivemind_vars.chatId, else the session's or robot's current chat).
      const linked = linkJobChat(user, jobId, { chatId: vars.chatId, device: session?.id, guest: session ? sessionGuest(session) : vars.locked === 'true' || robotLocked(user.scope?.robot) });
      return reply.code(202).send({ jobId, runId, status: 'queued', ...(linked && { chatId: linked, savedInChat: true }) });
    }
    const progress = vars.progress === 'true';
    const labelOf = (id?: string) => {
      const n = graph.nodes.find((x) => x.id === id);
      return n?.label || n?.config.model?.model || n?.type || id || '';
    };
    /** What each AI block measured (hivemind.stats), and the speed of the block that gave the answer. */
    const statsOf = (evs: RunEvent[]) =>
      evs
        .filter((e) => e.type === 'node_done' && e.model)
        .map((e) => ({
          node: labelOf(e.nodeId),
          model: e.model,
          provider: graph.nodes.find((n) => n.id === e.nodeId)?.config.model?.providerId,
          ...(e.tokensPerSec && { tokensPerSecond: Math.round(e.tokensPerSec * 10) / 10 }),
          ...(e.inputTokens && { promptTokens: e.inputTokens }),
          ...(e.tokens && { completionTokens: e.tokens }),
          ...(e.firstTokenMs && { firstTokenMs: e.firstTokenMs }),
          loadMs: e.loadMs ?? 0,
          ...(e.fallback && { fallback: true, fallbackFor: e.fallbackFor }),
        }));
    const model = body.model;
    // Skills in Force mode may replace the answer after a check, and a stream can't take text back: that block's answer
    // comes in one piece at the end.
    const liveId = streamSource(graph);
    const live = liveId && graph.nodes.find((n) => n.id === liveId)?.config.skillMode !== 'force' ? liveId : undefined;
    // Early output (H12): if blocks are wired after the Output (e.g. writeMemory), reply at the Output's answer and let
    // the tail finish in the background. Without a tail, wait for run_done as before.
    const outIds = new Set(graph.nodes.filter((n) => n.type === 'output').map((n) => n.id));
    const hasTail = graph.edges.some((e) => outIds.has(e.source));
    const events: RunEvent[] = [];
    const errors: string[] = [];

    // Client went away before the answer: stop the run (its GPU time is better spent elsewhere).
    let finished = false;
    reply.raw.on('close', () => {
      if (!finished) cancelRun(runId, user.id);
    });

    if (!body.stream) {
      const done = await new Promise<RunEvent | undefined>((resolve) => {
        const sub = subscribe(
          runId,
          user.id,
          (ev) => {
            events.push(ev);
            if (ev.type === 'error' && ev.error) errors.push(ev.error);
            // Reply at the Output's answer when there is a background tail; otherwise at run_done.
            if (ev.type === 'answer' && hasTail && ev.final !== undefined) resolve(ev);
            if (ev.type === 'run_done' && ev.seq >= 0) resolve(ev);
          },
          () => resolve(undefined),
        );
        if (!sub) resolve(undefined);
      });
      // Reply now; the run (and its tail) keeps going server-side — do not cancel it on the response closing.
      finished = true;
      if (!done || done.final === undefined)
        return reply.code(500).send(apiError(`The canvas "${row.name}" gave no answer${errors.length ? `: ${errors.join('; ')}` : ''} (run ${runId}, see Problems)`, 'server_error', 'run_failed'));
      const info = routeInfo(events);
      const stats = statsOf(events);
      const answering = liveId ? stats.find((s) => s.node === labelOf(liveId)) : stats.at(-1);
      const reply1 = completion(runId, model, done.final, usageOf(events));
      if (session) recordTurn(session, vars.character, question, done.final);
      return {
        ...reply1,
        usage: { ...reply1.usage, ...(answering?.tokensPerSecond && { tokensPerSecond: answering.tokensPerSecond }) },
        hivemind: { ...info, stats, ...(picked && { character: vars.character, question }) },
      };
    }

    // Streaming: the only block feeding the Final answer streams live; otherwise the answer comes in one piece at the end.
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    const send = (data: unknown) => res.write(`data: ${JSON.stringify(data)}\n\n`);
    send(chunk(runId, model, { role: 'assistant', content: '' }));
    // H32: who answers, right away, so the robot shows the right face before the answer is done.
    if (picked) send({ type: 'route', character: vars.character, question, ...(progress ? {} : {}) });
    const ping = setInterval(() => res.write(': working\n\n'), 10_000);
    const liveText = new LiveText(vars.character);
    let lastLive = 0;
    // Finishes the OpenAI stream once with the final answer (used at the Output's answer when there is a tail, else at run_done).
    let replied = false;
    const finishOk = (final: string, resolve: () => void) => {
      if (replied) return;
      replied = true;
      finished = true; // the run (and its tail) keeps going server-side — don't cancel it when the stream closes.
      const rest = liveText.finish(final);
      if (rest) {
        send(chunk(runId, model, { content: rest }));
        speech?.push(rest);
      }
      if (session) recordTurn(session, vars.character, question, final);
      const st = statsOf(events);
      const ans = liveId ? st.find((s) => s.node === labelOf(liveId)) : st.at(-1);
      send({ ...chunk(runId, model, {}, 'stop'), usage: { ...usageOf(events), ...(ans?.tokensPerSecond && { tokensPerSecond: ans.tokensPerSecond }) } });
      resolve();
    };
    await new Promise<void>((resolve) => {
      const sub = subscribe(
        runId,
        user.id,
        (ev) => {
          if (replied) return; // already answered (early output); ignore the tail's events.
          events.push(ev);
          if (ev.type === 'error' && ev.error) errors.push(ev.error);
          // A sayNow block: a short line to speak right away (H12).
          if (ev.type === 'say' && ev.text) {
            send({ type: 'say', text: ev.text });
            speech?.say(ev.text);
          }
          // hivemind_vars.progress: which block works now, the route a router picked, and what each AI block measured.
          if (progress && ev.type === 'node_start' && ev.nodeType !== 'input' && ev.nodeType !== 'output') send({ type: 'progress', node: labelOf(ev.nodeId) });
          if (progress && ev.type === 'node_progress' && ev.decision?.route) send({ type: 'route', label: ev.decision.route });
          if (progress && ev.type === 'node_done' && ev.model) send({ type: 'stats', ...statsOf([ev])[0] });
          if (progress && ev.type === 'token' && ev.tokensPerSec && Date.now() - lastLive > 1000) {
            lastLive = Date.now();
            send({ type: 'stats', live: true, node: labelOf(ev.nodeId), model: ev.model, tokensPerSecond: Math.round(ev.tokensPerSec * 10) / 10 });
          }
          if (ev.type === 'token' && ev.nodeId === live && ev.text) {
            const out = liveText.push(ev.text);
            if (out) {
              send(chunk(runId, model, { content: out }));
              speech?.push(out);
            }
          }
          // Early output: reply at the Output's answer when a background tail is wired after it.
          if (ev.type === 'answer' && hasTail && ev.final !== undefined) return finishOk(ev.final, resolve);
          if (ev.type === 'run_done' && ev.seq >= 0) {
            if (ev.final !== undefined) {
              finishOk(ev.final, resolve);
            } else {
              send(apiError(`The canvas "${row.name}" gave no answer${errors.length ? `: ${errors.join('; ')}` : ''} (run ${runId}, see Problems)`, 'server_error', 'run_failed'));
              resolve();
            }
          }
        },
        () => resolve(),
      );
      if (!sub) resolve();
    });
    finished = true;
    clearInterval(ping);
    // Which model answered (Auto model), in one extra chunk OpenAI clients skip.
    const info = routeInfo(events);
    if (info || picked) send({ ...chunk(runId, model, {}), choices: [], hivemind: { ...info, ...(picked && { character: vars.character, question }) } });
    // The text is all sent; the last sentences' audio follows, then the stream ends.
    await speech?.end();
    res.write('data: [DONE]\n\n');
    res.end();
  });
}

/**
 * What the Auto model chose, from the run's events: the last route (after a fallback, the size that answered) and
 * how long the decision model took. Undefined when no block chose a model.
 */
export function routeInfo(events: RunEvent[]): { route: string; decider_ms?: number } | undefined {
  const routes = events.filter((e) => e.type === 'node_progress' && e.decision?.route && e.decision.model !== undefined);
  const last = routes.at(-1)?.decision;
  if (!last?.route) return;
  const decider = routes.find((e) => (e.decision?.ms ?? 0) > 0)?.decision;
  return { route: last.route, ...(decider && { decider_ms: decider.ms }) };
}

/** A reply without running a canvas (noise, the TV, "Friday only works on the robot"), streamed or not. */
async function quick(reply: FastifyReply, body: { model?: string; stream?: boolean }, o: { content: string; hivemind: Record<string, unknown> }, speech?: LiveSpeech) {
  const id = `chatcmpl-${Date.now().toString(36)}`;
  const model = body.model ?? 'hivebot';
  if (!body.stream) {
    return reply.send({
      id,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, message: { role: 'assistant', content: o.content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      hivemind: o.hivemind,
    });
  }
  reply.hijack();
  const res = reply.raw;
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  const base = { id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model };
  res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: o.content }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], hivemind: o.hivemind })}\n\n`);
  if (speech) {
    speech.push(o.content);
    await speech.end();
  }
  res.write('data: [DONE]\n\n');
  res.end();
  return reply;
}
