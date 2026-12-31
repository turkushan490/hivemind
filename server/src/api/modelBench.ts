// Model test API: GET the latest results/progress, POST to start a run (difficulty, benchmarks, models), POST to stop.
// See agent/modelBench.ts.
import { agentScores, mergeBenchPrefs } from '@hivemind/shared';
import type { FastifyInstance } from 'fastify';
import { getSetting, setSetting } from '../db/index.js';
import { requireAdmin, requireUser } from './auth.js';
import { benchCards, benchGpus, benchLive, measureCards, benchWindowInfo, continueBench, forgetBenchModel, getBench, nightlyBenchOn, pauseBench, setBenchTimes, setNightlyBench, setNightlyBig, nightlyBigOn, skipBenchModel, startBench, startMissing, stopBench, type BenchOptions } from '../agent/modelBench.js';
import { nightReport } from '../agent/nightReport.js';
import { answerNight, NIGHT_ANSWERS, type NightAnswer } from '../agent/nightMarks.js';
import { agentEvalModels, getAgentEval, nextModel, pauseAgentEval, refreshAgentModels, setAgentEval, startAgentEval, stopAgentEval } from '../agent/agentEval.js';
import { agentBestOn, setAgentBest } from '../agent/agentScores.js';
import { agentCandidates } from '../agent/chatAgentDeps.js';
import { realScores } from '../agent/bestModel.js';
import { getChatModelSettings } from '../agent/chatModelSettings.js';
import { comfyNodeReview, HOST_NET_CMD } from '../agent/modelPrivacy.js';
import { removeModel } from '../colibri/models.js';
import { modelPlaces } from '../services/modelPlaces.js';
import { deleteLocalModel } from './library.js';
import { forgetModels, rowFor, usableRows } from './providers.js';
import { buildCatalog } from '../agent/modelCatalog.js';
import { forgetModel, records } from '../agent/modelSheets.js';

const columnsKey = (id: string) => `user:${id}:benchColumns`;
function benchColumns(id: string) {
  try {
    return mergeBenchPrefs(JSON.parse(getSetting(columnsKey(id)) ?? '{}'), {});
  } catch {
    return mergeBenchPrefs({}, {});
  }
}

/** The agent test for the page: with the models this person's chat uses now, and who is best at it. */
function agentView(userId: string) {
  const st = getAgentEval();
  const scores = agentScores(st.runs);
  const { locked, unlocked } = getChatModelSettings(userId);
  const best = agentCandidates(st.choices, scores, '')[0];
  return { ...st, scores, chat: { locked, unlocked }, useBest: agentBestOn(userId), ...(best && { best }), window: benchWindowInfo() };
}

