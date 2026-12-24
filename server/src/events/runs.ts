import type { ActiveBlock, ActiveRun, CanvasGraph, PauseAction, PauseInfo, ResumeRequest, RunEvent, RunStatus } from '@hivemind/shared';
import * as ws from '../services/workspaces.js';
import { config } from '../config.js';
import { newId } from '../crypto.js';
import { db } from '../db/index.js';
import { cancelText, clampPriority, hostHolder, runGraph, type Checkpoint, type EngineDeps } from '../engine/run.js';
import { runLimits } from '../services/runLimits.js';
import type { ChatContext, ComfyAsk, JobInfo, NodeServices } from '../nodes/index.js';
import { addNotice, waitForAnswer } from '../services/jobNotices.js';
import { logError } from '../errors.js';
import { memoryFor } from '../services/memory.js';
import type { User } from '../api/auth.js';
import { scopedMemory } from '../api/scope.js';
import { readPage, webSearch } from '../services/search.js';
import { kindOf, readOwnFile, writeUnique } from '../services/files.js';
import { allowedFor, checkGraph, getProfile, userProfileId, type Access } from '../services/access.js';
import { homeAssistantConnection } from '../services/homeassistant.js';
import { projectServicesFor } from '../services/projectRun.js';
import { skillsForRun } from '../services/skills.js';
import { voiceServicesFor } from '../services/voiceRun.js';
import * as memFiles from '../services/memoryFiles.js';
import { canvasHidden, isUnlocked } from '../services/unlock.js';

type Listener = (ev: RunEvent) => void;

/** How a run that may go on after a restart was started. */
export interface ResumeMeta {
  userId: string;
  providerUserId: string;
  graph: CanvasGraph;
  canvasId?: string;
  question: string;
  vars: Record<string, string>;
  source: string;
  /** GPU priority (1 = first … 200), so a run picked up after a restart keeps its place in the queue. */
  priority?: number;
}

/** runs.checkpoint: how it was started, how far it got, and its events so far. */
export interface StoredCheckpoint {
  meta: ResumeMeta;
  state: Checkpoint;
  events: RunEvent[];
}

/** A block of a live run that waits for or uses a model (Activity page, Unload). */
interface LiveBlock {
  nodeId: string;
  label: string;
  providerId?: string;
  model?: string;
  state: 'waiting' | 'running';
  startedAt: number;
  tokens: number;
  /** Thinking pieces so far (a looping thinking model writes only these). */
  thinking: number;
  /** The GPU it waits for (to show who holds it). */
  hostKey?: string;
}

interface LiveRun {
  id: string;
  ownerId: string;
  /** A run of a hidden (unlock mode) workflow: only its owner sees it, and only while unlocked. */
  hidden?: boolean;
  canvasId?: string;
  canvasName?: string;
  source: string;
  startedAt: number;
  question: string;
  /** GPU priority (1 = first … 200): which waiting run takes the GPU next. */
  priority: number;
  events: RunEvent[];
  listeners: Set<Listener>;
  abort: AbortController;
  finished: boolean;
  /** Blocks in progress, by node id. */
  blocks: Map<string, LiveBlock>;
  /** cancelWhenAlone: how many follow /api/runs/:id/events, and the timer that cancels the run when nobody does. */
  alone?: { followers: number; timer?: NodeJS.Timeout };
  /** Resolves when the run is stored. */
  ended: Promise<void>;
  end: () => void;
  /** Pause blocks waiting for a person, by node id. */
  pauses: Map<string, { info: PauseInfo; answer: (r: { action: PauseAction; text?: string; comment?: string }) => void }>;
  /** Stops the run-time clock while a Pause waits (and starts it again after). */
  clock?: { pause(): void; resume(): void };
  /** H37.5: paused by the owner (soft): blocks and agent steps wait before they start; the clock stands still. */
  held?: { since: number; wake: Promise<void>; release: () => void };
  /** H37.8: what it waits for besides a Pause block: the owner's "free ComfyUI or wait?" answer, or the GPU. */
  waiting?: 'gpu' | 'owner';
  /** How it ended (a finished run kept in memory for a minute shows this, not "done"). */
  status?: RunStatus;
  /** Adds an event to the run (a pause by the owner shows on it). */
  emit?: EngineDeps['emit'];
}

/** Active runs live in memory (event bus); finished runs are stored with all events for replay. */
const live = new Map<string, LiveRun>();

/** How long a cancelWhenAlone run may go on with nobody following it (tests make it short). */
export const runTiming = { aloneMs: 30_000, gpuWaitMs: 30_000 };

