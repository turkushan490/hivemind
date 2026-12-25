import { createReadStream, statSync } from 'node:fs';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { getSetting, setSetting } from '../db/index.js';
import { githubToken } from '../services/git.js';
import {
  deleteInstallerVersion,
  FIRMWARE_APP,
  fetchGithubRelease,
  installerFilePath,
  latestFile,
  listInstallers,
  putInstallerFile,
  setGithubRepo,
} from '../services/installers.js';
import { changePin, createRobot, deleteRobot, heartbeat, listRobots, newRobotToken, robotById, robotConfig, robotEvent, setReinstall, updateRobot, type RobotRow } from '../services/robots.js';
import { cancelJob, createJob, getJob, jobLimitOf, jobsDone, jobsRunning, jobView, listJobs, markSeen, moveJob, pauseJob, resumeCheckpoint, resumeJob } from '../services/robotJobs.js';
import type { CanvasGraph } from '@hivemind/shared';
import { attachJobToChat, chatForJob, startJobChatSaver, withChat } from '../services/jobChat.js';
import { robotLocked } from '../services/hivebotChats.js';
import { findCanvas } from '../services/openaiCompat.js';
import { checkVars } from '../engine/vars.js';
import { validateGraph } from '../engine/graph.js';
import { canvasesFor, runSetup } from './runs.js';
import { answerNotice, markNoticeSeen, noticesOf, openQuestionOf } from '../services/jobNotices.js';
import { startRun } from '../events/runs.js';
import { freeComfyFor, gpuFreerFor, resolverFor, trainingFor } from './providers.js';
import { sourceOf } from './runs.js';
import { priorityFor } from '../services/priority.js';
import { db } from '../db/index.js';
import type { User } from './auth.js';
import { requireAdmin, requireUser } from './auth.js';

async function safe(reply: FastifyReply, fn: () => unknown): Promise<unknown> {
  try {
    return await fn();
  } catch (e) {
    const code = (e as { statusCode?: number }).statusCode;
    if (!code) throw e;
    return reply.code(code).send({ error: (e as Error).message });
  }
}

/** The robot firmware app in Installers, and its files per board: "<board>-bootloader.bin" and so on. */
export { FIRMWARE_APP };
const PARTS = [
  { part: 'bootloader', offset: 0x0 },
  { part: 'partitions', offset: 0x8000 },
  { part: 'ota_data_initial', offset: 0xf000 },
  { part: 'firmware', offset: 0x20000 },
  // CoreS3 from firmware 0.9.1: the on-chip speech model (partition "model") for the offline commands.
  { part: 'srmodels', offset: 0x620000 },
];

/** The firmware a robot of this board should run: the target version, else the newest there is. */
function firmwareFor(board: string | null, target: string | null) {
  if (!board) return undefined;
  const app = listInstallers().find((a) => a.app === FIRMWARE_APP);
  const versions = app?.versions ?? [];
  const v = (target && versions.find((x) => x.version === target)) || versions.find((x) => x.files.some((f) => f.name === `${board}-firmware.bin`));
  const f = v?.files.find((x) => x.name === `${board}-firmware.bin`);
  if (!v || !f) return undefined;
  return { version: v.version, url: `/api/installers/${FIRMWARE_APP}/${encodeURIComponent(v.version)}/${encodeURIComponent(f.name)}`, ...(f.sha256 && { sha256: f.sha256 }) };
}

/** The robot a request comes from (its own token), or a 403. */
function robotOf(req: FastifyRequest, reply: FastifyReply): RobotRow | undefined {
  const id = req.user?.scope?.robot;
  const r = id ? robotById(id) : undefined;
  if (!r) {
    void reply.code(403).send({ error: 'Only a robot token may call this (Settings → Robots → Add robot)' });
    return undefined;
  }
  return r;
}