export function modelBenchRoutes(app: FastifyInstance) {
  // R126: the datasheet per model: what it is, what the Model test says and how the user rated it.
  app.get('/api/models/sheets', { preHandler: requireUser }, async (req) => {
    const all = records(req.user!.id);
    const list = await buildCatalog(req.user!);
    const known = new Set(list.map((e) => e.id));
    const sheets = list
      .filter((e) => all.has(e.id) || (e.overall !== undefined && e.typeTags.includes('uncensored')))
      .map((e) => ({ model: e.id, sizeGB: e.sizeGB, tps: e.tps, where: e.where as string, open: e.typeTags.includes('uncensored'), overall: e.overall, strengths: e.strengths, weaknesses: e.weaknesses, record: all.get(e.id) }));
    // A rated model that is not installed any more keeps its sheet.
    for (const [model, record] of all) if (!known.has(model)) sheets.push({ model, sizeGB: undefined, tps: null, where: 'gone', open: false, overall: undefined, strengths: [], weaknesses: [], record });
    return sheets.sort((a, b) => (b.record?.last ?? 0) - (a.record?.last ?? 0) || (b.overall ?? 0) - (a.overall ?? 0));
  });
  /** Forget the ratings of one model (it starts fresh). Body: {model}. */
  app.post('/api/models/sheets/forget', { preHandler: requireUser }, async (req, reply) => {
    const model = (req.body as { model?: unknown } | null)?.model;
    if (typeof model !== 'string' || !model) return reply.code(400).send({ error: 'Send {model}' });
    return { ok: true, removed: forgetModel(req.user!.id, model) };
  });
  app.get('/api/models/bench', { preHandler: requireUser }, async () => ({ ...getBench(), nightlyOn: nightlyBenchOn(), nightlyBig: nightlyBigOn(), gpus: await benchGpus(), cards: benchCards(), window: benchWindowInfo(), agent: agentScores(getAgentEval().runs), real: realScores() }));
  // R305: a tested model: where it is used, and Delete (from the disk, with its result).
  app.get('/api/models/bench/model', { preHandler: requireAdmin }, async (req) => ({ usedIn: modelPlaces(String((req.query as { model?: string }).model ?? '')) }));
  app.delete('/api/models/bench/model', { preHandler: requireAdmin }, async (req, reply) => {
    const id = String((req.query as { model?: string }).model ?? '');
    const st = getBench();
    if (!st.results.some((r) => r.model === id)) return reply.code(404).send({ error: 'This model is not in the Model test' });
    if (st.status === 'running' && (st.current === id || st.lanes?.some((l) => l.current === id))) return reply.code(409).send({ error: 'This model is being tested right now' });
    const cut = id.indexOf('/');
    const row = rowFor(req.user!, id.slice(0, cut));
    try {
      if (row?.preset === 'colibri') {
        await removeModel(id.slice(cut + 1));
        forgetModels(row.id);
      } else if (row) await deleteLocalModel(req.user!, row.id, id.slice(cut + 1));
    } catch (err) {
      // Gone already: only its result is left to take away.
      if (!/not found/i.test((err as Error).message)) return reply.code((err as { statusCode?: number }).statusCode ?? 500).send({ error: (err as Error).message });
    }
    forgetBenchModel(id);
    return { ok: true };
  });
  // R303: the columns this user chose for the list (PC and phone apart) and the own sets.
  app.get('/api/models/bench/columns', { preHandler: requireUser }, async (req) => benchColumns(req.user!.id));
  app.put('/api/models/bench/columns', { preHandler: requireUser }, async (req) => {
    const next = mergeBenchPrefs(benchColumns(req.user!.id), req.body);
    setSetting(columnsKey(req.user!.id), JSON.stringify(next));
    return next;
  });
  // R176: last night, what is left to test, and tonight's times (counts only).
  app.get('/api/models/bench/night', { preHandler: requireUser }, async () => nightReport());
  // R306: "X failed. Test again?" (yes / no / never), and the switch per model (on / off).
  app.put('/api/models/bench/night/model', { preHandler: requireAdmin }, async (req, reply) => {
    const b = (req.body ?? {}) as { model?: unknown; answer?: unknown };
    if (typeof b.model !== 'string' || !b.model || !NIGHT_ANSWERS.includes(b.answer as NightAnswer)) return reply.code(400).send({ error: `Send {model, answer: ${NIGHT_ANSWERS.join(' | ')}}` });
    answerNight(b.model, b.answer as NightAnswer);
    return nightReport();
  });
  // R151: the times the Model test may run ({from, to} as "HH:MM", server-local); a waiting run follows them at once.
  app.put('/api/models/bench/window', { preHandler: requireUser }, async (req, reply) => {
    try {
      const b = (req.body ?? {}) as { from?: unknown; to?: unknown };
      return { ...(await setBenchTimes({ from: b.from, to: b.to })), window: benchWindowInfo() };
    } catch (e) {
      return reply.code((e as { statusCode?: number }).statusCode ?? 500).send({ error: (e as Error).message });
    }
  });
  // R104: the nightly test of new / changed models, on or off.
  app.put('/api/models/bench/nightly', { preHandler: requireAdmin }, async (req) => {
    const b = (req.body ?? {}) as { on?: unknown; big?: unknown };
    if (b.big === undefined || b.on !== undefined) setNightlyBench(b.on === true);
    if (b.big !== undefined) setNightlyBig(b.big === true);
    return { nightlyOn: nightlyBenchOn(), nightlyBig: nightlyBigOn() };
  });
  app.post('/api/models/bench/run', { preHandler: requireUser }, async (req) => (pauseAgentEval(), startBench(req.user!, (req.body ?? {}) as BenchOptions)));
  app.post('/api/models/bench/missing', { preHandler: requireUser }, async (req) => (pauseAgentEval(), startMissing(req.user!)));
  // R308: measure again how fast each card is (the order of the cards).
  app.post('/api/models/bench/cards', { preHandler: requireUser }, async (req) => (pauseAgentEval(), measureCards(req.user!)));
  // R88: ComfyUI custom node packs to review (not from the official registry / network-looking), per ComfyUI server,
  // plus the host command for other containers' connections (shown, never run).
  app.get('/api/models/bench/privacy', { preHandler: requireUser }, async (req) => {
    const comfy = await Promise.all(
      usableRows(req.user!)
        .filter((r) => r.kind === 'comfyui' && r.enabled && r.base_url)
        .map(async (r) => ({ id: r.id, name: r.name || r.id, ...(await comfyNodeReview(r.base_url.replace(/\/+$/, ''))) })),
    );
    return { comfy, hostCmd: HOST_NET_CMD };
  });
  // R105: pause after the current test; continue with the models left (also after a restart). R168: {now: true} = "Run
  // now anyway": it no longer waits for the test times.
  app.post('/api/models/bench/pause', { preHandler: requireUser }, async () => pauseBench());
  app.post('/api/models/bench/continue', { preHandler: requireUser }, async (req) => (pauseAgentEval(), continueBench(req.user!, ((req.body ?? {}) as { now?: unknown }).now === true)));
  // R306: what it is doing this second; skip the model of one lane.
  app.get('/api/models/bench/live', { preHandler: requireUser }, async () => benchLive());
  app.post('/api/models/bench/skip', { preHandler: requireUser }, async (req) => skipBenchModel(Number(((req.body ?? {}) as { lane?: unknown }).lane ?? 0)));
  app.post('/api/models/bench/stop', { preHandler: requireUser }, async () => stopBench());
  // The agent test (agent/agentEval.ts): results and progress, start one model now, go on, stop, and its settings.
  app.get('/api/models/agent-test', { preHandler: requireUser }, async (req) => (await refreshAgentModels().catch(() => {}), agentView(req.user!.id)));
  // R303: "Use the best one": for this person's own chats, so everyone may set their own.
  app.put('/api/models/agent-test/use-best', { preHandler: requireUser }, async (req) => {
    setAgentBest(req.user!.id, ((req.body ?? {}) as { on?: unknown }).on === true);
    return agentView(req.user!.id);
  });
  app.post('/api/models/agent-test/run', { preHandler: requireAdmin }, async (req) => {
    const model = ((req.body ?? {}) as { model?: unknown }).model;
    startAgentEval(typeof model === 'string' ? model : (nextModel(agentEvalModels(), getAgentEval().runs) ?? ''));
    return agentView(req.user!.id);
  });
  app.post('/api/models/agent-test/stop', { preHandler: requireAdmin }, async (req) => (stopAgentEval(), agentView(req.user!.id)));
  app.put('/api/models/agent-test', { preHandler: requireAdmin }, async (req) => (setAgentEval((req.body ?? {}) as { nightly?: unknown; models?: unknown }), agentView(req.user!.id)));
}