/** The owner's answer to "free ComfyUI or wait?" that means wait (anything else frees it). */
export const WAIT_WORDS = /\b(?:wait|later|leave|don't|do not|no|nee|wacht|laat)\b/i;

export function startRun(opts: {
  ownerId: string;
  /** Who started it; a limited API token only reaches its own memory keys. */
  user?: User;
  canvasId?: string;
  graph: CanvasGraph;
  question: string;
  /** Named values for {{vars.name}} (already checked with checkVars). */
  vars?: Record<string, string>;
  /** /v1 conversations: system messages and earlier turns ({{system}}, {{history}}). */
  chat?: ChatContext;
  resolve: EngineDeps['resolve'];
  freeGpu?: NodeServices['freeGpu'];
  /** Training blocks' services (datasets, training jobs, deploy); left out for viewers and limited tokens. */
  training?: NodeServices['training'];
  /** Who or what started it: "Screen", "API: <token>", "/v1: <token>", "Schedule", "Batch". */
  source?: string;
  /** Cancel the run when nobody has followed its events for 30 seconds. */
  cancelWhenAlone?: boolean;
  /**
   * Settings → Access: what may be used; default what `user` may use. Always the caller's, also when a shared
   * canvas runs with its owner's providers. Checked here before the run starts (403), and on every model call.
   */
  access?: Access;
  /**
   * This run may go on after a restart (runs of a saved or sent workflow, not /v1 chats): who runs it and whose AI
   * providers it uses, so it can be started again the same way.
   */
  resumable?: { userId: string; providerUserId: string };
  /** Go on with a run that a restart stopped: its id, what its blocks had done, and its events so far. */
  resume?: { runId: string; checkpoint: Checkpoint; events: RunEvent[]; startedAt: number };
  /** Minutes the run may take (background jobs: 60, 0 = no limit, H37.6); default RUN_TIMEOUT_MINUTES. */
  timeLimitMin?: number;
  /** A new run that keeps these block outputs and runs the rest (a background job started again from a block). */
  startFrom?: Checkpoint;
  /** GPU priority (1 = first … 200, default 100): a lower number takes a shared GPU before a higher one. */
  priority?: number;
  /** The name shown for a run without a saved canvas (e.g. "Builder"). */
  title?: string;
}): string {
  const access = opts.access ?? (opts.user ? allowedFor(opts.user) : undefined);
  let priority = clampPriority(opts.priority);
  // Rollout R1: a profile's limits. Its runs never take a GPU place before its priority (guests behind the owner), and
  // at most dailyRuns runs per day (night work, robots and the admin are not limited).
  if (opts.user && opts.user.role !== 'admin' && !opts.user.scope?.robot) {
    const prof = getProfile(userProfileId(opts.user));
    if (prof?.priority && priority < prof.priority) priority = prof.priority;
    if (prof?.dailyRuns) {
      const today = (db.prepare("SELECT COUNT(*) AS n FROM runs WHERE owner_id = ? AND started_at >= datetime('now', 'start of day')").get(opts.ownerId) as { n: number }).n;
      if (today >= prof.dailyRuns)
        throw Object.assign(new Error(`Your daily limit of ${prof.dailyRuns} runs is used up; it starts again tomorrow`), { statusCode: 429 });
    }
  }
  if (access) checkGraph(opts.graph, access);
  // Files: what the run saves belongs to whoever runs it; it reads only their files (an admin's: all).
  const fileUser = opts.user ?? { id: opts.ownerId, role: 'user' as const };
  const id = opts.resume?.runId ?? newId();
  const source = opts.source ?? 'Screen';
  const canvasName = opts.canvasId
    ? (db.prepare('SELECT name FROM canvases WHERE id = ?').get(opts.canvasId) as { name: string } | undefined)?.name
    : opts.title;
  let end!: () => void;
  const ended = new Promise<void>((r) => (end = r));
  const run: LiveRun = {
    id,
    ownerId: opts.ownerId,
    canvasId: opts.canvasId,
    canvasName,
    source,
    startedAt: opts.resume?.startedAt ?? Date.now(),
    question: opts.question,
    priority,
    events: opts.resume?.events ?? [],
    listeners: new Set(),
    abort: new AbortController(),
    finished: false,
    blocks: new Map(),
    ended,
    end,
    pauses: new Map(),
    ...(opts.cancelWhenAlone && { alone: { followers: 0 } }),
    ...(canvasHidden(opts.canvasId) && { hidden: true }),
  };
  live.set(id, run);
  const sp = (guest?: boolean): memFiles.Space => (run.hidden ? 'hidden' : !!guest);
  // What it takes to start this run again after a restart; its progress is added as blocks finish.
  const meta: ResumeMeta | undefined = opts.resumable && !opts.cancelWhenAlone && !opts.chat
    ? { ...opts.resumable, graph: opts.graph, canvasId: opts.canvasId, question: opts.question, vars: opts.vars ?? {}, source, priority }
    : undefined;
  if (opts.resume) {
    db.prepare("UPDATE runs SET status = 'running' WHERE id = ?").run(id);
  } else {
    db.prepare("INSERT INTO runs (id, owner_id, canvas_id, question, status, vars, source, priority) VALUES (?, ?, ?, ?, 'running', ?, ?, ?)").run(
      id,
      opts.ownerId,
      opts.canvasId ?? null,
      opts.question,
      opts.vars && Object.keys(opts.vars).length ? JSON.stringify(opts.vars) : null,
      source,
      priority,
    );
  }
  const saveCheckpoint = (cp: Checkpoint) => {
    if (!meta || run.finished) return;
    // Live tokens and thinking are left out: the finished blocks' own events carry their text.
    const events = run.events.filter((e) => e.type !== 'token' && e.type !== 'thinking');
    db.prepare('UPDATE runs SET checkpoint = ? WHERE id = ?').run(JSON.stringify({ meta, state: cp, events } satisfies StoredCheckpoint), id);
  };
  if (meta && !opts.resume) saveCheckpoint({ outputs: {}, failed: [], skipped: [], blocked: [], loops: {} });
  // The client may never connect at all: the clock runs from the start.
  if (run.alone) watchAlone(run);

  const nodeOf = (nodeId?: string) => (nodeId ? opts.graph.nodes.find((n) => n.id === nodeId) : undefined);
  /** Blocks in progress, from the run's own events. */
  const track = (ev: RunEvent) => {
    if (!ev.nodeId) return;
    const b = run.blocks.get(ev.nodeId);
    if (ev.type === 'node_queued' || ev.type === 'node_start') {
      const node = nodeOf(ev.nodeId);
      const ref = node?.config.model ?? node?.config.models?.[0];
      if (!node || !ref) return;
      const block: LiveBlock = b ?? {
        nodeId: ev.nodeId,
        label: node.label || ref.model || node.type,
        providerId: ref.providerId,
        model: ref.model,
        state: 'waiting',
        startedAt: ev.ts,
        tokens: 0,
        thinking: 0,
      };
      if (ev.type === 'node_start') {
        block.state = 'running';
        block.startedAt = ev.ts;
      } else {
        opts.resolve(ref.providerId).then((p) => (block.hostKey = p.hostKey), () => {});
      }
      run.blocks.set(ev.nodeId, block);
    } else if (!b) {
      return;
    } else if (ev.type === 'token' || ev.type === 'thinking') {
      if (ev.model) b.model = ev.model;
      if (ev.type === 'thinking') b.thinking++;
      else b.tokens = ev.tokens ?? b.tokens + 1;
    } else if (ev.type === 'model_loading' && ev.model) {
      b.model = ev.model;
    } else if (ev.type === 'node_done' || ev.type === 'error' || ev.type === 'node_skipped') {
      run.blocks.delete(ev.nodeId);
    }
  };

  const emit: EngineDeps['emit'] = (partial) => {
    const ev = { ...partial, runId: id, seq: run.events.length, ts: Date.now() } as RunEvent;
    run.events.push(ev);
    track(ev);
    // "All inputs failed" only follows an earlier error, so it isn't logged twice; a cancel (or Unload) is no problem.
    const cancelled = run.abort.signal.aborted && (ev.error === 'Cancelled' || ev.error === cancelText(run.abort.signal));
    if (ev.type === 'error' && !cancelled && ev.error !== 'Cancelled' && ev.error !== 'All inputs failed') {
      const node = ev.nodeId ? opts.graph.nodes.find((n) => n.id === ev.nodeId) : undefined;
      const name = node?.label || node?.type;
      const where = node ? `${name}${ev.model && ev.model !== name ? ` (${ev.model})` : ''}: ` : '';
      logError({ source: 'run', message: `${where}${ev.error}`, userId: opts.ownerId, runId: id });
    }
    // H37.9: a background job's "say now" goes to nobody live: it becomes a notice the robot and the page say at once.
    if (ev.type === 'say' && ev.text) addNotice({ runId: id, ownerId: opts.ownerId, text: ev.text, urgent: ev.urgent, character: opts.vars?.character });
    for (const l of run.listeners) l(ev);
  };
  run.emit = emit;

  // A run that hangs (a server that never answers) is stopped, so it can't hold the GPU forever. Time spent
  // waiting at a Pause block doesn't count.
  const limitMin = opts.timeLimitMin ?? (Number(process.env.RUN_TIMEOUT_MINUTES) || 30);
  let left = limitMin * 60_000;
  let since = Date.now();
  let limit: NodeJS.Timeout | undefined;
  const arm = () => {
    since = Date.now();
    if (limitMin <= 0) return;
    limit = setTimeout(() => {
      if (run.finished) return;
      emit({ type: 'error', error: `Run stopped: it took longer than ${limitMin} minutes (RUN_TIMEOUT_MINUTES)` });
      run.abort.abort();
    }, Math.max(0, left));
    limit.unref();
  };
  arm();
  // Re-entrant: a Pause block, the owner's pause (H37.5) and a GPU question (H37.8) may overlap.
  let stops = 0;
  run.clock = {
    pause: () => {
      if (stops++ > 0) return;
      clearTimeout(limit);
      left -= Date.now() - since;
    },
    resume: () => {
      if (stops === 0 || --stops > 0) return;
      if (!run.finished && !run.abort.signal.aborted) arm();
    },
  };
  run.abort.signal.addEventListener(
    'abort',
    () => {
      clearTimeout(limit);
      run.held?.release();
    },
    { once: true },
  );

  /** Is this run a background job (only jobs ask the owner about the GPU and tell things as notices)? */
  const ownJob = () => (db.prepare('SELECT id FROM robot_jobs WHERE run_id = ?').get(id) as { id: string } | undefined)?.id;
  // H37.8: a job asks before ComfyUI gives its GPU memory back. "Free" frees it now; "wait" checks every 30 s and
  // goes on as soon as the model fits or ComfyUI has nothing left to do (then it frees it).
  const askComfy: ComfyAsk = async (o) => {
    if (!ownJob()) return 'free';
    if (await o.fits()) return 'fits';
    run.waiting = 'owner';
    run.clock?.pause();
    try {
      const nid = addNotice({ runId: id, ownerId: opts.ownerId, kind: 'gpu', urgent: true, text: `${o.name} is using the GPU right now. Shall I free it, or wait until it's done?` });
      emit({ type: 'node_progress', note: `Waiting: ${o.name} holds the GPU (free it or wait?)` });
      const answer = nid ? await waitForAnswer(nid, run.abort.signal) : 'free';
      if (!WAIT_WORDS.test(answer)) return 'free';
      run.waiting = 'gpu';
      emit({ type: 'node_progress', note: `Waiting until ${o.name} is done with the GPU` });
      for (;;) {
        if (await o.fits()) return 'fits';
        if (!(await o.busy())) return 'free';
        await new Promise<void>((res, rej) => {
          const t = setTimeout(res, runTiming.gpuWaitMs);
          t.unref();
          run.abort.signal.addEventListener('abort', () => (clearTimeout(t), rej(new Error(cancelText(run.abort.signal)))), { once: true });
        });
      }
    } finally {
      run.waiting = undefined;
      run.clock?.resume();
    }
  };
  const freeGpu: NodeServices['freeGpu'] = opts.freeGpu && ((h, e, need) => opts.freeGpu!(h, e, need, askComfy));
  /** H37.5: a held run waits here (before each block and between agent steps). */
  const hold = async (signal?: AbortSignal) => {
    while (run.held && !run.abort.signal.aborted && !signal?.aborted) await run.held.wake;
  };
  /** Jobs this run started while it isn't a job itself (a chat that starts workflows). */
  const started = new Set<string>();
  const myJobs = () => {
    const own = ownJob();
    return own ? [own] : [...started];
  };
  const runUser = (): User => opts.user ?? { id: opts.ownerId, username: 'owner', role: 'admin' };
  /** H12/H37.3: starts a canvas as a background job; a child of this run's job when it is one. */
  const startJob = async (row: { id: string; graph: string; name: string }, o: { question: string; priority?: number; title?: string; character?: string; vars?: Record<string, string>; timeLimitMin?: number }) => {
    const providers = await import('../api/providers.js');
    const jobs = await import('../services/robotJobs.js');
    const u = runUser();
    const graph = JSON.parse(row.graph) as CanvasGraph;
    const parentId = ownJob();
    // H37.6: the job's time limit: given, else the canvas's own (on its Input block), else 60 minutes; 0 = none.
    const limitMin = o.timeLimitMin ?? graph.nodes.find((n) => n.type === 'input')?.config.jobTimeLimitMin ?? 60;
    const bgRunId = startRun({
      ownerId: u.id,
      user: u,
      canvasId: row.id,
      graph,
      question: o.question || 'Go',
      // H27: the job knows who started it and for which project (the parent run's vars, the character on top).
      vars: { ...(opts.vars?.project && { project: opts.vars.project }), ...(opts.vars?.character && { character: opts.vars.character }), ...(o.character && { character: o.character }), ...(o.vars ?? {}) },
      resolve: providers.resolverFor(u),
      freeGpu: providers.gpuFreerFor(u),
      training: providers.trainingFor(u),
      source: '/v1',
      priority: o.priority ?? 100,
      timeLimitMin: limitMin,
      resumable: { userId: u.id, providerUserId: u.id },
    });
    const jobId = jobs.createJob({ runId: bgRunId, ownerId: u.id, robotId: u.scope?.robot, canvasId: row.id, character: o.character ?? opts.vars?.character, title: o.title || o.question.slice(0, 80) || row.name, parentId });
    if (!parentId) started.add(jobId);
    return { jobId, runId: bgRunId, title: o.title || row.name };
  };
  /** Waits for a run to end (sec 0 = as long as it takes, H37.6), or the signal. True when it ended. */
  const untilEnded = async (runId: string, sec: number, signal?: AbortSignal) => {
    const end = sec > 0 ? Date.now() + sec * 1000 : Infinity;
    while (!signal?.aborted) {
      const left = end - Date.now();
      if (left <= 0) return false;
      if (await runEnded(runId, Math.min(left, 5_000))) return true;
    }
    return false;
  };
  const jobInfo = async (jobId: string): Promise<JobInfo | undefined> => {
    const jobs = await import('../services/robotJobs.js');
    const row = jobs.getJob(opts.ownerId, jobId);
    if (!row) return undefined;
    const v = jobs.jobView(row);
    return {
      jobId: v.jobId,
      title: v.title,
      character: v.character,
      status: v.status,
      ...(v.parentId && { parentId: v.parentId }),
      ...(v.children && { children: v.children }),
      ...('answer' in v && v.answer !== undefined && { answer: v.answer }),
      ...('error' in v && v.error && { error: v.error, failedLabel: v.failedLabel }),
      progress: { done: v.progress.done, total: v.progress.total, ...(v.progress.now && { now: v.progress.now }), ...(v.progress.agent && { agent: v.progress.agent }), ...(v.progress.waiting && { waiting: v.progress.waiting }) },
    };
  };
  /** The jobs this run may look at and steer: its own job's (or its own started) jobs and everything they started. */
  const reachable = async (): Promise<string[]> => {
    const jobs = await import('../services/robotJobs.js');
    const own = ownJob();
    const roots = own ? [own] : [...started];
    const out = new Set<string>(own ? [] : roots);
    for (const r of roots) for (const d of jobs.descendantsOf(opts.ownerId, r)) out.add(d.id);
    return [...out];
  };
  /** Runs of this run's job and the jobs above it: an Unload by the agent never stops itself or its parents. */
  const ownChain = () => {
    const ids = [id];
    for (let jid = ownJob(), n = 0; jid && n < 20; n++) {
      const row = db.prepare('SELECT parent_id FROM robot_jobs WHERE id = ?').get(jid) as { parent_id: string | null } | undefined;
      jid = row?.parent_id ?? undefined;
      const r = jid ? (db.prepare('SELECT run_id FROM robot_jobs WHERE id = ?').get(jid) as { run_id: string } | undefined) : undefined;
      if (r) ids.push(r.run_id);
    }
    return ids;
  };

  runGraph(opts.graph, opts.question, {
      resolve: opts.resolve,
      emit,
      limits: runLimits(),
      // Loaded on demand: api/providers imports this module.
      pictureReader: () => import('../api/providers.js').then((m) => m.pictureReaderFor(fileUser as Parameters<typeof m.pictureReaderFor>[0])),
      ...(opts.resume && { resume: opts.resume.checkpoint }),
      ...(opts.startFrom && !opts.resume && { resume: opts.startFrom, startFrom: true }),
      save: saveCheckpoint,
      hold,
      lockLabel: source.includes(': ') ? source.slice(source.indexOf(': ') + 2) : (canvasName ?? source),
      priority,
      waitNight: (signal: AbortSignal, onWait: (note: string) => void) => import('../services/nightWork.js').then((m) => m.waitForNight(signal, onWait)),
      // H16: for the robot and its characters, the memory tail waits until the answer has been spoken.
      ...((opts.user?.scope?.robot || opts.vars?.character) && {
        afterAnswer: (at: number) => import('../services/speaking.js').then((m) => m.voiceQuiet(opts.ownerId, { since: at, signal: run.abort.signal })),
      }),
      access,
      // Stats: every model call and every Judge/Vote pick, kept even when the run is deleted from History.
      record: {
        usage: (u) =>
          db
            .prepare('INSERT INTO run_usage (run_id, owner_id, node_id, node_type, provider_id, model, input_tokens, output_tokens, cost, gen_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
            .run(id, opts.ownerId, u.nodeId, u.nodeType, u.providerId, u.model, u.inputTokens, u.outputTokens, u.cost ?? null, u.genMs ?? null),
        winner: (w) =>
          db
            .prepare('INSERT INTO run_winners (run_id, owner_id, node_id, node_type, winner_node, winner_label, winner_model, contenders) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
            .run(id, opts.ownerId, w.nodeId, w.nodeType, w.winnerNodeId, w.winnerLabel, w.winnerModel ?? null, JSON.stringify(w.contenders)),
      },
      services: {
        search: webSearch,
        readPage,
        memory: opts.user ? scopedMemory(memoryFor(opts.ownerId), opts.user) : memoryFor(opts.ownerId),
        saveFile: (path, data) => {
          const saved = writeUnique(path, data, opts.ownerId);
          return { path: saved, kind: kindOf(saved) };
        },
        freeGpu,
        hold,
        homeAssistant: homeAssistantConnection,
        readFile: (path) => readOwnFile(fileUser, path),
        lanAllowed: fileUser.role === 'admin',
        training: opts.training,
        // Projects: the runner's own. Not for limited API tokens, except a robot's own token — the robot starts its
        // own project jobs (build/fix a HiveMind project by voice) when the PC app is off (H7).
        ...((!opts.user?.scope || opts.user.scope.robot) && { projects: projectServicesFor(fileUser, { id, source: canvasName ? `Run: ${canvasName}` : `Run: ${source}` }) }),
        // Shell (H18): only for a full admin, or the robot in a HiveBot workflow (its own canvases, H20).
        ...((!opts.user?.scope && (opts.user?.role ?? 'admin') === 'admin') || (opts.user?.scope?.robot && /^hivebot/i.test(canvasName ?? ''))
          ? {
              sandbox: {
                run: async (o: Parameters<NonNullable<NodeServices['sandbox']>['run']>[0]) => {
                  const { runShell } = await import('../services/sandbox.js');
                  // Without a project each run gets its own folder.
                  return runShell({ ...o, key: o.project ? o.key : `${id}-${o.key}` });
                },
              },
              // Agent askCharacter (H21): a teammate answers through a canvas (the HiveBot front desk), as this owner.
              askCanvas: async (o: { canvas: string; question: string; vars: Record<string, string>; signal?: AbortSignal }) => {
                const runsApi = await import('../api/runs.js');
                const u = opts.user ?? ({ id: opts.ownerId, username: 'owner', role: 'admin' } as User);
                const row = runsApi.canvasFor(u, o.canvas) ?? runsApi.canvasesFor(u).find((r) => r.name.toLowerCase() === o.canvas.toLowerCase());
                if (!row) return `There is no workflow "${o.canvas}" to ask`;
                const sub = startRun({
                  ownerId: opts.ownerId,
                  user: opts.user,
                  canvasId: row.id,
                  graph: JSON.parse(row.graph) as CanvasGraph,
                  question: o.question,
                  vars: o.vars,
                  resolve: opts.resolve,
                  freeGpu: opts.freeGpu,
                  source: `Agent: ${canvasName ?? source}`,
                  priority,
                });
                const stop = () => cancelRun(sub, opts.user ?? opts.ownerId, 'The agent that asked stopped');
                o.signal?.addEventListener('abort', stop, { once: true });
                try {
                  await runEnded(sub, 15 * 60_000);
                  const snap = runSnapshot(sub, opts.ownerId);
                  const done = snap?.events.find((e) => e.type === 'run_done');
                  return done?.final ?? snap?.final ?? `${o.vars.character ?? 'The teammate'} gave no answer`;
                } finally {
                  o.signal?.removeEventListener('abort', stop);
                }
              },
              workspaces: {
                list: (character: string) => ws.listWorkspace(opts.ownerId, character),
                save: async (character: string, o: { id: string; name?: string; graphText: string; ttlDays?: number; create: boolean }) => {
                  let graph: CanvasGraph;
                  try {
                    graph = ws.graphFrom(o.graphText);
                  } catch (e) {
                    return { ok: false as const, problems: [(e as Error).message] };
                  }
                  // H37.2: a model name that doesn't exist made the workflow end after 0 s with no reason: check them all.
                  const providers = await import('../api/providers.js');
                  const modelProblems = ws.modelProblems(graph, await providers.usableModels(runUser()));
                  const r = ws.saveWorkspace(opts.ownerId, character, { id: o.id, name: o.name, graph, ttlDays: o.ttlDays, create: o.create, extraProblems: modelProblems });
                  return r;
                },
                remove: (character: string, cid: string) => ws.deleteWorkspace(opts.ownerId, character, cid),
                // Runs it like the robot would (same owner and token), waits for the answer up to timeoutSec.
                run: async (character: string, cid: string, question: string, o: { timeoutSec: number; signal?: AbortSignal; background?: boolean; timeLimitMin?: number }) => {
                  const clean = ws.checkId(character, cid);
                  const row = db.prepare('SELECT graph, name FROM canvases WHERE id = ? AND owner_id = ?').get(clean, opts.ownerId) as { graph: string; name: string } | undefined;
                  if (!row) return `There is no ${clean}`;
                  // H37.1: in the background it is a job of its own (an orb), a child of this run's job.
                  if (o.background) {
                    const j = await startJob({ id: clean, graph: row.graph, name: row.name }, { question, title: row.name, character, timeLimitMin: o.timeLimitMin });
                    return `Started "${row.name}" in the background as job ${j.jobId}. Check it with the jobs tool: {"op":"wait","id":"${j.jobId}"} (or "status").`;
                  }
                  const sub = startRun({
                    ownerId: opts.ownerId,
                    user: opts.user,
                    canvasId: clean,
                    graph: JSON.parse(row.graph) as CanvasGraph,
                    question,
                    vars: { ...(opts.vars ?? {}), character },
                    resolve: opts.resolve,
                    freeGpu: opts.freeGpu,
                    source: `Workflow: ${canvasName ?? source}`,
                    priority,
                  });
                  const stop = () => cancelRun(sub, opts.user ?? opts.ownerId, 'The workflow that started it stopped');
                  o.signal?.addEventListener('abort', stop, { once: true });
                  try {
                    const ended = await untilEnded(sub, o.timeoutSec > 0 ? Math.max(10, o.timeoutSec) : 0, o.signal);
                    if (!ended) return `${row.name} is still running (run ${sub}); its answer comes later in Activity`;
                    return runOutcome(sub, opts.ownerId, row.name);
                  } finally {
                    o.signal?.removeEventListener('abort', stop);
                  }
                },
              },
              browser: {
                run: async (steps: { op: string; arg: string }[], o: Parameters<NonNullable<NodeServices['browser']>['run']>[1]) => {
                  const { runBrowser } = await import('../services/browser.js');
                  return runBrowser(steps, { ...o, base: `http://127.0.0.1:${config.port}/` });
                },
              },
            }
          : {}),
        // Memory as MD files (H11): the owner's memory, for readMemory / writeMemory. The robot's own token may use it too.
        ...((!opts.user?.scope || opts.user.scope.robot) && {
          // A hidden (unlock mode) workflow reads and writes only the hidden memory, never the normal one.
          memoryFiles: {
            tree: (guest?: boolean) => memFiles.tree(opts.ownerId, sp(guest)).map((f) => ({ path: f.path, title: f.title })),
            read: (paths: string[], guest?: boolean) => memFiles.read(opts.ownerId, paths, sp(guest)),
            write: (path: string, text: string, o?: { mode?: 'replace' | 'append'; by?: string; guest?: boolean }) => void memFiles.write(opts.ownerId, path, text, { ...o, guest: sp(o?.guest) }),
            move: (from: string, to: string, by?: string, guest?: boolean) => memFiles.move(opts.ownerId, from, to, by, sp(guest)),
            remove: (path: string, guest?: boolean) => memFiles.remove(opts.ownerId, path, sp(guest)),
          },
          // runWorkflow (H12): start another canvas as a background job, for the owner / robot.
          runCanvas: async (o: { canvas: string; question: string; priority?: number; title?: string; character?: string; vars?: Record<string, string>; timeLimitMin?: number }) => {
            const runsApi = await import('../api/runs.js');
            const u = runUser();
            const row = runsApi.canvasFor(u, o.canvas) ?? runsApi.canvasesFor(u).find((r) => r.name === o.canvas);
            if (!row) throw new Error(`No canvas "${o.canvas}"`);
            return startJob(row, o);
          },
          // H37.1: the agent's jobs tool. Only this run's own job and the jobs it (and they) started.
          jobs: {
            own: () => ownJob(),
            list: async () => (await Promise.all((await reachable()).map(jobInfo))).filter((j): j is JobInfo => !!j),
            status: async (jid: string) => ((await reachable()).includes(jid) || jid === ownJob() ? jobInfo(jid) : undefined),
            wait: async (jid: string, maxWaitSec: number, signal?: AbortSignal) => {
              if (!(await reachable()).includes(jid)) return undefined;
              const jobs = await import('../services/robotJobs.js');
              const end = maxWaitSec > 0 ? Date.now() + maxWaitSec * 1000 : Infinity;
              for (;;) {
                const info = await jobInfo(jid);
                if (!info || !['running', 'queued', 'paused'].includes(info.status) || signal?.aborted || Date.now() >= end) return info;
                // A resumed job moves to a new run: read the row again each round.
                const runId = jobs.getJob(opts.ownerId, jid)?.run_id;
                const before = Date.now();
                if (runId) await untilEnded(runId, Math.max(1, Math.min(10, (end - Date.now()) / 1000)), signal);
                if (Date.now() - before < 1000) await new Promise((r) => setTimeout(r, 1000));
              }
            },
            pause: async (jid: string, children: boolean) => ((await reachable()).includes(jid) ? (await import('../services/robotJobs.js')).pauseJob(opts.ownerId, jid, children).length > 0 : false),
            resume: async (jid: string, children: boolean) => ((await reachable()).includes(jid) ? (await import('../services/robotJobs.js')).resumeJob(opts.ownerId, jid, children).length > 0 : false),
            cancel: async (jid: string, children: boolean) => ((await reachable()).includes(jid) ? (await import('../services/robotJobs.js')).cancelJob(opts.ownerId, jid, children).length > 0 : false),
          },
          // H37.8: the agent's models tool.
          models: {
            loaded: async () => {
              const mem = await import('../api/memory.js');
              return (await mem.loadedFor(runUser())).map((p) => ({ server: p.name, models: p.models.map((m) => ({ model: m.model, sizeBytes: m.sizeBytes, vramBytes: m.vramBytes })) }));
            },
            unload: async (model: string) => {
              const mem = await import('../api/memory.js');
              const r = await mem.unloadFor(runUser(), model && model !== 'all' ? { model } : {}, ownChain());
              return r ? { unloaded: r.unloaded, failed: r.failed } : { unloaded: [], failed: [{ model, error: 'No local AI server' }] };
            },
            freeComfy: async () => {
              const providers = await import('../api/providers.js');
              const rows = providers.usableRows(runUser()).filter((r) => r.enabled && r.kind === 'comfyui');
              if (!rows.length) return 'There is no ComfyUI here';
              const done: string[] = [];
              for (const r of rows) {
                try {
                  await providers.adapterFor(r).freeMemory?.();
                  done.push(r.name);
                } catch (e) {
                  done.push(`${r.name} failed: ${(e as Error).message}`);
                }
              }
              return `Freed the GPU memory of ${done.join(', ')}`;
            },
            list: async () => {
              const providers = await import('../api/providers.js');
              const { models, providers: rows } = await providers.usableModels(runUser());
              return models.map((m) => ({ providerId: m.providerId, model: m.model, local: !!rows.find((r) => r.id === m.providerId)?.local }));
            },
          },
        }),
        pause: { wait: (info, signal) => waitAtPause(run, info, emit, signal) },
        skills: skillsForRun(fileUser),
        // Voice blocks: the person who runs it (not viewers, not limited API tokens).
        ...(!opts.user?.scope && fileUser.role !== 'viewer' && { voice: voiceServicesFor(fileUser) }),
        logProblem: (message) => logError({ source: 'run', message, userId: opts.ownerId, runId: id }),
      },
    }, run.abort.signal, opts.vars ?? {}, opts.chat)
    .then((r) => {
      clearTimeout(limit);
      finish(run, r.status, r.final, r.cost);
    })
    .catch((err) => {
      clearTimeout(limit);
      emit({ type: 'error', error: (err as Error).message });
      emit({ type: 'run_done', status: 'error' });
      finish(run, 'error');
    });
  return id;
}

function finish(run: LiveRun, status: RunStatus, final?: string, cost?: number) {
  run.finished = true;
  run.status = status;
  run.held?.release();
  run.pauses.clear();
  run.blocks.clear();
  if (run.alone?.timer) clearTimeout(run.alone.timer);
  db.prepare("UPDATE runs SET status = ?, final = ?, cost = ?, finished_at = datetime('now'), events = ?, checkpoint = NULL WHERE id = ?").run(
    status,
    final ?? null,
    cost ?? null,
    JSON.stringify(run.events),
    run.id,
  );
  for (const l of run.listeners) l({ type: 'run_done', runId: run.id, seq: -1, ts: Date.now(), status } as RunEvent);
  run.listeners.clear();
  run.end();
  // Keep briefly so late subscribers still get the stream from memory.
  setTimeout(() => live.delete(run.id), 60_000).unref();
}

/** cancelWhenAlone: nobody follows the run now, so it is cancelled unless someone does within 30 seconds. */
function watchAlone(run: LiveRun) {
  const a = run.alone!;
  if (a.timer) clearTimeout(a.timer);
  a.timer = setTimeout(() => {
    // A run waiting at a Pause waits for a person, not a client: the clock starts again when it goes on.
    if (run.pauses.size) return;
    if (!run.finished && a.followers === 0) run.abort.abort(`Stopped: nobody followed the run for ${Math.round(runTiming.aloneMs / 1000)} seconds`);
  }, runTiming.aloneMs);
  a.timer.unref();
}

/**
 * A Pause block waits here until the run's owner (or an admin) answers, the block's time runs out, or the run is
 * stopped. While any Pause waits, the run is "paused": its time limit and cancelWhenAlone clock stand still.
 */
function waitAtPause(run: LiveRun, info: PauseInfo, emit: EngineDeps['emit'], signal?: AbortSignal): Promise<{ action: PauseAction; text?: string; comment?: string }> {
  return new Promise((resolve, reject) => {
    let timer: NodeJS.Timeout | undefined;
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      run.pauses.delete(info.nodeId);
      if (!run.pauses.size) {
        run.clock?.resume();
        if (!run.finished) db.prepare("UPDATE runs SET status = 'running' WHERE id = ? AND status = 'paused'").run(run.id);
        if (run.alone && run.alone.followers === 0 && !run.finished) watchAlone(run);
      }
    };
    const onAbort = () => {
      done();
      reject(new Error(signal ? cancelText(signal) : 'Cancelled'));
    };
    if (signal?.aborted) return onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });
    if (!run.pauses.size) {
      run.clock?.pause();
      db.prepare("UPDATE runs SET status = 'paused' WHERE id = ? AND status = 'running'").run(run.id);
    }
    run.pauses.set(info.nodeId, {
      info,
      answer: (r) => {
        done();
        emit({ type: 'resumed', nodeId: info.nodeId, nodeType: 'pause', action: r.action });
        resolve(r);
      },
    });
    emit({ type: 'paused', nodeId: info.nodeId, nodeType: 'pause', pause: info });
    if (info.timeoutAt) {
      timer = setTimeout(() => run.pauses.get(info.nodeId)?.answer({ action: info.onTimeout ?? 'continue', comment: 'Nobody answered in time' }), Math.max(0, info.timeoutAt - Date.now()));
      timer.unref();
    }
  });
}

