import cookie from '@fastify/cookie';
import staticFiles from '@fastify/static';
import Fastify, { type FastifyInstance, type RouteOptions } from 'fastify';
import { existsSync } from 'node:fs';
import { accessRoutes } from './api/access.js';
import { activityRoutes } from './api/activity.js';
import { authRoutes, viewerGuard } from './api/auth.js';
import { builderRoutes } from './api/builder.js';
import { chatRoutes } from './api/chat.js';
import { chatFolderRoutes } from './api/chatFolder.js';
import { mapRoutes } from './api/map.js';
import { chatSettingsRoutes } from './api/chatSettings.js';
import { gpuPriorityRoutes } from './api/gpuPriority.js';
import { modelBenchRoutes } from './api/modelBench.js';
import { hiveTestRoutes } from './api/hiveTest.js';
import { modelTagRoutes } from './api/modelTags.js';
import { pictureCheckRoutes } from './api/pictureCheck.js';
import { build3dRoutes } from './api/build3d.js';
import { anyShapeRoutes } from './api/anyShape.js';
import { storageRoutes } from './api/storage.js';
import { chatIdleSeconds, chatRoutes as chatsRoutes, lastAnyWorkEndedAt, runningTurns } from './api/chats.js';
import { processStartedAt, workRunning } from './services/workTracker.js';
import { colibriRoutes } from './api/colibri.js';
import { engineRoutes } from './api/engines.js';
import { robotRoutes } from './api/robots.js';
import { hivebotChatRoutes } from './api/hivebotChats.js';
import { externRoutes } from './api/extern.js';
import { comfyRoutes } from './api/comfy.js';
import { jobRoutes } from './api/jobs.js';
import { hivebotToolRoutes } from './api/hivebotTools.js';
import { chatJobRoutes } from './api/chatJobs.js';
import { exportRoutes } from './api/exports.js';
import { fileRoutes } from './api/files.js';
import { labRoutes } from './api/lab.js';
import { webBrowserRoutes } from './api/webBrowser.js';
import { webLiveRoutes } from './api/webLive.js';
import { vaultRoutes } from './api/vault.js';
import { setSecretSource } from './services/secretSource.js';
import { vaultSecretSource } from './services/vaultSecretSource.js';
import { sweepSshTemp } from './services/vaultSsh.js';
import { hereticRoutes } from './api/heretic.js';
import { buildRoutes } from './api/build.js';
import { datasetRoutes } from './api/datasets.js';
import { libraryRoutes } from './api/library.js';
import { machineRoutes } from './api/machines.js';
import { gpuHealthRoutes } from './api/gpuHealth.js';
import { memoryRoutes } from './api/memory.js';
import { memoryFilesRoutes } from './api/memoryFiles.js';
import { chatMemoryRoutes } from './api/chatMemory.js';
import { unlockRoutes } from './api/unlock.js';
import { nightWorkRoutes } from './api/nightWork.js';
import { timersRoutes } from './api/timers.js';
import { logRoutes } from './api/logs.js';
import { debugLog, logUrl, onLogMode, serverLogLevel, serverLogStream } from './logfile.js';
import { problemRoutes } from './api/problems.js';
import { projectRoutes } from './api/projects.js';
import { skillRoutes } from './api/skills.js';
import { providerRoutes } from './api/providers.js';
import { runRoutes } from './api/runs.js';
import { scheduleRoutes } from './api/schedules.js';
import { chatPlanRoutes } from './api/chatPlans.js';
import { toolSwitchRoutes } from './api/toolSwitches.js';
import { scopeGuard } from './api/scope.js';
import { shareRoutes } from './api/shares.js';
import { settingsRoutes } from './api/settings.js';
import { statsRoutes } from './api/stats.js';
import { t3Routes } from './api/t3.js';
import { v1Routes } from './api/v1.js';
import { voiceRoutes } from './api/voice.js';
import { config } from './config.js';
import { logError } from './errors.js';
import { FEATURES } from './features.js';
import { captureError, logApiCall } from './services/activity.js';
import { claimExistingFiles, hideFilesOfHiddenRuns } from './services/files.js';

