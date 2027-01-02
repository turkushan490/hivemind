// First: the network limits for every fetch (a slow model load is not a dropped connection).
import './net.js';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { bootEngine } from './engines/localEngine.js';
import { bootInstall } from './api/engines.js';
import { seedColibri, seedProviders } from './api/providers.js';
import { runScheduled } from './api/schedules.js';
import { buildApp } from './app.js';
import { config } from './config.js';
import { describe, logError } from './errors.js';
import { startScheduler } from './services/schedules.js';
import { seedBuiltinSkills } from './services/skills.js';
import { closeStaleRuns } from './events/runs.js';
import { saveRunningExtern } from './services/activity.js';
import { closeInterruptedTurns, continueAfterRestart, planRunner, stopAllTurns } from './api/chats.js';
import { tickPlans } from './services/chatPlans.js';
import { stopAllHiveBotTurns } from './services/hivebotTurn.js';
import { fileProgressStore } from './services/chatProgress.js';
import { resumeStoppedRuns } from './api/runs.js';
import { lockDataDir } from './services/build.js';
import { isPackaged, openBrowser } from './packaging.js';
import { appendLog, captureConsole, logMode, logPath } from './logfile.js';

// A crash is never silent: it is stored, shown in the Problems tab after the restart, then the process exits so Docker restarts it.
process.on('uncaughtException', (err) => {
  logError({ source: 'crash', ...describe(err), message: `Server crashed: ${describe(err).message}` });
  console.error(err);
  process.exit(1);
});
process.on('unhandledRejection', (err) => {
  logError({ source: 'server', ...describe(err) });
  console.error(err);
});

// Hard crashes (native aborts, out-of-memory kills, power loss) skip every handler above.
// A marker file that only a clean stop removes catches those at the next start.
// console output also reaches the log file (errors when on, everything on debug).
captureConsole();
appendLog('server', `HiveMind starting (release ${process.env.APP_RELEASE || 'dev'}, pid ${process.pid})`);
const marker = join(config.dataDir, 'running.json');
if (existsSync(marker)) {
  let last = 'unknown';
  try {
    last = new Date((JSON.parse(readFileSync(marker, 'utf8')) as { alive: number }).alive).toISOString();
  } catch {}
  // On the desktop exe, closing the window can't always run a clean shutdown, so a leftover marker is usually just
  // the last close, not a crash. Keep it in the log file but don't raise a scary Problem there. In Docker it stays a Problem.
  const detail = `Last seen alive: ${last}. Usually a hard crash, the container being killed (out of memory), or the server losing power.`;
  if (isPackaged()) appendLog('server', `Previous session did not shut down cleanly (last seen ${last}); if you just closed the window, this is normal.`);
  else logError({ source: 'crash', message: 'HiveMind stopped unexpectedly last time (no error could be recorded)', detail });
}
const beat = () => {
  try {
    writeFileSync(marker, JSON.stringify({ pid: process.pid, alive: Date.now() }));
  } catch {}
};
beat();
const beating = setInterval(beat, 30_000);
beating.unref();
// A normal process exit (quit, Ctrl+C handled below, event loop drained) clears the marker too, so the next start isn't flagged.
process.on('exit', () => {
  try {
    clearInterval(beating);
    rmSync(marker, { force: true });
  } catch {}
});

// Clean stop (docker stop, Unraid update, Ctrl+C): finish quickly and leave no crash marker.
// Node as container PID 1 ignores SIGTERM unless handled, which would make Docker wait 10 s and kill it.
const stop = async () => {
  // No heartbeat may write the marker again while closing, or a clean stop would show as a crash.
  clearInterval(beating);
  appendLog('server', 'HiveMind stopping (clean shutdown)');
  try {
    rmSync(marker, { force: true });
  } catch {}
  // Open live streams (a browser following a run) keep the server from closing: never wait past Docker's limit.
  // Running runs stop here and go on after the restart (their progress is stored after every block).
  setTimeout(() => process.exit(0), 5000).unref();
  saveRunningExtern();
  // Chat answers being written stop now and are saved as "stopped by the restart", so the chat shows ▶ Continue.
  await Promise.all([stopAllTurns(3500).catch(() => 0), stopAllHiveBotTurns(3500).catch(() => {})]);
  await app.close().catch(() => {});
  process.exit(0);
};
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
// Windows: Ctrl+Break and (where delivered) a console-hangup also count as a clean stop.
process.once('SIGBREAK', stop);
process.once('SIGHUP', stop);