/**
 * Answers a waiting Pause block: the run's owner, or a full admin, may (anyone else: false, a 404). Stop also
 * stops the run.
 */
export function resumeRun(runId: string, who: Pick<User, 'id' | 'role' | 'scope'>, body: ResumeRequest & { nodeId?: string }): boolean {
  const run = live.get(runId);
  if (!run || run.finished || (run.ownerId !== who.id && !isFullAdmin(who))) return false;
  const pause = body.nodeId ? run.pauses.get(body.nodeId) : run.pauses.values().next().value;
  if (!pause) return false;
  const action: PauseAction = body.action === 'reject' || body.action === 'stop' ? body.action : 'continue';
  pause.answer({
    action,
    ...(action === 'continue' && typeof body.text === 'string' && { text: body.text.slice(0, 1_000_000) }),
    ...(action === 'reject' && typeof body.comment === 'string' && { comment: body.comment.slice(0, 10_000) }),
  });
  if (action === 'stop') run.abort.abort('Stopped at a Pause');
  return true;
}

/** A full admin (not a limited token) may see and stop every run. */
export const isFullAdmin = (user: Pick<User, 'role' | 'scope'>) => user.role === 'admin' && !user.scope;

/** How many runs are going right now (night work waits until the GPU is quiet). */
export const liveRunCount = () => [...live.values()].filter((r) => !r.finished).length;

