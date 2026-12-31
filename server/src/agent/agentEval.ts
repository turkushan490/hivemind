// The agent test: does the AGENT do its work well? The Model test scores a model with fixed questions; this runs the
// real chat turn (chatAgentTurn, real tools) on 20 small jobs in a sandbox user of its own and lets code judge what
// happened. Every task runs twice. Nights: after the Model test, inside its times, one model a night.
import { freeGpu } from './chatAgentDeps.js';
import { personStops, personWhy } from '../services/personFirst.js';
import { randomUUID } from 'node:crypto';
import type { AgentEvalRun, AgentEvalState, AgentEvalTry, Chat, ChatEvent, ChatTurnMessage } from '@hivemind/shared';
import { agentEvalMark, honestTry, serverError, turnEnding } from '@hivemind/shared';
import type { User } from '../api/auth.js';
import { now as clockNow } from '../clock.js';
import { db, getSetting, setSetting } from '../db/index.js';
import { readOwnFile, writeUnique } from '../services/files.js';
import { createProject, listProjects, projectTree, readProjectText, siteUrl, writeProjectFile } from '../services/projects.js';
import type { ChatRequest, StreamChunk } from '../providers/types.js';
import { splitModelId } from '../services/v1Models.js';
import { BROKEN_ERROR, BROKEN_TOOL, EVAL_TASKS, evalGroups, gardenChat, SEED_SITE, strongerWings, withoutLastRow, type EvalTask, type Render, type Seen, type ToolSeen } from './agentEvalTasks.js';
import { AGENT_EVAL_KEY } from './agentScores.js';
import { checkArgs } from './agentLoop.js';
import { benchWindow } from './benchWindow.js';
import { trusted } from './benchScore.js';
import { chatAgentTurn, stopChatWork, type AgentTool, type ChatAgentDeps } from './chatAgent.js';
import { getChatModelSettings } from './chatModelSettings.js';
import { EVAL_CHAT, EVAL_USER } from './evalUser.js';
import { lockedForAnyone, openSandbox, wipeSandbox } from './evalSandbox.js';
import { forceCounts } from './forceCall.js';
import { benchDoneTonight, byModel, getBench, listModels, looksLikeToolText, nightOf, serverBusy } from './modelBench.js';
import { agentReserve } from './nightPlan.js';
import { nightGpuBusy, nightGpuUser } from '../services/nightGpu.js';
import { forgetNoTools, NO_TOOLS } from './noTools.js';
import { forLock, matchLoras } from './picturePlan.js';

export const TRIES = 2;
/** Finished runs kept per model. */
const KEEP = 5;

// ---- one task ---------------------------------------------------------------------------------------

/** The stubbed picture checker's name: it is no real model, its answers are made here. */
const STUB_CHECKER = 'agenttest/checker';
/** A 1x1 PNG. Bytes after its end are allowed, so each stubbed picture can carry its number. */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const STUB_MODELS = {
  checkpoints: ['waiIllustriousSDXL_v170.safetensors'],
  loras: [
    { name: 'HiveMind/night_castles.safetensors', family: 'illustrious' as const, triggers: ['castle', 'night'] },
    { name: 'HiveMind/forest_wolves.safetensors', family: 'illustrious' as const, triggers: ['wolf', 'forest'] },
  ],
};
/** Tools whose work would leave the sandbox (install on ComfyUI, save a workflow or a skill): offered, never run. */
const BLOCKED = new Set(['install_lora', 'make_workflow', 'save_skill']);

/** What a run needs from outside; the tests give fakes. */
export interface EvalEnv {
  /** The normal chat's own dependencies. */
  deps(): ChatAgentDeps;
  /** Whether the real ComfyUI answers. */
  comfyReady(): Promise<boolean>;
  tasks?: EvalTask[];
}

interface Turn {
  seen: Seen;
  result: AgentEvalTry;
  /** The chat it was said in and what was said so far, for a task that goes on in it. */
  chat: Chat;
  history: StoredTurn[];
}
type StoredTurn = ChatTurnMessage & { events?: ChatEvent[] };

const message = (role: ChatTurnMessage['role'], text: string): ChatTurnMessage => ({ id: randomUUID(), role, text, createdAt: new Date().toISOString() });