// Runs left on "running" by the previous process never finish: closed before the server takes requests.
closeStaleRuns();
// Chat answers cut off by a crash or a hard restart (never saved): marked stopped, so the chat offers ▶ Continue.
try {
  closeInterruptedTurns((key) => fileProgressStore().load(key));
} catch (e) {
  logError({ source: 'server', message: `Closing interrupted chat turns: ${(e as Error).message}` });
}
// Project builds run as their own user: the data folder (database, secret key, files) is closed to it first.
lockDataDir();
// R157: temporary Sculta folders a crash left behind.
(await import('./services/model3d.js')).cleanScultaLeftovers();
(await import('./services/blender.js')).cleanBlenderLeftovers();

const app = await buildApp();

seedProviders(config.ollamaUrl, config.comfyUrl, config.typesafeKey);
// The built-in colibri engine (when the image has it) gets its two providers once.
seedColibri();
// The Ollama inside HiveMind (AI providers → Ollama), when it is installed and on.
bootEngine();
bootInstall();
seedBuiltinSkills();
// The owner's own model servers (engines/autostart in the data folder).
(await import('./services/ownEngines.js')).startOwnEngines();

await app.listen({ port: config.port, host: config.host });
appendLog('server', `HiveMind listening on http://${config.host}:${config.port}${logMode() !== 'off' ? ` — log file (${logMode()}): ${logPath()}` : ''}`);

// Windows .exe (or HIVEMIND_OPEN_BROWSER set): show the UI in a window. In Docker this env is unset, so nothing opens.
openBrowser(`http://localhost:${config.port}`);

// Runs a restart stopped (an update, a crash) go on where they were.
const resumed = resumeStoppedRuns();
if (resumed) console.log(`Went on with ${resumed} run${resumed === 1 ? '' : 's'} a restart had stopped`);

(await import('./services/outsideJobs.js')).startOutsideJobs(); // R338: waiting jobs and downloads go on

// R335: chat answers too, once the model servers had time to start.
setTimeout(() => void continueAfterRestart().catch(() => {}), 20_000).unref();

// Scheduled workflows: every minute, the ones that are due run like POST /api/runs, as their owner (local time, TZ).
// R294: and what chats planned (reminders, tasks).
startScheduler(runScheduled, () => void tickPlans(planRunner));

(await import('./services/nightOff.js')).loadNightOff(); // R333: before any night job starts
// Night work on Tower (H13): check every 15 minutes whether it is the quiet-hours window and the GPU is free.
const { nightTick } = await import('./services/nightWork.js');
// HiveBot workspace workflows (H20): unused ones are deleted after their ttlDays, checked every hour.
(await import('./services/workspaces.js')).startWorkspaceSweeper();
// Models kept in RAM for good (H36.2a): loaded again within a minute when Ollama throws them out.
(await import('./services/keepWarm.js')).startKeepWarm();
// ComfyUI on a leash (rollout R3b): an idle ComfyUI lets go of its GPU memory after a few minutes.
(await import('./services/comfyLeash.js')).startComfyLeash();
(await import('./services/comfyMeter.js')).startComfyMeter();
// R92: a model loaded partly on the CPU (the GPU was full then) moves fully onto the GPU once VRAM is free, between requests.
(await import('./services/gpuWatcher.js')).startGpuWatcher();
// R188: conversation first on the GPU, idle models make room (settings, log line, "Paused …" notes).
(await import('./api/gpuPriority.js')).startGpuPriority();
// R154: each graphics card's state (ok / hot / gone) once a minute, so the chat notice says when it happened.
{
  const { startGpuHealth } = await import('./services/gpuHealth.js');
  const { smiOutput } = await import('./engines/localEngine.js');
  const { logError } = await import('./errors.js');
  startGpuHealth(smiOutput, (message, detail) => logError({ source: 'provider', message, ...(detail && { detail }) }));
}
(await import('./services/chatMemory.js')).startChatMemoryTidy();
// R335: what outside programs asked goes into the memory after a day.
(await import('./services/externMemory.js')).startExternMemory();
// R58: "Learn about me every night" (per user, off by default).
(await import('./services/nightlyMemory.js')).startNightlyMemory();
// R191: memory from the HiveBot chats of the day, then the archive (per owner, default on: "archive").
(await import('./services/hivebotNight.js')).startHiveBotNight();
// R84: new or changed models get their Model test at night (training window, nothing else running).
const bench = await import('./agent/modelBench.js');
bench.startNightlyBench();
// The agent test: after the Model test, one model a night.
(await import('./agent/agentEval.js')).startAgentEvalNights();
// R313: "Test HiveMind" at its own time, only when the owner switched it on.
(await import('./agent/hiveTest.js')).startHiveTestNights();
// R130: a Model test cut off by an update goes on by itself.
setTimeout(() => void bench.resumeAfterRestart().catch(() => {}), 20_000).unref();
setInterval(() => void nightTick(), 15 * 60_000).unref();