/**
 * Sends every past event, then live ones until the run ends. Returns an unsubscribe function.
 * Works for finished runs too (replay from the database). An admin may follow anyone's live run (Activity).
 */
export function subscribe(runId: string, ownerId: string, onEvent: Listener, onEnd: () => void, opts: { admin?: boolean } = {}): (() => void) | undefined {
  const run = live.get(runId);
  if (run && (run.ownerId === ownerId || (opts.admin && !run.hidden))) {
    run.events.forEach(onEvent);
    if (run.finished) {
      onEnd();
      return () => {};
    }
    const l: Listener = (ev) => {
      if (ev.seq === -1) return onEnd();
      onEvent(ev);
    };
    run.listeners.add(l);
    const a = run.alone;
    if (a) {
      a.followers++;
      if (a.timer) clearTimeout(a.timer);
      a.timer = undefined;
    }
    let gone = false;
    return () => {
      if (gone) return;
      gone = true;
      run.listeners.delete(l);
      if (a && --a.followers === 0 && !run.finished) watchAlone(run);
    };
  }
  const row = db.prepare('SELECT events FROM runs WHERE id = ? AND owner_id = ?').get(runId, ownerId) as { events: string | null } | undefined;
  if (!row) return;
  (JSON.parse(row.events ?? '[]') as RunEvent[]).forEach(onEvent);
  onEnd();
  return () => {};
}