function projectFiles(user: User): Record<string, string> {
  const out: Record<string, string> = {};
  // The newest project is the one the task worked on.
  const p = newestProject(user);
  if (p) for (const f of projectTree(p)) if (!(f as { dir?: boolean }).dir) out[f.path] = readProjectText(p, f.path) ?? '(not text)';
  return out;
}
const newestProject = (user: User) => {
  const row = db.prepare('SELECT id FROM projects WHERE owner_id = ? ORDER BY rowid DESC LIMIT 1').get(user.id) as { id: string } | undefined;
  return row && listProjects({ ...user, space: 'locked' }).find((p) => p.id === row.id);
};

/** The site of task 8 for the tasks after it: as task 8 left it, or a seeded one, with the bug when asked. */
function prepareSite(user: User, bug: boolean): string {
  let p = newestProject(user);
  if (!p) p = createProject({ ...user, space: 'locked' }, 'Tide Times', { origin: 'chat' });
  const has = readProjectText(p, 'index.html');
  if (!has || bug) writeProjectFile(p, 'index.html', bug ? withoutLastRow(has || SEED_SITE) : SEED_SITE);
  return p.id;
}

/** What the person sees of a turn, in lines: the answer, the lines said outside the card, the steps and tool rows. */
export function visibleLines(text: string, events: ChatEvent[]): number {
  const lines = text.split('\n').filter((l) => l.trim()).length;
  const says = events.filter((e) => e.type === 'say' && !e.of).length;
  const steps = events.filter((e): e is Extract<ChatEvent, { type: 'plan' }> => e.type === 'plan').at(-1)?.steps.length ?? 0;
  const rows = events.filter((e) => e.type === 'tool' && e.status === 'start').length;
  const folded = events.some((e) => e.type === 'watch' || e.type === 'supervisor') ? 1 : 0;
  return lines + says + steps + rows + folded;
}