/** Settings → Robots (HiveBot devices), the robot API, and Installers. */
export function robotRoutes(app: FastifyInstance) {
  // H20: a character's own workflows, with their last run (the characters' nightly check). The robot's token: its owner's.
  app.get('/api/workspaces/:character', { preHandler: requireUser }, async (req, reply) => {
    try {
      const { listWorkspace, workspaceOf } = await import('../services/workspaces.js');
      const character = (req.params as { character: string }).character;
      return { folder: workspaceOf(character).folder, workflows: listWorkspace(req.user!.id, character) };
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
  });
  // ---- the owner ----
  app.get('/api/robots', { preHandler: requireAdmin }, async (req) => ({ robots: listRobots(req.user!.id), urls: robotUrls() }));
  app.post('/api/robots', { preHandler: requireAdmin }, async (req, reply) => safe(reply, () => createRobot(req.user!.id, (req.body ?? {}) as Record<string, unknown>)));
  app.patch('/api/robots/:id', { preHandler: requireAdmin }, async (req, reply) =>
    safe(reply, () => updateRobot(req.user!.id, (req.params as { id: string }).id, (req.body ?? {}) as Record<string, unknown>)),
  );
  app.delete('/api/robots/:id', { preHandler: requireAdmin }, async (req, reply) => safe(reply, () => (deleteRobot(req.user!.id, (req.params as { id: string }).id), { ok: true })));
  /** A new token for a robot (the old one stops working); shown once. */
  app.post('/api/robots/:id/token', { preHandler: requireAdmin }, async (req, reply) => safe(reply, () => ({ token: newRobotToken(req.user!.id, (req.params as { id: string }).id) })));
  /** The addresses robots use: at home (LAN) and away (HTTPS). */
  app.put('/api/settings/robot-urls', { preHandler: requireAdmin }, async (req, reply) => {
    const b = (req.body ?? {}) as { home?: unknown; public?: unknown };
    const ok = (v: unknown) => v === undefined || v === '' || (typeof v === 'string' && /^https?:\/\/[^\s]+$/.test(v) && v.length < 200);
    if (!ok(b.home) || !ok(b.public)) return reply.code(400).send({ error: 'Addresses start with http:// or https://' });
    const next = { ...robotUrls(), ...(b.home !== undefined && { home: String(b.home) || undefined }), ...(b.public !== undefined && { public: String(b.public) || undefined }) };
    setSetting('robot.urls', JSON.stringify(next));
    return next;
  });

  // ---- the robot itself (its own token) ----
  app.post('/api/robot/heartbeat', { preHandler: requireUser }, async (req, reply) => {
    const r = robotOf(req, reply);
    if (!r) return;
    heartbeat(r, (req.body ?? {}) as Record<string, unknown>, req.ip);
    const config = robotConfig(robotById(r.id)!, firmwareFor);
    const now = robotById(r.id)!;
    return { configVersion: now.config_version, config, jobsDone: jobsDone(r.owner_id, r.id), jobsRunning: jobsRunning(r.owner_id, r.id) };
  });

  /** A new unlock PIN over the air: { pin } (4-8 digits); the robot gets only a salt and a hash. */
  app.post('/api/robots/:id/pin', { preHandler: requireAdmin }, async (req, reply) =>
    safe(reply, () => changePin(req.user!.id, (req.params as { id: string }).id, (req.body as { pin?: unknown } | undefined)?.pin)),
  );

  /** Reinstall a firmware over the air (H8): { version } — the same version (re-flash) or an older one (roll back). */
  app.post('/api/robots/:id/reinstall', { preHandler: requireAdmin }, async (req, reply) =>
    safe(reply, () => {
      const id = (req.params as { id: string }).id;
      const version = String((req.body as { version?: unknown } | undefined)?.version ?? '').trim();
      if (!version) throw Object.assign(new Error('Pick a firmware version to reinstall'), { statusCode: 400 });
      const r = robotById(id);
      if (!r || r.owner_id !== req.user!.id) throw Object.assign(new Error('No such robot'), { statusCode: 404 });
      const fwApp = listInstallers().find((a) => a.app === FIRMWARE_APP);
      const v = fwApp?.versions.find((x) => x.version === version);
      if (!r.board || !v || !v.files.some((f) => f.name === `${r.board}-firmware.bin`))
        throw Object.assign(new Error(`That version has no ${r.board ?? 'board'} firmware to reinstall`), { statusCode: 400 });
      return setReinstall(req.user!.id, id, version);
    }),
  );

  // ---- background jobs (the robot, the app, or the owner) ----
  const robotIdOf = (u: User) => u.scope?.robot;
  // R189: each job says which HiveBot chat it belongs to (chatId), and savedInChat when HiveMind saves its result there.
  startJobChatSaver();
  app.get('/api/robot/jobs', { preHandler: requireUser }, async (req) => listJobs(req.user!.id, robotIdOf(req.user!)).map(withChat));
  app.get('/api/robot/jobs/:id', { preHandler: requireUser }, async (req, reply) => {
    const j = getJob(req.user!.id, (req.params as { id: string }).id);
    return j ? withChat(jobView(j, true)) : reply.code(404).send({ error: 'No such job' });
  });
  /**
   * R189: starts a saved workflow as a background job that belongs to a HiveBot chat:
   * {workflow, question?, values?, character?, title?, chatId?, device?, guest?, priority?} → 202 {jobId, runId, chatId?,
   * savedInChat?}. Without chatId: the device's current HiveBot chat (as chats/turn). A locked caller only reaches a guest
   * chat. Hidden workflows are never started from here (HiveBot never sees them).
   */
  app.post('/api/robot/jobs', { preHandler: requireUser, bodyLimit: 256 * 1024 }, async (req, reply) =>
    safe(reply, async () => {
      const u = req.user!;
      const b = (req.body ?? {}) as Record<string, unknown>;
      const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
      const name = str(b.workflow, 200);
      if (!name) throw Object.assign(new Error('Send { workflow } (its name or id)'), { statusCode: 400 });
      const row = findCanvas(canvasesFor(u).filter((r) => !r.hidden), name);
      if (!row) throw Object.assign(new Error(`No workflow "${name}"`), { statusCode: 404 });
      const guest = b.guest === true || b.locked === true || robotLocked(u.scope?.robot);
      const chat = chatForJob(u.id, { chatId: str(b.chatId, 100) || undefined, device: str(b.device, 100) || (u.scope?.robot ? `robot-${u.scope.robot}` : undefined), guest });
      let vars: Record<string, string>;
      try {
        vars = checkVars(b.values && typeof b.values === 'object' && !Array.isArray(b.values) ? (b.values as Record<string, unknown>) : {});
      } catch (e) {
        throw Object.assign(new Error((e as Error).message), { statusCode: 400 });
      }
      const character = str(b.character, 30).toLowerCase() || undefined;
      if (character) vars.character = character;
      const question = str(b.question, 20_000) || 'Go';
      const { graph = JSON.parse(row.graph) as CanvasGraph, providerUser } = runSetup(u, row, undefined);
      try {
        validateGraph(graph);
      } catch (e) {
        throw Object.assign(new Error(`"${row.name}" can't run: ${(e as Error).message}`), { statusCode: 400 });
      }
      const runId = startRun({
        ownerId: u.id,
        user: u,
        canvasId: row.id,
        graph,
        question,
        vars,
        resolve: resolverFor(providerUser),
        freeGpu: gpuFreerFor(providerUser),
        training: trainingFor(u),
        source: sourceOf(u, '/v1'),
        priority: priorityFor(u, b.priority ?? 200),
        timeLimitMin: jobLimitOf(graph),
        resumable: { userId: u.id, providerUserId: providerUser.id },
      });
      const jobId = createJob({ runId, ownerId: u.id, robotId: u.scope?.robot, canvasId: row.id, character, title: str(b.title, 120) || `${row.name}: ${question}`.slice(0, 120) });
      if (chat) attachJobToChat(u.id, jobId, chat);
      reply.code(202);
      return { jobId, runId, status: 'queued', ...(chat && { chatId: chat.id, savedInChat: true }) };
    }),
  );
  app.post('/api/robot/jobs/:id/seen', { preHandler: requireUser }, async (req, reply) =>
    markSeen(req.user!.id, (req.params as { id: string }).id) ? { ok: true } : reply.code(404).send({ error: 'No such job' }),
  );
  /** { children?: false } — H37.3: what a job started is paused, resumed and cancelled with it, unless children is false. */
  const withChildren = (req: FastifyRequest) => (req.body as { children?: unknown } | undefined)?.children !== false;
  app.post('/api/robot/jobs/:id/cancel', { preHandler: requireUser }, async (req, reply) => {
    const j = getJob(req.user!.id, (req.params as { id: string }).id);
    if (!j) return reply.code(404).send({ error: 'No such job' });
    return { ok: true, cancelled: cancelJob(req.user!.id, j.id, withChildren(req), 'Cancelled by the robot') };
  });
  /** H37.5: pauses a job softly: the block or agent step that runs finishes, nothing new starts, the clock stands still. */
  app.post('/api/robot/jobs/:id/pause', { preHandler: requireUser }, async (req, reply) => {
    const j = getJob(req.user!.id, (req.params as { id: string }).id);
    if (!j) return reply.code(404).send({ error: 'No such job' });
    const paused = pauseJob(req.user!.id, j.id, withChildren(req));
    return paused.length ? { ok: true, paused } : reply.code(409).send({ error: 'The job is not running' });
  });
  /** H37.8/H37.9: answers a job's question: { answer, noticeId? } — "free" or "wait" for the GPU, yes or no, or text. */
  app.post('/api/robot/jobs/:id/answer', { preHandler: requireUser }, async (req, reply) => {
    const u = req.user!;
    const j = getJob(u.id, (req.params as { id: string }).id);
    if (!j) return reply.code(404).send({ error: 'No such job' });
    const b = (req.body ?? {}) as { answer?: unknown; noticeId?: unknown };
    const answer = typeof b.answer === 'string' ? b.answer.trim() : '';
    if (!answer) return reply.code(400).send({ error: 'Send { answer }' });
    const open = typeof b.noticeId === 'string' && b.noticeId ? noticesOf(u.id, { jobId: j.id, limit: 1000 }).find((n) => n.id === b.noticeId) : openQuestionOf(u.id, j.id);
    const r = open ? answerNotice(u.id, open.id, answer) : 'none';
    if (r === 'unclear') return reply.code(400).send({ error: 'Answer yes or no' });
    return r === 'ok' ? { ok: true, noticeId: open!.id } : reply.code(404).send({ error: 'This job has no open question' });
  });
  /** H37.9: what the owner's jobs said or asked, newest last (unseen=1: only what nobody said out loud yet). */
  app.get('/api/robot/notices', { preHandler: requireUser }, async (req) => {
    const q = (req.query ?? {}) as { unseen?: string };
    return { notices: noticesOf(req.user!.id, { unseen: q.unseen === '1' || q.unseen === 'true', limit: 50 }) };
  });
  app.post('/api/robot/notices/:id/seen', { preHandler: requireUser }, async (req, reply) =>
    markNoticeSeen(req.user!.id, (req.params as { id: string }).id) ? { ok: true } : reply.code(404).send({ error: 'No such notice' }),
  );
  /** H37.8: ComfyUI gives its GPU memory back. */
  app.post('/api/robot/models/free-comfy', { preHandler: requireUser }, async (req) => freeComfyFor(req.user!));
  /**
   * Without fromNode (H37.5): goes on with a paused job. With fromNode: starts the job again from that block (after a
   * failed step was fixed); what came before it is kept.
   */
  app.post('/api/robot/jobs/:id/resume', { preHandler: requireUser }, async (req, reply) =>
    safe(reply, () => {
      const u = req.user!;
      const j = getJob(u.id, (req.params as { id: string }).id);
      if (!j) throw Object.assign(new Error('No such job'), { statusCode: 404 });
      const from = String((req.body as { fromNode?: unknown } | undefined)?.fromNode ?? '');
      if (!from) {
        const resumed = resumeJob(u.id, j.id, withChildren(req));
        if (!resumed.length) throw Object.assign(new Error('The job is not paused (send fromNode to start it again from a block)'), { statusCode: 409 });
        return { ok: true, resumed };
      }
      const r = resumeCheckpoint(j, from);
      // The workflow as it is saved now (the step may have been fixed), else as it ran.
      const saved = j.canvas_id ? (db.prepare('SELECT graph FROM canvases WHERE id = ? AND owner_id = ?').get(j.canvas_id, u.id) as { graph: string } | undefined) : undefined;
      const graph = saved ? JSON.parse(saved.graph) : r.graph;
      const runId = startRun({
        ownerId: u.id,
        user: u,
        canvasId: j.canvas_id ?? undefined,
        graph,
        question: r.question,
        vars: r.vars,
        resolve: resolverFor(u),
        freeGpu: gpuFreerFor(u),
        training: trainingFor(u),
        source: sourceOf(u, '/v1'),
        timeLimitMin: jobLimitOf(graph),
        // A resumed project build is background work: back of the queue by default, so spoken chats go ahead (H8).
        priority: priorityFor(u, (req.body as { priority?: unknown } | undefined)?.priority ?? 200),
        resumable: { userId: u.id, providerUserId: u.id },
        startFrom: r.checkpoint,
      });
      moveJob(j.id, runId);
      return { jobId: j.id, runId, status: 'queued' };
    }),
  );
  // H30: the live HiveBot sessions (robots, browser tabs, phones) and stopping one.
  app.get('/api/robot/sessions', { preHandler: requireUser }, async (req) => {
    const { listSessions } = await import('../services/hivebotSessions.js');
    return { sessions: listSessions(req.user!.id) };
  });
  app.delete('/api/robot/sessions/:id', { preHandler: requireUser }, async (req) => {
    const { stopSession } = await import('../services/hivebotSessions.js');
    return { ok: stopSession(req.user!.id, (req.params as { id: string }).id) };
  });
  // H32: "try a sentence" — what HiveMind would pick for it (character, the question, or skip and why).
  app.post('/api/robot/rules/try', { preHandler: requireUser }, async (req, reply) => {
    const text = String(((req.body ?? {}) as { text?: unknown }).text ?? '').slice(0, 2000);
    if (!text.trim()) return reply.code(400).send({ error: 'Send { text }' });
    const { rulesFor } = await import('../services/hivebotRules.js');
    const { pickCharacter } = await import('../services/hivebotSessions.js');
    const rules = rulesFor(req.user!.id);
    const trial = { id: 'try', ownerId: req.user!.id, kind: 'browser' as const, who: 'try', lastAnswerAt: 0, followUps: 0, history: [], locked: false, lastUsed: Date.now() };
    return { ...pickCharacter(trial, text, rules, { robot: false }), problems: rules.problems };
  });
  // H31: the HiveBot rules as JSON, for the robot (its token) and the HiveBot page (a login): the owner's rules.
  app.get('/api/robot/rules', { preHandler: requireUser }, async (req) => {
    const { rulesFor } = await import('../services/hivebotRules.js');
    const ownerId = req.user!.scope?.robot ? (robotById(req.user!.scope.robot)?.owner_id ?? req.user!.id) : req.user!.id;
    return rulesFor(ownerId);
  });
  app.get('/api/robot/config', { preHandler: requireUser }, async (req, reply) => {
    const r = robotOf(req, reply);
    if (!r) return;
    return robotConfig(r, firmwareFor);
  });
  app.post('/api/robot/event', { preHandler: requireUser }, async (req, reply) => {
    const r = robotOf(req, reply);
    if (!r) return;
    return safe(reply, () => robotEvent(r, (req.body ?? {}) as { type?: unknown; character?: unknown }));
  });

  // ---- Installers ----
  // Admins, and a token with the installers permission (the HiveBot app checks for its own updates with it).
  app.get('/api/installers', { preHandler: requireUser }, async (req, reply) => {
    const u = req.user!;
    if (u.scope ? u.scope.installers !== true : u.role !== 'admin') return reply.code(403).send({ error: 'Installers are for admins' });
    return { apps: listInstallers(), firmwareApp: FIRMWARE_APP };
  });

  /** A release file, uploaded by the app's build script (a token with the "installers" permission) or an admin. */
  app.put('/api/installers/:app/:version/:file', { preHandler: requireUser, bodyLimit: 200 * 1024 * 1024 }, async (req, reply) => {
    const u = req.user!;
    const allowed = u.scope ? u.scope.installers === true : u.role === 'admin';
    if (!allowed) return reply.code(403).send({ error: 'Uploading installers needs an admin, or a token with the installers permission' });
    const p = req.params as { app: string; version: string; file: string };
    if (!Buffer.isBuffer(req.body)) return reply.code(400).send({ error: 'Send the file itself (content-type application/octet-stream)' });
    return safe(reply, () => putInstallerFile(p.app, p.version, p.file, req.body as Buffer));
  });

  /** Downloads a release file: admins, a token with the installers permission, and a robot for its own firmware (OTA update). */
  app.get('/api/installers/:app/:version/:file', { preHandler: requireUser }, async (req, reply) => {
    const u = req.user!;
    const p = req.params as { app: string; version: string; file: string };
    const robotFirmware = !!u.scope?.robot && p.app === FIRMWARE_APP && p.file.endsWith('.bin');
    const installers = u.scope ? u.scope.installers === true : u.role === 'admin';  // the HiveBot app updating itself
    if (!robotFirmware && !installers) return reply.code(403).send({ error: 'Installers are for admins' });
    return safe(reply, () => {
      const full = installerFilePath(p.app, p.version, p.file);
      return reply
        .header('content-type', 'application/octet-stream')
        .header('content-length', statSync(full).size)
        .header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(p.file)}`)
        .send(createReadStream(full));
    });
  });

  app.delete('/api/installers/:app/:version', { preHandler: requireAdmin }, async (req, reply) => {
    const p = req.params as { app: string; version: string };
    return safe(reply, () => (deleteInstallerVersion(p.app, p.version), { ok: true }));
  });

  app.put('/api/installers/:app/repo', { preHandler: requireAdmin }, async (req, reply) =>
    safe(reply, () => {
      const repo = (req.body as { repo?: unknown } | undefined)?.repo;
      setGithubRepo((req.params as { app: string }).app, typeof repo === 'string' && repo.trim() ? repo.trim() : null);
      return { ok: true };
    }),
  );

  /** Fetches the latest GitHub release of the app (private repositories with your GitHub token). */
  app.post('/api/installers/:app/github', { preHandler: requireAdmin }, async (req, reply) =>
    safe(reply, () => fetchGithubRelease((req.params as { app: string }).app, githubToken(req.user!.id))),
  );

  /** The manifest Espressif's esp-web-tools reads to flash a robot from the browser (Web Serial). */
  app.get('/api/installers/firmware-manifest', { preHandler: requireAdmin }, async (req, reply) => {
    const board = String((req.query as { board?: string }).board ?? '');
    if (!/^[\w.-]{1,40}$/.test(board)) return reply.code(400).send({ error: 'board is required' });
    const fw = latestFile(FIRMWARE_APP, (n) => n === `${board}-firmware.bin`);
    if (!fw) return reply.code(404).send({ error: `No firmware for ${board} yet: upload a release to Installers (${FIRMWARE_APP})` });
    const have = new Set(listInstallers().find((a) => a.app === FIRMWARE_APP)!.versions.find((v) => v.version === fw.version)!.files.map((f) => f.name));
    const parts = PARTS.filter((p) => have.has(`${board}-${p.part}.bin`)).map((p) => ({ path: `/api/installers/${FIRMWARE_APP}/${encodeURIComponent(fw.version)}/${board}-${p.part}.bin`, offset: p.offset }));
    return { name: `HiveBot robot (${board})`, version: fw.version, new_install_prompt_erase: true, builds: [{ chipFamily: 'ESP32-S3', parts }] };
  });
}

function robotUrls(): { home?: string; public?: string } {
  try {
    return JSON.parse(getSetting('robot.urls') ?? '{}') as { home?: string; public?: string };
  } catch {
    return {};
  }
}