/**
 * Stops a live run: its owner, or a full admin, may. The reason ("Stopped by Unload") is what the run's blocks
 * show instead of "Cancelled".
 */
export function cancelRun(runId: string, who: string | Pick<User, 'id' | 'role' | 'scope'>, reason?: string): boolean {
  const run = live.get(runId);
  const user = typeof who === 'string' ? { id: who, role: 'user' as const } : who;
  if (!run || run.finished || (run.ownerId !== user.id && !isFullAdmin(user))) return false;
  run.abort.abort(reason);
  return true;
}

/** Waits until a run is stored, at most ms; true when it ended. */
export async function runEnded(runId: string, ms: number): Promise<boolean> {
  const run = live.get(runId);
  if (!run || run.finished) return true;
  let t: NodeJS.Timeout | undefined;
  const ok = await Promise.race([run.ended.then(() => true), new Promise<boolean>((r) => (t = setTimeout(() => r(false), ms)))]);
  clearTimeout(t);
  return ok;
}

/** "llama3" and "llama3:latest" are the same model; "ollama.com/" prefixes are dropped. */
export const sameModel = (a: string, b: string) => {
  const norm = (m: string) => {
    const n = m.trim().replace(/^(?:https?:\/\/)?(?:www\.)?(?:ollama\.com|registry\.ollama\.ai)\//i, '').toLowerCase();
    return n.includes(':') ? n : `${n}:latest`;
  };
  return norm(a) === norm(b);
};

/** Live runs with a block using or waiting for a model on this provider (any model when none is given). */
export function liveRunsUsing(providerId: string, model?: string): { runId: string; ownerId: string; canvasName?: string; state: 'waiting' | 'running'; models: string[] }[] {
  const out: { runId: string; ownerId: string; canvasName?: string; state: 'waiting' | 'running'; models: string[] }[] = [];
  for (const run of live.values()) {
    if (run.finished) continue;
    const blocks = [...run.blocks.values()].filter((b) => b.providerId === providerId && (!model || (b.model && sameModel(b.model, model))));
    if (!blocks.length) continue;
    out.push({
      runId: run.id,
      ownerId: run.ownerId,
      canvasName: run.canvasName,
      state: blocks.some((b) => b.state === 'running') ? 'running' : 'waiting',
      models: [...new Set(blocks.map((b) => b.model!).filter(Boolean))],
    });
  }
  return out;
}

/** GET /api/activity/running: every live run (a full admin) or the user's own. */
export function activeRuns(user: Pick<User, 'id' | 'role' | 'scope'>): ActiveRun[] {
  const all = isFullAdmin(user);
  const names = new Map<string, string>();
  const nameOf = (id: string) => {
    if (!names.has(id)) names.set(id, (db.prepare('SELECT username FROM users WHERE id = ?').get(id) as { username: string } | undefined)?.username ?? id);
    return names.get(id)!;
  };
  return [...live.values()]
    .filter((r) => !r.finished && (all || r.ownerId === user.id) && (!r.hidden || (r.ownerId === user.id && isUnlocked(user))))
    .sort((a, b) => a.startedAt - b.startedAt)
    .map((r) => ({
      runId: r.id,
      canvasId: r.canvasId,
      canvasName: r.canvasName,
      source: r.source,
      owner: nameOf(r.ownerId),
      mine: r.ownerId === user.id,
      startedAt: r.startedAt,
      priority: r.priority,
      question: r.question.slice(0, 200),
      ...(r.pauses.size && { paused: [...r.pauses.values()].map((p) => p.info) }),
      blocks: [...r.blocks.values()].map((b): ActiveBlock => {
        const behind = b.state === 'waiting' && b.hostKey ? hostHolder(b.hostKey) : undefined;
        return {
          nodeId: b.nodeId,
          label: b.label,
          providerId: b.providerId,
          model: b.model,
          state: b.state,
          startedAt: b.startedAt,
          tokens: b.tokens + b.thinking,
          ...(behind && { waitingBehind: behind }),
        };
      }),
    }));
}

/**
 * At startup, before requests: runs still marked "running" belonged to the previous process and will never
 * finish. They become errors, with the reason stored in their events.
 */
export function closeStaleRuns(): number {
  const rows = db.prepare("SELECT id, events FROM runs WHERE status IN ('running', 'paused') AND checkpoint IS NULL").all() as { id: string; events: string | null }[];
  const now = Date.now();
  for (const r of rows) {
    let events: RunEvent[] = [];
    try {
      events = JSON.parse(r.events ?? '[]') as RunEvent[];
    } catch {}
    events.push({ type: 'error', runId: r.id, seq: events.length, ts: now, error: 'Stopped by a restart' } as RunEvent);
    events.push({ type: 'run_done', runId: r.id, seq: events.length, ts: now, status: 'error' } as RunEvent);
    db.prepare("UPDATE runs SET status = 'error', finished_at = datetime('now'), events = ? WHERE id = ?").run(JSON.stringify(events), r.id);
  }
  return rows.length;
}

/** Runs a restart stopped that can go on (their checkpoint), oldest first. */
export function stoppedRuns(): { id: string; ownerId: string; startedAt: string; cp: StoredCheckpoint }[] {
  const rows = db.prepare("SELECT id, owner_id, started_at, checkpoint FROM runs WHERE status IN ('running', 'paused') AND checkpoint IS NOT NULL ORDER BY started_at").all() as {
    id: string;
    owner_id: string;
    started_at: string;
    checkpoint: string;
  }[];
  const out: { id: string; ownerId: string; startedAt: string; cp: StoredCheckpoint }[] = [];
  for (const r of rows) {
    try {
      out.push({ id: r.id, ownerId: r.owner_id, startedAt: r.started_at, cp: JSON.parse(r.checkpoint) as StoredCheckpoint });
    } catch {
      giveUp(r.id, 'Stopped by a restart');
    }
  }
  return out;
}

/** Closes a stopped run that can't go on, the way closeStaleRuns does. */
export function giveUp(runId: string, why: string) {
  const row = db.prepare('SELECT events, checkpoint FROM runs WHERE id = ?').get(runId) as { events: string | null; checkpoint: string | null } | undefined;
  if (!row) return;
  let events: RunEvent[] = [];
  try {
    events = (JSON.parse(row.checkpoint ?? 'null') as StoredCheckpoint | null)?.events ?? (JSON.parse(row.events ?? '[]') as RunEvent[]);
  } catch {}
  const now = Date.now();
  events.push({ type: 'error', runId, seq: events.length, ts: now, error: why } as RunEvent);
  events.push({ type: 'run_done', runId, seq: events.length, ts: now, status: 'error' } as RunEvent);
  db.prepare("UPDATE runs SET status = 'error', finished_at = datetime('now'), events = ?, checkpoint = NULL WHERE id = ?").run(JSON.stringify(events), runId);
}

/** A run as it is now: live (its events so far) or stored. Undefined when it isn't this owner's. */
export function runSnapshot(runId: string, ownerId: string): { status: string; events: RunEvent[]; final?: string; startedAt: number } | undefined {
  const r = live.get(runId);
  if (r && r.ownerId === ownerId) return { status: r.finished ? (r.status ?? 'done') : 'running', events: r.events, startedAt: r.startedAt };
  const row = db.prepare('SELECT status, final, events, started_at FROM runs WHERE id = ? AND owner_id = ?').get(runId, ownerId) as
    | { status: string; final: string | null; events: string | null; started_at: string }
    | undefined;
  if (!row) return undefined;
  return { status: row.status, events: JSON.parse(row.events ?? '[]') as RunEvent[], ...(row.final !== null && { final: row.final }), startedAt: Date.parse(`${row.started_at.replace(' ', 'T')}Z`) };
}

/**
 * H37.2: what a finished run gave, as text an agent can act on: its answer, else every block that failed (its label,
 * id and error), not just "finished without an answer".
 */
export function runOutcome(runId: string, ownerId: string, name: string): string {
  const snap = runSnapshot(runId, ownerId);
  const events = snap?.events ?? [];
  const done = events.find((e) => e.type === 'run_done');
  const final = done?.final ?? snap?.final;
  const graph = events.find((e) => e.type === 'run_start')?.graph as CanvasGraph | undefined;
  const errors = events.filter((e) => e.type === 'error' && e.error !== 'All inputs failed');
  const lines = errors.slice(0, 8).map((e) => {
    const n = e.nodeId ? graph?.nodes.find((x) => x.id === e.nodeId) : undefined;
    return `- ${n ? `"${n.label || n.type}" (${n.id}, ${n.type}${e.model ? `, ${e.model}` : ''})` : 'the run'}: ${e.error}`;
  });
  if (final && !lines.length) return `${name} answered:\n${final}`;
  if (final) return `${name} answered, but these blocks failed:\n${lines.join('\n')}\n\nThe answer:\n${final}`;
  const status = done?.status ?? snap?.status ?? 'unknown';
  return `${name} gave no answer (${status}).${lines.length ? `\nWhat failed:\n${lines.join('\n')}` : '\nNo block failed: is the last block wired into an Output block?'}`;
}

/** H37.5: pauses a live run softly (its running block finishes; nothing new starts). False when it isn't the owner's. */
export function holdRun(runId: string, ownerId: string): boolean {
  const run = live.get(runId);
  if (!run || run.finished || run.ownerId !== ownerId) return false;
  if (run.held) return true;
  let wakeUp!: () => void;
  const wake = new Promise<void>((r) => (wakeUp = r));
  run.held = {
    since: Date.now(),
    wake,
    release: () => {
      run.held = undefined;
      wakeUp();
    },
  };
  run.clock?.pause();
  db.prepare("UPDATE runs SET status = 'paused' WHERE id = ? AND status = 'running'").run(runId);
  run.emit?.({ type: 'node_progress', note: 'Paused by the owner' });
  return true;
}

/** H37.5: goes on with a run paused by holdRun. */
export function releaseRun(runId: string, ownerId: string): boolean {
  const run = live.get(runId);
  if (!run || run.finished || run.ownerId !== ownerId || !run.held) return false;
  run.held.release();
  run.clock?.resume();
  if (!run.pauses.size) db.prepare("UPDATE runs SET status = 'running' WHERE id = ? AND status = 'paused'").run(runId);
  run.emit?.({ type: 'node_progress', note: 'Going on' });
  return true;
}

/** Is this live run paused by the owner (H37.5)? */
export const runHeld = (runId: string) => !!live.get(runId)?.held;

/** What a live run waits for: the owner (a Pause block or a question) or the GPU (H37.8). */
export function runWaiting(runId: string): 'gpu' | 'owner' | undefined {
  const run = live.get(runId);
  if (!run || run.finished) return undefined;
  return run.waiting ?? (run.pauses.size ? 'owner' : undefined);
}

/** Live runs that are busy, not paused by the owner or waiting for an answer (night work waits only for these). */
export const busyRunCount = () => [...live.values()].filter((r) => !r.finished && !r.held && !r.waiting && !r.pauses.size).length;