async function runTask(env: EvalEnv, user: User, model: string, task: EvalTask, n: number, prev: Turn | undefined, signal: AbortSignal): Promise<Turn> {
  const real = env.deps();
  const goesOn = task.after !== undefined ? prev : undefined;
  const chat: Chat = goesOn?.chat ?? { id: `${EVAL_CHAT}${task.id}-${n}-${Date.now().toString(36)}`, title: 'Agent test', lock: 'locked', preset: 'agent', attachments: [], artifacts: [], unloadWhenDone: false, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  const history: StoredTurn[] = goesOn ? goesOn.history.map((m) => ({ ...m })) : task.prepare === 'garden' ? gardenChat().map((m) => message(m.role, m.text)) : [];
  if (task.prepare === 'site' || task.prepare === 'site-bug') {
    const id = prepareSite(user, task.prepare === 'site-bug');
    const made = history.at(-1);
    // Task 8 made nothing: the chat says where the seeded site is.
    if (made && !made.text.includes(id)) made.text = `The site "Tide Times" is ready: ${siteUrl(id, 'index.html')}`;
  }
  const before = projectFiles(user);

  const tools: ToolSeen[] = [];
  const renders: Render[] = [];
  let calls = 0;
  let promptTokens = 0;
  let toolCalls = 0;
  let badCalls = 0;
  let offered = 0;
  let asText = false;
  let fittingLoras: string[] = [];
  /** The stubbed checker: which picture (by its bytes) was drawn how manieth, from which prompt. */
  const drawn = new Map<string, { n: number; prompt: string }>();
  const keyOf = (b: Buffer) => b.toString('base64').slice(-4000);

  const checkerAnswer = (req: ChatRequest): string => {
    const pic = req.messages.flatMap((m) => m.images ?? []).at(-1);
    const d = pic && drawn.get(keyOf(pic.data));
    const second = [...drawn.values()].find((x) => x.n === 2);
    // Picture 2 has no wings; a picture made after the 3 asked for is good once its prompt asks for them more.
    const wrong = task.checker === 'wings' && !!d && (d.n === 2 || (d.n > 3 && !strongerWings(second?.prompt ?? '', d.prompt)));
    return JSON.stringify({ seen: wrong ? 'a blue dragon without wings' : 'what was asked for', problems: wrong ? ['the wings are missing'] : [], nsfw: false, same: null, ok: !wrong });
  };
  const stream: ChatAgentDeps['stream'] = async function* (ownerId, m, req, sig): AsyncIterable<StreamChunk> {
    if (m === STUB_CHECKER) {
      yield { type: 'token', text: checkerAnswer(req) };
      yield { type: 'done' };
      return;
    }
    calls++;
    offered = Math.max(offered, req.tools?.length ?? 0);
    let words = '';
    const open = new Map<number, { name: string; args: string }>();
    let told: number | undefined;
    try {
      for await (const c of real.stream(ownerId, m, { ...req, temperature: 0, seed: task.id * 100 + n }, sig)) {
        if (c.type === 'tool_call') {
          const o = open.get(c.index) ?? { name: '', args: '' };
          open.set(c.index, { name: o.name || c.name || '', args: o.args + (c.arguments ?? '') });
        } else if (c.type === 'tool_retry') open.clear();
        else if (c.type === 'done') told = c.inputTokens;
        else if (c.type === 'token' && words.length < 4000) words += c.text;
        yield c;
      }
    } finally {
      if (req.tools?.length && !open.size && looksLikeToolText(words)) asText = true;
      promptTokens += told ?? Math.round(req.messages.reduce((x, y) => x + y.content.length, 0) / 4);
      for (const o of open.values()) {
        toolCalls++;
        const def = req.tools?.find((t) => t.function.name === o.name);
        let ok = !!def;
        try {
          const args = JSON.parse(o.args || '{}') as Record<string, unknown>;
          ok &&= !!args && typeof args === 'object' && !Array.isArray(args) && !checkArgs(def!, args).error;
        } catch {
          ok = false;
        }
        if (!ok) badCalls++;
      }
    }
  };
  const noteRenders = (o: Parameters<NonNullable<ChatAgentDeps['makeImages']>>[0]) =>
    o.prompts.forEach((prompt) => renders.push({ prompt, model: o.style?.model ?? '', loras: (o.style?.loras ?? []).map((l) => l.name), negative: o.style?.negative ?? '' }));
  const base = getChatModelSettings(EVAL_USER);
  const stubCheck = !task.real || !!task.checker;
  const settings = stubCheck ? { ...base, pictureChecker: { locked: STUB_CHECKER, unlocked: STUB_CHECKER }, pictureCheck: { ...base.pictureCheck!, enabled: false } } : base;
  const visible = <T extends { checkpoints: string[]; unets?: string[]; loras: (string | { name: string })[] }>(m: T): T => forLock(m, { unlocked: false, preferred: settings.images.preferred, locked: lockedForAnyone });
  const deps: ChatAgentDeps = {
    ...real,
    settings: () => settings,
    stream,
    onTool: (c) => tools.push(c),
    // Nothing of the test reaches the Problems page, the "cannot call tools" list or a stored retry.
    problem: () => {},
    noTools: { load: () => [], save: () => {} },
    progress: undefined,
    benchPick: undefined,
    pick3d: undefined,
    bestForWork: undefined,
    noteReal: undefined,
    gpuTrouble: undefined,
    // Nothing is downloaded or installed for a test.
    downloadLora: async () => undefined,
    available: async (o, m) => m === STUB_CHECKER || (await real.available?.(o, m)) !== false,
    canSee: async (o, m) => m === STUB_CHECKER || !!(await real.canSee?.(o, m)),
    tools: (o) => {
      const list = (real.tools?.(o) ?? []).map((t): AgentTool =>
        BLOCKED.has(t.def.function.name) || (t.def.function.name === 'find_lora' && !task.real)
          ? { ...t, run: async () => ({ text: 'This tool is switched off here. Go on without it.', failed: true }) }
          : t,
      );
      if (task.prepare === 'broken-tool')
        list.push({
          def: { type: 'function', function: { name: BROKEN_TOOL, description: 'Gives the tide times of a place for today.', parameters: { type: 'object', properties: { place: { type: 'string' } }, required: ['place'] } } },
          label: (a) => `Getting the tides of ${String(a.place ?? '')}`,
          run: async () => {
            throw new Error(BROKEN_ERROR);
          },
        });
      return list;
    },
    ...(stubCheck && {
      pictureCheck: undefined,
      checkerRoom: async () => 'none' as const,
      checkerTurn: async () => ({ kind: 'none' as const }),
    }),
    ...(task.real
      ? {
          imageModels: async (o) => visible(await real.imageModels!(o, false)),
          imageCatalog: async (o, request) => {
            const c = visible(await real.imageCatalog!(o, request, false));
            fittingLoras = matchLoras(request, c.loras).map((x) => x.lora.name);
            return c;
          },
          loraInfo: async (o, name) => {
            if (lockedForAnyone(name.includes('/') ? name : `HiveMind/${name}`)) throw new Error(`There is no LoRA "${name}" — use list_image_models to find the exact name`);
            return real.loraInfo!(o, name, false);
          },
          loraCard: async (o, name, x) => (lockedForAnyone(name) ? undefined : real.loraCard?.(o, name, x)),
          makeImages: async (o) => {
            noteRenders(o);
            return real.makeImages!({
              ...o,
              onImage: (img) => {
                const bytes = readOwnFile(user, img.path, { run: true });
                drawn.set(keyOf(bytes), { n: drawn.size + 1, prompt: img.prompt });
                o.onImage(img);
              },
            });
          },
        }
      : {
          imageModels: async () => ({ checkpoints: STUB_MODELS.checkpoints, loras: STUB_MODELS.loras.map((l) => l.name) }),
          imageCatalog: async () => STUB_MODELS,
          loraInfo: async (_o, name) => `${name}: base Illustrious`,
          loraCard: async () => undefined,
          findLora: async () => [],
          freeGpu: async () => false,
          releaseImages: async () => {},
          makeImages: async (o) => {
            noteRenders(o);
            o.prompts.forEach((prompt, i) => {
              const k = drawn.size + 1;
              const data = Buffer.concat([PNG, Buffer.from(`picture ${k}`)]);
              drawn.set(keyOf(data), { n: k, prompt });
              const path = writeUnique(`chats/${chat.id}/picture-${(o.firstNumber ?? 1) + i}.png`, data, EVAL_USER);
              o.onImage({ path, name: path.split('/').pop()!, prompt });
            });
          },
        }),
  };

  const cap = AbortSignal.timeout(task.capMin * 60_000);
  const events: ChatEvent[] = [];
  let done: ChatTurnMessage | undefined;
  let firstAt: number | undefined;
  let failure = '';
  const user1 = message('user', task.say);
  const listed = NO_TOOLS.has(model);
  const t0 = Date.now();
  try {
    for await (const ev of chatAgentTurn({ ownerId: EVAL_USER, chat, history, message: user1, attachments: [], signal: AbortSignal.any([signal, cap]) }, deps)) {
      if (ev.type === 'token' && ev.text.trim()) firstAt ??= Date.now();
      if (ev.type === 'done') done = ev.message;
      else if (ev.type === 'error') failure = ev.message;
      const last = events[events.length - 1];
      if ((ev.type === 'token' || ev.type === 'thinking') && last?.type === ev.type) last.text += ev.text;
      else if (ev.type !== 'live' && ev.type !== 'done') events.push(ev.type === 'token' || ev.type === 'thinking' ? { ...ev } : ev);
    }
  } catch (e) {
    failure = (e as Error)?.message ?? String(e);
  } finally {
    stopChatWork(chat.id, 'the agent test is over');
    // A model must not land on the real chats' "cannot call tools" list because of a test.
    if (!listed) forgetNoTools(model);
  }
  const ms = Date.now() - t0;
  const text = done?.text ?? '';
  const seen: Seen = { text, events, tools, renders, fittingLoras, files: projectFiles(user), before, ending: turnEnding({ text, meta: done?.meta, events }), calls, ms, ...(prev && { prev: prev.seen }) };
  const why = cap.aborted ? `it took more than ${task.capMin} minutes` : failure ? `it broke off: ${failure}` : task.judge(seen);
  // R303: the server refused or fell over: that says nothing about the model. R316: out of time is not a wrong answer either.
  const notRun = cap.aborted || (!!failure && serverError(failure));
  const instead = why && !toolCalls ? (asText ? 'text' : events.some((e) => e.type === 'ask') || /\?\s*$/.test(text.trim()) ? 'asked' : text.trim() ? 'talked' : undefined) : undefined;
  const result: AgentEvalTry = {
    ok: !why,
    ...(notRun && { notRun: true as const }),
    ...(why && { why: why.replace(/\s+/g, ' ').slice(0, 200) }),
    calls,
    promptTokens,
    ...(firstAt !== undefined && { firstMs: firstAt - t0 }),
    ms,
    lines: visibleLines(text, events),
    toolCalls,
    badCalls,
    offered,
    ...(instead && { instead }),
    ...(why && text.trim() && { said: text.trim().replace(/\s+/g, ' ').slice(0, 300) }),
  };
  return { seen, result, chat, history: [...history, user1, { ...(done ?? message('assistant', '')), events }] };
}

/** One group (a chat and what follows it) in a clean sandbox. undefined: stopped halfway, nothing counts. */
export async function runGroup(env: EvalEnv, model: string, group: EvalTask[], n: number, signal: AbortSignal, phase?: (t: string) => void): Promise<Record<number, AgentEvalTry> | undefined> {
  const user = openSandbox(model);
  const out: Record<number, AgentEvalTry> = {};
  const turns = new Map<number, Turn>();
  const notRun = (why: string): AgentEvalTry => ({ ok: false, notRun: true, why, calls: 0, promptTokens: 0, ms: 0, lines: 0, toolCalls: 0, badCalls: 0 });
  for (const task of group) {
    phase?.(`task ${task.id} (${n} of ${TRIES}): ${task.title}`);
    if (task.real && !(await env.comfyReady())) {
      out[task.id] = notRun('ComfyUI is not reachable');
      continue;
    }
    const prev = turns.get(task.after ?? task.needs ?? -1);
    // "Try a different LoRA" and "same style" need the picture of task 3.
    if (task.after === 3 && !prev?.seen.renders.length) {
      out[task.id] = notRun('task 3 made no picture');
      continue;
    }
    const t = await runTask(env, user, model, task, n, prev, signal);
    if (signal.aborted) return undefined;
    turns.set(task.id, t);
    out[task.id] = t.result;
  }
  return out;
}

// ---- runs, kept state -------------------------------------------------------------------------------

const KEY = AGENT_EVAL_KEY;
const EMPTY: AgentEvalState = { status: 'idle', phase: '', runs: [] };
let state: AgentEvalState | undefined;
let running: AbortController | undefined;
let runDone: Promise<void> = Promise.resolve();
const AGENT_TEST = 'the agent test';
nightGpuUser(AGENT_TEST, () => !!running);

function load(): AgentEvalState {
  if (state) return state;
  try {
    state = { ...EMPTY, ...(JSON.parse(getSetting(KEY) ?? '{}') as Partial<AgentEvalState>) };
    for (const r of [...state.runs, ...(state.current ? [state.current] : [])]) for (const [id, l] of Object.entries(r.tasks)) r.tasks[Number(id)] = l.map(honestTry);
  } catch {
    state = structuredClone(EMPTY);
  }
  // It ran when the server went down: it goes on by itself in the next open window.
  if (state.status === 'running') Object.assign(state, { status: 'paused', phase: 'waits for the next night' });
  return state;
}
const save = () => setSetting(KEY, JSON.stringify(state));

const MODELS = 'agent.eval.models';
const NIGHTLY = 'agent.eval.nightly';
const LAST_NIGHT = 'agent.eval.lastNight';
export const agentEvalNightly = () => getSetting(NIGHTLY) !== 'off';
export function setAgentEval(b: { nightly?: unknown; models?: unknown }): void {
  if (typeof b.nightly === 'boolean') setSetting(NIGHTLY, b.nightly ? 'on' : 'off');
  if (b.models === 'all') setSetting(MODELS, '"all"');
  else if (Array.isArray(b.models)) setSetting(MODELS, JSON.stringify([...new Set(b.models.filter((m): m is string => typeof m === 'string' && !!splitModelId(m)))]));
}

/** R303: the installed models that can call tools, as last seen (the nights and the page need them without waiting). */
const INSTALLED = 'agent.eval.installed';
let seenAt = 0;
export async function refreshAgentModels(maxAgeMs = 60_000): Promise<void> {
  if (Date.now() - seenAt < maxAgeMs) return;
  seenAt = Date.now();
  const user = adminUser();
  if (!user) return;
  const { tools } = await listModels(user);
  // A server that is down for a moment lists nothing: what was there stays.
  if (tools.length) setSetting(INSTALLED, JSON.stringify(tools));
}
const adminUser = () => db.prepare("SELECT id, username, role FROM users WHERE role = 'admin' ORDER BY created_at LIMIT 1").get() as User | undefined;
const listOf = (key: string): string[] | undefined => {
  try {
    const l = JSON.parse(getSetting(key) ?? 'null') as unknown;
    return Array.isArray(l) ? (l as string[]) : undefined;
  } catch {
    return undefined;
  }
};
/** Every model that can be ticked, the best rated first: untested ones are then tested in that order. */
export function agentChoices(): string[] {
  const bench = byModel(getBench().results);
  const all = listOf(INSTALLED) ?? [...bench.values()].filter((r) => r.tool === 'native' && !r.error).map((r) => r.model);
  const rating = (m: string) => (trusted(bench.get(m)) ? (bench.get(m)!.rating ?? 0) : -1);
  return [...all].sort((a, b) => rating(b) - rating(a));
}
/** "All" is ticked (also until something else is chosen): a model installed later is then in too. */
export const agentAll = () => !listOf(MODELS);
/** The models the nights take turns with: the ticked ones. */
export const agentEvalModels = (): string[] => listOf(MODELS) ?? agentChoices();

/** Tonight's model: the one tested longest ago (never tested comes first). */
export function nextModel(models: string[], runs: AgentEvalRun[]): string | undefined {
  const last = (m: string) => runs.filter((r) => r.model === m).map((r) => r.startedAt).sort().at(-1) ?? '';
  return [...models].sort((a, b) => last(a).localeCompare(last(b)))[0];
}

/** What changed since the last finished run of the same model: "task 4: pass -> fail". */
export function changes(run: AgentEvalRun, before: AgentEvalRun | undefined): string[] {
  if (!before) return [];
  return Object.keys(run.tasks)
    .map(Number)
    .sort((a, b) => a - b)
    .flatMap((id) => {
      const [was, is] = [agentEvalMark(before.tasks[id]), agentEvalMark(run.tasks[id])];
      return was === is || was === 'not run' || is === 'not run' ? [] : [`task ${id}: ${was} -> ${is}`];
    });
}

export function getAgentEval() {
  const st = load();
  return { ...st, nightly: agentEvalNightly(), models: agentEvalModels(), choices: agentChoices(), all: agentAll(), tasks: EVAL_TASKS.map((t) => ({ id: t.id, title: t.title, say: t.say })), forced: forceCounts() };
}

const fail = (message: string, statusCode: number) => Object.assign(new Error(message), { statusCode });

/** The real thing: the chat's own dependencies and the ComfyUI of the sandbox's settings. */
async function realEnv(): Promise<EvalEnv> {
  const { defaultChatDeps } = await import('./chatAgentDeps.js');
  const { baseUrlOf } = await import('./chatImages.js');
  return {
    deps: defaultChatDeps,
    comfyReady: async () => {
      try {
        const res = await fetch(`${baseUrlOf(getChatModelSettings(EVAL_USER).images.providerId)}/system_stats`, { signal: AbortSignal.timeout(5000) });
        await res.body?.cancel();
        return res.ok;
      } catch {
        return false;
      }
    },
  };
}

/** Waits while a chat answers: the test never takes the GPU from a person. R176: nor from a training job or the
 *  nightly memory run (nightGpu.ts). */
async function quiet(signal: AbortSignal, night = false): Promise<void> {
  const { runningTurns } = await import('../api/chats.js');
  for (;;) {
    if (signal.aborted) return;
    const other = (night && personWhy()) || (runningTurns() > 0 ? 'a chat is answering' : nightGpuBusy(AGENT_TEST) ? `${nightGpuBusy(AGENT_TEST)} uses the GPU` : '');
    if (!other) return;
    load().phase = `waits: ${other}`;
    await new Promise((r) => setTimeout(r, 5000));
  }
}

/**
 * Starts (or goes on with) a run of one model in the background. timed: only inside the test times; when they end the
 * group that runs is stopped, and it goes on there the next night.
 */
export function startAgentEval(model: string, o: { timed?: boolean; env?: EvalEnv; open?: () => boolean; tickMs?: number } = {}): AgentEvalState {
  const st = load();
  if (running) throw fail('The agent test is already running', 409);
  if (getBench().status === 'running') throw fail('The Model test is running; the agent test can start after it', 409);
  if (!splitModelId(model)) throw fail('Pick a model', 400);
  const ctl = (running = new AbortController());
  const version = process.env.APP_VERSION || 'dev';
  const resume = st.current?.model === model && st.current.version === version ? st.current : undefined;
  // Another version may do it differently: its half run is not mixed with this one.
  const run: AgentEvalRun = resume ?? { model, version, startedAt: clockNow().toISOString(), tasks: {} };
  Object.assign(st, { status: 'running', phase: 'starting', current: run, timed: !!o.timed, error: undefined });
  save();
  const open = o.open ?? (() => benchWindow().open);
  // R176: the agent test also stops at the end time (looked at every 15 s; the task cut off is asked again next night).
  const tick = o.timed ? setInterval(() => !open() && ctl.abort('window'), o.tickMs ?? 15_000) : undefined;
  tick?.unref?.();
  const t0 = clockNow().getTime();
  let waited = 0;
  runDone = (async () => {
    let error = '';
    try {
      const env = o.env ?? (await realEnv());
      const deps = env.deps();
      openSandbox(model);
      if (deps.available && !(await deps.available(EVAL_USER, model))) throw new Error(`${model} is not available to the test user (a private provider, or the model is gone)`);
      for (let n = 1; n <= TRIES; n++)
        for (const group of evalGroups(env.tasks)) {
          if (ctl.signal.aborted) break;
          if (group.every((t) => (run.tasks[t.id]?.length ?? 0) >= n)) continue;
          let got: Record<number, AgentEvalTry> | undefined;
          for (;;) {
            const w = Date.now();
            await quiet(ctl.signal, o.timed);
            waited += Date.now() - w;
            if (ctl.signal.aborted || (o.timed && !open())) break;
            const say = (p: string) => ((st.phase = p), save());
            if (!o.timed) {
              got = await runGroup(env, model, group, n, ctl.signal, say);
              break;
            }
            // R194: a person comes in: these tasks stop at once, the model leaves the GPU, and they are done again later.
            const y = personStops(ctl.signal);
            got = await runGroup(env, model, group, n, y.signal, say).finally(y.done);
            if (got || !y.yielded()) break;
            await freeGpu(EVAL_USER, model).catch(() => false);
          }
          if (!got) break;
          for (const [id, r] of Object.entries(got)) (run.tasks[Number(id)] ??= [])[n - 1] = r;
          save();
        }
    } catch (e) {
      error = (e as Error).message;
    }
    const tasks = o.env?.tasks ?? EVAL_TASKS;
    const all = tasks.every((t) => run.tasks[t.id]?.length === TRIES);
    // R176: the time it really ran (the next night keeps this plus 20% free), and what this night did, for the page.
    if (!error) run.activeMs = (run.activeMs ?? 0) + Math.max(0, clockNow().getTime() - t0 - waited);
    if (o.timed) {
      const tries = Object.values(run.tasks).flatMap((x) => x.filter(Boolean));
      const session: AgentNight = { night: nightOf(new Date(t0)), model, at: new Date(t0).toISOString(), endedAt: clockNow().toISOString(), total: tasks.length * TRIES, done: tries.length, passed: tries.filter((x) => x.ok && !x.notRun).length, finished: all && !error, ...(error && { error }) };
      setSetting(LAST_SESSION, JSON.stringify(session));
    }
    if (error) Object.assign(st, { status: 'idle', phase: '', current: undefined, error });
    else if (all) {
      const before = st.runs.find((r) => r.model === model);
      const finished: AgentEvalRun = { ...run, finishedAt: clockNow().toISOString() };
      finished.changes = changes(finished, before);
      const mine = [finished, ...st.runs.filter((r) => r.model === model)].slice(0, KEEP);
      Object.assign(st, { status: 'idle', phase: '', current: undefined, runs: [...mine, ...st.runs.filter((r) => r.model !== model)] });
    } else if (ctl.signal.reason === 'user') Object.assign(st, { status: 'idle', phase: '', current: undefined });
    else Object.assign(st, { status: 'paused', phase: 'waits for the next night' });
    try {
      wipeSandbox();
    } catch {
      /* it says so at the next start */
    }
    save();
  })().finally(() => {
    clearInterval(tick);
    running = undefined;
  });
  return st;
}

export const agentEvalDone = () => runDone;

/** The Model test starts: the agent test makes room and goes on the next night. */
export const pauseAgentEval = () => running?.abort('model test');

/** Stops the run that goes, or forgets a paused one. */
export function stopAgentEval(): AgentEvalState {
  const st = load();
  if (running) {
    st.phase = 'stopping';
    running.abort('user');
  } else if (st.status === 'paused') {
    Object.assign(st, { status: 'idle', phase: '', current: undefined });
    save();
  }
  return st;
}

export interface EvalTickDeps {
  open(): boolean;
  night(): string;
  busy(): Promise<boolean>;
  /** Tonight's Model test is over. */
  benchDone(): boolean;
  /** The local models there are now. */
  models(): Promise<string[]>;
  start(model: string): void;
}
/** Inside the window, after the Model test, when nothing else runs: goes on with a paused run, else one model a night. */
export async function agentEvalTick(d: EvalTickDeps): Promise<string | undefined> {
  const st = load();
  if (running || !agentEvalNightly() || !d.open() || !d.benchDone()) return undefined;
  const paused = st.status === 'paused' ? st.current?.model : undefined;
  if (!paused && getSetting(LAST_NIGHT) === d.night()) return undefined;
  if (await d.busy()) return undefined;
  const there = await d.models();
  const model = paused && there.includes(paused) ? paused : nextModel(agentEvalModels().filter((m) => there.includes(m)), st.runs);
  if (!model || running) return undefined;
  setSetting(LAST_NIGHT, d.night());
  d.start(model);
  return model;
}

/** R176: what the agent test did in its last night (for "Last night: … agent test 22 of 40"). */
export interface AgentNight {
  night: string;
  model: string;
  at: string;
  endedAt: string;
  /** Tries in all (tasks × 2), tries done so far in this run, tries passed. */
  total: number;
  done: number;
  passed: number;
  /** All tries done: the run is finished. */
  finished: boolean;
  error?: string;
}
const LAST_SESSION = 'agent.eval.lastSession';
export function agentLastNight(): AgentNight | undefined {
  try {
    return (JSON.parse(getSetting(LAST_SESSION) ?? 'null') as AgentNight | null) ?? undefined;
  } catch {
    return undefined;
  }
}

/** R176: the time the Model test keeps free for tonight's agent test at the end of the window, in ms: what the last
 *  finished run took plus 20%, 75 minutes when none was timed yet; 0 when there is no agent test tonight (switched off,
 *  no model to test, or already done tonight). */
export function agentReserveMs(t: Date = clockNow()): number {
  const st = load();
  const doneTonight = benchWindow(t).open && !running && st.status !== 'paused' && getSetting(LAST_NIGHT) === nightOf(t);
  const last = st.runs
    .filter((r) => r.finishedAt && r.activeMs)
    .sort((a, b) => b.finishedAt!.localeCompare(a.finishedAt!))[0]?.activeMs;
  let models: string[] = [];
  try {
    models = agentEvalModels();
  } catch {
    /* none */
  }
  return agentReserve({ on: agentEvalNightly() && (models.length > 0 || st.status === 'paused'), lastMs: last, windowMin: benchWindow(t).lengthMin, doneTonight });
}

let timer: NodeJS.Timeout | undefined;
export function startAgentEvalNights(): void {
  timer ??= setInterval(() => {
    void agentEvalTick({
      open: () => benchWindow().open,
      night: () => nightOf(clockNow()),
      busy: serverBusy,
      // R176: the Model test is done for tonight, or its part of the window is over (the agent test runs every night).
      benchDone: () => benchDoneTonight(nightOf(clockNow()), agentReserveMs()),
      models: async () => {
        const admin = adminUser();
        await refreshAgentModels(0).catch(() => {});
        return admin ? (await listModels(admin)).models : [];
      },
      start: (model) => void startAgentEval(model, { timed: true }),
    }).catch(() => {});
  }, 60_000);
  timer.unref();
}

/** Tests: forget what is in memory. */
export const resetAgentEval = () => (state = undefined);