/** The whole web app without listening: main.ts starts it, tests inject requests into it. */
export async function buildApp(opts: { logger?: boolean; web?: boolean; onRoute?: (r: RouteOptions) => void } = {}): Promise<FastifyInstance> {
  // Files that were in the folder before files had owners go to the first admin (once).
  claimExistingFiles();
  // Files that earlier hidden workflow runs used or saved become hidden (once).
  hideFilesOfHiddenRuns();
  // Logs go to stdout and (Settings → Log file) to the file; debug in Settings turns on the debug lines without a restart.
  const app = Fastify({ logger: opts.logger === false ? false : { level: serverLogLevel(), stream: serverLogStream }, trustProxy: process.env.TRUST_PROXY || 'loopback, linklocal, uniquelocal', bodyLimit: 5 * 1024 * 1024 });

  if (opts.onRoute) app.addHook('onRoute', opts.onRoute);
  // Activity → Incoming API calls: every request with an API token, route pattern and status only.
  app.addHook('onSend', captureError);
  app.addHook('onResponse', logApiCall);
  // Log file on debug: one short line per request (path without query, status, time).
  app.addHook('onResponse', async (req, reply) => {
    // The Log file page refreshing itself would fill the file with its own reads.
    if (req.url.startsWith('/api/logs/tail')) return;
    debugLog('http', `${req.method} ${logUrl(req.url)} ${reply.statusCode} ${Math.round(reply.elapsedTime)}ms`);
  });
  if (opts.logger !== false) onLogMode((m) => (app.log.level = serverLogLevel(m)));
  await app.register(cookie);

  // Unexpected errors in a request: logged with an id the UI can show.
  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    const status = err.statusCode && err.statusCode < 500 ? err.statusCode : 500;
    if (status < 500) return reply.code(status).send({ error: err.message });
    const id = logError({ source: 'server', message: `${req.method} ${req.url.split('?')[0]}: ${err.message}`, detail: err.stack, userId: req.user?.id });
    req.log.error(err);
    return reply.code(500).send({ error: `Server error: ${err.message}`, problemId: id });
  });

  // Cookie auth + SameSite=Strict; also refuse cross-site form posts by requiring JSON on writes.
  app.addHook('onRequest', async (req, reply) => {
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && req.url.startsWith('/api/')) {
      const type = req.headers['content-type'] ?? '';
      const hasBody = Number(req.headers['content-length'] ?? 0) > 0 || req.headers['transfer-encoding'];
      // Raw bodies only where files are uploaded or imported.
      const upload =
        (req.url.startsWith('/api/files') && type.startsWith('application/octet-stream')) ||
        (req.url.startsWith('/api/import/') && type.startsWith('application/zip')) ||
        (/^\/api\/projects\/[^/]+\/file/.test(req.url) && type.startsWith('application/octet-stream')) ||
        (/^\/api\/chats\/[^/]+\/build3d\/video\/[^/?]+\?/.test(req.url) && type.startsWith('application/octet-stream')) ||
        (/^\/api\/projects\/[^/]+\/zip/.test(req.url) && type.startsWith('application/zip')) ||
        (req.url.startsWith('/api/skills/import') && !req.url.startsWith('/api/skills/import/github') && /^application\/(zip|octet-stream)/.test(type)) ||
        (/^\/api\/voice\/(transcribe|burst|lab\/recordings|speakers\/(check|[^/?]+\/samples))(\?|$)/.test(req.url) && /^(audio\/|video\/|application\/octet-stream)/.test(type)) ||
        (req.method === 'PUT' && req.url.startsWith('/api/installers/') && type.startsWith('application/octet-stream'));
      if (hasBody && !upload && !type.startsWith('application/json')) return reply.code(415).send({ error: 'Send JSON' });
    }
  });

  // Big uploads are read into memory whole: at most two at a time, so several at once can't run the server out of RAM.
  let bigUploads = 0;
  app.addHook('onRequest', async (req, reply) => {
    if (Number(req.headers['content-length'] ?? 0) <= 20 * 1024 * 1024 && !req.headers['transfer-encoding']) return;
    if (!/^\/api\/(files|import\/|projects\/)/.test(req.url)) return;
    if (bigUploads >= 2) return reply.code(503).send({ error: 'Two big uploads are already running — try again in a moment' });
    bigUploads++;
    let done = false;
    const release = () => {
      if (!done) {
        done = true;
        bigUploads--;
      }
    };
    reply.raw.once('close', release);
    reply.raw.once('finish', release);
  });

  // Viewers may only use canvases: every write outside their short list is refused here, in one place.
  app.addHook('onRequest', viewerGuard);
  // Limited API tokens: only their canvases, runs and memory keys.
  app.addHook('preHandler', scopeGuard);

  // features: what clients like DungeonMind can rely on (see features.ts).
  app.get('/api/health', async () => ({ ok: true, version: process.env.APP_VERSION || 'dev', release: process.env.APP_RELEASE || 'dev', features: [...FEATURES], busy: { chats: runningTurns(), work: workRunning(), idleSeconds: chatIdleSeconds(), lastWorkEndedAt: new Date(lastAnyWorkEndedAt()).toISOString() }, startedAt: new Date(processStartedAt).toISOString(), pid: process.pid }));

  authRoutes(app);
  providerRoutes(app);
  runRoutes(app);
  problemRoutes(app);
  memoryRoutes(app);
  machineRoutes(app);
  gpuHealthRoutes(app);
  gpuPriorityRoutes(app); // R188: who gets the graphics card
  memoryFilesRoutes(app);
  chatMemoryRoutes(app);
  unlockRoutes(app);
  nightWorkRoutes(app);
  timersRoutes(app);
  logRoutes(app);
  libraryRoutes(app);
  storageRoutes(app);
  settingsRoutes(app);
  builderRoutes(app);
  chatRoutes(app);
  build3dRoutes(app);
  anyShapeRoutes(app);
  chatFolderRoutes(app);
  mapRoutes(app);
  chatSettingsRoutes(app);
  modelBenchRoutes(app);
  hiveTestRoutes(app);
  modelTagRoutes(app);
  pictureCheckRoutes(app);
  fileRoutes(app);
  exportRoutes(app);
  v1Routes(app);
  voiceRoutes(app);
  statsRoutes(app);
  labRoutes(app);
  webBrowserRoutes(app);
  webLiveRoutes(app);
  // R179: the vault (page, chat cards), the browser's logins come from it, and old ssh key folders are swept.
  vaultRoutes(app);
  setSecretSource(vaultSecretSource);
  sweepSshTemp();
  hereticRoutes(app);
  buildRoutes(app);
  datasetRoutes(app);
  scheduleRoutes(app);
  chatPlanRoutes(app);
  toolSwitchRoutes(app);
  activityRoutes(app);
  accessRoutes(app);
  projectRoutes(app);
  skillRoutes(app);
  colibriRoutes(app);
  engineRoutes(app);
  robotRoutes(app);
  hivebotChatRoutes(app);
  hivebotToolRoutes(app); // R190: tools per HiveBot character
  chatJobRoutes(app); // R181: the workflow jobs a chat started
  t3Routes(app);
  chatsRoutes(app);
  jobRoutes(app); // R338: pictures, music and 3D for programs
  app.register(comfyRoutes); // R356: ComfyUI through HiveMind
  externRoutes(app); // R320: what outside programs asked through /v1
  shareRoutes(app);

  if (opts.web !== false && existsSync(config.webDir)) {
    await app.register(staticFiles, {
      root: config.webDir,
      // Never cache the page itself, so after an update the browser loads the new script files.
      setHeaders: (res, path) => {
        if (path.endsWith('.html') || path.endsWith('sw.js') || path.endsWith('.webmanifest')) res.setHeader('cache-control', 'no-cache');
      },
    });
    // Single-page app: page routes get index.html; a missing file (old script after an update) is a real 404.
    app.setNotFoundHandler((req, reply) => {
      const path = req.url.split('?')[0];
      if (path.startsWith('/api/') || path.startsWith('/v1/') || path.startsWith('/comfy/') || /\.[a-z0-9]+$/i.test(path)) return reply.code(404).send({ error: 'Not found' });
      return reply.header('cache-control', 'no-cache').sendFile('index.html');
    });
  }

  return app;
}
